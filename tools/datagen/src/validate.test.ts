import { beforeAll, describe, expect, it } from 'vitest';
import { FILES } from './formats';
import type { MemorySink } from './sink';
import { generateInMemory, mutate, replaceOnce } from './test_helpers';
import { MemoryReader, validateFixture } from './validate';

let fixture: MemorySink;

beforeAll(async () => {
  fixture = await generateInMemory();
});

async function problems(sink: MemorySink): Promise<string[]> {
  const result = await validateFixture(new MemoryReader(sink));
  return result.issues.map((issue) => `${issue.file}:${issue.line}: ${issue.message}`);
}

async function expectIssue(sink: MemorySink, fragment: string | RegExp): Promise<void> {
  const found = await problems(sink);
  expect(
    found.some((issue) =>
      typeof fragment === 'string' ? issue.includes(fragment) : fragment.test(issue),
    ),
    found.join('\n'),
  ).toBe(true);
}

describe('validateFixture on generated data', () => {
  it('accepts a generated fixture and counts what it read', async () => {
    const result = await validateFixture(new MemoryReader(fixture));
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(false);
    expect(result.stats.dimensions).toBe(2);
    expect(result.stats.intersections).toBeGreaterThan(1000);
    expect(result.stats.valueRows).toBe(1000 * 4 + (result.stats.intersections - 1000));
  });
});

describe('validateFixture: model rules', () => {
  it('reports a missing file', async () => {
    const copy = mutate(fixture, FILES.cubes, (text) => text);
    copy.files.delete(FILES.members);
    await expectIssue(copy, `${FILES.members}:0: file is missing`);
  });

  it('reports a wrong header', async () => {
    await expectIssue(
      mutate(fixture, FILES.members, replaceOnce('parent_code', 'parent')),
      'header must be',
    );
  });

  it('reports an orphan parent', async () => {
    await expectIssue(
      mutate(
        fixture,
        FILES.members,
        replaceOnce('PRODUCT,FAM-01,Family 01,CAT-01', 'PRODUCT,FAM-01,Family 01,CAT-99'),
      ),
      'orphan: parent "CAT-99"',
    );
  });

  it('reports a cycle', async () => {
    const text = fixture.text(FILES.members);
    const lines = text.split('\n');
    // CAT-01 (depth 0) becomes a child of its own descendant TYP-01 (depth 2).
    const index = lines.findIndex((line) => line.startsWith('PRODUCT,CAT-01,'));
    lines[index] = 'PRODUCT,CAT-01,Category 01,TYP-01,0,1,';
    await expectIssue(
      mutate(fixture, FILES.members, () => lines.join('\n')),
      'cycle',
    );
  });

  it('reports level and depth inconsistencies', async () => {
    await expectIssue(
      mutate(
        fixture,
        FILES.members,
        replaceOnce('PRODUCT,FAM-01,Family 01,CAT-01,1,1,', 'PRODUCT,FAM-01,Family 01,CAT-01,2,1,'),
      ),
      /has depth 2 but its parent/,
    );
    await expectIssue(
      mutate(
        fixture,
        FILES.members,
        replaceOnce('PRODUCT,CAT-01,Category 01,,0,1,', 'PRODUCT,CAT-01,Category 01,,1,1,'),
      ),
      'is a child of the root but has depth 1',
    );
    await expectIssue(
      mutate(
        fixture,
        FILES.members,
        replaceOnce('PRODUCT,CAT-01,Category 01,,0,1,', 'PRODUCT,CAT-01,Category 01,,9,1,'),
      ),
      'is not a level of PRODUCT',
    );
  });

  it('reports duplicate and reserved codes', async () => {
    await expectIssue(
      mutate(fixture, FILES.members, (text) => `${text}PRODUCT,CAT-01,Again,,0,9,\n`),
      'duplicate member code "CAT-01"',
    );
    await expectIssue(
      mutate(fixture, FILES.members, (text) => `${text}PRODUCT,ALL,Root,,0,9,\n`),
      'system root',
    );
    await expectIssue(
      mutate(fixture, FILES.dimensions, (text) => `${text}PRODUCT,Again\n`),
      'duplicate dimension code',
    );
    await expectIssue(
      mutate(fixture, FILES.dimensions, (text) => `${text}TIME,Time\n`),
      'reserved',
    );
  });

  it('reports an unknown dimension, bad attributes and a bad sort order', async () => {
    await expectIssue(
      mutate(fixture, FILES.members, (text) => `${text}NOPE,X-1,X,,0,1,\n`),
      'unknown dimension "NOPE"',
    );
    await expectIssue(
      mutate(
        fixture,
        FILES.members,
        replaceOnce(
          'PRODUCT,CAT-01,Category 01,,0,1,',
          'PRODUCT,CAT-01,Category 01,,0,1,"{""a"":{""b"":1}}"',
        ),
      ),
      'attributes must be a JSON object of scalar values',
    );
    await expectIssue(
      mutate(
        fixture,
        FILES.members,
        replaceOnce('PRODUCT,CAT-01,Category 01,,0,1,', 'PRODUCT,CAT-01,Category 01,,0,first,'),
      ),
      'sort_order must be a whole number',
    );
  });

  it('reports level problems', async () => {
    await expectIssue(
      mutate(fixture, FILES.levels, replaceOnce('PRODUCT,1,Family', 'PRODUCT,3,Family')),
      'depths 0, 1, 2',
    );
    await expectIssue(
      mutate(fixture, FILES.levels, (text) => `${text}NOPE,0,Level\n`),
      'unknown dimension',
    );
    const eleven = Array.from({ length: 11 }, (_, i) => `PRODUCT,${i},L${i}`).join('\n');
    const copy = mutate(
      fixture,
      FILES.levels,
      (text) => `${text.split('\n')[0]}\n${eleven}\nLOCATION,0,Region\n`,
    );
    await expectIssue(copy, 'between 1 and 10 levels');
  });

  it('reports a bad time configuration', async () => {
    await expectIssue(
      mutate(fixture, FILES.time, replaceOnce('gregorian_iso', 'fiscal_445')),
      'fiscalYearStart',
    );
    await expectIssue(
      mutate(fixture, FILES.time, replaceOnce(',2026,', ',2020,')),
      'horizonEndYear',
    );
  });

  it('reports scenario problems', async () => {
    await expectIssue(
      mutate(
        fixture,
        FILES.scenarios,
        replaceOnce('WORKING,Working Forecast,false', 'WORKING,Working Forecast,true'),
      ),
      'exactly one scenario',
    );
    await expectIssue(
      mutate(fixture, FILES.scenarios, (text) => `${text}BASELINE,Again,false\n`),
      'duplicate scenario code',
    );
    await expectIssue(
      mutate(fixture, FILES.scenarios, (text) => `${text}X,Y,maybe\n`),
      'is_default',
    );
  });

  it('reports cube and measure problems', async () => {
    await expectIssue(
      mutate(fixture, FILES.cubes, replaceOnce('PRODUCT|LOCATION', 'PRODUCT|NOPE')),
      'unknown dimension "NOPE"',
    );
    await expectIssue(
      mutate(fixture, FILES.cubes, replaceOnce('PRODUCT|LOCATION', 'PRODUCT|PRODUCT')),
      'listed more than once',
    );
    await expectIssue(
      mutate(fixture, FILES.measures, replaceOnce('DEMAND,P50', 'NOPE,P50')),
      'unknown cube "NOPE"',
    );
    await expectIssue(
      mutate(
        fixture,
        FILES.measures,
        replaceOnce('"{""default"":""sum""}"', '"{""default"":""mean""}"'),
      ),
      'invalid',
    );
    await expectIssue(
      mutate(
        fixture,
        FILES.measures,
        replaceOnce(
          '"{""default"":""average"",""overrides"":[{""dimensionId"":""TIME"",""rule"":""last""}]}"',
          '"{""default"":""average"",""overrides"":[{""dimensionId"":""LOCATION"",""rule"":""last""}]}"',
        ),
      ),
      'not a dimension of cube "PRICING"',
    );
  });
});

describe('validateFixture: intersections', () => {
  it('reports an intersection that points to a non-leaf member', async () => {
    const lines = fixture.text(FILES.intersections('DEMAND')).split('\n');
    lines[1] = 'CAT-01,SIT-01';
    await expectIssue(
      mutate(fixture, FILES.intersections('DEMAND'), () => lines.join('\n')),
      'member "CAT-01" of PRODUCT is not a leaf',
    );
  });

  it('reports an unknown code', async () => {
    const lines = fixture.text(FILES.intersections('DEMAND')).split('\n');
    lines[1] = 'SKU-99999,SIT-01';
    await expectIssue(
      mutate(fixture, FILES.intersections('DEMAND'), () => lines.join('\n')),
      'unknown member "SKU-99999"',
    );
  });

  it('reports a duplicate intersection and a wrong header', async () => {
    const lines = fixture.text(FILES.intersections('DEMAND')).split('\n');
    lines[2] = lines[1]!;
    await expectIssue(
      mutate(fixture, FILES.intersections('DEMAND'), () => lines.join('\n')),
      'duplicate intersection',
    );
    await expectIssue(
      mutate(
        fixture,
        FILES.intersections('DEMAND'),
        replaceOnce('PRODUCT,LOCATION', 'LOCATION,PRODUCT'),
      ),
      'header must be',
    );
  });

  it('reports a row with the wrong number of fields', async () => {
    await expectIssue(
      mutate(fixture, FILES.intersections('DEMAND'), (text) => `${text}SKU-01\n`),
      'expected 2 fields',
    );
  });
});

describe('validateFixture: values', () => {
  const valuesFile = FILES.values('DEMAND');
  const firstRow = (): string[] => fixture.text(valuesFile).split('\n');

  it('reports a header that does not list the horizon weeks', async () => {
    await expectIssue(mutate(fixture, valuesFile, replaceOnce('Y2025-W02,', '')), 'header must be');
  });

  it('reports an unknown scenario, an unknown measure and a measure of another cube', async () => {
    await expectIssue(
      mutate(fixture, valuesFile, replaceOnce('BASELINE,UNCONSTRAINED', 'NOPE,UNCONSTRAINED')),
      'unknown scenario "NOPE"',
    );
    await expectIssue(
      mutate(fixture, valuesFile, replaceOnce('BASELINE,UNCONSTRAINED', 'BASELINE,GHOST')),
      'does not belong to cube DEMAND',
    );
    await expectIssue(
      mutate(
        fixture,
        valuesFile,
        replaceOnce('BASELINE,UNCONSTRAINED', 'BASELINE,AVG_SELLING_PRICE'),
      ),
      'does not belong to cube DEMAND',
    );
  });

  it('reports values for an intersection that does not exist', async () => {
    const lines = firstRow();
    const fields = lines[1]!.split(',');
    fields[2] = 'SKU-99999';
    lines[1] = fields.join(',');
    await expectIssue(
      mutate(fixture, valuesFile, () => lines.join('\n')),
      'no such intersection SKU-99999',
    );
  });

  it('reports a duplicate row', async () => {
    const lines = firstRow();
    lines[5] = lines[1]!;
    await expectIssue(
      mutate(fixture, valuesFile, () => lines.join('\n')),
      'duplicate row for',
    );
  });

  it('reports non-numeric cells, wrong widths, validation breaks and extra decimals', async () => {
    const withCell =
      (cell: string) =>
      (text: string): string => {
        const lines = text.split('\n');
        const fields = lines[1]!.split(',');
        fields[10] = cell;
        lines[1] = fields.join(',');
        return lines.join('\n');
      };
    await expectIssue(mutate(fixture, valuesFile, withCell('abc')), 'is not a number');
    await expectIssue(
      mutate(fixture, valuesFile, withCell('-5')),
      'breaks the validation of UNCONSTRAINED',
    );
    await expectIssue(
      mutate(fixture, valuesFile, withCell('1.5')),
      /has more than 0 decimals|breaks the validation/,
    );
    await expectIssue(
      mutate(fixture, valuesFile, (text) => `${text}BASELINE,P50,SKU-01,SIT-01,1,2\n`),
      'expected 109 fields',
    );
    const price = (text: string): string => text.replace(/,(\d+\.\d{2})(,|\n)/, ',$1' + '5$2');
    await expectIssue(mutate(fixture, FILES.values('PRICING'), price), 'more than 2 decimals');
  });

  it('allows a fixture without value files', async () => {
    const copy = mutate(fixture, valuesFile, (text) => text);
    copy.files.delete(valuesFile);
    copy.files.delete(FILES.values('PRICING'));
    expect(await problems(copy)).toEqual([]);
  });
});

describe('validateFixture: reporting', () => {
  it('caps the number of issues and says so', async () => {
    const broken = mutate(fixture, FILES.members, (text) =>
      text.replace(/,[A-Z]{3}-\d+,\d,\d+,/g, ',NOPE-1,1,1,'),
    );
    const result = await validateFixture(new MemoryReader(broken), { maxIssues: 5 });
    expect(result.ok).toBe(false);
    expect(result.issues).toHaveLength(5);
    expect(result.truncated).toBe(true);
  });

  it('reports malformed CSV with a line number', async () => {
    await expectIssue(
      mutate(fixture, FILES.members, (text) => `${text}PRODUCT,"broken\n`),
      /unterminated/,
    );
  });
});
