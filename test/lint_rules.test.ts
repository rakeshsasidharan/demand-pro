import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint, type Linter } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

let eslint: ESLint;

beforeAll(() => {
  eslint = new ESLint({ cwd: REPO_ROOT });
});

async function lint(filePath: string, code: string): Promise<Linter.LintMessage[]> {
  const [result] = await eslint.lintText(code, { filePath });
  if (result === undefined) {
    throw new Error(`ESLint returned no result for ${filePath}`);
  }
  return result.messages;
}

function ruleIds(messages: Linter.LintMessage[]): (string | null)[] {
  return messages.map((message) => message.ruleId);
}

describe('import boundary: packages must not import apps', () => {
  it('rejects a workspace import of an app package', async () => {
    const messages = await lint(
      'packages/domain/src/boundary_fixture.ts',
      "export { buildApp } from '@demandpro/api';\n",
    );

    expect(ruleIds(messages)).toContain('no-restricted-imports');
  });

  it('rejects a relative import that reaches into apps/', async () => {
    const messages = await lint(
      'packages/hierarchy/src/boundary_fixture.ts',
      "export { buildApp } from '../../../apps/api/src/app';\n",
    );

    expect(ruleIds(messages)).toContain('no-restricted-imports');
  });

  it('allows packages to import other packages', async () => {
    const messages = await lint(
      'packages/hierarchy/src/boundary_fixture.ts',
      "export { PACKAGE_NAME } from '@demandpro/domain';\n",
    );

    expect(messages).toEqual([]);
  });

  it('allows apps to import packages', async () => {
    const messages = await lint(
      'apps/api/src/boundary_fixture.ts',
      "export { PACKAGE_NAME } from '@demandpro/domain';\n",
    );

    expect(messages).toEqual([]);
  });
});

describe('import boundary: grid library only in apps/web/src/grid/', () => {
  it.each([
    ['apps/web/src/worksheet/grid_fixture.tsx', '@glideapps/glide-data-grid'],
    ['apps/web/src/app_fixture.tsx', '@revolist/revogrid'],
    ['packages/hierarchy/src/grid_fixture.ts', '@glideapps/glide-data-grid'],
    ['apps/api/src/grid_fixture.ts', '@revolist/react-datagrid'],
  ])('rejects %s importing %s', async (filePath, moduleName) => {
    const messages = await lint(filePath, `export * from '${moduleName}';\n`);

    expect(ruleIds(messages)).toContain('no-restricted-imports');
  });

  it('allows the grid adapter folder to import the grid library', async () => {
    const messages = await lint(
      'apps/web/src/grid/glide_adapter.tsx',
      "export * from '@glideapps/glide-data-grid';\n",
    );

    expect(messages).toEqual([]);
  });
});

describe('file naming: snake_case', () => {
  it.each([
    'packages/domain/src/MeasureDefinition.ts',
    'packages/domain/src/measureDefinition.ts',
    'packages/domain/src/measure-definition.ts',
    'apps/web/src/WorksheetGrid.tsx',
  ])('rejects %s', async (filePath) => {
    const messages = await lint(filePath, 'export const value = 1;\n');

    expect(ruleIds(messages)).toContain('check-file/filename-naming-convention');
  });

  it.each([
    'packages/domain/src/measure_definition.ts',
    'apps/web/src/worksheet_grid.tsx',
    'apps/web/src/worksheet_grid.test.tsx',
    'apps/web/vite.config.ts',
  ])('accepts %s', async (filePath) => {
    const messages = await lint(filePath, 'export const value = 1;\n');

    expect(messages).toEqual([]);
  });
});

describe('lint fails on warnings', () => {
  // Missing `value` in the dependency list triggers react-hooks/exhaustive-deps, a warn-level rule.
  const WARNING_ONLY_FIXTURE = [
    "import { useEffect } from 'react';",
    '',
    'export function HookFixture({ value }: { value: number }) {',
    '  useEffect(() => {',
    '    console.info(value);',
    '  }, []);',
    '  return null;',
    '}',
    '',
  ].join('\n');
  const FIXTURE_PATH = 'apps/web/src/hook_fixture.tsx';
  const ESLINT_BIN = join(REPO_ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js');

  function runEslintCli(extraArgs: string[]): number | null {
    const result = spawnSync(
      process.execPath,
      [ESLINT_BIN, '--stdin', '--stdin-filename', FIXTURE_PATH, ...extraArgs],
      { cwd: REPO_ROOT, input: WARNING_ONLY_FIXTURE, encoding: 'utf8' },
    );
    if (result.error !== undefined) {
      throw result.error;
    }
    return result.status;
  }

  it('the fixture produces warnings and no errors', async () => {
    const messages = await lint(FIXTURE_PATH, WARNING_ONLY_FIXTURE);

    expect(messages.length).toBeGreaterThan(0);
    expect(messages.every((message) => message.severity === 1)).toBe(true);
  });

  it('exits non-zero on warnings with --max-warnings 0', () => {
    expect(runEslintCli(['--max-warnings', '0'])).toBe(1);
  });

  it('exits zero on the same input without --max-warnings', () => {
    expect(runEslintCli([])).toBe(0);
  });

  it('the root lint script passes --max-warnings 0', async () => {
    const packageJson = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { scripts: Record<string, string> };

    expect(packageJson.scripts['lint']).toMatch(/--max-warnings 0\b/);
  });
});

describe('shadcn/ui only guard (UI spec §10.1, #116)', () => {
  const PAGE = 'apps/web/src/pages/guard_fixture.tsx';
  const UI_COMPONENT = 'apps/web/src/components/ui/guard_fixture.tsx';
  const PENDING_PAGE = 'apps/web/src/admin/scenarios_page.tsx';
  const PENDING_PAGE_WITH_DIALOG = 'apps/web/src/admin/measure_form_page.tsx';

  const component = (jsx: string) => `export function Fixture() {\n  return (${jsx});\n}\n`;

  it.each([
    ['a raw <select>', '<select><option>A</option></select>'],
    ['a raw <fieldset> and <legend>', '<fieldset><legend>Levels</legend></fieldset>'],
    ['a <label> wrapping an input', '<label>Name <input /></label>'],
    ['a <label> wrapping a shadcn control', '<label>Name <Input /></label>'],
    ['a role="dialog" element', '<div role="dialog">Rename</div>'],
    ['a role="alertdialog" element', '<div role="alertdialog">Delete?</div>'],
    ['the legacy row-inline utility', '<div className="row-inline">x</div>'],
    ['the legacy form-stack utility in a template', '<form className={`form-stack ${"a"}`} />'],
  ])('rejects %s on a page', async (_name, jsx) => {
    const messages = await lint(PAGE, component(jsx));

    expect(ruleIds(messages)).toContain('no-restricted-syntax');
  });

  it.each(['@mui/material', '@radix-ui/react-dialog', 'radix-ui', 'react-select', 'antd'])(
    'rejects importing %s outside components/ui/',
    async (moduleName) => {
      const messages = await lint(PAGE, `export * from '${moduleName}';\n`);

      expect(ruleIds(messages)).toContain('no-restricted-imports');
    },
  );

  it.each(['lucide-react', 'sonner', '@tanstack/react-table', '@/components/ui/dialog'])(
    'allows importing %s on a page',
    async (moduleName) => {
      const messages = await lint(PAGE, `export * from '${moduleName}';\n`);

      expect(messages).toEqual([]);
    },
  );

  it('allows a label that names a control without wrapping it', async () => {
    const messages = await lint(
      PAGE,
      component('<><Label htmlFor="name">Name</Label><Input id="name" /></>'),
    );

    expect(messages).toEqual([]);
  });

  it('allows radix-ui and raw elements inside components/ui/', async () => {
    const messages = await lint(
      UI_COMPONENT,
      `import { Dialog } from 'radix-ui';\nexport const D = Dialog;\n${component(
        '<div role="dialog"><select /></div>',
      )}`,
    );

    expect(messages).toEqual([]);
  });

  it('lets a page pending redesign keep wrapping labels and legacy utilities', async () => {
    const messages = await lint(
      PENDING_PAGE,
      component('<div className="row-inline"><label>Name <input /></label></div>'),
    );

    expect(messages).toEqual([]);
  });

  it('still refuses raw selects and dialogs on a page pending redesign', async () => {
    const messages = await lint(PENDING_PAGE, component('<><select /><div role="dialog" /></>'));

    expect(ruleIds(messages).filter((id) => id === 'no-restricted-syntax')).toHaveLength(2);
  });

  it('lets only the listed pages keep their hand-built dialogs, never a raw select', async () => {
    const dialog = await lint(PENDING_PAGE_WITH_DIALOG, component('<div role="dialog" />'));
    const select = await lint(PENDING_PAGE_WITH_DIALOG, component('<select />'));

    expect(dialog).toEqual([]);
    expect(ruleIds(select)).toContain('no-restricted-syntax');
  });
});
