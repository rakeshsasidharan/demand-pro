/** A cell request the API rejects, mapped to `{ error: { code, message } }`. */
export class CellRequestError extends Error {
  constructor(
    readonly statusCode: 400 | 404 | 409,
    readonly code:
      | 'validation_error'
      | 'not_found'
      | 'model_changed'
      | 'model_changing'
      | 'scenario_busy'
      | 'conflict'
      | 'not_editable'
      | 'scope_too_large'
      | 'invalid_path',
    message: string,
  ) {
    super(message);
    this.name = 'CellRequestError';
  }
}
