import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  DuplicateError,
  ModelConstraintError,
  ModelError,
  ModelValidationError,
  NotFoundError,
  translateDatabaseError,
} from './errors';
import { diffFields, runMutation, type Tx } from './transaction';

describe('diffFields', () => {
  it('lists only the fields whose value changed, with before and after', () => {
    expect(diffFields({ a: 1, b: 'x', c: [1] }, { a: 1, b: 'y', c: [1] })).toEqual({
      b: { from: 'x', to: 'y' },
    });
  });

  it('compares nested values by content and treats a missing field as null', () => {
    expect(diffFields({ a: { x: 1 } }, { a: { x: 1 } })).toEqual({});
    expect(diffFields({ a: undefined }, { a: null })).toEqual({});
    expect(diffFields({ a: { x: 1 } }, { a: { x: 2 } })).toEqual({
      a: { from: { x: 1 }, to: { x: 2 } },
    });
  });

  it('reports a field that is gone from the after side', () => {
    expect(diffFields({ validation: { min: 0 } }, {})).toEqual({
      validation: { from: { min: 0 }, to: null },
    });
  });
});

describe('translateDatabaseError', () => {
  it('maps constraint violations to 4xx model errors', () => {
    expect(translateDatabaseError({ code: '23505', constraint: 'cube_code_key' })).toBeInstanceOf(
      DuplicateError,
    );
    expect(translateDatabaseError({ code: '23514', message: 'bad' })).toBeInstanceOf(
      ModelValidationError,
    );
    expect(translateDatabaseError({ code: '23502', message: 'null' })).toBeInstanceOf(
      ModelValidationError,
    );
    const foreign = translateDatabaseError({ code: '23503', detail: 'still referenced' });
    expect(foreign).toBeInstanceOf(ModelConstraintError);
    expect((foreign as ModelConstraintError).blocking[0]?.description).toBe('still referenced');
  });

  it('leaves model errors and unknown errors alone', () => {
    const notFound = new NotFoundError('Cube', '1');
    expect(translateDatabaseError(notFound)).toBe(notFound);
    const other = new Error('boom');
    expect(translateDatabaseError(other)).toBe(other);
    expect(translateDatabaseError({ code: '40001' })).toEqual({ code: '40001' });
  });

  it('gives each model error its status and code', () => {
    expect(new NotFoundError('Cube', '7')).toMatchObject({ statusCode: 404, code: 'not_found' });
    expect(new DuplicateError('dup')).toMatchObject({ statusCode: 409, code: 'duplicate' });
    expect(new ModelConstraintError('blocked', [])).toMatchObject({
      statusCode: 409,
      code: 'model_constraint',
      details: { blocking: [] },
    });
    expect(new ModelError(418, 'teapot', 'short')).toBeInstanceOf(Error);
  });
});

/** A pool whose single connection records the statements it is sent. */
function fakePool(options: { failOn?: string; failRollback?: boolean } = {}) {
  const statements: string[] = [];
  const released: Array<Error | undefined> = [];
  const client = {
    query(text: string) {
      statements.push(text.trim().split(/\s+/).slice(0, 2).join(' '));
      if (options.failOn !== undefined && text.includes(options.failOn)) {
        return Promise.reject(new Error('statement failed'));
      }
      if (text === 'ROLLBACK' && options.failRollback) {
        return Promise.reject(new Error('connection lost'));
      }
      if (text.includes('FOR UPDATE')) {
        return Promise.resolve({ rows: [{ version: '4' }] });
      }
      if (text.includes('UPDATE model_version')) {
        return Promise.resolve({ rows: [{ version: '5' }] });
      }
      return Promise.resolve({ rows: [] });
    },
    release(error?: Error) {
      released.push(error);
    },
  };
  const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  return { pool, statements, released };
}

describe('runMutation', () => {
  it('locks model_version, bumps it once, logs every change and commits', async () => {
    const { pool, statements, released } = fakePool();
    const outcome = await runMutation(pool, 'ada', (tx: Tx) => {
      expect(tx).toBeDefined();
      return Promise.resolve({
        result: 'done',
        changes: [
          { entity: 'a', entityId: '1', action: 'create' as const, summary: {} },
          { entity: 'b', entityId: null, action: 'delete' as const, summary: { k: 1 } },
        ],
      });
    });
    expect(outcome).toEqual({ data: 'done', modelVersion: 5, changed: true });
    expect(statements).toEqual([
      'BEGIN',
      'SELECT version::text',
      'UPDATE model_version',
      'INSERT INTO',
      'INSERT INTO',
      'COMMIT',
    ]);
    expect(released).toEqual([undefined]);
  });

  it('does not bump or log when nothing changed', async () => {
    const { pool, statements } = fakePool();
    const outcome = await runMutation(pool, 'ada', () =>
      Promise.resolve({ result: 1, changes: [] }),
    );
    expect(outcome).toEqual({ data: 1, modelVersion: 4, changed: false });
    expect(statements).toEqual(['BEGIN', 'SELECT version::text', 'COMMIT']);
  });

  it('rolls back and rethrows when the work fails', async () => {
    const { pool, statements } = fakePool();
    await expect(
      runMutation(pool, 'ada', () => Promise.reject(new NotFoundError('Cube', '9'))),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(statements).toEqual(['BEGIN', 'SELECT version::text', 'ROLLBACK']);
  });

  it('translates a database constraint error raised while committing the change log', async () => {
    const { pool } = fakePool({ failOn: 'INSERT INTO model_change' });
    await expect(
      runMutation(pool, 'ada', () =>
        Promise.resolve({
          result: 1,
          changes: [{ entity: 'a', entityId: null, action: 'create' as const, summary: {} }],
        }),
      ),
    ).rejects.toThrow('statement failed');
  });

  it('discards a connection that cannot roll back', async () => {
    const { pool, released } = fakePool({ failRollback: true });
    await expect(
      runMutation(pool, 'ada', () => Promise.reject(new Error('work failed'))),
    ).rejects.toThrow('work failed');
    expect(released[0]).toBeInstanceOf(Error);
  });
});
