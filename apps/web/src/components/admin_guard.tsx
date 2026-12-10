import { Navigate, Outlet } from 'react-router';
import { useIsAdmin } from '../session/session';

/** Admin routes do not exist for planners: they are sent to the home page. */
export function AdminGuard() {
  return useIsAdmin() ? <Outlet /> : <Navigate to="/" replace />;
}
