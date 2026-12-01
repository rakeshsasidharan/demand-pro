import type { Cube } from './cube';
import type { Dimension } from './dimension';
import type { MeasureDefinition } from './measure';
import type { Worksheet } from './worksheet';

export const productDimension: Dimension = {
  id: 'dim-product',
  code: 'PRODUCT',
  name: 'Product',
  kind: 'standard',
  levels: [
    { id: 'lvl-cat', name: 'Category', depth: 0 },
    { id: 'lvl-prod', name: 'Product', depth: 1 },
  ],
};

export const demandCube: Cube = {
  id: 'cube-demand',
  name: 'Demand',
  dimensionIds: ['dim-product', 'dim-location'],
};

export const consensusMeasure: MeasureDefinition = {
  id: 'm-consensus',
  code: 'CONSENSUS',
  name: 'Consensus',
  cubeId: 'cube-demand',
  displayOrder: 1,
  aggregation: { default: 'sum' },
  editable: true,
  spreadFallback: 'equal',
  numberFormat: {
    decimals: 0,
    thousandsSeparator: true,
    negativeStyle: 'minus',
    nullDisplay: '—',
  },
};

export const demandWorksheet: Worksheet = {
  id: 'ws-1',
  name: 'Demand review',
  rowDimensionIds: ['dim-product', 'dim-location'],
  slicerDimensionIds: [],
  measureIds: ['m-consensus'],
  horizon: { startPeriodId: 'p-1', endPeriodId: 'p-2' },
  defaultView: { rowDepths: { 'dim-product': 1 }, timeDepth: 2 },
  hideNonDimensionedMeasures: false,
};
