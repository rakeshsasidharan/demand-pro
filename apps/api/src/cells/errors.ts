/** A cell request the API rejects, mapped to `{ error: { code, message } }`. */
export class CellRequestError extends Error {
  constructor(
    readonly statusCode: 400 | 404,
    readonly code: 'validation_error' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'CellRequestError';
  }
}
