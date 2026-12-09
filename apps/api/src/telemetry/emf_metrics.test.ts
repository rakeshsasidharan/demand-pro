import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildEmfLine,
  emitMetric,
  METRIC_NAMESPACE,
  METRICS,
  recordCatchUpRows,
  recordImportFailure,
  recordRequestDuration,
  recordSnapshotLoad,
  recordSpreadDuration,
  reportColdStart,
  resetColdStartForTests,
  type EmfLine,
} from './emf_metrics';

function capture(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line) => void lines.push(line) };
}

function parse(line: string | undefined): EmfLine {
  return JSON.parse(line ?? '{}') as EmfLine;
}

beforeEach(() => {
  resetColdStartForTests();
});

describe('buildEmfLine', () => {
  it('builds a CloudWatch EMF record with the Environment dimension', () => {
    const line = buildEmfLine(METRICS.spreadMs, 42, { environment: 'prod', timestamp: 1_000 });
    expect(line).toEqual({
      _aws: {
        Timestamp: 1_000,
        CloudWatchMetrics: [
          {
            Namespace: METRIC_NAMESPACE,
            Dimensions: [['Environment']],
            Metrics: [{ Name: 'SpreadDuration', Unit: 'Milliseconds' }],
          },
        ],
      },
      Environment: 'prod',
      SpreadDuration: 42,
    });
  });

  it('adds extra dimensions as one dimension set', () => {
    const line = buildEmfLine(METRICS.requestMs, 12, {
      environment: 'dev',
      dimensions: { Resuming: 'false' },
    });
    expect(line._aws.CloudWatchMetrics[0]?.Dimensions).toEqual([['Environment', 'Resuming']]);
    expect(line['Resuming']).toBe('false');
  });

  it('takes the environment from DEMANDPRO_ENVIRONMENT, falling back to local', () => {
    const previous = process.env['DEMANDPRO_ENVIRONMENT'];
    try {
      process.env['DEMANDPRO_ENVIRONMENT'] = 'staging';
      expect(buildEmfLine(METRICS.coldStart, 1)['Environment']).toBe('staging');
      delete process.env['DEMANDPRO_ENVIRONMENT'];
      expect(buildEmfLine(METRICS.coldStart, 1)['Environment']).toBe('local');
    } finally {
      if (previous === undefined) {
        delete process.env['DEMANDPRO_ENVIRONMENT'];
      } else {
        process.env['DEMANDPRO_ENVIRONMENT'] = previous;
      }
    }
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])('rejects the non-finite value %s', (value) => {
    expect(() => buildEmfLine(METRICS.catchUpRows, value)).toThrow(/finite value/);
  });
});

describe('emitMetric', () => {
  it('writes one JSON line per metric', () => {
    const out = capture();
    emitMetric(METRICS.catchUpRows, 150_000, { environment: 'prod', write: out.write });
    expect(out.lines).toHaveLength(1);
    expect(parse(out.lines[0])['CatchUpRows']).toBe(150_000);
  });

  it('never throws, even when the value is invalid or the writer fails', () => {
    expect(() => emitMetric(METRICS.catchUpRows, Number.NaN)).not.toThrow();
    expect(() =>
      emitMetric(METRICS.catchUpRows, 1, {
        write: () => {
          throw new Error('disk full');
        },
      }),
    ).not.toThrow();
  });
});

describe('metric helpers', () => {
  it('reports a cold start once per instance', () => {
    const out = capture();
    expect(reportColdStart({ environment: 'dev', write: out.write })).toBe(true);
    expect(reportColdStart({ environment: 'dev', write: out.write })).toBe(false);
    expect(out.lines).toHaveLength(1);
    expect(parse(out.lines[0])['ColdStart']).toBe(1);
  });

  it('records snapshot load, catch-up rows, spread duration and import failures', () => {
    const out = capture();
    const options = { environment: 'dev', write: out.write };
    recordSnapshotLoad(1800, options);
    recordCatchUpRows(25, options);
    recordSpreadDuration(7, options);
    recordImportFailure(options);
    expect(out.lines.map((line) => Object.keys(parse(line)).at(-1))).toEqual([
      'SnapshotLoadDuration',
      'CatchUpRows',
      'SpreadDuration',
      'ImportFailures',
    ]);
  });

  it('tags request durations as resuming or warm', () => {
    const out = capture();
    recordRequestDuration(15_000, true, { environment: 'dev', write: out.write });
    recordRequestDuration(80, false, { environment: 'dev', write: out.write });
    expect(parse(out.lines[0])['Resuming']).toBe('true');
    expect(parse(out.lines[1])['Resuming']).toBe('false');
  });

  it('keeps the metric names the infra dashboard and alarms rely on', () => {
    expect(Object.values(METRICS).map((metric) => metric.name)).toEqual([
      'ColdStart',
      'SnapshotLoadDuration',
      'CatchUpRows',
      'SpreadDuration',
      'RequestDuration',
      'ImportFailures',
    ]);
  });
});
