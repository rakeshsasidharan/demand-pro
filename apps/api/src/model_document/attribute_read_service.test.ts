import { AttributeModelResponseSchema, decodeIntersections } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import type { AttributeModelDocument } from './attribute_document';
import { AttributeReadService } from './attribute_read_service';
import { convertToAttributes } from './convert_attributes';
import { buildDemoDocument } from './test_support';

const demo = (): AttributeModelDocument => convertToAttributes(buildDemoDocument()).document;

describe('AttributeReadService', () => {
  it('builds each response once per document and resource', () => {
    const service = new AttributeReadService();
    const document = demo();
    const model = service.getModel(document);
    expect(AttributeModelResponseSchema.safeParse(model).success).toBe(true);
    expect(service.getModel(document)).toBe(model);
    expect(service.getModel({ ...document })).not.toBe(model);
    const [worksheet] = document.worksheets;
    expect(service.listWorksheets(document)).toBe(service.listWorksheets(document));
    expect(service.getWorksheet(document, worksheet?.id ?? '')).toBe(worksheet);
  });

  it('answers intersections in id order as main item positions', () => {
    const document = demo();
    const [cube] = document.cubes;
    if (cube === undefined) {
      throw new Error('the demo has no cube');
    }
    // Reverse the stored order: the payload still comes in id order.
    const reversed: AttributeModelDocument = {
      ...document,
      cubes: [
        {
          ...cube,
          intersections: {
            ids: [...cube.intersections.ids].reverse(),
            members: cube.intersections.members.map((column) => [...column].reverse()),
          },
        },
      ],
    };
    const service = new AttributeReadService();
    expect(decodeIntersections(service.getIntersections(reversed, cube.id).intersections)).toEqual(
      decodeIntersections(service.getIntersections(document, cube.id).intersections),
    );
  });

  it('answers 404 for an unknown cube or worksheet and refuses an inconsistent cube', () => {
    const document = demo();
    const service = new AttributeReadService();
    expect(() => service.getIntersections(document, '999999')).toThrow(/Cube 999999/);
    expect(() => service.getWorksheet(document, '999999')).toThrow(/Worksheet 999999/);
    const [cube] = document.cubes;
    if (cube === undefined) {
      throw new Error('the demo has no cube');
    }
    const time = document.dimensions.find((dimension) => dimension.kind === 'time');
    const onTime: AttributeModelDocument = {
      ...document,
      cubes: [{ ...cube, dimensionIds: [time?.id ?? ''] }],
    };
    expect(() => service.getIntersections(onTime, cube.id)).toThrow(/no standard dimension/);
    const unknown: AttributeModelDocument = {
      ...document,
      cubes: [
        {
          ...cube,
          intersections: {
            ids: cube.intersections.ids.slice(0, 1),
            members: cube.intersections.members.map(() => ['999999']),
          },
        },
      ],
    };
    expect(() => service.getIntersections(unknown, cube.id)).toThrow(/unknown main item/);
  });
});
