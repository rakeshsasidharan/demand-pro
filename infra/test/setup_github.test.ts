import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../scripts/setup_github.sh', import.meta.url));

function run(args: string[]): { status: number | null; output: string; calls: string } {
  const dir = mkdtempSync(join(tmpdir(), 'demandpro-gh-'));
  const gh = join(dir, 'gh');
  const log = join(dir, 'calls.log');
  writeFileSync(
    gh,
    `#!/usr/bin/env bash\necho "$*" >> "${log}"\ncase "$*" in *--input*) cat >> "${log}";; esac\n[ "$1" = api ] && [ "$2" = "users/octocat" ] && echo 4242\nexit 0\n`,
  );
  chmodSync(gh, 0o755);
  writeFileSync(log, '');
  const result = spawnSync('bash', [SCRIPT, ...args], {
    env: { PATH: process.env['PATH'] ?? '', GH: gh },
    encoding: 'utf8',
  });
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    calls: readFileSync(log, 'utf8'),
  };
}

describe('setup_github.sh', () => {
  it('requires the account, zone and reviewer', () => {
    const result = run(['123456789012']);
    expect(result.status).toBe(2);
    expect(result.output).toContain('usage:');
    expect(result.calls).toBe('');
  });

  it('rejects an account ID that is not 12 digits', () => {
    const result = run(['12345', 'ZONE', 'octocat']);
    expect(result.status).toBe(2);
    expect(result.calls).toBe('');
  });

  it('sets the repository variables, deriving the role ARNs from the account ID', () => {
    const result = run(['123456789012', 'ZTESTZONE', 'octocat', 'owner/repo']);
    expect(result.status, result.output).toBe(0);
    expect(result.calls).toContain(
      'variable set AWS_ACCOUNT_ID --repo owner/repo --body 123456789012',
    );
    expect(result.calls).toContain('variable set AWS_REGION --repo owner/repo --body us-west-2');
    expect(result.calls).toContain(
      'variable set HOSTED_ZONE_ID --repo owner/repo --body ZTESTZONE',
    );
    expect(result.calls).toContain(
      'AWS_DEPLOY_ROLE_ARN --repo owner/repo --body arn:aws:iam::123456789012:role/demandpro-github-deploy',
    );
    expect(result.calls).toContain(
      'AWS_DIFF_ROLE_ARN --repo owner/repo --body arn:aws:iam::123456789012:role/demandpro-github-diff',
    );
  });

  it('never touches ALERT_EMAIL, which the owner sets', () => {
    const result = run(['123456789012', 'ZTESTZONE', 'octocat']);
    expect(result.calls).not.toContain('ALERT_EMAIL');
  });

  it('creates the staging and prod environments with the reviewer, limited to main', () => {
    const result = run(['123456789012', 'ZTESTZONE', 'octocat', 'owner/repo']);
    expect(result.calls).toContain('api -X PUT repos/owner/repo/environments/staging');
    expect(result.calls).toContain('api -X PUT repos/owner/repo/environments/prod');
    expect(result.calls).toContain(
      'api -X POST repos/owner/repo/environments/prod/deployment-branch-policies -f name=main -f type=branch',
    );
    expect(result.calls).toContain('"id": 4242');
    expect(result.calls).toContain('"prevent_self_review": false');
    expect(result.calls).not.toContain('environments/dev');
  });
});
