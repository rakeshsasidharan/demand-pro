import {
  ATTRIBUTE_READ_FORMAT,
  encodeIntersections,
  type AttributeIntersectionsResponse,
  type AttributeModelDimension,
  type AttributeModelResponse,
  type AttributeWorksheet,
} from '@demandpro/domain';
import { NotFoundError } from '../model/errors';
import type { AttributeDocumentDimension, AttributeModelDocument } from './attribute_document';

const byNumericId = (a: { id: string }, b: { id: string }): number => Number(a.id) - Number(b.id);

/** A dimension as `GET /model` answers it: attributes name their dimension (tech spec §4.2). */
function dimensionView(dimension: AttributeDocumentDimension): AttributeModelDimension {
  if (dimension.kind === 'time') {
    return { id: dimension.id, code: dimension.code, name: dimension.name, kind: 'time' };
  }
  return {
    id: dimension.id,
    code: dimension.code,
    name: dimension.name,
    kind: 'standard',
    mainItem: { ...dimension.mainItem },
    // In the order of the main items payload's `attributes`.
    attributes: dimension.attributes.map((attribute) => ({
      id: attribute.id,
      dimensionId: dimension.id,
      code: attribute.code,
      name: attribute.name,
    })),
  };
}

/**
 * The read endpoints of tech spec §8.1 on a model in the attribute format (D27): `GET /model`,
 * `GET /cubes/:id/intersections` and the worksheets. The routes hand in the head document they
 * read; a document never changes, so each response is built once per document and resource and
 * kept with the document.
 */
export class AttributeReadService {
  private readonly responses = new WeakMap<AttributeModelDocument, Map<string, unknown>>();

  /**
   * The model's dimensions (time first, then by id) with their main item name and attributes,
   * the cubes, the measures in cube order, the time configuration and the scenarios.
   */
  public getModel(document: AttributeModelDocument): AttributeModelResponse {
    return this.respond(document, 'model', () => {
      const dimensions = [...document.dimensions].sort(
        (a, b) => Number(b.kind === 'time') - Number(a.kind === 'time') || byNumericId(a, b),
      );
      const cubes = [...document.cubes].sort(byNumericId);
      return {
        format: ATTRIBUTE_READ_FORMAT,
        modelVersion: document.modelVersion,
        dimensions: dimensions.map(dimensionView),
        cubes: cubes.map((cube) => ({
          id: cube.id,
          code: cube.code,
          name: cube.name,
          dimensionIds: [...cube.dimensionIds],
        })),
        measures: cubes.flatMap((cube) =>
          document.measures.filter((measure) => measure.cubeId === cube.id).sort(byNumericId),
        ),
        timeConfiguration: document.time,
        scenarios: [...document.scenarios].sort(byNumericId).map((scenario) => ({
          id: scenario.id,
          code: scenario.code,
          name: scenario.name,
          isDefault: scenario.isDefault,
          status: scenario.status,
        })),
      };
    });
  }

  /**
   * A cube's intersections in id order, each as the positions of its main items in the main
   * items lists of `GET /dimensions/:id/members` (§8.2), one per cube dimension.
   */
  public getIntersections(
    document: AttributeModelDocument,
    cubeId: string,
  ): AttributeIntersectionsResponse {
    return this.respond(document, `cube-${cubeId}`, () => {
      const cube = document.cubes.find((candidate) => candidate.id === cubeId);
      if (cube === undefined) {
        throw new NotFoundError('Cube', cubeId);
      }
      const positionOf = cube.dimensionIds.map((dimensionId) => {
        const dimension = document.dimensions.find((candidate) => candidate.id === dimensionId);
        if (dimension?.kind !== 'standard') {
          throw new RangeError(
            `cube ${cubeId} names ${dimensionId}, which is no standard dimension`,
          );
        }
        return new Map(dimension.mainItems.ids.map((id, at) => [id, at]));
      });
      const stride = cube.dimensionIds.length;
      const { ids, members } = cube.intersections;
      const rows = ids.map((id, row) => ({ id, row })).sort(byNumericId);
      const positions = new Int32Array(rows.length * stride);
      rows.forEach(({ row }, rowIndex) => {
        for (let d = 0; d < stride; d += 1) {
          const position = positionOf[d]?.get(members[d]?.[row] as string);
          if (position === undefined) {
            throw new RangeError(
              `cube ${cubeId} has an intersection that refers to an unknown main item`,
            );
          }
          positions[rowIndex * stride + d] = position;
        }
      });
      return {
        modelVersion: document.modelVersion,
        cubeId,
        dimensionIds: [...cube.dimensionIds],
        intersections: encodeIntersections(positions, stride),
      };
    });
  }

  /** The worksheet definitions in id order, each with its row attributes (D28). */
  public listWorksheets(document: AttributeModelDocument): AttributeWorksheet[] {
    return this.respond(document, 'worksheets', () => [...document.worksheets].sort(byNumericId));
  }

  public getWorksheet(document: AttributeModelDocument, id: string): AttributeWorksheet {
    return this.respond(document, `worksheet-${id}`, () => {
      const worksheet = document.worksheets.find((candidate) => candidate.id === id);
      if (worksheet === undefined) {
        throw new NotFoundError('Worksheet', id);
      }
      return worksheet;
    });
  }

  /** Builds a response once per document and resource. */
  private respond<T>(document: AttributeModelDocument, resource: string, build: () => T): T {
    let built = this.responses.get(document);
    if (built === undefined) {
      built = new Map();
      this.responses.set(document, built);
    }
    if (!built.has(resource)) {
      built.set(resource, build());
    }
    return built.get(resource) as T;
  }
}
