/**
 * CloudWatch Embedded Metric Format (EMF) metrics (tech spec §15.10).
 *
 * Metrics are written as structured log lines, so in-VPC Lambdas never need a CloudWatch API
 * endpoint. CloudWatch extracts the metrics from the log group. The names, units and
 * dimensions below are the contract with the dashboard and alarms in `infra/`.
 */

export const METRIC_NAMESPACE = 'DemandPro';

export type MetricUnit = 'Milliseconds' | 'Count' | 'None';

export const METRICS = {
  /** 1 on the first invocation of a Lambda instance. */
  coldStart: { name: 'ColdStart', unit: 'Count' },
  /** Time to download, parse and install a cube snapshot. */
  snapshotLoadMs: { name: 'SnapshotLoadDuration', unit: 'Milliseconds' },
  /** Rows applied from Postgres when an instance catches up to the scenario version. */
  catchUpRows: { name: 'CatchUpRows', unit: 'Count' },
  /** Duration of one spread (cell edit) computation. */
  spreadMs: { name: 'SpreadDuration', unit: 'Milliseconds' },
  /** Duration of an API request. Dimension `Resuming` separates database wake-ups. */
  requestMs: { name: 'RequestDuration', unit: 'Milliseconds' },
  /** 1 for every import job that ends in `failed`. */
  importFailure: { name: 'ImportFailures', unit: 'Count' },
} as const satisfies Record<string, { name: string; unit: MetricUnit }>;

export type MetricDefinition = (typeof METRICS)[keyof typeof METRICS];

/** Header the API sets on responses served while the database or cube is still resuming. */
export const RESUMING_HEADER = 'x-demandpro-resuming';

export interface EmfOptions {
  /** Extra dimensions besides `Environment`, e.g. `{ Resuming: 'false' }`. */
  readonly dimensions?: Readonly<Record<string, string>>;
  /** Defaults to the `DEMANDPRO_ENVIRONMENT` variable the CDK sets, or `local`. */
  readonly environment?: string;
  readonly timestamp?: number;
  readonly write?: (line: string) => void;
}

export interface EmfLine {
  readonly _aws: {
    readonly Timestamp: number;
    readonly CloudWatchMetrics: ReadonlyArray<{
      readonly Namespace: string;
      readonly Dimensions: ReadonlyArray<readonly string[]>;
      readonly Metrics: ReadonlyArray<{ readonly Name: string; readonly Unit: MetricUnit }>;
    }>;
  };
  readonly [key: string]: unknown;
}

/** Builds one EMF record. Exported for tests. */
export function buildEmfLine(
  metric: MetricDefinition,
  value: number,
  options: EmfOptions = {},
): EmfLine {
  if (!Number.isFinite(value)) {
    throw new Error(`Metric ${metric.name} needs a finite value, got ${value}`);
  }
  const environment = options.environment ?? process.env['DEMANDPRO_ENVIRONMENT'] ?? 'local';
  const dimensions = { Environment: environment, ...options.dimensions };
  return {
    _aws: {
      Timestamp: options.timestamp ?? Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: METRIC_NAMESPACE,
          Dimensions: [Object.keys(dimensions)],
          Metrics: [{ Name: metric.name, Unit: metric.unit }],
        },
      ],
    },
    ...dimensions,
    [metric.name]: value,
  };
}

/** Writes one metric as a log line. Never throws: telemetry must not fail a request. */
export function emitMetric(
  metric: MetricDefinition,
  value: number,
  options: EmfOptions = {},
): void {
  try {
    const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
    write(JSON.stringify(buildEmfLine(metric, value, options)));
  } catch {
    // Dropping a data point is better than failing the caller.
  }
}

let coldStartReported = false;

/** Emits `ColdStart` once per Lambda instance, on its first invocation. */
export function reportColdStart(options: EmfOptions = {}): boolean {
  if (coldStartReported) {
    return false;
  }
  coldStartReported = true;
  emitMetric(METRICS.coldStart, 1, options);
  return true;
}

/** Test hook: forget that the cold start was reported. */
export function resetColdStartForTests(): void {
  coldStartReported = false;
}

export function recordSnapshotLoad(durationMs: number, options: EmfOptions = {}): void {
  emitMetric(METRICS.snapshotLoadMs, durationMs, options);
}

export function recordCatchUpRows(rows: number, options: EmfOptions = {}): void {
  emitMetric(METRICS.catchUpRows, rows, options);
}

export function recordSpreadDuration(durationMs: number, options: EmfOptions = {}): void {
  emitMetric(METRICS.spreadMs, durationMs, options);
}

export function recordImportFailure(options: EmfOptions = {}): void {
  emitMetric(METRICS.importFailure, 1, options);
}

/** Records an API request. `resuming` requests are excluded from the warm latency alarm. */
export function recordRequestDuration(
  durationMs: number,
  resuming: boolean,
  options: EmfOptions = {},
): void {
  emitMetric(METRICS.requestMs, durationMs, {
    ...options,
    dimensions: { ...options.dimensions, Resuming: resuming ? 'true' : 'false' },
  });
}
