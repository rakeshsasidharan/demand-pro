/**
 * Minimal RFC 4180 CSV for the import files (the fixture contract of tools/datagen): comma
 * separated, a header row, double quotes where a field needs them. Fields never contain line
 * breaks, so a file is read one line at a time and every line keeps its file line number.
 */

export function csvField(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }
  const text = typeof value === 'string' ? value : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvRow(
  fields: ReadonlyArray<string | number | boolean | null | undefined>,
): string {
  return fields.map(csvField).join(',');
}

/** Splits one CSV line into fields. Throws an Error with a readable message on bad quoting. */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let index = 0;
  const length = line.length;
  for (;;) {
    if (line[index] === '"') {
      let value = '';
      index += 1;
      for (;;) {
        if (index >= length) {
          throw new Error('unterminated quoted field');
        }
        const char = line[index];
        if (char === '"') {
          if (line[index + 1] === '"') {
            value += '"';
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        value += char;
        index += 1;
      }
      fields.push(value);
      if (index >= length) {
        return fields;
      }
      if (line[index] !== ',') {
        throw new Error('unexpected text after a quoted field');
      }
      index += 1;
    } else {
      const end = line.indexOf(',', index);
      if (end === -1) {
        fields.push(line.slice(index));
        return fields;
      }
      fields.push(line.slice(index, end));
      index = end + 1;
    }
    if (index >= length) {
      fields.push('');
      return fields;
    }
  }
}
