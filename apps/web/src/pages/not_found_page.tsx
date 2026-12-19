import { SearchXIcon } from 'lucide-react';
import { Link } from 'react-router';
import { CenteredPage, StatusCard } from '../components/status_card';
import { Button } from '@/components/ui/button';

/** Any route the app does not know (UI spec §10.10): a centred card with the way back. */
export function NotFoundPage() {
  return (
    <CenteredPage>
      <StatusCard
        mark={<SearchXIcon aria-hidden="true" className="size-8 text-muted-foreground" />}
        title="Page not found"
        description="The page does not exist, or it has moved."
      >
        <Button asChild>
          <Link to="/">Back to worksheets</Link>
        </Button>
      </StatusCard>
    </CenteredPage>
  );
}
