import { SearchXIcon } from 'lucide-react';
import { Link } from 'react-router';
import { PageContainer } from '../components/page_container';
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
 * The page of an object that does not exist (UI spec §10.8): an `Empty` with a way back to the
 * list, for a link to an object that has been deleted.
 */
export function MissingObject({
  title,
  backTo,
  backLabel,
}: {
  /** "Measure not found". */
  readonly title: string;
  readonly backTo: string;
  /** "Back to measures". */
  readonly backLabel: string;
}) {
  return (
    <PageContainer>
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <SearchXIcon aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle>{title}</EmptyTitle>
          <EmptyDescription>It may have been deleted, or the link is wrong.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button asChild variant="outline">
            <Link to={backTo}>{backLabel}</Link>
          </Button>
        </EmptyContent>
      </Empty>
    </PageContainer>
  );
}
