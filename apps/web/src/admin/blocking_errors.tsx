import { ModelConstraintDetailsSchema } from '@demandpro/domain';
import { ApiError } from '../api/api_error';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { describeError } from '../components/error_page';

/**
 * The failure of an admin change. A change blocked by D16 (`model_constraint`) lists the data
 * that blocks it, exactly as the server reports it.
 */
export function MutationError({ error }: { error: unknown }) {
  if (error === null || error === undefined) {
    return null;
  }
  const blocking =
    error instanceof ApiError && error.code === 'model_constraint'
      ? ModelConstraintDetailsSchema.safeParse(error.details)
      : undefined;
  return (
    <Alert variant="destructive" className="my-2">
      <AlertDescription>
        <p>{describeError(error)}</p>
        {blocking?.success === true && blocking.data.blocking.length > 0 ? (
          <>
            <p>This change is blocked by:</p>
            <ul aria-label="Blocking data">
              {blocking.data.blocking.map((item, index) => (
                <li key={`${item.kind}-${item.id ?? index}`}>{item.description}</li>
              ))}
            </ul>
          </>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}
