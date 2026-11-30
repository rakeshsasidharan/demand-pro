import { describe, expect, it } from 'vitest';
import packageJson from '../package.json' with { type: 'json' };
import { PACKAGE_NAME } from './index';

describe('@demandpro/aggregation package wiring', () => {
  it('exposes its workspace package name from the entry point', () => {
    expect(PACKAGE_NAME).toBe(packageJson.name);
  });

  it('exports the TypeScript source entry point', () => {
    expect(packageJson.exports['.']).toBe('./src/index.ts');
  });
});
