/**
 * Tab-separated text for the clipboard (tech spec §10.4, D1e). Copying writes raw values, so
 * what is pasted into a spreadsheet is a number and not a formatted string; an empty cell is an
 * empty string. Pasting reads the same shape, and also what spreadsheets put on the clipboard.
 */

/** One line per row, one tab per column; no trailing newline. */
export function formatTsv(rows: readonly (readonly string[])[]): string {
  return rows.map((row) => row.join('\t')).join('\n');
}

/**
 * The cells of clipboard text. Lines end with `\n` or `\r\n`; one empty line at the end (which
 * spreadsheets add) is dropped. A cell wrapped in double quotes, as spreadsheets write one that
 * holds a tab, a line break or a quote, is read without them. Empty text has no rows.
 */
export function parseTsv(text: string): string[][] {
  if (text === '') {
    return [];
  }
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let atStart = true;
  for (let at = 0; at < text.length; at += 1) {
    const char = text.charAt(at);
    if (quoted) {
      if (char === '"') {
        if (text.charAt(at + 1) === '"') {
          cell += '"';
          at += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"' && atStart) {
      quoted = true;
      atStart = false;
    } else if (char === '\t') {
      row.push(cell);
      cell = '';
      atStart = true;
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text.charAt(at + 1) === '\n') {
        at += 1;
      }
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      atStart = true;
    } else {
      cell += char;
      atStart = false;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}
