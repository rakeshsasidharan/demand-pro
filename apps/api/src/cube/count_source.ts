import type { CountSource } from '../event_log/value_counts';
import { decodeDelta } from './cell_delta';
import { baseValueCounts } from './scenario_cubes_machine';

/**
 * The count source of the model-change guards (design §14.3) over the scenario formats: the
 * counts a base carries, and the effects a delta recorded. Neither decodes a cube.
 */
export const scenarioCountSource: CountSource = {
  stateCounts: (body) => baseValueCounts(body),
  deltaEffects: (payload) => decodeDelta(payload).effects,
};
