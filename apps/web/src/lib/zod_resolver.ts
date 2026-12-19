import { get, set, type FieldErrors, type FieldValues, type Resolver } from 'react-hook-form';
import type { z } from 'zod';

/** The domain schemas speak in lower case ("must not be empty"); a field error is a sentence. */
export function asSentence(message: string): string {
  const trimmed = message.trim();
  if (trimmed === '') {
    return 'This value is not valid.';
  }
  const capitalised = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capitalised) ? capitalised : `${capitalised}.`;
}

/**
 * Validates a react-hook-form form with a Zod schema (UI spec §10.5). Each issue becomes the
 * error of the field at its path (`levels.1.name`), the first issue per field winning; an issue
 * about the whole form goes to `root`. On success the form receives the schema's output, so a
 * schema may reshape the form values into the API body.
 */
export function zodResolver<TInput extends FieldValues, TOutput>(
  schema: z.ZodType<TOutput, TInput>,
): Resolver<TInput, unknown, TOutput> {
  return (values) => {
    const result = schema.safeParse(values);
    if (result.success) {
      return { values: result.data, errors: {} };
    }
    const errors: FieldErrors<TInput> = {};
    for (const issue of result.error.issues) {
      const path = issue.path.map(String).join('.') || 'root';
      if (get(errors, path) === undefined) {
        set(errors, path, { type: issue.code, message: asSentence(issue.message) });
      }
    }
    return { values: {}, errors };
  };
}
