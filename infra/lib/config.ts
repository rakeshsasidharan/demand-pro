import { Duration } from 'aws-cdk-lib';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import type { Node } from 'constructs';

/** Tech spec §15.5, §15.8 and §15.14. */
export const ENVIRONMENT_NAMES = ['dev', 'prod'] as const;
export type EnvironmentName = (typeof ENVIRONMENT_NAMES)[number];

export const APP_REGION = 'us-west-2';
/** CloudFront only accepts ACM certificates from this region. */
export const CERT_REGION = 'us-east-1';
/**
 * AWS Backup copies the daily prod Aurora backup here (tech spec §15.11). It reuses the
 * certificate region, which is already CDK-bootstrapped, so no other region is ever needed.
 */
export const DR_REGION = 'us-east-1';
/** Every region the app deploys stacks to. The GitHub deploy role covers exactly these. */
export const DEPLOY_REGIONS: readonly string[] = [...new Set([APP_REGION, CERT_REGION, DR_REGION])];
/**
 * Largest Lambda memory size this AWS account accepts (#84). Lambda's documented maximum is
 * 10,240 MB, but the account is held at 3008 MB, and CloudFormation rejects anything above it
 * only at deploy time. Raise it only after AWS Support lifts the account limit.
 */
export const LAMBDA_MAX_MEMORY_MB = 3008;
/** Account-wide budget alert (tech spec §15.6). */
export const ACCOUNT_BUDGET_USD = 50;

export const DEFAULT_GITHUB_REPOSITORY = 'rakeshsasidharan/demand-pro';
/**
 * OIDC subject prefix GitHub puts in this repository's tokens. The repository uses the
 * immutable subject format (`use_immutable_subject`), which carries the numeric owner and
 * repository IDs: `repo:<owner>@<owner id>/<repo>@<repo id>`. The IDs are public, not secrets.
 * Check with `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`.
 */
export const DEFAULT_GITHUB_SUBJECT_PREFIX = 'repo:rakeshsasidharan@16108001/demand-pro@1474105195';
export const DEFAULT_HOSTED_ZONE_NAME = 'rpillai.dev';
export const DEFAULT_CDK_QUALIFIER = 'hnb659fds';
export const DEFAULT_APP_DOMAIN = 'demandpro.rpillai.dev';

/** Per-environment sizing from tech spec §15.5. */
export interface EnvironmentConfig {
  readonly name: EnvironmentName;
  /** Public hostname, e.g. `dev.demandpro.rpillai.dev`. */
  readonly hostname: string;
  readonly api: {
    readonly memoryMb: number;
    readonly timeout: Duration;
    readonly reservedConcurrency: number;
  };
  readonly migrate: {
    readonly memoryMb: number;
    readonly timeout: Duration;
  };
  /** The import Lambda started by S3 uploads (§15.2). It may run for the full 15 minutes. */
  readonly import: {
    readonly memoryMb: number;
    readonly timeout: Duration;
  };
  /** Writes cube snapshots when an S3 marker asks for one (tech spec §15.2, §15.5). */
  readonly snapshot: {
    readonly memoryMb: number;
    readonly timeout: Duration;
    readonly reservedConcurrency: number;
  };
  /** Deletes blobs nothing references any more, once a day (design §7.2). Outside the VPC. */
  readonly gc: {
    readonly memoryMb: number;
    readonly timeout: Duration;
  };
  /** Daily DR bundle steps (design §7.4): list, copy and manifest. Outside the VPC. */
  readonly drBundle: {
    readonly memoryMb: number;
    readonly timeout: Duration;
  };
  /** Folds a scenario's log into a new base when a marker asks for it (design §5.4). Outside the VPC. */
  readonly compaction: {
    readonly memoryMb: number;
    readonly timeout: Duration;
    readonly reservedConcurrency: number;
  };
  /** Projects the table stream into the audit trail (design §5.6). Outside the VPC. */
  readonly projection: {
    readonly memoryMb: number;
    readonly timeout: Duration;
    readonly reservedConcurrency: number;
  };
  /** The auth Lambda (§15.5): small and short, outside the VPC. */
  readonly auth: {
    readonly memoryMb: number;
    readonly timeout: Duration;
    readonly reservedConcurrency: number;
  };
  readonly throttle: { readonly rateLimit: number; readonly burstLimit: number };
  readonly aurora: {
    readonly maxAcu: number;
    readonly autoPause: Duration;
    readonly backupRetention: Duration;
  };
  readonly logRetention: RetentionDays;
  /** Monthly cost budget filtered by the `demandpro:environment` cost allocation tag (§15.6). */
  readonly budgetUsd: number;
  /** Prod: termination protection, Aurora deletion protection and retained data. */
  readonly protected: boolean;
}

const ENVIRONMENT_SIZES: Record<EnvironmentName, Omit<EnvironmentConfig, 'name' | 'hostname'>> = {
  prod: {
    snapshot: { memoryMb: 3008, timeout: Duration.minutes(5), reservedConcurrency: 2 },
    api: { memoryMb: 3008, timeout: Duration.seconds(29), reservedConcurrency: 10 },
    migrate: { memoryMb: 1024, timeout: Duration.minutes(15) },
    gc: { memoryMb: 512, timeout: Duration.minutes(15) },
    drBundle: { memoryMb: 1024, timeout: Duration.minutes(15) },
    compaction: { memoryMb: 3008, timeout: Duration.minutes(5), reservedConcurrency: 2 },
    projection: { memoryMb: 512, timeout: Duration.minutes(1), reservedConcurrency: 2 },
    auth: { memoryMb: 256, timeout: Duration.seconds(10), reservedConcurrency: 5 },
    import: { memoryMb: 3008, timeout: Duration.minutes(15) },
    throttle: { rateLimit: 50, burstLimit: 100 },
    aurora: { maxAcu: 8, autoPause: Duration.minutes(10), backupRetention: Duration.days(14) },
    logRetention: RetentionDays.ONE_MONTH,
    budgetUsd: 30,
    protected: true,
  },
  dev: {
    snapshot: { memoryMb: 2048, timeout: Duration.minutes(5), reservedConcurrency: 2 },
    api: { memoryMb: 2048, timeout: Duration.seconds(29), reservedConcurrency: 3 },
    migrate: { memoryMb: 1024, timeout: Duration.minutes(15) },
    gc: { memoryMb: 512, timeout: Duration.minutes(15) },
    drBundle: { memoryMb: 1024, timeout: Duration.minutes(15) },
    compaction: { memoryMb: 2048, timeout: Duration.minutes(5), reservedConcurrency: 1 },
    projection: { memoryMb: 512, timeout: Duration.minutes(1), reservedConcurrency: 1 },
    auth: { memoryMb: 256, timeout: Duration.seconds(10), reservedConcurrency: 2 },
    import: { memoryMb: 3008, timeout: Duration.minutes(15) },
    throttle: { rateLimit: 20, burstLimit: 40 },
    aurora: { maxAcu: 2, autoPause: Duration.minutes(10), backupRetention: Duration.days(1) },
    logRetention: RetentionDays.ONE_WEEK,
    budgetUsd: 10,
    protected: false,
  },
};

/**
 * An Aurora cluster restored by hand (tech spec §15.11) that an environment's stacks should
 * use instead of the cluster `DataStack` normally creates.
 */
export interface RestoredCluster {
  readonly identifier: string;
  readonly endpoint: string;
  readonly resourceId: string;
  readonly port: number;
}

/** Settings shared by every environment, read from CDK context or the process environment. */
export interface InfraSettings {
  /** AWS account to deploy into. Never hard-coded: comes from context or the environment. */
  readonly account: string;
  readonly hostedZoneId: string;
  readonly hostedZoneName: string;
  /** Hostname of prod. Other environments are prefixed with their name. */
  readonly appDomain: string;
  readonly enableWaf: boolean;
  /** Directory holding the esbuild output of `pnpm --filter @demandpro/api build:lambda`. */
  readonly lambdaBundleDir: string;
  readonly githubRepository: string;
  /**
   * Start of the OIDC `sub` claim GitHub issues for the repository, e.g.
   * `repo:owner@123/repo@456` (immutable format) or `repo:owner/repo` (legacy format). The
   * deploy and diff roles trust `<prefix>:<context>` subjects only.
   */
  readonly githubSubjectPrefix: string;
  /** Overrides the ARN of the account-wide GitHub OIDC provider (derived from the account by default). */
  readonly githubOidcProviderArn: string | undefined;
  readonly cdkQualifier: string;
  readonly alertEmail: string | undefined;
  /**
   * Version number each function's `live` alias must keep pointing at during `cdk deploy`, by
   * short function name (e.g. `{"api":"7"}`). The deploy pipeline (#38) reads the current
   * alias targets before deploying and passes them here, so the stack update never moves
   * traffic: the pipeline shifts the aliases itself after the migration succeeded. A function
   * without an entry (a first deploy, or a newly added Lambda) gets the version CDK publishes.
   */
  readonly liveVersions: Readonly<Record<string, string>>;
  /**
   * Version of each environment's `session-public-key` SSM parameter, by environment name
   * (e.g. `{"prod":"2"}`). The deploy pipeline reads it before deploying (#99). The api Lambda's
   * reference is pinned to that version, so storing a new key changes the template and the next
   * deploy updates the function. Without an entry the reference is unversioned, which
   * CloudFormation resolves only when the function changes for another reason.
   */
  readonly sessionKeyVersions: Partial<Record<EnvironmentName, string>>;
  /** Disaster recovery: clusters restored by hand, by environment. Empty in normal operation. */
  readonly restoredClusters: Partial<Record<EnvironmentName, RestoredCluster>>;
  /**
   * Disaster recovery: the log table to use instead of `demandpro-<env>-log`, by environment,
   * after a point-in-time restore into a new table (design/storage-consistency-protocol.md
   * §7.3). Empty in normal operation.
   */
  readonly restoredTables: Partial<Record<EnvironmentName, string>>;
}

export function environmentConfig(
  name: EnvironmentName,
  appDomain: string = DEFAULT_APP_DOMAIN,
): EnvironmentConfig {
  return {
    name,
    hostname: name === 'prod' ? appDomain : `${name}.${appDomain}`,
    ...ENVIRONMENT_SIZES[name],
  };
}

function readString(node: Node, key: string, envVar: string): string | undefined {
  const fromContext: unknown = node.tryGetContext(key);
  if (typeof fromContext === 'string' && fromContext !== '') {
    return fromContext;
  }
  const fromEnv = process.env[envVar];
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : undefined;
}

function requireString(node: Node, key: string, envVar: string): string {
  const value = readString(node, key, envVar);
  if (value === undefined) {
    throw new Error(
      `Missing "${key}": pass it with "-c ${key}=<value>" or set the ${envVar} environment variable.`,
    );
  }
  return value;
}

function readBoolean(node: Node, key: string): boolean {
  const value: unknown = node.tryGetContext(key);
  return value === true || value === 'true';
}

/** Parses the `liveVersions` context value, given as an object or as a JSON string. */
export function parseLiveVersions(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === '') {
    return {};
  }
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error('"liveVersions" must be valid JSON, e.g. {"api":"7","migrate":"3"}.');
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('"liveVersions" must be an object keyed by function name.');
  }
  const result: Record<string, string> = {};
  for (const [name, version] of Object.entries(value)) {
    const text = typeof version === 'number' ? String(version) : version;
    if (typeof text !== 'string' || !/^[1-9]\d{0,9}$/.test(text)) {
      throw new Error(`liveVersions.${name} must be a published Lambda version number.`);
    }
    result[name] = text;
  }
  return result;
}

const CLUSTER_IDENTIFIER = /^[a-z][a-z0-9-]{0,62}$/;

/** Parses the `sessionKeyVersions` context value, given as an object or as a JSON string. */
export function parseSessionKeyVersions(raw: unknown): Partial<Record<EnvironmentName, string>> {
  if (raw === undefined || raw === '') {
    return {};
  }
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error('"sessionKeyVersions" must be valid JSON, e.g. {"prod":"2"}.');
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('"sessionKeyVersions" must be an object keyed by environment name.');
  }
  const result: Partial<Record<EnvironmentName, string>> = {};
  for (const [name, version] of Object.entries(value)) {
    if (!(ENVIRONMENT_NAMES as readonly string[]).includes(name)) {
      throw new Error(
        `sessionKeyVersions.${name} is not an environment (${ENVIRONMENT_NAMES.join(', ')}).`,
      );
    }
    const text = typeof version === 'number' ? String(version) : version;
    if (typeof text !== 'string' || !/^[1-9]\d{0,9}$/.test(text)) {
      throw new Error(`sessionKeyVersions.${name} must be an SSM parameter version number.`);
    }
    result[name as EnvironmentName] = text;
  }
  return result;
}

/** Parses the `restoredClusters` context value, given as an object or as a JSON string. */
export function parseRestoredClusters(
  raw: unknown,
): Partial<Record<EnvironmentName, RestoredCluster>> {
  if (raw === undefined || raw === '') {
    return {};
  }
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error('"restoredClusters" must be valid JSON, e.g. {"prod":{"identifier":"..."}}.');
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('"restoredClusters" must be an object keyed by environment name.');
  }
  const result: Partial<Record<EnvironmentName, RestoredCluster>> = {};
  for (const [env, entry] of Object.entries(value)) {
    if (!(ENVIRONMENT_NAMES as readonly string[]).includes(env)) {
      throw new Error(`"restoredClusters" has unknown environment "${env}".`);
    }
    const cluster = entry as Record<string, unknown>;
    const identifier = cluster['identifier'];
    const endpoint = cluster['endpoint'];
    const resourceId = cluster['resourceId'];
    const port = cluster['port'] ?? 5432;
    if (typeof identifier !== 'string' || !CLUSTER_IDENTIFIER.test(identifier)) {
      throw new Error(`restoredClusters.${env}.identifier must be a valid cluster identifier.`);
    }
    // A restored cluster is only ever used by its own environment, so it must carry that
    // environment's prefix: this stops one environment from pointing at another one's data.
    if (!identifier.startsWith(namePrefix(env as EnvironmentName))) {
      throw new Error(
        `restoredClusters.${env}.identifier must start with "${namePrefix(env as EnvironmentName)}".`,
      );
    }
    if (typeof endpoint !== 'string' || !endpoint.includes('.rds.amazonaws.com')) {
      throw new Error(`restoredClusters.${env}.endpoint must be the cluster's RDS endpoint.`);
    }
    if (typeof resourceId !== 'string' || !/^cluster-[A-Z0-9]+$/.test(resourceId)) {
      throw new Error(`restoredClusters.${env}.resourceId must look like cluster-ABC123.`);
    }
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`restoredClusters.${env}.port must be a valid port.`);
    }
    result[env as EnvironmentName] = { identifier, endpoint, resourceId, port };
  }
  return result;
}

const TABLE_NAME = /^[A-Za-z0-9._-]{3,255}$/;

/**
 * Parses the `restoredTables` context value, given as an object or as a JSON string:
 * `{"prod":"demandpro-prod-log-restored"}`. Like a restored cluster, a table must carry its own
 * environment's prefix, so one environment can never be pointed at another one's data.
 */
export function parseRestoredTables(raw: unknown): Partial<Record<EnvironmentName, string>> {
  if (raw === undefined || raw === '') {
    return {};
  }
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error('"restoredTables" must be valid JSON, e.g. {"prod":"demandpro-prod-log-2"}.');
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('"restoredTables" must be an object keyed by environment name.');
  }
  const result: Partial<Record<EnvironmentName, string>> = {};
  for (const [env, name] of Object.entries(value)) {
    if (!(ENVIRONMENT_NAMES as readonly string[]).includes(env)) {
      throw new Error(`"restoredTables" has unknown environment "${env}".`);
    }
    const prefix = namePrefix(env as EnvironmentName);
    if (typeof name !== 'string' || !TABLE_NAME.test(name)) {
      throw new Error(`restoredTables.${env} must be a valid DynamoDB table name.`);
    }
    if (!name.startsWith(prefix)) {
      throw new Error(`restoredTables.${env} must start with "${prefix}".`);
    }
    result[env as EnvironmentName] = name;
  }
  return result;
}

/** Name of the log table of an environment, unless a restored table replaces it. */
export function logTableName(
  env: EnvironmentName,
  restored: Partial<Record<EnvironmentName, string>>,
): string {
  return restored[env] ?? `${namePrefix(env)}log`;
}

/**
 * Every record this app creates is a hostname under `appDomain`, and `appDomain` must sit
 * inside the existing zone. A typo therefore fails at synth time instead of creating records
 * (or an IAM condition) for a name the zone cannot serve (tech spec §15.14).
 */
export function assertDomainInZone(appDomain: string, hostedZoneName: string): void {
  const hostname = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
  if (!hostname.test(appDomain) || !hostname.test(hostedZoneName)) {
    throw new Error(
      `"appDomain" (${appDomain}) and "hostedZoneName" (${hostedZoneName}) must be lowercase DNS names without a trailing dot.`,
    );
  }
  if (appDomain === hostedZoneName) {
    throw new Error(
      `"appDomain" must be a subdomain of "${hostedZoneName}", not the zone apex: the app never owns the zone's own records.`,
    );
  }
  if (!appDomain.endsWith(`.${hostedZoneName}`)) {
    throw new Error(
      `"appDomain" (${appDomain}) must be inside the hosted zone "${hostedZoneName}".`,
    );
  }
}

/**
 * Picks the OIDC subject prefix: an explicit setting wins; otherwise this repository's
 * immutable prefix, or the legacy `repo:<owner>/<repo>` form for any other repository.
 * A prefix is a literal string, so wildcards are refused: a role must never trust a pattern.
 */
export function resolveGithubSubjectPrefix(
  githubRepository: string,
  explicitPrefix: string | undefined,
): string {
  const prefix =
    explicitPrefix ??
    (githubRepository === DEFAULT_GITHUB_REPOSITORY
      ? DEFAULT_GITHUB_SUBJECT_PREFIX
      : `repo:${githubRepository}`);
  if (!/^repo:[A-Za-z0-9._-]+(@\d+)?\/[A-Za-z0-9._-]+(@\d+)?$/.test(prefix)) {
    throw new Error(
      `"githubSubjectPrefix" (${prefix}) must look like repo:owner/repo or repo:owner@123/repo@456, with no wildcards.`,
    );
  }
  return prefix;
}

/** Reads and validates the settings that are not environment-specific. */
export function loadSettings(node: Node, defaultBundleDir: string): InfraSettings {
  const account = requireString(node, 'account', 'DEMANDPRO_ACCOUNT_ID');
  if (!/^\d{12}$/.test(account)) {
    throw new Error(`"account" must be a 12-digit AWS account ID.`);
  }
  const hostedZoneName =
    readString(node, 'hostedZoneName', 'DEMANDPRO_HOSTED_ZONE_NAME') ?? DEFAULT_HOSTED_ZONE_NAME;
  const appDomain = readString(node, 'appDomain', 'DEMANDPRO_APP_DOMAIN') ?? DEFAULT_APP_DOMAIN;
  assertDomainInZone(appDomain, hostedZoneName);
  const githubRepository =
    readString(node, 'githubRepository', 'DEMANDPRO_GITHUB_REPOSITORY') ??
    DEFAULT_GITHUB_REPOSITORY;
  return {
    account,
    hostedZoneId: requireString(node, 'hostedZoneId', 'DEMANDPRO_HOSTED_ZONE_ID'),
    hostedZoneName,
    appDomain,
    enableWaf: readBoolean(node, 'enableWaf'),
    lambdaBundleDir:
      readString(node, 'lambdaBundleDir', 'DEMANDPRO_LAMBDA_BUNDLE_DIR') ?? defaultBundleDir,
    githubRepository,
    githubSubjectPrefix: resolveGithubSubjectPrefix(
      githubRepository,
      readString(node, 'githubSubjectPrefix', 'DEMANDPRO_GITHUB_SUBJECT_PREFIX'),
    ),
    githubOidcProviderArn: readString(node, 'githubOidcProviderArn', 'DEMANDPRO_GITHUB_OIDC_ARN'),
    cdkQualifier:
      readString(node, 'cdkQualifier', 'DEMANDPRO_CDK_QUALIFIER') ?? DEFAULT_CDK_QUALIFIER,
    alertEmail: readString(node, 'alertEmail', 'DEMANDPRO_ALERT_EMAIL'),
    liveVersions: parseLiveVersions(node.tryGetContext('liveVersions')),
    sessionKeyVersions: parseSessionKeyVersions(node.tryGetContext('sessionKeyVersions')),
    restoredClusters: parseRestoredClusters(node.tryGetContext('restoredClusters')),
    restoredTables: parseRestoredTables(node.tryGetContext('restoredTables')),
  };
}

/** `demandpro-<env>-` prefix for physical resource names. */
export function namePrefix(env: EnvironmentName): string {
  return `demandpro-${env}-`;
}

/** `/demandpro/<env>/` prefix for SSM parameter paths. */
export function parameterPath(env: EnvironmentName, name: string): string {
  return `/demandpro/${env}/${name}`;
}

/** `demandpro/<env>/` prefix for Secrets Manager names. */
export function secretName(env: EnvironmentName, name: string): string {
  return `demandpro/${env}/${name}`;
}

export function stackName(env: EnvironmentName, stack: string): string {
  return `DemandPro-${env}-${stack}`;
}

export const ENVIRONMENT_TAG = 'demandpro:environment';
