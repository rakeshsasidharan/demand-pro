import type { MeasureSpec } from './config';
import { streamFor } from './prng';

export interface WeekInfo {
  readonly code: string;
  /** Closed periods hold actuals (D13). */
  readonly closed: boolean;
}

const TWO_PI = Math.PI * 2;

function roundTo(value: number, decimals: number): number {
  const scale = 10 ** decimals;
  const rounded = Math.round(value * scale) / scale;
  return rounded === 0 ? 0 : rounded;
}

function clamp(value: number, spec: MeasureSpec): number {
  const { validation } = spec;
  let result = value;
  if (validation?.min !== undefined && result < validation.min) {
    result = validation.min;
  }
  if (validation?.max !== undefined && result > validation.max) {
    result = validation.max;
  }
  return roundTo(
    validation?.integer === true ? Math.round(result) : result,
    spec.numberFormat.decimals,
  );
}

/**
 * The weekly series of one measure for one intersection. `NaN` means no data (null). Each
 * series draws from its own stream, keyed by cube, measure and intersection index, so values
 * do not depend on the order of intersections, measures or files.
 */
export function generateSeries(
  seed: number,
  cubeCode: string,
  measure: MeasureSpec,
  intersectionIndex: number,
  weeks: readonly WeekInfo[],
  sources: ReadonlyMap<string, Float64Array>,
): Float64Array {
  const rng = streamFor(seed, 'values', cubeCode, measure.code, intersectionIndex);
  const series = new Float64Array(weeks.length);
  const { profile } = measure;

  switch (profile.kind) {
    case 'demand': {
      const base = profile.base.min + (profile.base.max - profile.base.min) * rng.next() ** 3;
      const phase = rng.next() * TWO_PI;
      const growth = profile.trend * (0.5 + rng.next());
      for (let week = 0; week < weeks.length; week += 1) {
        const level =
          base *
          (1 + profile.seasonality * Math.sin((TWO_PI * week) / 52 + phase)) *
          (1 + (growth * week) / 52);
        const noise = Math.max(0, 1 + profile.noise * rng.gaussian());
        const idle = rng.next() < profile.zeroRate;
        series[week] = idle ? 0 : clamp(level * noise, measure);
      }
      break;
    }
    case 'derived': {
      const source = sources.get(profile.from);
      const factor = rng.between(profile.factor.min, profile.factor.max);
      for (let week = 0; week < weeks.length; week += 1) {
        const from = source?.[week] ?? Number.NaN;
        const noise = 1 + profile.noise * rng.gaussian();
        series[week] = Number.isNaN(from) ? Number.NaN : clamp(from * factor * noise, measure);
      }
      break;
    }
    case 'actuals': {
      const source = sources.get(profile.from);
      for (let week = 0; week < weeks.length; week += 1) {
        const from = source?.[week] ?? Number.NaN;
        const noise = 1 + profile.noise * rng.gaussian();
        series[week] =
          weeks[week]?.closed === true && !Number.isNaN(from)
            ? clamp(from * noise, measure)
            : Number.NaN;
      }
      break;
    }
    case 'price': {
      const base = profile.base.min + (profile.base.max - profile.base.min) * rng.next();
      for (let week = 0; week < weeks.length; week += 1) {
        const noise = 1 + profile.noise * rng.gaussian();
        series[week] = clamp(base * (1 + (profile.drift * week) / 52) * noise, measure);
      }
      break;
    }
  }
  return series;
}

/** Cells of a series as CSV fields: fixed decimals, empty for null. */
export function formatSeries(series: Float64Array, decimals: number): string {
  const cells = new Array<string>(series.length);
  for (let week = 0; week < series.length; week += 1) {
    const value = series[week] ?? Number.NaN;
    cells[week] = Number.isNaN(value) ? '' : value.toFixed(decimals);
  }
  return cells.join(',');
}
