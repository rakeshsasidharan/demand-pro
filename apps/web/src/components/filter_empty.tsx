import { SearchX } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';

/** Shown in place of the grid when the filters leave no rows (tech spec §10.5). */
export function FilterEmpty({ onClear }: { onClear: () => void }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <SearchX aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle>No members match the filter</EmptyTitle>
        <EmptyDescription>Change the filter, or clear it to see every row again.</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button onClick={onClear}>Clear filter</Button>
      </EmptyContent>
    </Empty>
  );
}
