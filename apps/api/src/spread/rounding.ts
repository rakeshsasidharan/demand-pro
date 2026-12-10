/** Values within this many units of an integer are treated as that integer (floating-point noise). */
const SNAP = 1e-7;

/** Round-half-away-from-zero to `decimals` places. Values are finite. */
export function roundToPrecision(value: number, decimals: number): number {
  const scale = 10 ** decimals;
  // 15 significant digits absorb binary noise such as 1.005 × 100 = 100.49999999999999.
  const scaled = Number((Math.abs(value) * scale).toPrecision(15));
  return (Math.sign(value) * Math.round(scaled)) / scale;
}

/**
 * Largest-remainder rounding (tech spec §7.1 step 7, D1d). Rounds every value to `decimals` places
 * so that the rounded values add up to `total` exactly (itself rounded to `decimals` places).
 *
 * Each value is floored in units of `10^-decimals`; the units still missing from the total are then
 * given, one each, to the values with the largest fractional parts (ties go to the lowest index, so
 * the result is deterministic). The caller passes values that add up to `total` before rounding.
 */
export function largestRemainderRound(
  values: Float64Array,
  total: number,
  decimals: number,
): Float64Array {
  const scale = 10 ** decimals;
  const count = values.length;
  const floors = new Float64Array(count);
  const remainders = new Float64Array(count);
  let floorSum = 0;
  for (let index = 0; index < count; index += 1) {
    const scaled = (values[index] as number) * scale;
    const nearest = Math.round(scaled);
    const floor = Math.abs(scaled - nearest) < SNAP ? nearest : Math.floor(scaled);
    floors[index] = floor;
    remainders[index] = scaled - floor > 0 ? scaled - floor : 0;
    floorSum += floor;
  }
  const missing = Math.min(Math.max(Math.round(total * scale) - floorSum, 0), count);
  if (missing > 0 && missing < count) {
    const threshold = Float64Array.from(remainders).sort()[count - missing] as number;
    let left = missing;
    for (let index = 0; index < count; index += 1) {
      if ((remainders[index] as number) > threshold) {
        floors[index] = (floors[index] as number) + 1;
        left -= 1;
      }
    }
    for (let index = 0; index < count && left > 0; index += 1) {
      if (remainders[index] === threshold) {
        floors[index] = (floors[index] as number) + 1;
        left -= 1;
      }
    }
  } else if (missing === count) {
    for (let index = 0; index < count; index += 1) {
      floors[index] = (floors[index] as number) + 1;
    }
  }
  const rounded = new Float64Array(count);
  for (let index = 0; index < count; index += 1) {
    rounded[index] = (floors[index] as number) / scale;
  }
  return rounded;
}
