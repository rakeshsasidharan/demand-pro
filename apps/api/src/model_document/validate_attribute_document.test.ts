import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { AttributeModelDocument, StandardAttributeDimension } from './attribute_document';
import { convertToAttributes } from './convert_attributes';
import { buildDemoDocument } from './test_support';
import {
  validateAttributeDocument,
  validateAttributeTransition,
} from './validate_attribute_document';
import { ModelConstraintError, ModelValidationError, DuplicateError } from '../model/errors';

function base(): AttributeModelDocument {
  return convertToAttributes(buildDemoDocument()).document;
}

function copy(document: AttributeModelDocument): AttributeModelDocument {
  return {
    ...structuredClone({ ...document, dimensions: [] }),
    dimensions: document.dimensions.map((dimension) =>
      dimension.kind === 'time'
        ? structuredClone(dimension)
        : {
            ...structuredClone({ ...dimension, mainItems: undefined }),
            mainItems: {
              ...structuredClone({ ...dimension.mainItems, valueIndex: undefined }),
              valueIndex: Object.fromEntries(
                Object.entries(dimension.mainItems.valueIndex).map(([id, column]) => [
                  id,
                  new Int32Array(column),
                ]),
              ),
            },
          },
    ),
  } as AttributeModelDocument;
}

const product = (document: AttributeModelDocument): StandardAttributeDimension =>
  document.dimensions.find(
    (d) => d.kind === 'standard' && d.code === 'PRODUCT',
  ) as StandardAttributeDimension;

function rejects(
  mutate: (document: AttributeModelDocument) => void,
  message: RegExp,
  kind: unknown = ModelValidationError,
): void {
  const document = copy(base());
  mutate(document);
  let caught: unknown;
  try {
    validateAttributeDocument(document);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(kind as typeof ModelValidationError);
  expect((caught as Error).message).toMatch(message);
}

describe('validateAttributeDocument', () => {
  it('accepts a converted model', () => {
    expect(() => validateAttributeDocument(base())).not.toThrow();
  });

  it('needs one value per attribute for every main item, from the list', () => {
    rejects((d) => {
      const dimension = product(d);
      const attribute = dimension.attributes[0] as StandardAttributeDimension['attributes'][number];
      (dimension.mainItems.valueIndex[attribute.id] as Int32Array)[0] = attribute.values.ids.length;
    }, /exactly one value from the list/);
    rejects((d) => {
      const dimension = product(d);
      const attribute = dimension.attributes[0] as StandardAttributeDimension['attributes'][number];
      (dimension.mainItems.valueIndex[attribute.id] as Int32Array)[0] = -1;
    }, /exactly one value from the list/);
    rejects((d) => {
      const dimension = product(d);
      delete dimension.mainItems.valueIndex[(dimension.attributes[0] as { id: string }).id];
    }, /no value column/);
    rejects((d) => {
      const dimension = product(d);
      dimension.mainItems.valueIndex[(dimension.attributes[0] as { id: string }).id] =
        new Int32Array(1);
    }, /entries for/);
    rejects((d) => {
      product(d).mainItems.valueIndex['999'] = new Int32Array(0);
    }, /does not exist/);
  });

  it('needs a - value in every list', () => {
    rejects((d) => {
      const list = (product(d).attributes[0] as StandardAttributeDimension['attributes'][number])
        .values;
      list.codes[list.codes.indexOf('-')] = 'BLANK';
    }, /no "-" value/);
  });

  it('keeps codes unique per list, and reserves @main', () => {
    rejects(
      (d) => {
        d.dimensions[1] = { ...(d.dimensions[1] as StandardAttributeDimension), code: 'PRODUCT' };
      },
      /dimension code "PRODUCT"/,
      DuplicateError,
    );
    rejects(
      (d) => {
        const dimension = product(d);
        dimension.attributes[1] = {
          ...(dimension.attributes[1] as StandardAttributeDimension['attributes'][number]),
          code: (dimension.attributes[0] as { code: string }).code,
        };
      },
      /attribute code/,
      DuplicateError,
    );
    rejects(
      (d) => {
        (product(d).attributes[0] as { code: string }).code = '@main';
      },
      /reserved for the main item/,
      DuplicateError,
    );
    rejects(
      (d) => {
        const list = (product(d).attributes[0] as StandardAttributeDimension['attributes'][number])
          .values;
        list.codes[1] = list.codes[0] as string;
      },
      /value code/,
      DuplicateError,
    );
    rejects(
      (d) => {
        const { codes } = product(d).mainItems;
        codes[1] = codes[0] as string;
      },
      /main item code/,
      DuplicateError,
    );
  });

  it('allows at most 50 attributes', () => {
    rejects((d) => {
      const dimension = product(d);
      const template = dimension.attributes[0] as StandardAttributeDimension['attributes'][number];
      for (let n = 0; n < 50; n += 1) {
        const id = `a${String(n)}`;
        const values = structuredClone(template.values);
        values.ids = values.ids.map((_, at) => `v${String(n)}-${String(at)}`);
        dimension.attributes.push({
          ...structuredClone(template),
          values,
          id,
          code: `C${String(n)}`,
          name: `N${String(n)}`,
        });
        dimension.mainItems.valueIndex[id] = new Int32Array(dimension.mainItems.ids.length);
      }
    }, /at most 50 attributes/);
  });

  it('checks the worksheet row rules', () => {
    rejects((d) => {
      const worksheet = d.worksheets[0] as AttributeModelDocument['worksheets'][number];
      worksheet.rows.push({
        ...(worksheet.rows[0] as { dimensionId: string; attributeId: string }),
      });
    }, /listed more than once/);
    rejects((d) => {
      (d.worksheets[0] as AttributeModelDocument['worksheets'][number]).rows[0] = {
        dimensionId: (d.dimensions[0] as { id: string }).id,
        attributeId: 'nope',
      };
    }, /is not an attribute of dimension/);
    rejects((d) => {
      (d.worksheets[0] as AttributeModelDocument['worksheets'][number]).defaultView.rowDepth = 99;
    }, /cannot exceed/);
    rejects((d) => {
      const worksheet = d.worksheets[0] as AttributeModelDocument['worksheets'][number];
      worksheet.rows = Array.from({ length: 11 }, (_, n) => ({
        dimensionId: (d.dimensions[0] as { id: string }).id,
        attributeId: String(n),
      }));
    }, /at most 10 row attributes/);
  });

  it('checks cubes and the time tree', () => {
    rejects((d) => {
      (d.cubes[0] as AttributeModelDocument['cubes'][number]).intersections.members[0]![0] = 'nope';
    }, /is not a main item/);
    rejects((d) => {
      const time = d.dimensions.find((x) => x.kind === 'time');
      if (time?.kind === 'time') {
        time.members.parentIds[2] = 'missing';
      }
    }, /parent that does not exist/);
    rejects((d) => {
      d.dimensions = d.dimensions.filter((x) => x.kind !== 'time');
    }, /exactly one time dimension/);
  });

  it('reports shape errors with paths', () => {
    const document = copy(base());
    (document.worksheets[0] as { name: string }).name = '';
    try {
      validateAttributeDocument(document);
      expect.unreachable();
    } catch (error) {
      expect((error as ModelValidationError).details).toMatchObject({
        issues: [{ path: ['worksheets', 0, 'name'] }],
      });
    }
  });

  it('keeps main items with exactly one value for random assignments (property)', () => {
    const document = base();
    const dimension = product(document);
    const attribute = dimension.attributes[0] as StandardAttributeDimension['attributes'][number];
    fc.assert(
      fc.property(fc.integer({ min: -2, max: attribute.values.ids.length + 2 }), (position) => {
        const next = copy(document);
        (product(next).mainItems.valueIndex[attribute.id] as Int32Array)[0] = position;
        const valid = position >= 0 && position < attribute.values.ids.length;
        let ok = true;
        try {
          validateAttributeDocument(next);
        } catch {
          ok = false;
        }
        expect(ok).toBe(valid);
      }),
    );
  });
});

describe('validateAttributeTransition', () => {
  function next(mutate: (document: AttributeModelDocument) => void): AttributeModelDocument {
    const document = copy(base());
    document.modelVersion += 1;
    mutate(document);
    return document;
  }

  it('accepts a model that follows on unchanged', () => {
    expect(() =>
      validateAttributeTransition(
        base(),
        next(() => undefined),
      ),
    ).not.toThrow();
  });

  it('refuses a version that does not follow', () => {
    expect(() => validateAttributeTransition(base(), copy(base()))).toThrow(ModelValidationError);
  });

  it('never lets a code change', () => {
    for (const mutate of [
      (d: AttributeModelDocument) => ((d.dimensions[0] as { code: string }).code = 'OTHER'),
      (d: AttributeModelDocument) =>
        ((product(d).attributes[0] as { code: string }).code = 'OTHER'),
      (d: AttributeModelDocument) => (product(d).mainItems.codes[0] = 'OTHER'),
      (d: AttributeModelDocument) =>
        ((
          product(d).attributes[0] as StandardAttributeDimension['attributes'][number]
        ).values.codes[0] = 'OTHER'),
    ]) {
      expect(() => validateAttributeTransition(base(), next(mutate))).toThrow(
        /cannot change its code/,
      );
    }
  });

  it('blocks deleting an attribute a worksheet uses and a value a main item uses', () => {
    const attribute = (product(base()).attributes[0] as { id: string }).id;
    const worksheetRow = {
      dimensionId: (product(base()) as { id: string }).id,
      attributeId: attribute,
    };
    const before = copy(base());
    (before.worksheets[0] as AttributeModelDocument['worksheets'][number]).rows.unshift(
      worksheetRow,
    );
    const after = copy(before);
    after.modelVersion += 1;
    const dimension = product(after);
    dimension.attributes = dimension.attributes.filter((a) => a.id !== attribute);
    delete dimension.mainItems.valueIndex[attribute];
    expect(() => validateAttributeTransition(before, after)).toThrow(ModelConstraintError);

    const valueless = next((d) => {
      const list = (product(d).attributes[0] as StandardAttributeDimension['attributes'][number])
        .values;
      for (const key of ['ids', 'codes', 'descriptions', 'sortOrders'] as const) {
        (list[key] as unknown[]).splice(0, 1);
      }
    });
    expect(() => validateAttributeTransition(base(), valueless)).toThrow(/is used by main items/);
  });

  it('keeps ids with their dimension, and the horizon only grows', () => {
    const moved = next((d) => {
      const [first, second] = [product(d), d.dimensions[1] as StandardAttributeDimension];
      second.mainItems.ids[0] = first.mainItems.ids[0] as string;
    });
    expect(() => validateAttributeTransition(base(), moved)).toThrow(
      /cannot move to another dimension/,
    );
    const shrunk = next((d) => {
      d.time = { ...d.time, horizonEndYear: d.time.horizonEndYear - 1 };
    });
    expect(() => validateAttributeTransition(base(), shrunk)).toThrow(/horizon can only grow/);
  });
});
