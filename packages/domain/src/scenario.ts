import { z } from 'zod';
import { IdSchema } from './primitives';

export const ScenarioSchema = z.strictObject({
  id: IdSchema,
  name: z.string().min(1, 'must not be empty'),
  isDefault: z.boolean(),
  status: z.enum(['active', 'archived']),
});
export type Scenario = z.infer<typeof ScenarioSchema>;
