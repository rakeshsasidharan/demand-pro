import { App } from 'aws-cdk-lib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertDomainInZone,
  loadSettings,
  resolveGithubSubjectPrefix,
  namePrefix,
  parameterPath,
  parseSessionKeyVersions,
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

  it('reads the GitHub subject prefix from context or the environment', () => {
    expect(
      settingsFor({
        account: '123456789012',
        hostedZoneId: 'Z1',
        githubSubjectPrefix: 'repo:example-org@1/other@2',
      }).githubSubjectPrefix,
    ).toBe('repo:example-org@1/other@2');
    vi.stubEnv('DEMANDPRO_GITHUB_SUBJECT_PREFIX', 'repo:env-org/env-repo');
    expect(settingsFor({ account: '123456789012', hostedZoneId: 'Z1' }).githubSubjectPrefix).toBe(
      'repo:env-org/env-repo',
    );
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

describe('parseSessionKeyVersions', () => {
  it('is empty without context', () => {
    expect(parseSessionKeyVersions(undefined)).toEqual({});
    expect(parseSessionKeyVersions('')).toEqual({});
  });

  it('reads versions by environment from JSON or an object', () => {
    expect(parseSessionKeyVersions('{"prod":"2"}')).toEqual({ prod: '2' });
    expect(parseSessionKeyVersions({ dev: 3 })).toEqual({ dev: '3' });
  });

  it('reaches the settings from the sessionKeyVersions context', () => {
    const settings = settingsFor({
      account: '123456789012',
      hostedZoneId: 'Z123',
      sessionKeyVersions: '{"dev":"4"}',
    });
    expect(settings.sessionKeyVersions).toEqual({ dev: '4' });
  });

  it.each([
    ['{"prod":', /valid JSON/],
    ['["2"]', /keyed by environment/],
    ['{"staging":"2"}', /not an environment/],
    ['{"prod":"0"}', /version number/],
    ['{"prod":"2a"}', /version number/],
  ])('rejects %s', (raw, message) => {
    expect(() => parseSessionKeyVersions(raw)).toThrow(message);
  });
});

describe('naming helpers', () => {
  it('builds prefixes and paths', () => {
    expect(namePrefix('dev')).toBe('demandpro-dev-');
    expect(parameterPath('prod', 'access/admin-emails')).toBe(
      '/demandpro/prod/access/admin-emails',
    );
    expect(secretName('dev', 'google-oauth')).toBe('demandpro/dev/google-oauth');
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

describe('resolveGithubSubjectPrefix', () => {
  it("defaults to this repository's immutable subject", () => {
    expect(resolveGithubSubjectPrefix('rakeshsasidharan/demand-pro', undefined)).toBe(
      'repo:rakeshsasidharan@16108001/demand-pro@1474105195',
    );
  });

  it('falls back to the legacy form for another repository', () => {
    expect(resolveGithubSubjectPrefix('example-org/other-repo', undefined)).toBe(
      'repo:example-org/other-repo',
    );
  });

  it.each([
    'repo:owner/*',
    'repo:*',
    'owner/repo',
    'repo:owner@abc/repo@1',
    'repo:owner/repo:ref:refs/heads/main',
  ])('rejects %s', (prefix) => {
    expect(() => resolveGithubSubjectPrefix('rakeshsasidharan/demand-pro', prefix)).toThrow(
      /githubSubjectPrefix/,
    );
  });
});
