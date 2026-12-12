import { ErrorEnvelopeSchema } from '@demandpro/domain';
import type { z } from 'zod';
import { ApiError, INVALID_RESPONSE, NETWORK_ERROR, UNAUTHENTICATED } from './api_error';

/** Sent on every state-changing request; the API rejects mutations without it (tech spec §15.4, CSRF). */
export const REQUEST_HEADER = 'X-DemandPro-Request';
export const LOGIN_PATH = '/auth/login';
export const REFRESH_PATH = '/auth/refresh';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface ApiClientOptions {
  /** Injected so tests need no network. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Where to send the user when the session cannot be refreshed. Defaults to a full page load of {@link LOGIN_PATH}. */
  redirectToLogin?: () => void;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  /** A raw body (a file) sent as is instead of JSON. */
  rawBody?: Blob;
  signal?: AbortSignal;
}

function defaultRedirectToLogin(): void {
  window.location.assign(LOGIN_PATH);
}

/**
 * Typed client for the DemandPro API. On a 401 it makes one shared `POST /auth/refresh` attempt
 * (concurrent 401s wait for the same attempt), retries the request once, and if the session
 * cannot be restored sends the user to `/auth/login`.
 */
export class ApiClient {
  private readonly fetchImpl: typeof fetch;
  private readonly redirectToLogin: () => void;
  private refreshing: Promise<boolean> | undefined;
  private redirected = false;

  constructor(options: ApiClientOptions = {}) {
    this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
    this.redirectToLogin = options.redirectToLogin ?? defaultRedirectToLogin;
  }

  /** Sends the request, handling the 401 refresh and error answers; returns the successful response. */
  async execute(path: string, options: RequestOptions = {}): Promise<Response> {
    let response = await this.send(path, options);
    if (response.status === 401) {
      if (await this.refreshSession()) {
        response = await this.send(path, options);
      }
      if (response.status === 401) {
        this.sendToLogin();
        throw new ApiError(401, UNAUTHENTICATED, 'Your session has ended. Signing you in again…');
      }
    }
    if (!response.ok) {
      throw await this.toError(response);
    }
    return response;
  }

  /** `GET` and validate the JSON answer with `schema`. */
  async get<S extends z.ZodType>(
    path: string,
    schema: S,
    signal?: AbortSignal,
  ): Promise<z.infer<S>> {
    const response = await this.execute(path, signal === undefined ? {} : { signal });
    return (await this.parse(response, schema)) as z.infer<S>;
  }

  /** `POST` a JSON body and validate the JSON answer with `schema`. */
  async postJson<S extends z.ZodType>(path: string, body: unknown, schema: S): Promise<z.infer<S>> {
    const response = await this.execute(path, { method: 'POST', body });
    return (await this.parse(response, schema)) as z.infer<S>;
  }

  /** Any method with an optional JSON body; the JSON answer is validated with `schema`. */
  async sendJson<S extends z.ZodType>(
    method: string,
    path: string,
    body: unknown,
    schema: S,
  ): Promise<z.infer<S>> {
    const response = await this.execute(path, { method, body });
    return (await this.parse(response, schema)) as z.infer<S>;
  }

  /** `PUT` a file as the raw body, for presigned uploads. */
  async putRaw(path: string, file: Blob): Promise<void> {
    await this.execute(path, { method: 'PUT', rawBody: file });
  }

  /** `POST` a JSON body to a call that answers with nothing we need. */
  async post(path: string, body?: unknown): Promise<void> {
    await this.execute(path, { method: 'POST', body });
  }

  private async send(path: string, options: RequestOptions): Promise<Response> {
    const method = (options.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (!SAFE_METHODS.has(method)) {
      headers[REQUEST_HEADER] = '1';
    }
    const init: RequestInit = { method, headers, credentials: 'same-origin' };
    if (options.rawBody !== undefined) {
      headers['Content-Type'] = 'text/csv';
      init.body = options.rawBody;
    } else if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    if (options.signal !== undefined) {
      init.signal = options.signal;
    }
    try {
      return await this.fetchImpl(path, init);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw error;
      }
      throw new ApiError(
        0,
        NETWORK_ERROR,
        'The server could not be reached. Check your connection.',
      );
    }
  }

  /** One refresh at a time: every request that hits a 401 meanwhile waits for the same answer. */
  private refreshSession(): Promise<boolean> {
    this.refreshing ??= this.send(REFRESH_PATH, { method: 'POST' })
      .then((response) => response.ok)
      .catch(() => false)
      .finally(() => {
        this.refreshing = undefined;
      });
    return this.refreshing;
  }

  private sendToLogin(): void {
    // Several requests can fail together; the browser should be sent once.
    if (!this.redirected) {
      this.redirected = true;
      this.redirectToLogin();
    }
  }

  private async toError(response: Response): Promise<ApiError> {
    try {
      const envelope = ErrorEnvelopeSchema.safeParse(await response.json());
      if (envelope.success) {
        const { code, message, details } = envelope.data.error;
        return new ApiError(response.status, code, message, details);
      }
    } catch {
      // Not JSON (for example a gateway error page): fall through to a generic message.
    }
    return new ApiError(
      response.status,
      'http_error',
      response.status >= 500
        ? 'The server had a problem. Please try again.'
        : `The request failed (${response.status}).`,
    );
  }

  private async parse(response: Response, schema: z.ZodType): Promise<unknown> {
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new ApiError(
        response.status,
        INVALID_RESPONSE,
        'The server sent an unreadable answer.',
      );
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new ApiError(
        response.status,
        INVALID_RESPONSE,
        'The server sent an answer this version of the app does not understand.',
        parsed.error.issues,
      );
    }
    return parsed.data;
  }
}
