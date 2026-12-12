import { Link } from 'react-router';
import { Button } from '@/components/ui/button';

export function NotFoundPage() {
  return (
    <section aria-labelledby="not-found-heading" className="grid justify-items-start gap-2">
      <h2 id="not-found-heading">Page not found</h2>
      <Button asChild variant="outline">
        <Link to="/">Back to worksheets</Link>
      </Button>
    </section>
  );
}
