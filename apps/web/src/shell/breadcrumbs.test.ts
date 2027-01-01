import { describe, expect, it } from 'vitest';
import { breadcrumbsFor, type CrumbNames } from './breadcrumbs';

const names: CrumbNames = {
  worksheet: (id) => (id === '7' ? 'Demand review' : undefined),
  dimension: (id) => (id === '1' ? 'Product' : undefined),
  attribute: (dimensionId, id) => (dimensionId === '1' && id === '11' ? 'Family' : undefined),
  cube: (id) => (id === '2' ? 'Sales' : undefined),
  measure: (id) => (id === '3' ? 'Consensus Forecast' : undefined),
  adminWorksheet: (id) => (id === '7' ? 'Demand review' : undefined),
};

describe('breadcrumbsFor', () => {
  it('names the worksheet list', () => {
    expect(breadcrumbsFor('/', names)).toEqual([{ label: 'Worksheets' }]);
  });

  it('is section › item for a worksheet, falling back while the name loads', () => {
    expect(breadcrumbsFor('/worksheets/7', names)).toEqual([
      { label: 'Worksheets', to: '/' },
      { label: 'Demand review' },
    ]);
    expect(breadcrumbsFor('/worksheets/9', names).at(-1)).toEqual({ label: 'Worksheet' });
  });

  it('links Admin and the section on admin item pages', () => {
    expect(breadcrumbsFor('/admin', names)).toEqual([{ label: 'Admin' }]);
    expect(breadcrumbsFor('/admin/time', names)).toEqual([
      { label: 'Admin', to: '/admin' },
      { label: 'Time' },
    ]);
    expect(breadcrumbsFor('/admin/dimensions/1', names)).toEqual([
      { label: 'Admin', to: '/admin' },
      { label: 'Dimensions', to: '/admin/dimensions' },
      { label: 'Product' },
    ]);
    expect(breadcrumbsFor('/admin/cubes/2', names).at(-1)).toEqual({ label: 'Sales' });
    expect(breadcrumbsFor('/admin/measures/3', names).at(-1)).toEqual({
      label: 'Consensus Forecast',
    });
    expect(breadcrumbsFor('/admin/worksheets/7', names).at(-1)).toEqual({ label: 'Demand review' });
  });

  it('goes from the dimension to the value list of one of its attributes', () => {
    expect(breadcrumbsFor('/admin/dimensions/1/attributes/11', names)).toEqual([
      { label: 'Admin', to: '/admin' },
      { label: 'Dimensions', to: '/admin/dimensions' },
      { label: 'Product', to: '/admin/dimensions/1' },
      { label: 'Family values' },
    ]);
    expect(breadcrumbsFor('/admin/dimensions/9/attributes/99', names).slice(2)).toEqual([
      { label: 'Details', to: '/admin/dimensions/9' },
      { label: 'Attribute values' },
    ]);
  });

  it('handles new items, scenarios and names that are not loaded yet', () => {
    expect(breadcrumbsFor('/admin/measures/new', names)).toEqual([
      { label: 'Admin', to: '/admin' },
      { label: 'Measures', to: '/admin/measures' },
      { label: 'New' },
    ]);
    expect(breadcrumbsFor('/admin/scenarios', names)).toEqual([
      { label: 'Admin', to: '/admin' },
      { label: 'Scenarios' },
    ]);
    expect(breadcrumbsFor('/admin/worksheets', names).at(-1)).toEqual({ label: 'Worksheets' });
    expect(breadcrumbsFor('/admin/cubes/99', names).at(-1)).toEqual({ label: 'Details' });
  });

  it('marks unknown pages', () => {
    expect(breadcrumbsFor('/nowhere', names).at(-1)).toEqual({ label: 'Page not found' });
    expect(breadcrumbsFor('/admin/nowhere', names).at(-1)).toEqual({ label: 'Page not found' });
  });
});
