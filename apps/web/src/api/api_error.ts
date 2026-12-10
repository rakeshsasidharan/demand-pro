/** A failed API call. `code` is the server's error code, or one of the client codes below. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /** True when the request never got an answer (offline, DNS, CORS). */
  get isNetworkError(): boolean {
    return this.code === 'network_error';
  }

  /** True for errors where trying the same request again could succeed. */
  get isRetryable(): boolean {
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

export const UNAUTHENTICATED = 'unauthenticated';
export const NETWORK_ERROR = 'network_error';
export const INVALID_RESPONSE = 'invalid_response';
