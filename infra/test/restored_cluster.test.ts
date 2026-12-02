import { describe, expect, it } from 'vitest';
import { parseRestoredClusters } from '../lib/config';
import { synthesise, templateFor } from './test_app';

const RESTORED = {
  identifier: 'demandpro-prod-aurora-restored',
  endpoint: 'demandpro-prod-aurora-restored.cluster-abc.us-west-2.rds.amazonaws.com',
  resourceId: 'cluster-ABCDEF1234567890',
  port: 5432,
};

describe('parseRestoredClusters', () => {
  it('returns nothing in normal operation', () => {
    expect(parseRestoredClusters(undefined)).toEqual({});
    expect(parseRestoredClusters('')).toEqual({});
  });

  it('accepts an object or a JSON string and defaults the port', () => {
    const { port, ...withoutPort } = RESTORED;
    expect(port).toBe(5432);
    expect(parseRestoredClusters({ prod: withoutPort })).toEqual({ prod: RESTORED });
    expect(parseRestoredClusters(JSON.stringify({ prod: RESTORED }))).toEqual({ prod: RESTORED });
  });

  it.each([
    ['invalid JSON', '{nope', /valid JSON/],
    ['an array', '[]', /keyed by environment/],
    ['an unknown environment', { qa: RESTORED }, /unknown environment "qa"/],
    [
      'a bad identifier',
      { prod: { ...RESTORED, identifier: 'Bad_Name' } },
      /valid cluster identifier/,
    ],
    [
      'another environment prefix',
      { prod: { ...RESTORED, identifier: 'demandpro-dev-aurora-restored' } },
      /must start with "demandpro-prod-"/,
    ],
    ['a non-RDS endpoint', { prod: { ...RESTORED, endpoint: 'example.com' } }, /RDS endpoint/],
    ['a bad resource ID', { prod: { ...RESTORED, resourceId: 'abc' } }, /cluster-ABC123/],
    ['a bad port', { prod: { ...RESTORED, port: 70000 } }, /valid port/],
  ])('rejects %s', (_label, value, message) => {
    expect(() => parseRestoredClusters(value)).toThrow(message);
  });
});

describe('DataStack pointed at a restored cluster (tech spec §15.11)', () => {
  const restored = synthesise({ restoredClusters: { prod: RESTORED } });

  it('no longer creates a cluster or instance for that environment', () => {
    const data = templateFor(restored.stacks, 'prod', 'data');
    data.resourceCountIs('AWS::RDS::DBCluster', 0);
    data.resourceCountIs('AWS::RDS::DBInstance', 0);
    data.resourceCountIs('AWS::S3::Bucket', 3);
  });

  it('points the Lambdas, alarms and backup at the restored cluster', () => {
    const app = JSON.stringify(templateFor(restored.stacks, 'prod', 'app').toJSON());
    expect(app).toContain(RESTORED.resourceId);
    const alarm = JSON.stringify(templateFor(restored.stacks, 'prod', 'observability').toJSON());
    expect(alarm).toContain('demandpro-prod-aurora-restored');
  });

  it('leaves the other environments untouched', () => {
    for (const env of ['staging', 'dev'] as const) {
      templateFor(restored.stacks, env, 'data').resourceCountIs('AWS::RDS::DBCluster', 1);
    }
  });
});
