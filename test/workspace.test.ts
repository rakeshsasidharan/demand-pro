import { readdir, readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ROOT = new URL('..', import.meta.url);

interface PackageJson {
  name: string;
  private?: boolean;
  type?: string;
  packageManager?: string;
  engines?: { node?: string };
  scripts?: Record<string, string>;
}

async function readJson<T>(relativePath: string): Promise<T> {
  return JSON.parse(await readFile(new URL(relativePath, ROOT), 'utf8')) as T;
}

async function readText(relativePath: string): Promise<string> {
  return readFile(new URL(relativePath, ROOT), 'utf8');
}

async function listDirectories(relativePath: string): Promise<string[]> {
  const entries = await readdir(new URL(relativePath, ROOT), { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

const WORKSPACE_GROUPS = ['apps', 'packages'] as const;

const workspaces = (
  await Promise.all(
    WORKSPACE_GROUPS.map(async (group) =>
      (await listDirectories(`${group}/`)).map((name) => ({
        group,
        name,
        path: `${group}/${name}`,
      })),
    ),
  )
).flat();

describe('workspace packages', () => {
  it('finds the expected apps and packages', () => {
    expect(workspaces.map((workspace) => workspace.path)).toEqual([
      'apps/api',
      'apps/auth',
      'apps/web',
      'packages/aggregation',
      'packages/calendar',
      'packages/domain',
      'packages/hierarchy',
    ]);
  });

  it.each(workspaces)(
    '$path is named @demandpro/<folder>, private and ESM',
    async ({ path, name }) => {
      const packageJson = await readJson<PackageJson>(`${path}/package.json`);

      expect(packageJson.name).toBe(`@demandpro/${name}`);
      expect(packageJson.private).toBe(true);
      expect(packageJson.type).toBe('module');
    },
  );

  it.each(workspaces)(
    '$path is part of the root TypeScript project references',
    async ({ path }) => {
      const tsconfig = await readJson<{ references: { path: string }[] }>('tsconfig.json');

      expect(tsconfig.references.map((reference) => reference.path)).toContain(`./${path}`);
    },
  );

  it.each(workspaces)('$path has at least one test file', async ({ path }) => {
    const files = await readdir(new URL(`${path}/src/`, ROOT), { recursive: true });

    expect(files.some((file) => /\.test\.tsx?$/.test(file))).toBe(true);
  });

  it('pnpm workspace globs cover every app and package', async () => {
    const workspaceConfig = parse(await readText('pnpm-workspace.yaml')) as { packages: string[] };

    for (const group of WORKSPACE_GROUPS) {
      expect(workspaceConfig.packages).toContain(`${group}/*`);
    }
  });
});

describe('toolchain pins', () => {
  it('pins an exact pnpm version through packageManager', async () => {
    const packageJson = await readJson<PackageJson>('package.json');

    expect(packageJson.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/);
  });

  it('.nvmrc matches the Node.js major version in engines', async () => {
    const packageJson = await readJson<PackageJson>('package.json');
    const nvmrcMajor = (await readText('.nvmrc')).trim();
    const enginesMajor = /(\d+)/.exec(packageJson.engines?.node ?? '')?.[1];

    expect(enginesMajor).toBe(nvmrcMajor);
  });
});

describe('README', () => {
  it('documents every root script', async () => {
    const packageJson = await readJson<PackageJson>('package.json');
    const readme = await readText('README.md');
    const scripts = Object.keys(packageJson.scripts ?? {});

    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) {
      expect(readme, `README is missing \`pnpm ${script}\``).toContain(`\`pnpm ${script}\``);
    }
  });

  it('documents the required setup steps', async () => {
    const readme = await readText('README.md');

    for (const step of ['corepack enable', 'pnpm install', 'pnpm db:up', 'pnpm dev']) {
      expect(readme).toContain(step);
    }
  });
});
