import type { Role } from './session_tokens';

/** The raw lists as stored, before normalisation. */
export interface RawAccessLists {
  allowed: readonly string[];
  admins: readonly string[];
}

export interface AccessListSource {
  read(): Promise<RawAccessLists>;
}

export interface AccessLists {
  allowed: ReadonlySet<string>;
  admins: ReadonlySet<string>;
}

export interface AccessListLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface AccessListCacheOptions {
  /** How long a successful read is reused. The spec fixes this at one minute (§15.4). */
  ttlMs?: number;
  now?: () => number;
  logger?: AccessListLogger;
}

export const ACCESS_LIST_TTL_MS = 60_000;

/** Lower-cases, trims and drops anything that cannot be an email, such as the `UNSET` placeholder. */
export function normalizeEmails(values: readonly string[]): Set<string> {
  const emails = new Set<string>();
  for (const value of values) {
    const email = value.trim().toLowerCase();
    if (email.includes('@')) emails.add(email);
  }
  return emails;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * The email allowlists with the fail-closed behaviour of tech spec §15.13: a read is
 * cached for a minute; when SSM cannot be read the last good list keeps being used and an
 * error is logged for the alarm; with no good list at all, nobody is allowed; empty lists
 * allow nobody.
 */
export class AccessListCache {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly logger: AccessListLogger | undefined;
  private lastGood: { lists: AccessLists; readAt: number } | undefined;
  private inFlight: Promise<AccessLists | undefined> | undefined;

  public constructor(
    private readonly source: AccessListSource,
    options: AccessListCacheOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? ACCESS_LIST_TTL_MS;
    this.now = options.now ?? Date.now;
    this.logger = options.logger;
  }

  /** The current lists, or `undefined` when none could ever be read (deny everyone). */
  public async get(): Promise<AccessLists | undefined> {
    const good = this.lastGood;
    if (good !== undefined && this.now() - good.readAt < this.ttlMs) return good.lists;
    this.inFlight ??= this.refresh().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  /** The role of an email, or `undefined` when it is not allowed to sign in. */
  public async roleFor(email: string): Promise<Role | undefined> {
    const lists = await this.get();
    if (lists === undefined) return undefined;
    const normalized = normalizeEmail(email);
    if (lists.admins.has(normalized)) return 'admin';
    if (lists.allowed.has(normalized)) return 'planner';
    return undefined;
  }

  private async refresh(): Promise<AccessLists | undefined> {
    try {
      const raw = await this.source.read();
      const lists: AccessLists = {
        allowed: normalizeEmails(raw.allowed),
        admins: normalizeEmails(raw.admins),
      };
      if (lists.allowed.size === 0 && lists.admins.size === 0) {
        this.logger?.error('access lists are empty; nobody can sign in', { alarm: true });
      }
      this.lastGood = { lists, readAt: this.now() };
      return lists;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (this.lastGood !== undefined) {
        this.logger?.error('access list refresh failed; using the last good list', {
          alarm: true,
          reason,
        });
        // Retry after another interval rather than on every request.
        this.lastGood = { lists: this.lastGood.lists, readAt: this.now() };
        return this.lastGood.lists;
      }
      this.logger?.error('access lists unreadable; denying everyone', { alarm: true, reason });
      return undefined;
    }
  }
}

/** Reads `ALLOWED_EMAILS` and `ADMIN_EMAILS` (comma-separated) for local development. */
export class EnvAccessListSource implements AccessListSource {
  public constructor(private readonly env: Readonly<Record<string, string | undefined>>) {}

  public read(): Promise<RawAccessLists> {
    const split = (value: string | undefined): string[] => (value ?? '').split(',');
    return Promise.resolve({
      allowed: split(this.env['ALLOWED_EMAILS']),
      admins: split(this.env['ADMIN_EMAILS']),
    });
  }
}
