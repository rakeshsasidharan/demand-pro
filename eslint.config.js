import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import prettier from 'eslint-config-prettier';
import checkFile from 'eslint-plugin-check-file';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/**
 * Import boundaries from tech spec §2.1:
 * - packages/* must never import from apps/*.
 * - Only apps/web/src/grid/ may import the grid library.
 */
const GRID_LIBRARY_RESTRICTION = {
  regex: '^(@glideapps/glide-data-grid|@revolist/)',
  message: 'Only apps/web/src/grid/ may import the grid library (tech spec §2.1).',
};

const APP_IMPORT_RESTRICTION = {
  regex: '(^@demandpro/(web|api|auth)(/|$))|((^|/)apps/)',
  message: 'packages/* must never import from apps/* (tech spec §2.1).',
};

const SOURCE_FILES = '**/*.{ts,tsx,js,mjs,cjs}';

/**
 * shadcn/ui only (UI spec §10.1, #116): outside apps/web/src/components/ui/ the app composes
 * registry components, so it may not import other component libraries, nor radix-ui directly.
 */
const NON_SHADCN_UI_RESTRICTION = {
  regex:
    '^(radix-ui|@radix-ui|@mui|@mantine|@chakra-ui|antd|@ant-design|react-aria|@react-aria|@headlessui|@ark-ui|react-select|react-datepicker|react-day-picker|vaul|cmdk|primereact|@heroui|@nextui-org|react-bootstrap|@blueprintjs)(/|$)',
  message:
    'UI comes only from shadcn/ui components in components/ui/, added with the shadcn CLI (UI spec §10.1).',
};

/** Raw form elements that have a shadcn component (UI spec §10.5, §11 item 4). */
const RAW_ELEMENT_SYNTAX = [
  {
    selector: "JSXOpeningElement[name.name='select']",
    message: 'Use NativeSelect or Select from components/ui (UI spec §10.5).',
  },
  {
    selector: 'JSXOpeningElement[name.name=/^(fieldset|legend)$/]',
    message: 'Use FieldSet and FieldLegend from components/ui/field (UI spec §10.5).',
  },
];

/** A `<label>` wrapping its control instead of `Field` + `FieldLabel` (UI spec §10.5). */
const WRAPPING_LABEL_SYNTAX = [
  {
    selector:
      "JSXElement[openingElement.name.name='label'] JSXOpeningElement[name.name=/^(input|select|textarea|Input|Textarea|NativeSelect|Select|Checkbox|Switch|RadioGroup)$/]",
    message: 'Never wrap a control in a <label>: use Field and FieldLabel (UI spec §10.5).',
  },
];

/** Hand-built dialogs (UI spec §10.7, §11 item 4). */
const RAW_DIALOG_SYNTAX = [
  {
    selector: "JSXAttribute[name.name='role'][value.value=/^(alert)?dialog$/]",
    message:
      'Use Dialog, AlertDialog or ConfirmDialog instead of a role="dialog" element (UI spec §10.7).',
  },
];

/** Legacy global classes, removed page by page by the redesign issues (#117–#119). */
const LEGACY_UTILITY_SYNTAX = [
  {
    selector: 'Literal[value=/(^|\\s)(row-inline|form-stack)(\\s|$)/]',
    message:
      'row-inline and form-stack are deprecated: compose the layout from shadcn components (UI spec §10).',
  },
  {
    selector: 'TemplateElement[value.raw=/(^|\\s)(row-inline|form-stack)(\\s|$)/]',
    message:
      'row-inline and form-stack are deprecated: compose the layout from shadcn components (UI spec §10).',
  },
];

/**
 * Pages built before the shadcn-only rule (#116). They still wrap controls in labels and use the
 * legacy utilities; the redesign issues (#117–#119) rebuild each one and remove it from here.
 * Raw <select>, <fieldset> and <legend> are refused even on these pages.
 */
const PAGES_PENDING_REDESIGN = [
  'apps/web/src/admin/attribute_grid.tsx',
  'apps/web/src/admin/cube_detail_page.tsx',
  'apps/web/src/admin/cubes_page.tsx',
  'apps/web/src/admin/dimension_detail_page.tsx',
  'apps/web/src/admin/dimensions_page.tsx',
  'apps/web/src/admin/import_panel.tsx',
  'apps/web/src/admin/level_editor.tsx',
  'apps/web/src/admin/measure_form_page.tsx',
  'apps/web/src/admin/member_picker.tsx',
  'apps/web/src/admin/member_tree_editor.tsx',
  'apps/web/src/admin/scenarios_page.tsx',
  'apps/web/src/admin/time_page.tsx',
  'apps/web/src/admin/worksheet_form_page.tsx',
];

/** Of those, the pages that also still have hand-built role="dialog" panels. */
const PAGES_WITH_HAND_BUILT_DIALOGS = [
  'apps/web/src/admin/cube_detail_page.tsx',
  'apps/web/src/admin/dimension_detail_page.tsx',
  'apps/web/src/admin/measure_form_page.tsx',
  'apps/web/src/admin/member_tree_editor.tsx',
  'apps/web/src/admin/worksheet_form_page.tsx',
];

export default defineConfig(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.tsbuild/**',
      '**/coverage/**',
      '**/cdk.out/**',
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: [SOURCE_FILES],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    files: [SOURCE_FILES],
    plugins: { 'check-file': checkFile },
    rules: {
      'check-file/filename-naming-convention': [
        'error',
        { [SOURCE_FILES]: 'SNAKE_CASE' },
        { ignoreMiddleExtensions: true },
      ],
    },
  },
  {
    files: [SOURCE_FILES],
    rules: {
      'no-restricted-imports': ['error', { patterns: [GRID_LIBRARY_RESTRICTION] }],
    },
  },
  {
    files: ['packages/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [GRID_LIBRARY_RESTRICTION, APP_IMPORT_RESTRICTION] },
      ],
    },
  },
  {
    files: ['apps/web/src/grid/**'],
    rules: {
      'no-restricted-imports': 'off',
    },
  },
  {
    files: ['apps/web/src/**/*.{ts,tsx}'],
    languageOptions: {
      globals: globals.browser,
    },
    plugins: { 'react-hooks': reactHooks },
    rules: reactHooks.configs.recommended.rules,
  },
  {
    // Registry code is re-pulled with the shadcn CLI, never edited (UI spec §10.1). The
    // sidebar's menu skeleton picks a random width once per mount, which the purity rule refuses.
    files: ['apps/web/src/components/ui/**'],
    rules: {
      'react-hooks/purity': 'off',
    },
  },
  {
    files: ['apps/web/src/**/*.{ts,tsx}'],
    ignores: ['apps/web/src/components/ui/**', 'apps/web/src/grid/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [GRID_LIBRARY_RESTRICTION, NON_SHADCN_UI_RESTRICTION] },
      ],
      'no-restricted-syntax': [
        'error',
        ...RAW_ELEMENT_SYNTAX,
        ...WRAPPING_LABEL_SYNTAX,
        ...RAW_DIALOG_SYNTAX,
        ...LEGACY_UTILITY_SYNTAX,
      ],
    },
  },
  {
    // Temporary (#116): legacy markup allowed until the page's redesign issue lands.
    files: PAGES_PENDING_REDESIGN,
    rules: {
      'no-restricted-syntax': ['error', ...RAW_ELEMENT_SYNTAX, ...RAW_DIALOG_SYNTAX],
    },
  },
  {
    files: PAGES_WITH_HAND_BUILT_DIALOGS,
    rules: {
      'no-restricted-syntax': ['error', ...RAW_ELEMENT_SYNTAX],
    },
  },
  prettier,
);
