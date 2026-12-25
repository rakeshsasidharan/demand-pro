import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface ComposeService {
  image: string;
  ports: string[];
  command?: string[];
}

const compose = parse(
  await readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8'),
) as { services: Record<string, ComposeService> };

const dynamodb = compose.services['dynamodb'];

describe('local DynamoDB (docker-compose.yml)', () => {
  it('defines only the DynamoDB service: PostgreSQL is gone (#153)', () => {
    expect(Object.keys(compose.services)).toEqual(['dynamodb']);
  });

  it('pins DynamoDB Local, the image the integration tests use too', () => {
    expect(dynamodb?.image).toMatch(/^amazon\/dynamodb-local:\d+\.\d+\.\d+$/);
  });

  it('binds only to localhost', () => {
    expect(dynamodb?.ports.length).toBeGreaterThan(0);
    for (const port of dynamodb?.ports ?? []) {
      expect(port).toMatch(/^127\.0\.0\.1:/);
    }
  });

  it('shares its tables between clients and keeps them on a volume', () => {
    expect(dynamodb?.command).toContain('-sharedDb');
    expect(dynamodb?.command).toContain('-dbPath');
  });
});
