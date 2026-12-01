import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../scripts/smoke_check.sh', import.meta.url));

/**
 * A stand-in for curl. It answers by URL from environment variables, honours --write-out for
 * the status code and exits non-zero for --fail on an HTTP error, as curl does.
 */
const FAKE_CURL = `#!/usr/bin/env bash
url=""; fail=0; writeout=""
while [ $# -gt 0 ]; do
  case "$1" in
    --fail) fail=1 ;;
    --write-out) shift; writeout="$1" ;;
    https://*) url="$1" ;;
  esac
  shift
done
case "$url" in
  https://direct-api*) status="\${FAKE_API_STATUS:-403}"; body="";;
  https://direct-bucket*) status="\${FAKE_BUCKET_STATUS:-403}"; body="";;
  */api/health) status="\${FAKE_HEALTH_STATUS:-200}"; body="\${FAKE_HEALTH_BODY:-{\\"status\\":\\"ok\\"}}";;
  *) status="\${FAKE_ROOT_STATUS:-200}"; body="<html></html>";;
esac
if [ "$fail" = 1 ] && [ "$status" -ge 400 ]; then exit 22; fi
if [ -n "$writeout" ]; then
  printf '%s' "$body"
  if [ "$writeout" = "%{http_code}" ]; then printf '%s' "$status"; else printf '\\n%s' "$status"; fi
fi
exit 0
`;

function run(
  args: string[],
  env: Record<string, string> = {},
): { status: number | null; output: string } {
  const dir = mkdtempSync(join(tmpdir(), 'demandpro-curl-'));
  const curl = join(dir, 'curl');
  writeFileSync(curl, FAKE_CURL);
  chmodSync(curl, 0o755);
  const result = spawnSync('bash', [SCRIPT, ...args], {
    env: { PATH: process.env['PATH'] ?? '', CURL: curl, SMOKE_RETRY_SECONDS: '0', ...env },
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

describe('smoke_check.sh', () => {
  it('requires a hostname', () => {
    const result = run([]);
    expect(result.status).toBe(2);
    expect(result.output).toContain('usage:');
  });

  it('passes when HTTPS, health and the blocked origins are all as expected', () => {
    const result = run([
      'dev.demandpro.rpillai.dev',
      'https://direct-api.example.com',
      'https://direct-bucket.example.com',
    ]);
    expect(result.output).toContain('/api/health -> 200');
    expect(result.output).toContain('API Gateway is not reachable directly');
    expect(result.output).toContain('S3 web bucket is not reachable directly');
    expect(result.status).toBe(0);
  });

  it('skips the direct-access checks when no origins are given', () => {
    const result = run(['dev.demandpro.rpillai.dev']);
    expect(result.status).toBe(0);
    expect(result.output).not.toContain('not reachable directly');
  });

  it('fails when the site is not served over valid HTTPS', () => {
    const result = run(['dev.demandpro.rpillai.dev'], { FAKE_ROOT_STATUS: '525' });
    expect(result.status).toBe(1);
    expect(result.output).toContain('not served over valid HTTPS');
  });

  it('fails when the health endpoint never returns 200, after retrying', () => {
    const result = run(['dev.demandpro.rpillai.dev'], { FAKE_HEALTH_STATUS: '503' });
    expect(result.status).toBe(1);
    expect(result.output).toContain('health attempt 12');
    expect(result.output).toContain('did not return 200');
  });

  it('fails on an unexpected health body', () => {
    const result = run(['dev.demandpro.rpillai.dev'], {
      FAKE_HEALTH_BODY: '{"status":"resuming"}',
    });
    expect(result.status).toBe(1);
    expect(result.output).toContain('unexpected health body');
  });

  it('fails when API Gateway answers without the origin-verify header', () => {
    const result = run(['dev.demandpro.rpillai.dev', 'https://direct-api.example.com'], {
      FAKE_API_STATUS: '200',
    });
    expect(result.status).toBe(1);
    expect(result.output).toContain('API Gateway answered HTTP 200 without CloudFront');
  });

  it('fails when the web bucket is publicly readable', () => {
    const result = run(
      [
        'dev.demandpro.rpillai.dev',
        'https://direct-api.example.com',
        'https://direct-bucket.example.com',
      ],
      { FAKE_BUCKET_STATUS: '200' },
    );
    expect(result.status).toBe(1);
    expect(result.output).toContain('S3 web bucket answered HTTP 200 without CloudFront');
  });
});
