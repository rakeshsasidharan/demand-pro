import { encodeIntersections, type AttributeWorksheet } from '@demandpro/domain';
import {
  buildAttributeDimensionIndex,
  type AttributeDimensionIndex,
  type AttributeMembersInput,
  type AttributeProjectionMeasure,
  type TupleCube,
} from '@demandpro/hierarchy';
import { AttributeWorksheetController } from './attribute_worksheet_controller';
import { defaultAttributeViewState } from './attribute_view_state';
import { createAttributeWorksheetStore } from './attribute_worksheet_store';
import { createInteractionStore } from './interaction_store';
import { createMemoryStorage, type ViewStateStorage } from './storage';
import { FakeScheduler, TIME } from './test_support';

interface ItemSpec {
  readonly id: string;
  readonly name: string;
  /** attribute id → value id. */
  readonly values: Readonly<Record<string, string>>;
}

interface AttributeSpec {
  readonly id: string;
  readonly name: string;
  /** Value ids and descriptions, in sort order. */
  readonly values: readonly (readonly [id: string, description: string])[];
}

/** The compact main items payload of `GET /dimensions/:id/members` (§8.2), built from specs. */
function payload(
  dimensionId: string,
  mainItemName: string,
  attributes: readonly AttributeSpec[],
  items: readonly ItemSpec[],
): AttributeMembersInput {
  return {
    dimensionId,
    mainItem: { attributeId: `${dimensionId}.main`, name: mainItemName },
    ids: items.map((item) => item.id),
    codes: items.map((item) => item.id.toUpperCase()),
    names: items.map((item) => item.name),
    sortOrder: items.map((_, at) => at),
    attributes: attributes.map((attribute) => {
      const ids = attribute.values.map(([id]) => id);
      const column = Int32Array.from(items, (item) => ids.indexOf(item.values[attribute.id] ?? ''));
      return {
        id: attribute.id,
        code: attribute.name.toUpperCase(),
        name: attribute.name,
        valueIndex: encodeIntersections(column, 1).data,
        values: {
          ids,
          codes: attribute.values.map(([, description]) =>
            description.toUpperCase().replace(/\W+/g, '-'),
          ),
          descriptions: attribute.values.map(([, description]) => description),
          sortOrder: attribute.values.map((_, at) => at),
        },
      };
    }),
  };
}

/** Server types with a Family and a Vendor; Altos Computing sells in both families. */
export const SERVERS = buildAttributeDimensionIndex(
  payload(
    'server',
    'Server Type',
    [
      {
        id: 'family',
        name: 'Family',
        values: [
          ['turin', 'Turin'],
          ['genoa', 'Genoa'],
        ],
      },
      {
        id: 'vendor',
        name: 'Vendor',
        values: [
          ['altos', 'Altos Computing'],
          ['beta', 'Beta Systems'],
        ],
      },
    ],
    [
      { id: 't1', name: 'T-1S-64C', values: { family: 'turin', vendor: 'altos' } },
      { id: 't2', name: 'T-2S-96C', values: { family: 'turin', vendor: 'beta' } },
      { id: 'g1', name: 'G-1S-64C', values: { family: 'genoa', vendor: 'altos' } },
    ],
  ),
);

/** Sites with a Region. */
export const SITES = buildAttributeDimensionIndex(
  payload(
    'site',
    'Site',
    [
      {
        id: 'region',
        name: 'Region',
        values: [
          ['americas', 'Americas'],
          ['emea', 'EMEA'],
        ],
      },
    ],
    [
      { id: 's1', name: 'Oregon', values: { region: 'americas' } },
      { id: 's2', name: 'Frankfurt', values: { region: 'emea' } },
    ],
  ),
);

/** Rows Family › Vendor › Server Type › Region, Family expanded by default. */
export const ATTRIBUTE_WORKSHEET: AttributeWorksheet = {
  id: '9',
  name: 'Server demand',
  rows: [
    { dimensionId: 'server', attributeId: 'family' },
    { dimensionId: 'server', attributeId: 'vendor' },
    { dimensionId: 'server', attributeId: 'server.main' },
    { dimensionId: 'site', attributeId: 'region' },
  ],
  measureIds: ['units', 'capacity'],
  horizon: { startPeriodId: 'w1', endPeriodId: 'w4' },
  defaultView: { rowDepth: 1, timeDepth: 1 },
  hideNonDimensionedMeasures: false,
};

/** Units over servers and sites; capacity over servers only, so it ignores the Region (D15). */
export const ATTRIBUTE_MEASURES: AttributeProjectionMeasure[] = [
  { id: 'units', displayOrder: 0, dimensionIds: ['server', 'site'] },
  { id: 'capacity', displayOrder: 1, dimensionIds: ['server'] },
];

/** Every server at Oregon; T-1S also at Frankfurt. Positions are main item positions. */
export function attributeCubes(): TupleCube[] {
  return [
    {
      dimensionIds: ['server', 'site'],
      positions: Int32Array.from([0, 0, 0, 1, 1, 0, 2, 0]),
    },
    { dimensionIds: ['server'], positions: Int32Array.from([0, 1, 2]) },
  ];
}

export function attributeSetup(
  storage: ViewStateStorage | undefined = createMemoryStorage(),
  worksheet: AttributeWorksheet = ATTRIBUTE_WORKSHEET,
) {
  const dimensions = new Map<string, AttributeDimensionIndex>([
    ['server', SERVERS],
    ['site', SITES],
  ]);
  const store = createAttributeWorksheetStore({
    worksheetId: worksheet.id,
    rows: worksheet.rows,
    defaults: defaultAttributeViewState(worksheet.defaultView, 1),
    storage,
  });
  const scheduler = new FakeScheduler();
  const interaction = createInteractionStore();
  const controller = new AttributeWorksheetController({
    worksheet,
    store,
    interaction,
    dimensions,
    timeIndex: TIME,
    cubes: attributeCubes(),
    measures: ATTRIBUTE_MEASURES,
    scheduler,
  });
  return { store, controller, scheduler, storage, dimensions, interaction };
}
