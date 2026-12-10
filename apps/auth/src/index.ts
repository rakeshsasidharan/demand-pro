export const PACKAGE_NAME = '@demandpro/auth';

// Light modules only: the API imports this entry to verify sessions, so it must not pull
// in the AWS SDK or the Lambda wiring.
export {
  REFRESH_COOKIE,
  REFRESH_TTL_SECONDS,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  derivePublicKeyPem,
  signSessionToken,
  verifySessionToken,
} from './session_tokens';
export type { Role, SessionClaims, SessionVerification } from './session_tokens';
export { parseCookieHeader } from './cookies';
export { CSRF_HEADER } from './handler_constants';
export { DEV_USER, loadAuthConfig } from './config';
export type { AuthConfig, AuthMode } from './config';
