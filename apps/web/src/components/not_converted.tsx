import { CircleAlert } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';

/**
 * The model is still in the tree format, which the app no longer reads: what `opens` (for example
 * "Worksheets") works once the model is converted to attribute dimensions (tech spec §4.6, D31).
 */
export function NotConverted({ title, opens }: { title: string; opens: string }) {
  return (
    <Alert>
      <CircleAlert aria-hidden="true" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        The model is still in the tree format. {opens} open once an administrator converts it to
        attribute dimensions.
      </AlertDescription>
    </Alert>
  );
}
