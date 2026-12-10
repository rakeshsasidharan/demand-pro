import { NavLink, Outlet } from 'react-router';
import { useIsAdmin, useSession } from '../session/session';

/** Header, navigation and the main landmark. The Admin link only exists for admins. */
export function AppShell() {
  const session = useSession();
  const isAdmin = useIsAdmin();
  return (
    <>
      <header className="app-header">
        <h1>DemandPro</h1>
        <nav aria-label="Primary">
          <NavLink to="/" end>
            Worksheets
          </NavLink>
          {isAdmin ? <NavLink to="/admin">Admin</NavLink> : null}
        </nav>
        <span className="app-user">{session.email}</span>
      </header>
      <main aria-label="Demand planning workspace">
        <Outlet />
      </main>
    </>
  );
}
