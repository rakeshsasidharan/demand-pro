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
    copy.files.delete(FILES.items('PRODUCT'));
    await expectIssue(copy, `${FILES.items('PRODUCT')}:0: file is missing`);
    const noAttributes = mutate(fixture, FILES.cubes, (text) => text);
    noAttributes.files.delete(FILES.attributes);
    await expectIssue(noAttributes, `${FILES.attributes}:0: file is missing`);
    const noValues = mutate(fixture, FILES.cubes, (text) => text);
    noValues.files.delete(FILES.attributeValues);
    await expectIssue(noValues, `${FILES.attributeValues}:0: file is missing`);
  });

  it('reports a wrong header', async () => {
    await expectIssue(
      mutate(fixture, FILES.items('PRODUCT'), replaceOnce('code,name,CATEGORY', 'code,name,GROUP')),
      'header must be',
    );
    await expectIssue(
      mutate(fixture, FILES.attributes, replaceOnce('worksheet_row', 'rows')),
      'header must be',
    );
  });

  it('reports attributes of the main items file that attributes.csv does not list', async () => {
    const without = mutate(fixture, FILES.attributes, (text) =>
      text
        .split('\n')
        .filter((line) => !line.startsWith('PRODUCT,RANK,'))
        .join('\n'),
    );
    const unlisted = mutate(without, FILES.attributeValues, (text) =>
      text
        .split('\n')
        .filter((line) => !line.startsWith('PRODUCT,RANK,'))
        .join('\n'),
    );
    await expectIssue(unlisted, 'header must be');
  });

  it('reports a main item cell whose value is not in the list of its attribute (#264)', async () => {
    await expectIssue(
      mutate(fixture, FILES.attributeValues, (text) =>
        text
          .split('\n')
          .filter((line) => !line.startsWith('PRODUCT,CATEGORY,CATEGORY-01,'))
          .join('\n'),
      ),
      'value "CATEGORY-01" is not in the list of PRODUCT CATEGORY',
    );
  });

  it('reports duplicate main item codes', async () => {
    await expectIssue(
      mutate(
        fixture,
        FILES.items('PRODUCT'),
        (text) => `${text}SKU-001,Again,CATEGORY-01,FAMILY-01,TYPE-01,S1,1,true\n`,
      ),
      'duplicate main item code "SKU-001"',
    );
  });

  it('reports a main item without a code or a name', async () => {
    await expectIssue(
      mutate(
        fixture,
        FILES.items('PRODUCT'),
        (text) => `${text},Nameless,CATEGORY-01,FAMILY-01,TYPE-01,S1,1,true\n`,
      ),
      'code and name are required',
    );
    await expectIssue(
      mutate(
        fixture,
        FILES.items('PRODUCT'),
        (text) => `${text}SKU-X,,CATEGORY-01,FAMILY-01,TYPE-01,S1,1,true\n`,
      ),
      'code and name are required',
    );
  });

  it('reports a row with the wrong number of fields', async () => {
    await expectIssue(
      mutate(fixture, FILES.items('PRODUCT'), (text) => `${text}SKU-X,X,CATEGORY-01\n`),
      'expected 8 fields but found 3',
    );
  });

  it('reports duplicate and reserved codes', async () => {
    await expectIssue(
      mutate(fixture, FILES.dimensions, (text) => `${text}PRODUCT,Again,Product\n`),
      'duplicate dimension code',
    );
    await expectIssue(
      mutate(fixture, FILES.dimensions, (text) => `${text}TIME,Time,Week\n`),
      'reserved',
    );
    await expectIssue(
      mutate(fixture, FILES.dimensions, (text) => `${text}NEW,New,\n`),
      'code, name and main_item are required',
    );
  });

  it('reports problems in the value lists', async () => {
    await expectIssue(
      mutate(fixture, FILES.attributeValues, (text) => `${text}PRODUCT,COLOUR,RED,Red\n`),
      'unknown attribute "COLOUR" in PRODUCT',
    );
    await expectIssue(
      mutate(fixture, FILES.attributeValues, (text) => `${text}PRODUCT,CATEGORY,-,Blank\n`),
      'code and description are required',
    );
    await expectIssue(
      mutate(fixture, FILES.attributeValues, (text) => `${text}PRODUCT,CATEGORY,CATEGORY-09,\n`),
      'code and description are required',
    );
    await expectIssue(
      mutate(
        fixture,
        FILES.attributeValues,
        (text) => `${text}PRODUCT,CATEGORY,CATEGORY-01,Category 01\n`,
      ),
      'duplicate value code "CATEGORY-01" in PRODUCT CATEGORY',
    );
  });

  it('reports attribute problems', async () => {
    await expectIssue(
      mutate(fixture, FILES.attributes, (text) => `${text}NOPE,COLOUR,Colour,false\n`),
      'unknown dimension "NOPE"',
    );
    await expectIssue(
      mutate(fixture, FILES.attributes, (text) => `${text}PRODUCT,CATEGORY,Again,false\n`),
      'duplicate attribute code "CATEGORY"',
    );
    await expectIssue(
      mutate(fixture, FILES.attributes, (text) => `${text}PRODUCT,name,Name,false\n`),
      '"name" cannot be an attribute code',
    );
    await expectIssue(
      mutate(fixture, FILES.attributes, (text) => `${text}PRODUCT,COLOUR,Colour,maybe\n`),
      'worksheet_row (true or false) are required',
    );
    const many = Array.from({ length: 50 }, (_, i) => `PRODUCT,EXTRA-${i},Extra ${i},false`);
    await expectIssue(
      mutate(fixture, FILES.attributes, (text) => `${text}${many.join('\n')}\n`),
      'at most 50',
    );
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
  it('reports an intersection that names a value, not a main item', async () => {
    const lines = fixture.text(FILES.intersections('DEMAND')).split('\n');
    lines[1] = 'CAT-01,SIT-01';
    await expectIssue(
      mutate(fixture, FILES.intersections('DEMAND'), () => lines.join('\n')),
      'unknown main item "CAT-01" in PRODUCT',
    );
  });

  it('reports an unknown code', async () => {
    const lines = fixture.text(FILES.intersections('DEMAND')).split('\n');
    lines[1] = 'SKU-99999,SIT-01';
    await expectIssue(
      mutate(fixture, FILES.intersections('DEMAND'), () => lines.join('\n')),
      'unknown main item "SKU-99999"',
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
    const broken = mutate(fixture, FILES.items('PRODUCT'), (text) =>
      text.replace(/^SKU-\d+,/gm, ''),
    );
    const result = await validateFixture(new MemoryReader(broken), { maxIssues: 5 });
    expect(result.ok).toBe(false);
    expect(result.issues).toHaveLength(5);
    expect(result.truncated).toBe(true);
  });

  it('reports malformed CSV with a line number', async () => {
    await expectIssue(
      mutate(fixture, FILES.items('PRODUCT'), (text) => `${text}SKU-X,"broken\n`),
      /unterminated/,
    );
  });
});
