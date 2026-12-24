import { ListFilter } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

/** The D6 banner: rows are filtered, but every total still includes all members. */
export function FilterBanner({ onClear }: { onClear: () => void }) {
  return (
    <Alert>
      <ListFilter aria-hidden="true" />
      <AlertTitle>Filtered view — totals include all members</AlertTitle>
      <AlertDescription>
        Only matching rows are shown. Values are not recalculated for the filter.
        <Button variant="outline" size="sm" className="mt-2" onClick={onClear}>
          Clear filters
        </Button>
      </AlertDescription>
    </Alert>
  );
}
