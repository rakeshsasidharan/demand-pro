import { Duration } from 'aws-cdk-lib';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import type { Node } from 'constructs';

/** Tech spec §15.5, §15.8 and §15.14. */
export const ENVIRONMENT_NAMES = ['dev', 'staging', 'prod'] as const;
export type EnvironmentName = (typeof ENVIRONMENT_NAMES)[number];

export const APP_REGION = 'us-west-2';
/** CloudFront only accepts ACM certificates from this region. */
export const CERT_REGION = 'us-east-1';

export const DEFAULT_GITHUB_REPOSITORY = 'rakeshsasidharan/demand-pro';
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
  readonly throttle: { readonly rateLimit: number; readonly burstLimit: number };
  readonly aurora: {
    readonly maxAcu: number;
    readonly autoPause: Duration;
    readonly backupRetention: Duration;
  };
  readonly logRetention: RetentionDays;
  /** Prod: termination protection, Aurora deletion protection and retained data. */
  readonly protected: boolean;
}

const ENVIRONMENT_SIZES: Record<EnvironmentName, Omit<EnvironmentConfig, 'name' | 'hostname'>> = {
  prod: {
    api: { memoryMb: 4096, timeout: Duration.seconds(29), reservedConcurrency: 10 },
    migrate: { memoryMb: 1024, timeout: Duration.minutes(15) },
    throttle: { rateLimit: 50, burstLimit: 100 },
    aurora: { maxAcu: 8, autoPause: Duration.minutes(10), backupRetention: Duration.days(14) },
    logRetention: RetentionDays.ONE_MONTH,
    protected: true,
  },
  staging: {
    api: { memoryMb: 4096, timeout: Duration.seconds(29), reservedConcurrency: 5 },
    migrate: { memoryMb: 1024, timeout: Duration.minutes(15) },
    throttle: { rateLimit: 20, burstLimit: 40 },
    aurora: { maxAcu: 4, autoPause: Duration.minutes(10), backupRetention: Duration.days(7) },
    logRetention: RetentionDays.TWO_WEEKS,
    protected: false,
  },
  dev: {
    api: { memoryMb: 2048, timeout: Duration.seconds(29), reservedConcurrency: 3 },
    migrate: { memoryMb: 1024, timeout: Duration.minutes(15) },
    throttle: { rateLimit: 20, burstLimit: 40 },
    aurora: { maxAcu: 2, autoPause: Duration.minutes(10), backupRetention: Duration.days(1) },
    logRetention: RetentionDays.ONE_WEEK,
    protected: false,
  },
};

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
  /** Overrides the ARN of the account-wide GitHub OIDC provider (derived from the account by default). */
  readonly githubOidcProviderArn: string | undefined;
  readonly cdkQualifier: string;
  readonly alertEmail: string | undefined;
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
  return {
    account,
    hostedZoneId: requireString(node, 'hostedZoneId', 'DEMANDPRO_HOSTED_ZONE_ID'),
    hostedZoneName,
    appDomain,
    enableWaf: readBoolean(node, 'enableWaf'),
    lambdaBundleDir:
      readString(node, 'lambdaBundleDir', 'DEMANDPRO_LAMBDA_BUNDLE_DIR') ?? defaultBundleDir,
    githubRepository:
      readString(node, 'githubRepository', 'DEMANDPRO_GITHUB_REPOSITORY') ??
      DEFAULT_GITHUB_REPOSITORY,
    githubOidcProviderArn: readString(node, 'githubOidcProviderArn', 'DEMANDPRO_GITHUB_OIDC_ARN'),
    cdkQualifier:
      readString(node, 'cdkQualifier', 'DEMANDPRO_CDK_QUALIFIER') ?? DEFAULT_CDK_QUALIFIER,
    alertEmail: readString(node, 'alertEmail', 'DEMANDPRO_ALERT_EMAIL'),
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
