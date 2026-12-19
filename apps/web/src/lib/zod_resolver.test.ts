import type { FieldValues, ResolverOptions } from 'react-hook-form';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { asSentence, zodResolver } from './zod_resolver';

/** What react-hook-form passes a resolver; its type follows the form being checked. */
const options = <T extends FieldValues>() =>
  ({ fields: {}, shouldUseNativeValidation: false }) as ResolverOptions<T>;

const Schema = z
  .object({
    name: z.string().trim().min(1, 'must not be empty'),
    levels: z.array(z.object({ name: z.string().min(1, 'must not be empty') })).min(1),
  })
  .refine((value) => value.name !== 'taken', { message: 'that name is taken', path: [] })
  .transform((value) => ({ name: value.name, levels: value.levels.map((level) => level.name) }));

describe('asSentence', () => {
  it('capitalises and ends with a full stop once', () => {
    expect(asSentence('must not be empty')).toBe('Must not be empty.');
    expect(asSentence('Already done.')).toBe('Already done.');
    expect(asSentence('   ')).toBe('This value is not valid.');
  });
});

describe('zodResolver', () => {
  const resolver = zodResolver(Schema);

  it('hands the form the schema output on success', async () => {
    const result = await resolver(
      { name: ' Region ', levels: [{ name: 'Country' }] },
      undefined,
      options(),
    );
    expect(result).toEqual({ values: { name: 'Region', levels: ['Country'] }, errors: {} });
  });

  it('puts each issue on the field at its path, nested ones included', async () => {
    const result = await resolver(
      { name: '', levels: [{ name: 'Country' }, { name: '' }] },
      undefined,
      options(),
    );
    expect(result.values).toEqual({});
    expect(result.errors).toMatchObject({
      name: { message: 'Must not be empty.', type: 'too_small' },
      levels: [undefined, { name: { message: 'Must not be empty.' } }],
    });
  });

  it('keeps the first issue of a field and sends form-wide issues to root', async () => {
    const twice = zodResolver(
      z.object({
        code: z
          .string()
          .min(2, 'too short')
          .regex(/^[A-Z]+$/, 'upper case only'),
      }),
    );
    expect((await twice({ code: 'a' }, undefined, options())).errors).toMatchObject({
      code: { message: 'Too short.' },
    });
    const taken = await resolver({ name: 'taken', levels: [{ name: 'A' }] }, undefined, options());
    expect(taken.errors).toMatchObject({ root: { message: 'That name is taken.' } });
  });
});
