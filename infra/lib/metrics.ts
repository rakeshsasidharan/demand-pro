/**
 * Custom CloudWatch metrics the application writes with the Embedded Metric Format. These
 * names must match `apps/api/src/telemetry/emf_metrics.ts`; a test enforces it.
 */
export const METRIC_NAMESPACE = 'DemandPro';

export const CUSTOM_METRICS = {
  coldStart: 'ColdStart',
  snapshotLoad: 'SnapshotLoadDuration',
  catchUpRows: 'CatchUpRows',
  spreadDuration: 'SpreadDuration',
  requestDuration: 'RequestDuration',
  importFailures: 'ImportFailures',
} as const;

/** Warm p95 latency above this many milliseconds raises the alarm (§15.10). */
export const WARM_P95_THRESHOLD_MS = 1000;
/** Lambda error rate above this percentage over 5 minutes raises the alarm (§15.10). */
export const ERROR_RATE_THRESHOLD_PERCENT = 1;
