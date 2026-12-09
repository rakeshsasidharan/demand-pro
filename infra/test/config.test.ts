import { App } from 'aws-cdk-lib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertDomainInZone,
  assertSubjectPrefix,
  loadSettings,
  namePrefix,
  parameterPath,
  secretName,
  stackName,
} from '../lib/config';

const BUNDLE_DIR = '/tmp/example-bundles';

function settingsFor(context: Record<string, unknown>) {
  return loadSettings(new App({ context }).node, BUNDLE_DIR);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('loadSettings', () => {
  it('reads the account and hosted zone from context and applies defaults', () => {
    const settings = settingsFor({ account: '123456789012', hostedZoneId: 'Z123' });
    expect(settings).toMatchObject({
      account: '123456789012',
      hostedZoneId: 'Z123',
      hostedZoneName: 'rpillai.dev',
      appDomain: 'demandpro.rpillai.dev',
      enableWaf: false,
      lambdaBundleDir: BUNDLE_DIR,
      githubRepository: 'rakeshsasidharan/demand-pro',
      githubSubjectPrefix: 'repo:rakeshsasidharan@16108001/demand-pro@1474105195',
      cdkQualifier: 'hnb659fds',
    });
  });

  it('falls back to environment variables, so nothing is hard-coded', () => {
    vi.stubEnv('DEMANDPRO_ACCOUNT_ID', '210987654321');
    vi.stubEnv('DEMANDPRO_HOSTED_ZONE_ID', 'ZENV');
    const settings = settingsFor({});
    expect(settings.account).toBe('210987654321');
    expect(settings.hostedZoneId).toBe('ZENV');
  });

  it('prefers context over the environment', () => {
    vi.stubEnv('DEMANDPRO_ACCOUNT_ID', '210987654321');
    expect(settingsFor({ account: '123456789012', hostedZoneId: 'Z1' }).account).toBe(
      '123456789012',
    );
  });

  it('refuses to run without an account or hosted zone', () => {
    vi.stubEnv('DEMANDPRO_ACCOUNT_ID', '');
    vi.stubEnv('DEMANDPRO_HOSTED_ZONE_ID', '');
    expect(() => settingsFor({ hostedZoneId: 'Z1' })).toThrow(/Missing "account"/);
    expect(() => settingsFor({ account: '123456789012' })).toThrow(/Missing "hostedZoneId"/);
  });

  it('rejects an account that is not 12 digits', () => {
    expect(() => settingsFor({ account: 'not-an-account', hostedZoneId: 'Z1' })).toThrow(
      /12-digit/,
    );
  });

  it('turns WAF on with enableWaf=true as boolean or string', () => {
    expect(
      settingsFor({ account: '123456789012', hostedZoneId: 'Z1', enableWaf: true }).enableWaf,
    ).toBe(true);
    expect(
      settingsFor({ account: '123456789012', hostedZoneId: 'Z1', enableWaf: 'true' }).enableWaf,
    ).toBe(true);
    expect(
      settingsFor({ account: '123456789012', hostedZoneId: 'Z1', enableWaf: 'false' }).enableWaf,
    ).toBe(false);
  });
});

describe('githubSubjectPrefix', () => {
  const base = { account: '123456789012', hostedZoneId: 'Z1' };

  it('defaults to the immutable subject of this repository', () => {
    expect(settingsFor(base).githubSubjectPrefix).toBe(
      'repo:rakeshsasidharan@16108001/demand-pro@1474105195',
    );
  });

  it('falls back to the name-based subject for another repository', () => {
    expect(
      settingsFor({ ...base, githubRepository: 'example-org/other-repo' }).githubSubjectPrefix,
    ).toBe('repo:example-org/other-repo');
  });

  it('prefers an explicit prefix from context, then the environment', () => {
    vi.stubEnv('DEMANDPRO_GITHUB_SUBJECT_PREFIX', 'repo:env@1/app@2');
    expect(settingsFor(base).githubSubjectPrefix).toBe('repo:env@1/app@2');
    expect(
      settingsFor({ ...base, githubSubjectPrefix: 'repo:ctx@3/app@4' }).githubSubjectPrefix,
    ).toBe('repo:ctx@3/app@4');
  });

  it.each([
    'rakeshsasidharan/demand-pro',
    'repo:*',
    'repo:owner/*',
    'repo:a/b:ref:refs/heads/main',
    'repo:a b/c',
    'repo:',
  ])('rejects the invalid prefix %s', (prefix) => {
    expect(() => assertSubjectPrefix(prefix)).toThrow(/githubSubjectPrefix/);
    expect(() => settingsFor({ ...base, githubSubjectPrefix: prefix })).toThrow(
      /githubSubjectPrefix/,
    );
  });

  it('accepts immutable and name-based prefixes', () => {
    expect(() => assertSubjectPrefix('repo:owner@1/repo@2')).not.toThrow();
    expect(() => assertSubjectPrefix('repo:owner/repo')).not.toThrow();
  });
});

describe('naming helpers', () => {
  it('builds prefixes and paths', () => {
    expect(namePrefix('dev')).toBe('demandpro-dev-');
    expect(parameterPath('prod', 'access/admin-emails')).toBe(
      '/demandpro/prod/access/admin-emails',
    );
    expect(secretName('staging', 'google-oauth')).toBe('demandpro/staging/google-oauth');
    expect(stackName('prod', 'Data')).toBe('DemandPro-prod-Data');
  });
});

describe('assertDomainInZone', () => {
  it('accepts the default app domain inside rpillai.dev', () => {
    expect(() => assertDomainInZone('demandpro.rpillai.dev', 'rpillai.dev')).not.toThrow();
  });

  it('rejects the zone apex, so the zone own records are never touched', () => {
    expect(() => assertDomainInZone('rpillai.dev', 'rpillai.dev')).toThrow(/not the zone apex/);
  });

  it('rejects a domain outside the zone, including look-alike suffixes', () => {
    expect(() => assertDomainInZone('demandpro.example.com', 'rpillai.dev')).toThrow(
      /inside the hosted zone/,
    );
    expect(() => assertDomainInZone('demandproxrpillai.dev', 'rpillai.dev')).toThrow(
      /inside the hosted zone/,
    );
  });

  it('rejects names with uppercase letters, a trailing dot or invalid characters', () => {
    expect(() => assertDomainInZone('DemandPro.rpillai.dev', 'rpillai.dev')).toThrow(
      /lowercase DNS names/,
    );
    expect(() => assertDomainInZone('demandpro.rpillai.dev.', 'rpillai.dev')).toThrow(
      /lowercase DNS names/,
    );
    expect(() => assertDomainInZone('demand_pro.rpillai.dev', 'rpillai.dev')).toThrow(
      /lowercase DNS names/,
    );
  });

  it('fails synthesis when the configured app domain is outside the zone', () => {
    expect(() =>
      settingsFor({
        account: '123456789012',
        hostedZoneId: 'Z1',
        appDomain: 'demandpro.other.dev',
      }),
    ).toThrow(/inside the hosted zone/);
  });
});
