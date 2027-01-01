import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { LIVE_ALIAS_NAME } from '../lib/constructs/demandpro_function';
import { synthesise } from './test_app';
import { Template } from 'aws-cdk-lib/assertions';

const SCRIPTS = fileURLToPath(new URL('../scripts/', import.meta.url));
const FAKE_AWS = fileURLToPath(new URL('./fake_aws.mjs', import.meta.url));
const ACCOUNT = '123456789012';
const BUCKET = `demandpro-dev-web-${ACCOUNT}`;
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

interface FunctionState {
  code: string;
  /** Version n is at index n - 1; a deleted version keeps its slot, as numbers are never reused. */
  versions: Array<{ code: string; description: string; deleted?: boolean }>;
  alias?: string;
  /** Aliases other than live, by name. */
  otherAliases?: Record<string, string>;
}
interface FakeState {
  functions: Record<string, FunctionState>;
  outputs: Record<string, string>;
  parameters?: Record<string, { version: number }>;
  leftovers?: {
    vaults: Record<string, string[]>;
    secrets: string[];
    logGroups: string[];
    clusters: string[];
    snapshots: string[];
    stacks: string[];
  };
  invoke: { count: number };
}

let stateDir: string;
let binDir: string;

function writeState(state: FakeState): void {
  writeFileSync(join(stateDir, 'state.json'), JSON.stringify(state));
}
function readState(): FakeState {
  return JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8')) as FakeState;
}
function calls(): string[] {
  return readFileSync(join(stateDir, 'calls.log'), 'utf8').split('\n').filter(Boolean);
}
function objectText(key: string): string {
  return readFileSync(join(stateDir, 's3', BUCKET, key), 'utf8');
}
function objectHeaders(key: string): { cacheControl?: string; contentType?: string } {
  const meta = JSON.parse(readFileSync(join(stateDir, 's3_meta.json'), 'utf8')) as Record<
    string,
    { cacheControl?: string; contentType?: string }
  >;
  return meta[`${BUCKET}/${key}`] ?? {};
}

/** A deployed dev environment: every function has version 1 live. */
function freshState(): FakeState {
  const fn = (): FunctionState => ({
    code: 'v1',
    versions: [{ code: 'v1', description: 'initial' }],
    alias: '1',
  });
  return {
    functions: {
      'demandpro-dev-api': fn(),
      'demandpro-dev-auth': fn(),
      'demandpro-dev-import': fn(),
      'demandpro-dev-snapshot': fn(),
      'demandpro-dev-compaction': fn(),
      'demandpro-dev-projection': fn(),
      'demandpro-dev-gc': fn(),
      'demandpro-dev-dr-bundle': fn(),
    },
    outputs: {
      'DemandPro-dev-App/DistributionId': 'EDISTRIBUTION',
      'DemandPro-dev-App/Hostname': 'dev.demandpro.example.test',
    },
    invoke: { count: 0 },
  };
}

function run(
  script: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): { status: number | null; output: string; stdout: string } {
  const result = spawnSync('bash', [join(SCRIPTS, script), ...args], {
    env: {
      PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
      AWS: join(binDir, 'aws'),
      CURL: join(binDir, 'curl'),
      FAKE_AWS_STATE: stateDir,
      AWS_ACCOUNT_ID: ACCOUNT,
      AWS_REGION: 'us-west-2',
      MIGRATE_RETRY_SECONDS: '0',
      ...extraEnv,
    },
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr, stdout: result.stdout };
}

/** Deploys a new build the way CDK would: new code in $LATEST of both functions. */
function deployCode(code: string): void {
  const state = readState();
  for (const fn of Object.values(state.functions)) {
    fn.code = code;
  }
  writeState(state);
}

function makeBuild(label: string): string {
  const dist = mkdtempSync(join(tmpdir(), 'demandpro-dist-'));
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), `<html>${label}</html>`);
  writeFileSync(join(dist, 'favicon.svg'), '<svg/>');
  writeFileSync(join(dist, 'assets', `app-${label}.js`), `console.log("${label}")`);
  return dist;
}

function releaseBuild(sha: string, code: string, label: string): void {
  deployCode(code);
  const released = run('release_lambdas.sh', ['dev', sha]);
  expect(released.status, released.output).toBe(0);
  const manifest = join(stateDir, `manifest-${sha}.json`);
  writeFileSync(manifest, released.stdout.trim());
  const uploaded = run('upload_web.sh', ['dev', sha, makeBuild(label), manifest]);
  expect(uploaded.status, uploaded.output).toBe(0);
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'demandpro-aws-state-'));
  binDir = mkdtempSync(join(tmpdir(), 'demandpro-aws-bin-'));
  writeFileSync(join(binDir, 'aws'), `#!/usr/bin/env bash\nexec node "${FAKE_AWS}" "$@"\n`);
  chmodSync(join(binDir, 'aws'), 0o755);
  writeFileSync(
    join(binDir, 'curl'),
    '#!/usr/bin/env bash\nprintf \'{"status":"ok"}\\n200\'\nexit 0\n',
  );
  chmodSync(join(binDir, 'curl'), 0o755);
  writeFileSync(join(stateDir, 'calls.log'), '');
  writeState(freshState());
});

describe('input validation', () => {
  it.each([
    ['live_versions.sh', []],
    ['release_lambdas.sh', ['dev', 'not-a-sha']],
    ['upload_web.sh', ['prod', 'short', '/nowhere', '/nowhere']],
    ['rollback.sh', ['production']],
    ['invalidate_cache.sh', ['']],
  ])('%s rejects %j', (script, args) => {
    const result = run(script, args);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/error:/);
    expect(calls()).toEqual([]);
  });

  it('refuses a SHA that could escape its prefix', () => {
    const result = run('release_lambdas.sh', ['dev', '../../etc']);
    expect(result.status).not.toBe(0);
    expect(calls()).toEqual([]);
  });
});

describe('live_versions.sh', () => {
  it('reports the version each live alias points at', () => {
    const state = readState();
    state.functions['demandpro-dev-api']!.alias = '7';
    writeState(state);
    const result = run('live_versions.sh', ['dev']);
    expect(result.status, result.output).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      api: '7',
      auth: '1',
      import: '1',
      compaction: '1',
      projection: '1',
      gc: '1',
      'dr-bundle': '1',
      snapshot: '1',
    });
  });

  it('leaves out functions that have no alias yet, as on a first deploy', () => {
    writeState({ ...freshState(), functions: {} });
    const result = run('live_versions.sh', ['dev']);
    expect(result.status, result.output).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
  });

  it('stops on any error other than a missing alias', () => {
    const result = run('live_versions.sh', ['dev'], {
      FAKE_GET_ALIAS_ERROR: 'An error occurred (AccessDeniedException) when calling GetAlias',
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('AccessDeniedException');
  });
});

describe('release_lambdas.sh', () => {
  it('publishes the new code and shifts every live alias', () => {
    deployCode('v2');
    const result = run('release_lambdas.sh', ['dev', SHA_A]);
    expect(result.status, result.output).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      sha: SHA_A,
      versions: {
        api: '2',
        auth: '2',
        import: '2',
        compaction: '2',
        projection: '2',
        gc: '2',
        'dr-bundle': '2',
        snapshot: '2',
      },
    });
    const state = readState();
    expect(state.functions['demandpro-dev-api']?.alias).toBe('2');
    expect(state.functions['demandpro-dev-api']?.versions[1]?.description).toBe(SHA_A);
  });

  it('is idempotent: unchanged code keeps its version and publishes nothing new', () => {
    const result = run('release_lambdas.sh', ['dev', SHA_A]);
    expect(result.status, result.output).toBe(0);
    expect(readState().functions['demandpro-dev-api']?.versions).toHaveLength(1);
    expect(calls().some((call) => call.includes('update-alias'))).toBe(false);
  });

  it('creates the alias when the function has none yet', () => {
    const state = readState();
    delete state.functions['demandpro-dev-api']!.alias;
    writeState(state);
    const result = run('release_lambdas.sh', ['dev', SHA_A]);
    expect(result.status, result.output).toBe(0);
    expect(calls().some((call) => call.startsWith('lambda create-alias'))).toBe(true);
    expect(readState().functions['demandpro-dev-api']?.alias).toBe('1');
  });

  it('only touches the live alias', () => {
    deployCode('v2');
    run('release_lambdas.sh', ['dev', SHA_A]);
    for (const call of calls().filter((entry) => entry.includes('-alias'))) {
      expect(call).toContain(`--name ${LIVE_ALIAS_NAME}`);
    }
  });
});

describe('upload_web.sh', () => {
  it('stores the build under its SHA, makes it live and records the release', () => {
    releaseBuild(SHA_A, 'v2', 'one');
    expect(objectText('index.html')).toBe('<html>one</html>');
    expect(objectText(`releases/${SHA_A}/index.html`)).toBe('<html>one</html>');
    expect(objectText('assets/app-one.js')).toContain('one');
    expect(JSON.parse(objectText('releases/current.json'))).toEqual({
      sha: SHA_A,
      previousSha: null,
    });
    expect(JSON.parse(objectText(`releases/${SHA_A}/manifest.json`))).toEqual({
      sha: SHA_A,
      versions: {
        api: '2',
        auth: '2',
        import: '2',
        compaction: '2',
        projection: '2',
        gc: '2',
        'dr-bundle': '2',
        snapshot: '2',
      },
    });
  });

  it('caches hashed assets as immutable and index.html as no-cache', () => {
    releaseBuild(SHA_A, 'v2', 'one');
    expect(objectHeaders('assets/app-one.js').cacheControl).toBe(
      'public,max-age=31536000,immutable',
    );
    expect(objectHeaders('index.html').cacheControl).toBe('no-cache');
    expect(objectHeaders('index.html').contentType).toBe('text/html; charset=utf-8');
    expect(objectHeaders('favicon.svg').cacheControl).toBe('public,max-age=3600');
    expect(objectHeaders(`releases/${SHA_A}/index.html`).cacheControl).toBe('no-cache');
  });

  it('keeps the previous release and its assets when a new one goes live', () => {
    releaseBuild(SHA_A, 'v2', 'one');
    releaseBuild(SHA_B, 'v3', 'two');
    expect(objectText('index.html')).toBe('<html>two</html>');
    expect(existsSync(join(stateDir, 's3', BUCKET, 'assets', 'app-one.js'))).toBe(true);
    expect(JSON.parse(objectText('releases/current.json'))).toEqual({
      sha: SHA_B,
      previousSha: SHA_A,
    });
  });

  it('does not make a release its own rollback target when the same SHA is deployed again', () => {
    releaseBuild(SHA_A, 'v2', 'one');
    releaseBuild(SHA_B, 'v3', 'two');
    releaseBuild(SHA_B, 'v3', 'two');
    expect(JSON.parse(objectText('releases/current.json'))).toEqual({
      sha: SHA_B,
      previousSha: SHA_A,
    });
  });

  it('rejects a directory that is not a web build', () => {
    const manifest = join(stateDir, 'm.json');
    writeFileSync(manifest, JSON.stringify({ sha: SHA_A, versions: {} }));
    const empty = mkdtempSync(join(tmpdir(), 'demandpro-empty-'));
    const result = run('upload_web.sh', ['dev', SHA_A, empty, manifest]);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('index.html is missing');
  });

  it('rejects a manifest from another release', () => {
    const manifest = join(stateDir, 'm.json');
    writeFileSync(manifest, JSON.stringify({ sha: SHA_B, versions: {} }));
    const result = run('upload_web.sh', ['dev', SHA_A, makeBuild('x'), manifest]);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('does not belong');
  });
});

describe('invalidate_cache.sh', () => {
  it('invalidates only /index.html in the environment distribution', () => {
    const result = run('invalidate_cache.sh', ['dev']);
    expect(result.status, result.output).toBe(0);
    const call = calls().find((entry) => entry.startsWith('cloudfront create-invalidation'));
    expect(call).toContain('--distribution-id EDISTRIBUTION');
    expect(call).toContain('--paths /index.html');
  });
});

describe('rollback.sh', () => {
  beforeEach(() => {
    releaseBuild(SHA_A, 'v2', 'one');
    releaseBuild(SHA_B, 'v3', 'two');
  });

  it('restores the previous release: aliases, web build and the current record', () => {
    const result = run('rollback.sh', ['dev']);
    expect(result.status, result.output).toBe(0);
    const state = readState();
    expect(state.functions['demandpro-dev-api']?.alias).toBe('2');
    expect(state.functions['demandpro-dev-auth']?.alias).toBe('2');
    expect(objectText('index.html')).toBe('<html>one</html>');
    expect(objectHeaders('index.html').cacheControl).toBe('no-cache');
    expect(JSON.parse(objectText('releases/current.json'))).toEqual({
      sha: SHA_A,
      previousSha: SHA_B,
    });
    expect(calls().some((call) => call.includes('--paths /index.html'))).toBe(true);
  });

  it('can roll forward again by naming the later release', () => {
    run('rollback.sh', ['dev']);
    const result = run('rollback.sh', ['dev', SHA_B]);
    expect(result.status, result.output).toBe(0);
    expect(readState().functions['demandpro-dev-api']?.alias).toBe('3');
    expect(objectText('index.html')).toBe('<html>two</html>');
  });

  it('never invokes a Lambda: there is no database to roll back', () => {
    run('rollback.sh', ['dev']);
    expect(calls().some((call) => call.startsWith('lambda invoke'))).toBe(false);
  });

  it('refuses a release whose versions were pruned, before moving any alias (#189)', () => {
    const state = readState();
    state.functions['demandpro-dev-gc']!.versions[1]!.deleted = true;
    writeState(state);
    writeFileSync(join(stateDir, 'calls.log'), '');
    const result = run('rollback.sh', ['dev']);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('is too old: version 2 of demandpro-dev-gc was deleted');
    const after = readState();
    for (const fn of Object.values(after.functions)) {
      expect(fn.alias).toBe('3');
    }
    expect(calls().some((call) => call.includes('update-alias'))).toBe(false);
    expect(objectText('index.html')).toBe('<html>two</html>');
  });

  it('refuses the release that is already current', () => {
    const result = run('rollback.sh', ['dev', SHA_B]);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('already the current release');
  });

  it('refuses a release that was never stored', () => {
    const result = run('rollback.sh', ['dev', 'c'.repeat(40)]);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('was never stored');
    expect(readState().functions['demandpro-dev-api']?.alias).toBe('3');
  });

  it('explains when nothing has been released in the environment', () => {
    rmReleases();
    const result = run('rollback.sh', ['dev']);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('nothing to roll back to');
  });

  it('needs a target when only one release exists', () => {
    rmReleases();
    writeFileSync(
      join(stateDir, 's3', BUCKET, 'releases', 'current.json'),
      JSON.stringify({ sha: SHA_A, previousSha: null }),
    );
    const result = run('rollback.sh', ['dev']);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('no previous release');
  });
});

describe('prune_versions.sh', () => {
  /** Gives every function versions 1..count, with live on `live`. */
  const withVersions = (count: number, live: number): void => {
    const state = readState();
    for (const fn of Object.values(state.functions)) {
      fn.versions = Array.from({ length: count }, (_, i) => ({
        code: `v${i + 1}`,
        description: `release ${i + 1}`,
      }));
      fn.code = `v${live}`;
      fn.alias = String(live);
    }
    writeState(state);
  };
  const remaining = (name = 'demandpro-dev-api'): number[] =>
    readState().functions[name]!.versions.flatMap((version, index) =>
      version.deleted === true ? [] : [index + 1],
    );

  it('keeps the live version and the 3 before it, and deletes the rest', () => {
    withVersions(8, 8);
    const result = run('prune_versions.sh', ['dev']);
    expect(result.status, result.output).toBe(0);
    const names = Object.keys(readState().functions);
    for (const name of names) {
      expect(remaining(name), name).toEqual([5, 6, 7, 8]);
    }
    // Versions 1 to 4 of every function go.
    expect(result.output).toContain(`Pruned ${4 * names.length} old Lambda versions in dev`);
    expect(result.output).toContain(
      'demandpro-dev-api: kept live 8 and 3 older; deleted 4 (4 3 2 1)',
    );
  });

  it('only ever deletes versions, never a function', () => {
    withVersions(6, 6);
    run('prune_versions.sh', ['dev']);
    const deletes = calls().filter((call) => call.startsWith('lambda delete-function'));
    expect(deletes.length).toBeGreaterThan(0);
    for (const call of deletes) {
      expect(call).toMatch(/--qualifier [0-9]+/);
    }
  });

  it('keeps any version another alias points at', () => {
    withVersions(8, 8);
    const state = readState();
    state.functions['demandpro-dev-api']!.otherAliases = { canary: '2' };
    writeState(state);
    const result = run('prune_versions.sh', ['dev']);
    expect(result.status, result.output).toBe(0);
    expect(remaining()).toEqual([2, 5, 6, 7, 8]);
  });

  it('keeps versions newer than live, so a rolled-back release can roll forward again', () => {
    withVersions(8, 5);
    const result = run('prune_versions.sh', ['dev']);
    expect(result.status, result.output).toBe(0);
    expect(remaining()).toEqual([2, 3, 4, 5, 6, 7, 8]);
  });

  it('deletes nothing while there are 3 or fewer older versions', () => {
    withVersions(4, 4);
    const result = run('prune_versions.sh', ['dev']);
    expect(result.status, result.output).toBe(0);
    expect(remaining()).toEqual([1, 2, 3, 4]);
    expect(calls().some((call) => call.startsWith('lambda delete-function'))).toBe(false);
  });

  it('leaves a function without a live alias alone', () => {
    withVersions(8, 8);
    const state = readState();
    delete state.functions['demandpro-dev-gc']!.alias;
    writeState(state);
    const result = run('prune_versions.sh', ['dev']);
    expect(result.status, result.output).toBe(0);
    expect(remaining('demandpro-dev-gc')).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(remaining()).toEqual([5, 6, 7, 8]);
  });

  it('warns and deletes nothing while the deploy role may not list versions yet', () => {
    withVersions(8, 8);
    const result = run('prune_versions.sh', ['dev'], { FAKE_PRUNE_DENIED: '1' });
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('::warning::');
    expect(result.output).toContain('DemandPro-DeployAccess');
    expect(remaining()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('stops on any other error', () => {
    withVersions(8, 8);
    writeFileSync(
      join(binDir, 'aws-broken'),
      `#!/usr/bin/env bash\nif [ "$2" = list-versions-by-function ]; then echo 'An error occurred (ServiceException) when calling the ListVersionsByFunction operation' >&2; exit 254; fi\nexec "${join(binDir, 'aws')}" "$@"\n`,
    );
    chmodSync(join(binDir, 'aws-broken'), 0o755);
    const result = run('prune_versions.sh', ['dev'], { AWS: join(binDir, 'aws-broken') });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('ServiceException');
    expect(remaining()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('rejects an unknown environment', () => {
    const result = run('prune_versions.sh', ['qa']);
    expect(result.status).not.toBe(0);
    expect(calls()).toEqual([]);
  });
});

function rmReleases(): void {
  rmSync(join(stateDir, 's3', BUCKET, 'releases', 'current.json'), { force: true });
}

describe('deploy_environment.sh', () => {
  let repoRoot: string;
  const baseEnv = (): Record<string, string> => ({
    DEMANDPRO_REPO_ROOT: repoRoot,
    HOSTED_ZONE_ID: 'ZTEST',
    DEMANDPRO_ALERT_EMAIL: 'alerts@example.test',
  });

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'demandpro-repo-'));
    mkdirSync(join(repoRoot, 'apps/api/dist/lambda/api'), { recursive: true });
    writeFileSync(join(repoRoot, 'apps/api/dist/lambda/api/index.mjs'), '');
    mkdirSync(join(repoRoot, 'apps/web/dist/assets'), { recursive: true });
    writeFileSync(join(repoRoot, 'apps/web/dist/index.html'), '<html>deploy</html>');
    writeFileSync(join(repoRoot, 'apps/web/dist/assets/app-deploy.js'), '');
    // pnpm stand-in: records the cdk call and, like a real deploy, uploads new code.
    writeFileSync(
      join(binDir, 'pnpm'),
      `#!/usr/bin/env bash\necho "$@" >> "${join(stateDir, 'cdk.log')}"\nnode -e '
const fs=require("fs");const p="${join(stateDir, 'state.json')}";const s=JSON.parse(fs.readFileSync(p));
for(const f of Object.values(s.functions)){f.code="new-code";}
fs.writeFileSync(p,JSON.stringify(s));'\n`,
    );
    chmodSync(join(binDir, 'pnpm'), 0o755);
  });

  it('runs every step in order and ends with the smoke test', () => {
    const result = run('deploy_environment.sh', ['dev', SHA_A], baseEnv());
    expect(result.status, result.output).toBe(0);
    const log = calls();
    const index = (needle: string): number => log.findIndex((call) => call.includes(needle));
    expect(index('get-alias')).toBeGreaterThanOrEqual(0);
    // No migrate step: the pipeline never invokes a Lambda (design §18.5).
    expect(index('lambda invoke')).toBe(-1);
    expect(index('publish-version')).toBeGreaterThan(index('get-alias'));
    expect(index('update-alias')).toBeGreaterThan(index('publish-version'));
    expect(index(`s3://${BUCKET}/releases/${SHA_A}/index.html`)).toBeGreaterThan(
      index('update-alias'),
    );
    expect(index('create-invalidation')).toBeGreaterThan(index('update-alias'));
    // Pruning runs last: after the smoke test, so a failed deploy keeps its rollback targets.
    expect(index('list-versions-by-function')).toBeGreaterThan(index('create-invalidation'));
    expect(result.output.indexOf('Prune old Lambda versions')).toBeGreaterThan(
      result.output.indexOf('Smoke test'),
    );
    expect(result.output).toContain(`Deployed ${SHA_A} to dev`);
    expect(readState().functions['demandpro-dev-api']?.alias).toBe('2');
  });

  it('deploys only the environment stacks and keeps the aliases where they are', () => {
    run('deploy_environment.sh', ['dev', SHA_A], baseEnv());
    const cdk = readFileSync(join(stateDir, 'cdk.log'), 'utf8');
    expect(cdk).toContain('cdk deploy DemandPro-dev-*');
    expect(cdk).toContain('--require-approval never');
    expect(cdk).toContain(
      'liveVersions={"api":"1","auth":"1","import":"1","snapshot":"1","compaction":"1","projection":"1","gc":"1","dr-bundle":"1"}',
    );
  });

  it('pins the session public key to its current SSM version (#99)', () => {
    const state = freshState();
    state.parameters = { '/demandpro/dev/session-public-key': { version: 3 } };
    writeState(state);
    const result = run('deploy_environment.sh', ['dev', SHA_A], baseEnv());
    expect(result.status, result.output).toBe(0);
    const cdk = readFileSync(join(stateDir, 'cdk.log'), 'utf8');
    expect(cdk).toContain('sessionKeyVersions={"dev":"3"}');
    expect(result.output).toContain('Session public key: version 3');
  });

  it('deploys without a key version when the parameter does not exist yet', () => {
    const result = run('deploy_environment.sh', ['dev', SHA_A], baseEnv());
    expect(result.status, result.output).toBe(0);
    const cdk = readFileSync(join(stateDir, 'cdk.log'), 'utf8');
    expect(cdk).toContain('cdk deploy DemandPro-dev-*');
    expect(cdk).not.toContain('sessionKeyVersions');
  });

  it('stops before cdk deploy when the key version cannot be read', () => {
    writeFileSync(
      join(binDir, 'aws-denied'),
      `#!/usr/bin/env bash\nif [ "$1" = ssm ]; then echo 'An error occurred (AccessDeniedException) when calling the GetParameter operation' >&2; exit 254; fi\nexec "${join(binDir, 'aws')}" "$@"\n`,
    );
    chmodSync(join(binDir, 'aws-denied'), 0o755);
    const result = run('deploy_environment.sh', ['dev', SHA_A], {
      ...baseEnv(),
      AWS: join(binDir, 'aws-denied'),
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('AccessDeniedException');
    expect(existsSync(join(stateDir, 'cdk.log'))).toBe(false);
  });

  it('deploys the App stack on its own first while the old Data stack still has the cluster (#153)', () => {
    const state = freshState();
    state.outputs['DemandPro-dev-Data/ClusterEndpoint'] =
      'demandpro-dev-aurora.cluster-x.rds.amazonaws.com';
    writeState(state);
    const result = run('deploy_environment.sh', ['dev', SHA_A], baseEnv());
    expect(result.status, result.output).toBe(0);
    const cdk = readFileSync(join(stateDir, 'cdk.log'), 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.includes('cdk deploy'));
    expect(cdk).toHaveLength(2);
    expect(cdk[0]).toContain('--exclusively DemandPro-dev-App');
    expect(cdk[1]).toContain('cdk deploy DemandPro-dev-*');
    expect(cdk[1]).not.toContain('--exclusively');
  });

  it('deploys everything in one go once the cluster is gone', () => {
    run('deploy_environment.sh', ['dev', SHA_A], baseEnv());
    const cdk = readFileSync(join(stateDir, 'cdk.log'), 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.includes('cdk deploy'));
    expect(cdk).toHaveLength(1);
    expect(cdk[0]).not.toContain('--exclusively');
  });

  it('never invokes a Lambda: there is no migration step (design §18.5)', () => {
    const result = run('deploy_environment.sh', ['dev', SHA_A], baseEnv());
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain('migration');
    expect(calls().some((call) => call.includes('lambda invoke'))).toBe(false);
    expect(readState().functions['demandpro-dev-api']?.alias).toBe('2');
  });

  it('refuses to run without the alert email, so budgets and alarms are never skipped', () => {
    const result = run('deploy_environment.sh', ['dev', SHA_A], {
      ...baseEnv(),
      DEMANDPRO_ALERT_EMAIL: '',
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('DEMANDPRO_ALERT_EMAIL');
    expect(existsSync(join(stateDir, 'cdk.log'))).toBe(false);
  });

  it('refuses to run without the build artefacts', () => {
    const result = run('deploy_environment.sh', ['dev', SHA_A], {
      ...baseEnv(),
      DEMANDPRO_REPO_ROOT: mkdtempSync(join(tmpdir(), 'demandpro-nothing-')),
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Lambda bundles are missing');
  });
});

describe('function list', () => {
  it('names exactly the functions the CDK app gives a live alias', () => {
    const { stacks } = synthesise();
    const template = Template.fromStack(stacks.environments.dev.app);
    const aliases = Object.values(template.findResources('AWS::Lambda::Alias')).filter(
      (alias) => (alias.Properties as { Name?: string }).Name === LIVE_ALIAS_NAME,
    );
    const functionLogicalIds = aliases.map(
      (alias) => (alias.Properties as { FunctionName: { Ref: string } }).FunctionName.Ref,
    );
    const names = functionLogicalIds
      .map((id) => {
        const properties = template.toJSON().Resources[id].Properties as { FunctionName: string };
        return properties.FunctionName.replace(/^demandpro-dev-/, '');
      })
      .sort();
    const common = readFileSync(join(SCRIPTS, 'pipeline_common.sh'), 'utf8');
    const listed = /^DEMANDPRO_FUNCTIONS=\(([^)]*)\)/m
      .exec(common)?.[1]
      ?.trim()
      .split(/\s+/)
      .sort();
    expect(listed).toEqual(names);
  });
});

describe('decommission_cleanup.sh (design §19.3)', () => {
  const WEST_VAULT = 'us-west-2:demandpro-prod-vault';
  const EAST_VAULT = 'us-east-1:demandpro-prod-vault-dr';
  const SECRET = 'arn:aws:secretsmanager:us-west-2:123456789012:secret:rds!cluster-abc-XyZ';

  function leave(overrides: Partial<NonNullable<FakeState['leftovers']>> = {}): void {
    const state = freshState();
    state.leftovers = {
      vaults: {
        [WEST_VAULT]: ['arn:rp:1', 'arn:rp:2'],
        [EAST_VAULT]: ['arn:rp:3'],
      },
      secrets: [SECRET],
      logGroups: ['/aws/rds/cluster/demandpro-prod-aurora/postgresql'],
      clusters: [],
      snapshots: [],
      stacks: [],
      ...overrides,
    };
    writeState(state);
  }

  it('deletes the recovery points, both vaults, the master secret and the log group, then lists nothing', () => {
    leave();
    const result = run('decommission_cleanup.sh', ['prod']);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('deleted recovery point arn:rp:1');
    expect(result.output).toContain('deleted recovery point arn:rp:3');
    expect(result.output).toContain('deleted vault demandpro-prod-vault (us-west-2)');
    expect(result.output).toContain('deleted vault demandpro-prod-vault-dr (us-east-1)');
    expect(result.output).toContain(`deleted secret ${SECRET}`);
    expect(result.output).toContain('deleted /aws/rds/cluster/demandpro-prod-aurora/postgresql');
    expect(result.output).toContain('nothing');
    const left = readState().leftovers;
    expect(left).toMatchObject({ vaults: {}, secrets: [], logGroups: [] });
    // Recovery points go before their vault: a vault with points cannot be deleted.
    const log = calls();
    const index = (needle: string): number => log.findIndex((call) => call.includes(needle));
    expect(index('delete-recovery-point')).toBeLessThan(index('delete-backup-vault'));
  });

  it('is safe to run again and skips what is already gone', () => {
    leave({ vaults: {}, secrets: [], logGroups: [] });
    const result = run('decommission_cleanup.sh', ['dev']);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('not there');
    expect(calls().some((call) => call.includes('delete-'))).toBe(false);
  });

  it('lists what it cannot remove and fails: the cluster, its snapshots and the old stacks', () => {
    leave({
      vaults: {},
      secrets: [],
      logGroups: [],
      clusters: ['demandpro-prod-aurora'],
      snapshots: ['demandpro-prod-aurora-final'],
      stacks: ['DemandPro-prod-Network', 'DemandPro-prod-Backup', 'DemandPro-prod-BackupVault'],
    });
    const result = run('decommission_cleanup.sh', ['prod']);
    expect(result.status).toBe(1);
    expect(result.output).toContain('cluster: demandpro-prod-aurora');
    expect(result.output).toContain('cluster snapshots: demandpro-prod-aurora-final');
    expect(result.output).toContain('DemandPro-prod-Network: still there');
    expect(result.output).toContain('DemandPro-prod-Backup: still there');
    expect(result.output).toContain('DemandPro-prod-BackupVault: still there');
  });

  it('refuses an environment that is not dev or prod', () => {
    const result = run('decommission_cleanup.sh', ['qa']);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('environment must be dev or prod');
  });
});

describe('convert_attributes.sh (#227)', () => {
  /** A fake `pnpm` that records the environment it was started with and answers as told. */
  function fakePnpm(body: string): void {
    writeFileSync(
      join(binDir, 'pnpm'),
      `#!/usr/bin/env bash\necho "pnpm $* table=$LOG_TABLE_NAME bucket=$DATA_BUCKET" >> "${join(stateDir, 'pnpm.log')}"\n${body}\n`,
    );
    chmodSync(join(binDir, 'pnpm'), 0o755);
  }
  const enabled = { DEMANDPRO_REPO_ROOT: tmpdir() };

  it('converts the environment named by the standard table and bucket names', () => {
    fakePnpm('echo converted');
    const result = run('convert_attributes.sh', ['dev'], enabled);
    expect(result.status, result.output).toBe(0);
    expect(readFileSync(join(stateDir, 'pnpm.log'), 'utf8')).toContain(
      `pnpm convert:attributes table=demandpro-dev-log bucket=demandpro-dev-data-${ACCOUNT}`,
    );
  });

  it('runs the conversion on every deploy, without any switch', () => {
    fakePnpm('echo "already in the attribute format; nothing to do"');
    const result = run('convert_attributes.sh', ['prod'], enabled);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('already in the attribute format; nothing to do');
    expect(readFileSync(join(stateDir, 'pnpm.log'), 'utf8')).toContain('table=demandpro-prod-log');
  });

  it('prints the conversion summary in the job log', () => {
    fakePnpm('echo "Converted the model to attribute dimensions"; echo "dropped 2 slicers"');
    const result = run('convert_attributes.sh', ['dev'], enabled);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('Converted the model to attribute dimensions');
    expect(result.output).toContain('dropped 2 slicers');
  });

  it('fails the step when the deploy role is denied access', () => {
    fakePnpm('echo "AccessDeniedException: not allowed" >&2; exit 1');
    const result = run('convert_attributes.sh', ['dev'], enabled);
    expect(result.status).toBe(1);
    expect(result.output).toContain('::error::');
  });

  it('fails the step on any other error', () => {
    fakePnpm('echo "boom" >&2; exit 3');
    const result = run('convert_attributes.sh', ['dev'], enabled);
    expect(result.status).toBe(3);
  });

  it('rejects an environment that is not dev or prod', () => {
    const result = run('convert_attributes.sh', ['staging'], enabled);
    expect(result.status).not.toBe(0);
  });
});
