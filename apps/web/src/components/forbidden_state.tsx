import { ShieldAlert } from 'lucide-react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';

/**
 * The state of a page the user may not open (UI spec §10.8): an `Empty` with a `ShieldAlert`
 * icon and a link back. The server's refusal (403) is the authority; the page shows this instead
 * of an error.
 */
export function ForbiddenState({
  title = 'You do not have access to this page',
  description,
  backTo = '/',
  backLabel = 'Back to worksheets',
}: {
  readonly title?: string;
  readonly description: string;
  readonly backTo?: string;
  readonly backLabel?: string;
}) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <ShieldAlert aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button asChild variant="outline">
          <Link to={backTo}>{backLabel}</Link>
        </Button>
      </EmptyContent>
    </Empty>
  );
}
