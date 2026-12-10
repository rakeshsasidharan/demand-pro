import {
  AggregationSchema,
  MAX_DIMENSION_LEVELS,
  MeasureValidationSchema,
  NumberFormatSchema,
  SpreadFallbackSchema,
  TimeConfigurationSchema,
} from '@demandpro/domain';
import { z } from 'zod';

/** Reserved code of the time dimension in the CSV files (aggregation overrides refer to it). */
export const TIME_DIMENSION_CODE = 'TIME';

const CodeSchema = z
  .string()
  .regex(
    /^[A-Za-z][A-Za-z0-9_-]{0,39}$/,
    'must start with a letter and use letters, digits, _ or -',
  );
/** Free text that ends up in a CSV field: one line only. */
const TextSchema = z
  .string()
  .min(1)
  .refine((value) => !/[\r\n]/.test(value), 'must not contain line breaks');
const RangeSchema = z
  .strictObject({ min: z.number().finite(), max: z.number().finite() })
  .refine((range) => range.min <= range.max, 'min must not be greater than max');

export const LevelSpecSchema = z.strictObject({
  name: TextSchema,
  /** Prefix of the member codes at this level, for example `SKU` gives `SKU-00042`. */
  prefix: z.string().regex(/^[A-Z][A-Z0-9]{0,7}$/),
  /** Average number of children per parent (per root, for the top level). */
  fanOut: z.number().int().min(1).max(100_000),
});
export type LevelSpec = z.infer<typeof LevelSpecSchema>;

export const DimensionSpecSchema = z
  .strictObject({
    code: CodeSchema.refine(
      (code) => code !== TIME_DIMENSION_CODE,
      `"${TIME_DIMENSION_CODE}" is reserved`,
    ),
    name: TextSchema,
    /** Top → leaf. */
    levels: z.array(LevelSpecSchema).min(1).max(MAX_DIMENSION_LEVELS),
    /**
     * How far the number of children may stray from the fan-out, as a fraction: 0 gives every
     * parent exactly `fanOut` children, 0.25 gives between 75% and 125% of it.
     */
    variance: z.number().min(0).max(0.9).default(0),
    /** Writes a small attribute object on every leaf member. */
    attributes: z.boolean().default(true),
  })
  .superRefine((dimension, ctx) => {
    const seen = new Set<string>();
    dimension.levels.forEach((level, index) => {
      if (seen.has(level.prefix)) {
        ctx.addIssue({
          code: 'custom',
          path: ['levels', index, 'prefix'],
          message: `prefix "${level.prefix}" is used by more than one level`,
        });
      }
      seen.add(level.prefix);
    });
  });
export type DimensionSpec = z.infer<typeof DimensionSpecSchema>;

export const MeasureProfileSchema = z.discriminatedUnion('kind', [
  /** Seasonal, trending, noisy demand with occasional zeros. */
  z.strictObject({
    kind: z.literal('demand'),
    /** Average weekly level of an intersection, drawn once per intersection. */
    base: RangeSchema,
    seasonality: z.number().min(0).max(1).default(0.3),
    /** Yearly growth, as a fraction. */
    trend: z.number().min(-0.5).max(1).default(0.05),
    noise: z.number().min(0).max(1).default(0.15),
    /** Share of weeks with no demand at all (stored as 0, not null). */
    zeroRate: z.number().min(0).max(1).default(0.02),
  }),
  /** Another measure of the cube times a random factor, for example a forecast. */
  z.strictObject({
    kind: z.literal('derived'),
    from: CodeSchema,
    factor: RangeSchema,
    noise: z.number().min(0).max(1).default(0.03),
  }),
  /** Another measure's value in closed periods only; open periods stay empty (null). */
  z.strictObject({
    kind: z.literal('actuals'),
    from: CodeSchema,
    noise: z.number().min(0).max(1).default(0.1),
  }),
  /** A slowly drifting price. */
  z.strictObject({
    kind: z.literal('price'),
    base: RangeSchema,
    drift: z.number().min(-0.5).max(0.5).default(0.03),
    noise: z.number().min(0).max(0.2).default(0.01),
  }),
]);
export type MeasureProfile = z.infer<typeof MeasureProfileSchema>;

export const MeasureSpecSchema = z.strictObject({
  code: CodeSchema,
  name: TextSchema,
  /** Override `dimensionId`s hold dimension codes here, and `TIME` for the time dimension. */
  aggregation: AggregationSchema,
  editable: z.boolean(),
  spreadFallback: SpreadFallbackSchema.default('equal'),
  validation: MeasureValidationSchema.optional(),
  numberFormat: NumberFormatSchema,
  profile: MeasureProfileSchema,
});
export type MeasureSpec = z.infer<typeof MeasureSpecSchema>;

export const CubeSpecSchema = z.strictObject({
  code: CodeSchema,
  name: TextSchema,
  /** Dimension codes in cube order; time is implicit. */
  dimensions: z.array(CodeSchema).min(1),
  /** Number of intersections to generate, or `all` for every combination of leaf members. */
  intersections: z.union([z.number().int().min(1), z.literal('all')]),
  measures: z.array(MeasureSpecSchema).min(1),
});
export type CubeSpec = z.infer<typeof CubeSpecSchema>;

export const ScenarioSpecSchema = z.strictObject({
  code: CodeSchema,
  name: TextSchema,
  isDefault: z.boolean(),
});

export const DatagenConfigSchema = z
  .strictObject({
    /** The only source of randomness: one seed always gives byte-identical output. */
    seed: z.number().int().min(0).max(0xffffffff),
    dimensions: z.array(DimensionSpecSchema).min(1),
    time: TimeConfigurationSchema,
    scenarios: z.array(ScenarioSpecSchema).min(1),
    cubes: z.array(CubeSpecSchema).min(1),
    /** Skip the (large) value files and write the model and intersections only. */
    includeValues: z.boolean().default(true),
  })
  .superRefine((config, ctx) => {
    const unique = (values: readonly string[], path: string, label: string): void => {
      const seen = new Set<string>();
      values.forEach((value, index) => {
        if (seen.has(value)) {
          ctx.addIssue({
            code: 'custom',
            path: [path, index],
            message: `duplicate ${label} "${value}"`,
          });
        }
        seen.add(value);
      });
    };
    unique(
      config.dimensions.map((d) => d.code),
      'dimensions',
      'dimension code',
    );
    unique(
      config.cubes.map((c) => c.code),
      'cubes',
      'cube code',
    );
    unique(
      config.scenarios.map((s) => s.code),
      'scenarios',
      'scenario code',
    );
    unique(
      config.cubes.flatMap((c) => c.measures.map((m) => m.code)),
      'cubes',
      'measure code',
    );

    if (config.scenarios.filter((s) => s.isDefault).length !== 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['scenarios'],
        message: 'exactly one scenario must be the default',
      });
    }
    const dimensionCodes = new Set(config.dimensions.map((d) => d.code));
    config.cubes.forEach((cube, cubeIndex) => {
      unique(cube.dimensions, 'cubes', `dimension in cube ${cube.code}`);
      for (const code of cube.dimensions) {
        if (!dimensionCodes.has(code)) {
          ctx.addIssue({
            code: 'custom',
            path: ['cubes', cubeIndex, 'dimensions'],
            message: `unknown dimension "${code}"`,
          });
        }
      }
      const earlier = new Set<string>();
      cube.measures.forEach((measure, measureIndex) => {
        const { profile } = measure;
        const source =
          profile.kind === 'derived' || profile.kind === 'actuals' ? profile.from : undefined;
        if (source !== undefined && !earlier.has(source)) {
          ctx.addIssue({
            code: 'custom',
            path: ['cubes', cubeIndex, 'measures', measureIndex, 'profile', 'from'],
            message: `"${source}" must be a measure listed earlier in cube ${cube.code}`,
          });
        }
        earlier.add(measure.code);
      });
    });
  });

export type DatagenConfig = z.infer<typeof DatagenConfigSchema>;
export type DatagenConfigInput = z.input<typeof DatagenConfigSchema>;
