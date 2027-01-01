import { describe, expect, it } from 'vitest';
import { historyFixture } from '../attribute_history/test_support';
import { ImportError } from '../import/report';
import type {
  AttributeModelDocument,
  StandardAttributeDimension,
} from '../model_document/attribute_document';
import {
  attributeCubeDimensionCodes,
  planAttributeIntersectionsImport,
  requireAttributeCube,
} from './attribute_intersections';
import { ImportRejectedError } from './document_imports';

/** #240: an intersections file imports into a model in the attribute format, by main item codes. */

function setup(): {
  document: AttributeModelDocument;
  cubeCode: string;
  dimensions: StandardAttributeDimension[];
} {
  const { document } = historyFixture();
  const cube = document.cubes[0];
  if (cube === undefined) {
    throw new Error('the fixture needs a cube');
  }
  const dimensions = cube.dimensionIds.map(
    (id) =>
      document.dimensions.find(
        (dimension): dimension is StandardAttributeDimension =>
          dimension.kind === 'standard' && dimension.id === id,
      ) as StandardAttributeDimension,
  );
  return { document, cubeCode: cube.code, dimensions };
}

const FILE = 'intersections_demand.csv';

describe('planAttributeIntersectionsImport', () => {
  it('reads the cube and its dimension codes from the document', () => {
    const { document, cubeCode, dimensions } = setup();
    const { cube, index } = requireAttributeCube(document, cubeCode);
    expect(index).toBe(0);
    expect(attributeCubeDimensionCodes(document, cube)).toEqual(dimensions.map((d) => d.code));
    expect(() => requireAttributeCube(document, 'NOPE')).toThrow(
      new ImportError('unknown cube "NOPE"'),
    );
  });

  it('adds the intersections of main items it does not have, and leaves the rest alone', () => {
    const { document: full, cubeCode, dimensions } = setup();
    const codes = dimensions.map((dimension) => dimension.mainItems.codes);
    // A cube that has the first product at the first location only.
    const document: AttributeModelDocument = {
      ...full,
      cubes: full.cubes.map((cube, at) =>
        at === 0
          ? {
              ...cube,
              intersections: {
                ids: ['9001'],
                members: dimensions.map((dimension) => [dimension.mainItems.ids[0] as string]),
              },
            }
          : cube,
      ),
    };
    const before = 1;
    // Three products at the first location.
    const rows = [0, 1, 2].map((at) => ({
      row: at + 2,
      codes: [codes[0]?.[at] as string, codes[1]?.[0] as string],
    }));
    const first = planAttributeIntersectionsImport(document, { cubeCode, rows, file: FILE }, 100);
    const created = first.result['intersectionsCreated'] as number;
    expect(first.result['rows']).toBe(3);
    expect(created + (first.result['intersectionsExisting'] as number)).toBe(3);
    expect(created).toBe(2);
    expect(first.change).toMatchObject({ entity: 'intersection', action: 'generate' });
    const cube = first.document.cubes[0];
    expect(cube?.intersections.ids).toHaveLength(before + created);
    expect(new Set(cube?.intersections.ids).size).toBe(before + created);
    // Each dimension's column holds the main item ids of the file's codes.
    const wanted = new Set(
      rows.map(({ codes: c }) =>
        c
          .map((code, position) => {
            const items = dimensions[position]?.mainItems;
            return items?.ids[items.codes.indexOf(code)];
          })
          .join('|'),
      ),
    );
    const added = Array.from({ length: created }, (_, at) =>
      cube?.intersections.members.map((column) => column[before + at]).join('|'),
    );
    expect(added.every((tuple) => wanted.has(tuple as string))).toBe(true);

    // The same file again changes nothing: the version stays.
    const again = planAttributeIntersectionsImport(
      first.document,
      { cubeCode, rows, file: FILE },
      100,
    );
    expect(again.change).toBeUndefined();
    expect(again.result).toEqual({ rows: 3, intersectionsCreated: 0, intersectionsExisting: 3 });
    expect(again.document).toBe(first.document);
  });

  it('rejects unknown main item codes and duplicate rows with file row numbers', () => {
    const { document, cubeCode, dimensions } = setup();
    const known = dimensions.map((dimension) => dimension.mainItems.codes[0] as string);
    const rows = [
      { row: 2, codes: [known[0] as string, known[1] as string] },
      { row: 3, codes: ['NOPE', known[1] as string] },
      { row: 4, codes: [known[0] as string, known[1] as string] },
    ];
    let error: unknown;
    try {
      planAttributeIntersectionsImport(document, { cubeCode, rows, file: FILE }, 100);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ImportRejectedError);
    const { issues } = error as ImportRejectedError;
    expect(issues.total).toBe(2);
    expect(issues.issues).toEqual([
      {
        file: FILE,
        row: 3,
        column: dimensions[0]?.code,
        reason: `unknown main item code "NOPE" in dimension "${dimensions[0]?.code}"`,
      },
      { file: FILE, row: 4, reason: 'duplicate of row 2' },
    ]);
  });

  it('caps the issues it lists and still counts them all', () => {
    const { document, cubeCode, dimensions } = setup();
    const known = dimensions[1]?.mainItems.codes[0] as string;
    const rows = Array.from({ length: 5 }, (_, at) => ({ row: at + 2, codes: [`X${at}`, known] }));
    try {
      planAttributeIntersectionsImport(document, { cubeCode, rows, file: FILE }, 2);
      expect.unreachable('the file has problems');
    } catch (caught) {
      const { issues } = caught as ImportRejectedError;
      expect(issues.total).toBe(5);
      expect(issues.issues).toHaveLength(2);
    }
  });
});
