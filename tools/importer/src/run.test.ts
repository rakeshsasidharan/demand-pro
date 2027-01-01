import { describe, expect, it } from 'vitest';
import type { ImportReport } from '@demandpro/api/import';
import { fileURLToPath } from 'node:url';
import { execute, formatReport, parseCommand, UsageError, type Importer } from './run';

describe('parseCommand', () => {
  it('parses each command with defaults', () => {
    expect(parseCommand(['members', '--members', 'm.csv', '--levels', 'l.csv'])).toEqual({
      command: { kind: 'members', members: 'm.csv', levels: 'l.csv' },
      options: { user: 'importer', limit: 'none' },
    });
    expect(
      parseCommand(['values', '--cube', 'DEMAND', 'v.csv', '--user', 'ann', '--max-issues', '5']),
    ).toEqual({
      command: { kind: 'values', cube: 'DEMAND', file: 'v.csv' },
      options: { user: 'ann', limit: 'none', maxIssues: 5 },
    });
    expect(parseCommand(['holds', '--cube', 'DEMAND', 'h.csv']).command).toEqual({
      kind: 'holds',
      cube: 'DEMAND',
      file: 'h.csv',
    });
    expect(parseCommand(['intersections', '--cube', 'C', 'i.csv']).command).toEqual({
      kind: 'intersections',
      cube: 'C',
      file: 'i.csv',
    });
    expect(parseCommand(['items', '--dimension', 'SERVER', 'items.csv']).command).toEqual({
      kind: 'items',
      dimension: 'SERVER',
      file: 'items.csv',
    });
    expect(
      parseCommand(['attribute-values', '--dimension', 'SERVER', '--attribute', 'VENDOR', 'v.csv'])
        .command,
    ).toEqual({
      kind: 'attribute-values',
      dimension: 'SERVER',
      attribute: 'VENDOR',
      file: 'v.csv',
    });
    expect(parseCommand(['fixture', 'dir']).command).toEqual({ kind: 'fixture', directory: 'dir' });
  });

  it('explains what is missing', () => {
    expect(() => parseCommand([])).toThrow(new UsageError('a command is required'));
    expect(() => parseCommand(['nope'])).toThrow('unknown command "nope"');
    expect(() => parseCommand(['members'])).toThrow('members needs --members');
    expect(() => parseCommand(['values', 'v.csv'])).toThrow('values needs --cube');
    expect(() => parseCommand(['items', 'f.csv'])).toThrow('items needs --dimension');
    expect(() => parseCommand(['attribute-values', '--dimension', 'D', 'f.csv'])).toThrow(
      'attribute-values needs --dimension',
    );
    expect(() => parseCommand(['fixture'])).toThrow('fixture needs a directory');
    expect(() => parseCommand(['fixture', 'd', '--max-issues', '0'])).toThrow(
      'positive whole number',
    );
  });
});

describe('formatReport', () => {
  const base = { type: 'values', durationMs: 12, stats: { rows: 3 }, truncated: false } as const;

  it('summarises a success', () => {
    expect(formatReport('values (DEMAND)', { ...base, ok: true, issues: [], totalIssues: 0 })).toBe(
      'values (DEMAND): imported (rows=3) in 12 ms',
    );
  });

  it('lists problems with their rows and says when more exist', () => {
    const text = formatReport('members', {
      ...base,
      type: 'members',
      ok: false,
      truncated: true,
      totalIssues: 5,
      issues: [
        { file: 'members.csv', row: 2, column: 'parent_code', reason: 'orphan' },
        { file: 'members.csv', row: 0, reason: 'empty' },
      ],
    });
    expect(text.split('\n')).toEqual([
      'members: FAILED, nothing was saved (5 problems)',
      '  members.csv row 2 [parent_code]: orphan',
      '  members.csv: empty',
      '  ... and 3 more (raise --max-issues to list them)',
    ]);
  });
});

describe('execute: fixture', () => {
  const DIRECTORY = fileURLToPath(new URL('../../datagen/fixtures/small/', import.meta.url));
  const report = (type: ImportReport['type'], ok = true): ImportReport => ({
    type,
    ok,
    issues: [],
    totalIssues: 0,
    truncated: false,
    stats: {},
    durationMs: 1,
  });

  function recorder(failOn?: string): { calls: string[]; service: Importer } {
    const calls: string[] = [];
    const step =
      (name: string, type: ImportReport['type']) =>
      (...args: unknown[]): Promise<ImportReport> => {
        const label = `${name} ${String(args[0])}`;
        calls.push(label);
        return Promise.resolve(report(type, label !== failOn));
      };
    return {
      calls,
      service: {
        importMembers: step('members', 'members'),
        importItems: step('items', 'items'),
        importAttributeValues: step('attributeValues', 'attribute_values'),
        importIntersections: step('intersections', 'intersections'),
        importValues: step('values', 'values'),
        importHolds: step('holds', 'holds'),
      } as Importer,
    };
  }

  it('imports the value lists, then the main items file of every dimension, then each cube', async () => {
    const { calls, service } = recorder();
    const { command, options } = parseCommand(['fixture', DIRECTORY]);
    const result = await execute({ command, options }, service);
    expect(result.ok).toBe(true);
    expect(calls.filter((call) => call.startsWith('attributeValues'))).toEqual(
      expect.arrayContaining(['attributeValues PRODUCT', 'attributeValues LOCATION']),
    );
    expect(calls.slice(calls.findIndex((call) => call.startsWith('items')))).toEqual([
      'items PRODUCT',
      'items LOCATION',
      'intersections DEMAND',
      'values DEMAND',
      'intersections PRICING',
      'values PRICING',
    ]);
    expect(result.output[0]).toMatch(/^attribute values \(PRODUCT \w+\): imported/);
    expect(result.output.filter((line) => line.startsWith('items (PRODUCT)'))).toHaveLength(1);
  });

  it('stops at the first import that fails', async () => {
    const { calls, service } = recorder('items LOCATION');
    const { command, options } = parseCommand(['fixture', DIRECTORY]);
    const result = await execute({ command, options }, service);
    expect(result.ok).toBe(false);
    expect(calls.filter((call) => call.startsWith('items'))).toEqual([
      'items PRODUCT',
      'items LOCATION',
    ]);
    expect(result.output.at(-1)).toMatch(/^items \(LOCATION\): FAILED/);
  });
});
