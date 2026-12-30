import {
  CalendarClock,
  FileUp,
  Flag,
  GitBranch,
  Layers,
  ListTree,
  Sigma,
  Table2,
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
  { label: 'Worksheets', to: '/admin/worksheets', icon: Table2, built: true },
  { label: 'Scenarios', to: '/admin/scenarios', icon: GitBranch, built: true },
  { label: 'Reason codes', to: '/admin/reason-codes', icon: Flag, built: false },
  { label: 'Imports', to: '/admin/imports', icon: FileUp, built: false },
];

export function builtAdminItems(): readonly AdminNavItem[] {
  return ADMIN_NAV_ITEMS.filter((item) => item.built);
}

/** True when `pathname` is the item's page or below it. */
export function isAdminItemActive(item: AdminNavItem, pathname: string): boolean {
  return pathname === item.to || pathname.startsWith(`${item.to}/`);
}

/** The Terms of Service and Privacy Policy routes exist (#107), so the user menu links to them. */
export const LEGAL_ROUTES_AVAILABLE = true;
