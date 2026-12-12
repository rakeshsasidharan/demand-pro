import { NavLink, Outlet } from 'react-router';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { useIsAdmin, useSession } from '../session/session';

const NAV_LINK =
  'rounded-md px-2 py-1 text-sm font-medium text-muted-foreground hover:bg-accent hover:text-accent-foreground';

/** Header, navigation and the main landmark. The Admin link only exists for admins. */
export function AppShell() {
  const session = useSession();
  const isAdmin = useIsAdmin();
  return (
    <>
      <header className="flex items-center gap-6 border-b px-4 py-2">
        <h1 className="text-lg font-semibold">DemandPro</h1>
        <nav aria-label="Primary" className="flex flex-1 gap-1">
          <NavLink
            to="/"
            end
            className={({ isActive }) =>
              cn(NAV_LINK, isActive && 'bg-accent text-accent-foreground')
            }
          >
            Worksheets
          </NavLink>
          {isAdmin ? (
            <NavLink
              to="/admin"
              className={({ isActive }) =>
                cn(NAV_LINK, isActive && 'bg-accent text-accent-foreground')
              }
            >
              Admin
            </NavLink>
          ) : null}
        </nav>
        <Badge variant="secondary">{session.email}</Badge>
      </header>
      <main aria-label="Demand planning workspace" className="page-content p-4">
        <Outlet />
      </main>
    </>
  );
}
