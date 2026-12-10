import type { DatagenConfigInput } from './config';

export type PresetName = 'small' | 'medium' | 'large';

/** Aliases accepted on the command line: the intersection counts of tech spec §5. */
export const PRESET_ALIASES: Readonly<Record<string, PresetName>> = {
  small: 'small',
  '1k': 'small',
  medium: 'medium',
  '10k': 'medium',
  large: 'large',
  '50k': 'large',
};

export const DEFAULT_SEED = 20260101;

const productLevels = (fanOuts: readonly [number, number, number, number]) => [
  { name: 'Category', prefix: 'CAT', fanOut: fanOuts[0] },
  { name: 'Family', prefix: 'FAM', fanOut: fanOuts[1] },
  { name: 'Type', prefix: 'TYP', fanOut: fanOuts[2] },
  { name: 'Product', prefix: 'SKU', fanOut: fanOuts[3] },
];

const locationLevels = (fanOuts: readonly [number, number, number]) => [
  { name: 'Region', prefix: 'REG', fanOut: fanOuts[0] },
  { name: 'Country', prefix: 'CTY', fanOut: fanOuts[1] },
  { name: 'Site', prefix: 'SIT', fanOut: fanOuts[2] },
];

interface Shape {
  readonly product: readonly [number, number, number, number];
  readonly location: readonly [number, number, number];
  readonly intersections: number;
}

/**
 * Product (4 levels) × Location (3 levels), two years of weeks, five measures in two cubes
 * (tech spec §4.1 and §5). Only the size differs between the presets. Leaf counts are
 * approximate because the fan-out varies by 20%.
 */
const SHAPES: Record<PresetName, Shape> = {
  // About 240 products × 27 sites: 6,480 combinations, 1,000 of them intersections.
  small: { product: [4, 4, 3, 5], location: [3, 3, 3], intersections: 1_000 },
  // About 1,000 products × 48 sites: 48,000 combinations, 10,000 intersections.
  medium: { product: [5, 5, 5, 8], location: [4, 4, 3], intersections: 10_000 },
  // About 2,400 products × 64 sites: 153,600 combinations, 50,000 intersections.
  large: { product: [6, 5, 4, 20], location: [4, 4, 4], intersections: 50_000 },
};

export function presetConfig(name: PresetName, seed: number = DEFAULT_SEED): DatagenConfigInput {
  const shape = SHAPES[name];
  const units = {
    decimals: 0,
    thousandsSeparator: true,
    negativeStyle: 'minus',
    nullDisplay: '—',
  } as const;
  return {
    seed,
    dimensions: [
      {
        code: 'PRODUCT',
        name: 'Product',
        levels: productLevels(shape.product),
        variance: 0.2,
        attributes: true,
      },
      {
        code: 'LOCATION',
        name: 'Location',
        levels: locationLevels(shape.location),
        variance: 0.2,
        attributes: true,
      },
    ],
    // Two years of weeks. Everything up to the end of 2025 is closed, so Actual Orders has
    // values for 2025 and stays empty (null) for 2026.
    time: {
      type: 'gregorian_iso',
      weekStartDay: 1,
      horizonStartYear: 2025,
      horizonEndYear: 2026,
      closedThrough: '2025-12-31',
    },
    scenarios: [
      { code: 'BASELINE', name: 'Baseline', isDefault: true },
      { code: 'WORKING', name: 'Working Forecast', isDefault: false },
    ],
    cubes: [
      {
        code: 'DEMAND',
        name: 'Demand',
        dimensions: ['PRODUCT', 'LOCATION'],
        intersections: shape.intersections,
        measures: [
          {
            code: 'UNCONSTRAINED',
            name: 'Unconstrained',
            aggregation: { default: 'sum' },
            editable: false,
            numberFormat: units,
            validation: { min: 0 },
            profile: { kind: 'demand', base: { min: 5, max: 400 } },
          },
          {
            code: 'P50',
            name: 'P50',
            aggregation: { default: 'sum' },
            editable: false,
            numberFormat: units,
            validation: { min: 0 },
            profile: { kind: 'derived', from: 'UNCONSTRAINED', factor: { min: 0.9, max: 1 } },
          },
          {
            code: 'CONSENSUS',
            name: 'Consensus',
            aggregation: { default: 'sum' },
            editable: true,
            numberFormat: units,
            validation: { min: 0 },
            profile: { kind: 'derived', from: 'P50', factor: { min: 0.95, max: 1.05 } },
          },
          {
            code: 'ACTUAL_ORDERS',
            name: 'Actual Orders',
            aggregation: { default: 'sum' },
            editable: false,
            numberFormat: units,
            validation: { min: 0 },
            profile: { kind: 'actuals', from: 'UNCONSTRAINED' },
          },
        ],
      },
      {
        code: 'PRICING',
        name: 'Pricing',
        dimensions: ['PRODUCT'],
        intersections: 'all',
        measures: [
          {
            code: 'AVG_SELLING_PRICE',
            name: 'Avg Selling Price',
            aggregation: {
              default: 'average',
              overrides: [{ dimensionId: 'TIME', rule: 'last' }],
            },
            editable: true,
            numberFormat: {
              decimals: 2,
              thousandsSeparator: true,
              prefix: '$',
              negativeStyle: 'minus',
              nullDisplay: '—',
            },
            validation: { min: 0 },
            profile: { kind: 'price', base: { min: 4, max: 250 } },
          },
        ],
      },
    ],
    includeValues: true,
  };
}
