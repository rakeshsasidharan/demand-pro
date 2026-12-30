import {
  CalendarClock,
  FileUp,
  Flag,
  Layers,
  ListTree,
  Sigma,
  type LucideIcon,
} from 'lucide-react';

export interface AdminNavItem {
  label: string;
  to: string;
  icon: LucideIcon;
  /** False until the page exists; unbuilt items are not shown (UI spec 3.1). */
  built: boolean;
}

/** The Admin group, in the order of UI spec 3.1. Flip `built` as each page ships. */
export const ADMIN_NAV_ITEMS: readonly AdminNavItem[] = [
  { label: 'Dimensions', to: '/admin/dimensions', icon: ListTree, built: true },
  { label: 'Time', to: '/admin/time', icon: CalendarClock, built: true },
  { label: 'Cubes', to: '/admin/cubes', icon: Layers, built: true },
  { label: 'Measures', to: '/admin/measures', icon: Sigma, built: true },
  { label: 'Reason codes', to: '/admin/reason-codes', icon: Flag, built: false },
  { label: 'Imports', to: '/admin/imports', icon: FileUp, built: false },
];

export function builtAdminItems(): readonly AdminNavItem[] {
  return ADMIN_NAV_ITEMS.filter((item) => item.built);
}

/** True when `pathname` is `page` or below it. */
export function isAtOrBelow(page: string, pathname: string): boolean {
  return pathname === page || pathname.startsWith(`${page}/`);
}

/** True when `pathname` is the item's page or below it. */
export function isAdminItemActive(item: AdminNavItem, pathname: string): boolean {
  return isAtOrBelow(item.to, pathname);
}

/** The admin pages reached from the Planning group rather than the Admin group (UI spec 3.1). */
export const MANAGE_WORKSHEETS_PATH = '/admin/worksheets';
export const SCENARIOS_PATH = '/admin/scenarios';
/** Opens the New scenario dialog on the scenarios page. */
export const NEW_SCENARIO_PATH = `${SCENARIOS_PATH}?new=1`;

/** The Terms of Service and Privacy Policy routes exist (#107), so the user menu links to them. */
export const LEGAL_ROUTES_AVAILABLE = true;
