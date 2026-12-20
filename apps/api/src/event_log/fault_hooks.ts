/**
 * Hooks the in-memory stores call around every operation. `before` runs first: if it throws, the
 * operation is not applied. `after` runs once the operation has been applied: if it throws, the
 * caller sees a failure of an operation that did happen (an ambiguous write). Both are also the
 * places a test yields to a scheduler to interleave concurrent callers.
 */
export interface OperationHooks {
  before?(operation: string): Promise<void> | void;
  after?(operation: string): Promise<void> | void;
}

/** Runs `apply` (synchronous, so atomic) between the hooks. */
export async function runOperation<T>(
  hooks: OperationHooks | undefined,
  operation: string,
  apply: () => T,
): Promise<T> {
  await hooks?.before?.(operation);
  const result = apply();
  await hooks?.after?.(operation);
  return result;
}

/** Thrown by a test hook to stand for the process dying: it is not retried or caught. */
export class SimulatedCrashError extends Error {
  public constructor(operation: string) {
    super(`simulated crash at ${operation}`);
    this.name = 'SimulatedCrashError';
  }
}
