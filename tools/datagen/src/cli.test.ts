import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FILES } from './formats';

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
const PACKAGE = fileURLToPath(new URL('..', import.meta.url));

function cli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--import', 'tsx', CLI, ...args], {
    cwd: PACKAGE,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '' },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('datagen CLI', () => {
  it('generates a fixture, validates it, and is deterministic across runs', () => {
    const a = mkdtempSync(join(tmpdir(), 'datagen-a-'));
    const b = mkdtempSync(join(tmpdir(), 'datagen-b-'));
    const first = cli(['generate', '--preset', '1k', '--seed', '7', '--out', a]);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toMatch(/Wrote 13 files/);
    expect(first.stdout).toContain('"DEMAND":1000');
    expect(cli(['generate', '--preset', 'small', '--seed', '7', '--out', b]).status).toBe(0);
    for (const file of [FILES.items('PRODUCT'), FILES.values('DEMAND'), FILES.manifest]) {
      expect(readFileSync(join(a, file), 'utf8')).toBe(readFileSync(join(b, file), 'utf8'));
    }
    const check = cli(['validate', a]);
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout).toMatch(/^Valid: /);
  });

  it('reports problems and exits non-zero when validation fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'datagen-bad-'));
    expect(cli(['generate', '--out', dir, '--no-values']).status).toBe(0);
    writeFileSync(
      join(dir, FILES.items('PRODUCT')),
      `${readFileSync(join(dir, FILES.items('PRODUCT')), 'utf8')}SKU-001,Again,CATEGORY-01,FAMILY-01,TYPE-01,S1,1,true\n`,
    );
    const check = cli(['validate', dir]);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain('duplicate main item code');
    expect(check.stdout).toMatch(/^Invalid: /);
  });

  it('applies --intersections, --config and --no-values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'datagen-opt-'));
    const config = join(dir, 'config.json');
    writeFileSync(
      config,
      JSON.stringify({ scenarios: [{ code: 'BASE', name: 'Base', isDefault: true }] }),
    );
    const out = join(dir, 'out');
    const result = cli([
      'generate',
      '--out',
      out,
      '--config',
      config,
      '--intersections',
      '50',
      '--no-values',
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('"DEMAND":50');
    expect(readFileSync(join(out, FILES.scenarios), 'utf8')).toContain('BASE,Base,true');
    expect(() => readFileSync(join(out, FILES.values('DEMAND')))).toThrow();
  });

  it('fails with a usage message for bad input', () => {
    expect(cli([]).status).toBe(1);
    expect(cli(['generate']).stderr).toContain('--out is required');
    expect(cli(['generate', '--out', 'x', '--preset', 'huge']).stderr).toContain('unknown preset');
    expect(cli(['generate', '--out', 'x', '--seed', '-3']).stderr).toContain('--seed');
    expect(cli(['generate', '--out', 'x', '--intersections', '0']).stderr).toContain(
      '--intersections',
    );
    expect(cli(['validate']).stderr).toContain('a directory is required');
  });
});
