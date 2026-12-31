import type { BlockingData } from '@demandpro/domain';

/** An error the admin API maps to a response of the form `{ error: { code, message, details? } }`. */
export class ModelError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ModelError';
  }
}

/** The change is blocked by existing data (D16): `409 model_constraint` listing that data. */
export class ModelConstraintError extends ModelError {
  constructor(
    message: string,
    readonly blocking: readonly BlockingData[],
  ) {
    super(409, 'model_constraint', message, { blocking });
    this.name = 'ModelConstraintError';
  }
}

export class NotFoundError extends ModelError {
  constructor(entity: string, id: string) {
    super(404, 'not_found', `${entity} ${id} does not exist`);
    this.name = 'NotFoundError';
  }
}

/** The request is well formed but breaks a model rule, for example a member under the wrong level. */
export class ModelValidationError extends ModelError {
  constructor(message: string, details?: unknown) {
    super(422, 'model_invalid', message, details);
    this.name = 'ModelValidationError';
  }
}

/** A unique value (code or name) is already taken. */
export class DuplicateError extends ModelError {
  constructor(message: string) {
    super(409, 'duplicate', message);
    this.name = 'DuplicateError';
  }
}

/**
 * Other model changes kept winning the race to the model head, or one holds the scenarios right
 * now (design §5.3). Nothing changed; the client can retry.
 */
export class ModelBusyError extends ModelError {
  constructor() {
    super(409, 'model_changing', 'Another model change is in progress; try again shortly');
    this.name = 'ModelBusyError';
  }
}

const UNIQUE_VIOLATION = '23505';
const FOREIGN_KEY_VIOLATION = '23503';
const CHECK_VIOLATION = '23514';
const NOT_NULL_VIOLATION = '23502';

interface PgError {
  code?: string;
  message?: string;
  constraint?: string;
  detail?: string;
}

function isPgError(error: unknown): error is PgError {
  return typeof error === 'object' && error !== null && 'code' in error;
}

/**
 * Turns a database constraint error that slipped past the service's own checks into a 4xx,
 * so that a rule enforced by the schema never surfaces as a 500. Other errors are returned as is.
 */
export function translateDatabaseError(error: unknown): unknown {
  if (error instanceof ModelError || !isPgError(error)) {
    return error;
  }
  switch (error.code) {
    case UNIQUE_VIOLATION:
      return new DuplicateError(
        `That value is already in use${error.constraint ? ` (${error.constraint})` : ''}`,
      );
    case CHECK_VIOLATION:
    case NOT_NULL_VIOLATION:
      return new ModelValidationError(error.message ?? 'The change breaks a model rule');
    case FOREIGN_KEY_VIOLATION:
      return new ModelConstraintError(error.message ?? 'The change is blocked by existing data', [
        {
          kind: 'reference',
          count: 1,
          description: error.detail ?? error.message ?? 'a row still refers to this object',
        },
      ]);
    default:
      return error;
  }
}

/**
 * The head model is in the attribute format (tech spec §4.6) and the request is one of the tree
 * model's: `409 model_converted`. The client reloads and uses the attribute routes.
 */
export class ModelConvertedError extends ModelError {
  constructor(what = 'This change') {
    super(
      409,
      'model_converted',
      `${what} is not available: the model now uses attribute dimensions; reload and try again`,
    );
    this.name = 'ModelConvertedError';
  }
}
