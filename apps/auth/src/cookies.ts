export interface CookieOptions {
  maxAgeSeconds: number;
  path?: string;
}

/**
 * A `Set-Cookie` value. Every DemandPro cookie is HttpOnly, Secure and SameSite=Lax; the
 * `__Host-` prefix additionally requires Path=/ and no Domain, which the browser enforces.
 */
export function serializeCookie(name: string, value: string, options: CookieOptions): string {
  return [
    `${name}=${value}`,
    `Path=${options.path ?? '/'}`,
    `Max-Age=${options.maxAgeSeconds}`,
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
  ].join('; ');
}

/** A `Set-Cookie` value that removes the cookie. */
export function clearCookie(name: string, path = '/'): string {
  return serializeCookie(name, '', { maxAgeSeconds: 0, path });
}

/** Parses a `Cookie` request header. */
export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (header === undefined) return cookies;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    if (name !== '' && !(name in cookies)) cookies[name] = part.slice(separator + 1).trim();
  }
  return cookies;
}
