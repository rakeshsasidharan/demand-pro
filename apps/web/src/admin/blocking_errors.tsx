import { ModelConstraintDetailsSchema, type BlockingData } from '@demandpro/domain';
import { CircleAlertIcon } from 'lucide-react';
import { ApiError } from '../api/api_error';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { describeError } from '../components/error_page';

/**
 * The data that blocks a change refused by D16 (`model_constraint`), exactly as the server
 * reports it, or an empty list for any other error.
 */
export function blockingData(error: unknown): readonly BlockingData[] {
  if (!(error instanceof ApiError) || error.code !== 'model_constraint') {
    return [];
  }
  const parsed = ModelConstraintDetailsSchema.safeParse(error.details);
  return parsed.success ? parsed.data.blocking : [];
}

/** The list of blocking data, named so that it can be found by its role (UI spec §10.7). */
export function BlockingDataList({ items }: { items: readonly BlockingData[] }) {
  return (
    <ul aria-label="Blocking data" className="list-disc pl-4">
      {items.map((item, index) => (
        <li key={`${item.kind}-${item.id ?? index}`}>{item.description}</li>
      ))}
    </ul>
  );
}

/**
 * The failure of an admin change, as a destructive `Alert` at the top of the card or dialog that
 * ran it (UI spec §10.8). A change blocked by D16 lists the data that blocks it.
 */
export function MutationError({ error }: { error: unknown }) {
  if (error === null || error === undefined) {
    return null;
  }
  const blocking = blockingData(error);
  return (
    <Alert variant="destructive">
      <CircleAlertIcon aria-hidden="true" />
      <AlertTitle>{describeError(error)}</AlertTitle>
      {blocking.length > 0 ? (
        <AlertDescription>
          <p>This change is blocked by:</p>
          <BlockingDataList items={blocking} />
        </AlertDescription>
      ) : null}
    </Alert>
  );
}
