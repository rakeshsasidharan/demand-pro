import { ShieldAlert } from 'lucide-react';
import { Link, Outlet } from 'react-router';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { useIsAdmin } from '../session/session';

/**
 * Admin routes need the admin role. A planner who reaches one sees an in-shell empty state
 * (UI spec 3.4) with a way back, and no admin data is requested.
 */
export function AdminGuard() {
  if (useIsAdmin()) {
    return <Outlet />;
  }
  return (
    <section aria-labelledby="forbidden-heading" className="mx-auto my-10 grid max-w-md gap-3">
      <Alert role="note">
        <ShieldAlert aria-hidden="true" />
        <AlertTitle>
          <h2 id="forbidden-heading" className="m-0 text-base">
            Administrator access required
          </h2>
        </AlertTitle>
        <AlertDescription>
          <p>
            Only administrators can manage the planning model. Ask an administrator if you need a
            change.
          </p>
        </AlertDescription>
      </Alert>
      <Button asChild variant="outline" className="justify-self-start">
        <Link to="/">Back to worksheets</Link>
      </Button>
    </section>
  );
}
