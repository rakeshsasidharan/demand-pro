import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface ComposeService {
  image: string;
  environment: Record<string, string>;
  ports: string[];
  healthcheck?: { test: string[] };
}

const compose = parse(
  await readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8'),
) as { services: Record<string, ComposeService> };

const postgres = compose.services['postgres'];

describe('local Postgres (docker-compose.yml)', () => {
  it('defines a postgres service', () => {
    expect(postgres).toBeDefined();
  });

  it('uses PostgreSQL 16, matching Aurora PostgreSQL 16 in AWS', () => {
    expect(postgres?.image).toMatch(/^postgres:16([.-]|$)/);
  });

  it('binds only to localhost', () => {
    expect(postgres?.ports.length).toBeGreaterThan(0);
    for (const port of postgres?.ports ?? []) {
      expect(port).toMatch(/^127\.0\.0\.1:/);
    }
  });

  it('has a pg_isready health check so db:up can wait for it', () => {
    expect(postgres?.healthcheck?.test.join(' ')).toContain('pg_isready');
  });

  it('creates the demandpro database and user', () => {
    expect(postgres?.environment).toMatchObject({
      POSTGRES_DB: 'demandpro',
      POSTGRES_USER: 'demandpro',
    });
  });

  it('README connection string matches the default host port and credentials', async () => {
    const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
    const defaultPort = /\$\{DEMANDPRO_DB_PORT:-(\d+)\}/.exec(postgres?.ports[0] ?? '')?.[1];
    const password = postgres?.environment['POSTGRES_PASSWORD'];

    expect(defaultPort).toBeDefined();
    expect(readme).toContain(`postgres://demandpro:${password}@127.0.0.1:${defaultPort}/demandpro`);
  });
});
