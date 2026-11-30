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
  prettier,
);
