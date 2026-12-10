import { generateFixture } from './generate';
import type { DatagenConfigInput } from './config';
import { presetConfig } from './presets';
import { MemorySink } from './sink';

export async function generateInMemory(
  config: DatagenConfigInput = presetConfig('small'),
): Promise<MemorySink> {
  const sink = new MemorySink();
  await generateFixture(config, sink);
  return sink;
}

/** A copy of a fixture with one file's text changed. */
export function mutate(
  source: MemorySink,
  file: string,
  change: (text: string) => string,
): MemorySink {
  const copy = new MemorySink();
  for (const [name, chunks] of source.files) {
    copy.files.set(name, name === file ? [change(chunks.join(''))] : [...chunks]);
  }
  return copy;
}

/** Replaces the first occurrence of `from`, and fails loudly if the fixture has none. */
export function replaceOnce(from: string, to: string): (text: string) => string {
  return (text) => {
    if (!text.includes(from)) {
      throw new Error(`test setup: "${from}" not found`);
    }
    return text.replace(from, to);
  };
}
