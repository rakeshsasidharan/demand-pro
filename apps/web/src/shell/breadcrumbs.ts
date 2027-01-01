export interface Crumb {
  label: string;
  /** Absent for the current page. */
  to?: string;
}

/** Names the breadcrumb cannot know from the URL alone. Undefined while still loading. */
export interface CrumbNames {
  worksheet: (id: string) => string | undefined;
  dimension: (id: string) => string | undefined;
  /** An attribute of a dimension, for the page of its value list. */
  attribute: (dimensionId: string, attributeId: string) => string | undefined;
  cube: (id: string) => string | undefined;
  measure: (id: string) => string | undefined;
  adminWorksheet: (id: string) => string | undefined;
}

const ADMIN_SECTIONS: Record<string, string> = {
  dimensions: 'Dimensions',
  time: 'Time',
  cubes: 'Cubes',
  measures: 'Measures',
  worksheets: 'Worksheets',
  scenarios: 'Scenarios',
  'reason-codes': 'Reason codes',
  imports: 'Imports',
};

/** Section › page › item for a path (UI spec 3.2). The last crumb is the current page. */
export function breadcrumbsFor(pathname: string, names: CrumbNames): Crumb[] {
  const parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const [first, second, third, fourth, fifth] = parts;
  if (first === undefined) {
    return [{ label: 'Worksheets' }];
  }
  if (first === 'worksheets' && second !== undefined) {
    return [{ label: 'Worksheets', to: '/' }, { label: names.worksheet(second) ?? 'Worksheet' }];
  }
  if (first === 'admin') {
    const root: Crumb = { label: 'Admin', to: '/admin' };
    if (second === undefined) {
      return [{ label: 'Admin' }];
    }
    const section = ADMIN_SECTIONS[second];
    if (section === undefined) {
      return [root, { label: 'Page not found' }];
    }
    if (third === undefined) {
      return [root, { label: section }];
    }
    const sectionCrumb: Crumb = { label: section, to: `/admin/${second}` };
    if (third === 'new') {
      return [root, sectionCrumb, { label: 'New' }];
    }
    if (second === 'dimensions' && fourth === 'attributes' && fifth !== undefined) {
      return [
        root,
        sectionCrumb,
        { label: names.dimension(third) ?? 'Details', to: `/admin/dimensions/${third}` },
        { label: `${names.attribute(third, fifth) ?? 'Attribute'} values` },
      ];
    }
    const itemName =
      second === 'dimensions'
        ? names.dimension(third)
        : second === 'cubes'
          ? names.cube(third)
          : second === 'measures'
            ? names.measure(third)
            : second === 'worksheets'
              ? names.adminWorksheet(third)
              : undefined;
    return [root, sectionCrumb, { label: itemName ?? 'Details' }];
  }
  return [{ label: 'Worksheets', to: '/' }, { label: 'Page not found' }];
}
