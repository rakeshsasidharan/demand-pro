import {
  encodeIntersections,
  encodeMembers,
  type IntersectionsResponse,
  type MembersResponse,
  type ModelResponse,
  type Versions,
  type Worksheet,
  type WorksheetsResponse,
} from '@demandpro/domain';
import { buildDimensionIndex, type DimensionIndex } from '@demandpro/hierarchy';
import type { LogStore } from '../event_log/log_store';
import { NotFoundError } from '../model/errors';
import type { ReadModelService } from '../read/read_service';
import { memberAttributes, type DocumentDimension } from './document';
import { dimensionView } from './document_change';
import { treeModelOf, type LoadedModel, type ModelCache } from './loaded_model';
import { emptyLoadedModel } from './empty_document';

export interface DocumentReadServiceOptions {
  readonly log: LogStore;
  readonly cache: ModelCache;
}

const byNumericId = (a: { id: string }, b: { id: string }): number => Number(a.id) - Number(b.id);

/**
 * The read endpoints over `MODEL/HEAD` and the model document (design §12.2). A request reads
 * the head once; the document of a version is fetched from S3 only the first time this instance
 * sees that version, and every response built from it is kept with it, since a version never
 * changes. The responses are those of the PostgreSQL `ReadService` for the same model.
 */
export class DocumentReadService implements ReadModelService {
  /** The document key of every version this instance has seen on the head. */
  private readonly keys = new Map<number, string>();
  private readonly responses = new WeakMap<LoadedModel, Map<string, unknown>>();

  public constructor(private readonly options: DocumentReadServiceOptions) {}

  /** One `GetItem` on `MODEL/HEAD`. */
  public async currentModelVersion(): Promise<number> {
    const head = await this.options.log.modelHead();
    if (head.modelKey !== undefined) {
      this.remember(head.version, head.modelKey);
    }
    return head.version;
  }

  public getModel(atVersion?: number): Promise<ModelResponse> {
    return this.respond(atVersion, 'model', (model) => {
      const { document } = model;
      const dimensions = [...document.dimensions].sort(
        (a, b) => Number(b.kind === 'time') - Number(a.kind === 'time') || byNumericId(a, b),
      );
      const cubes = [...document.cubes].sort(byNumericId);
      return {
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

  public getMembers(dimensionId: string, atVersion?: number): Promise<MembersResponse> {
    return this.respond(atVersion, `dimension-${dimensionId}`, (model) => ({
      modelVersion: model.document.modelVersion,
      dimensionId,
      members: membersOf(model, dimensionId),
    }));
  }

  public getIntersections(cubeId: string, atVersion?: number): Promise<IntersectionsResponse> {
    return this.respond(atVersion, `cube-${cubeId}`, (model) => {
      const cube = model.document.cubes.find((candidate) => candidate.id === cubeId);
      if (cube === undefined) {
        throw new NotFoundError('Cube', cubeId);
      }
      const indexes: DimensionIndex[] = cube.dimensionIds.map((dimensionId) =>
        buildDimensionIndex(membersOf(model, dimensionId)),
      );
      const stride = cube.dimensionIds.length;
      const { ids, members } = cube.intersections;
      const rows = ids.map((id, row) => ({ id, row })).sort(byNumericId);
      const positions = new Int32Array(rows.length * stride);
      rows.forEach(({ row }, rowIndex) => {
        for (let d = 0; d < stride; d += 1) {
          const index = indexes[d];
          const member = index?.idToIndex.get(members[d]?.[row] as string);
          const position = member === undefined ? undefined : index?.leafLo[member];
          if (position === undefined) {
            throw new RangeError(
              `cube ${cubeId} has an intersection that refers to an unknown member`,
            );
          }
          positions[rowIndex * stride + d] = position;
        }
      });
      return {
        modelVersion: model.document.modelVersion,
        cubeId,
        dimensionIds: [...cube.dimensionIds],
        intersections: encodeIntersections(positions, stride),
      };
    });
  }

  public listWorksheets(
    atVersion?: number,
  ): Promise<{ modelVersion: number; worksheets: WorksheetsResponse }> {
    return this.respond(atVersion, 'worksheets', (model) => ({
      modelVersion: model.document.modelVersion,
      worksheets: [...model.document.worksheets].sort(byNumericId),
    }));
  }

  public getWorksheet(
    id: string,
    atVersion?: number,
  ): Promise<{ modelVersion: number; worksheet: Worksheet }> {
    return this.respond(atVersion, `worksheet-${id}`, (model) => {
      const worksheet = model.document.worksheets.find((candidate) => candidate.id === id);
      if (worksheet === undefined) {
        throw new NotFoundError('Worksheet', id);
      }
      return { modelVersion: model.document.modelVersion, worksheet };
    });
  }

  /** The model epoch and version of the scenario's tail: one strongly consistent read. */
  public async getVersions(scenarioId: string): Promise<Versions> {
    const tail = await this.options.log.tail(scenarioId);
    if (tail === undefined) {
      throw new NotFoundError('Scenario', scenarioId);
    }
    return { model: tail.epoch, scenario: tail.version };
  }

  private remember(version: number, key: string): void {
    this.keys.set(version, key);
    // Only the newest versions are ever asked for again.
    for (const known of this.keys.keys()) {
      if (this.keys.size <= 16) {
        break;
      }
      this.keys.delete(known);
    }
  }

  /**
   * The model at `atVersion`, the version the request already read from the head, or at the
   * current head when the request read none.
   */
  private async model(atVersion: number | undefined): Promise<LoadedModel> {
    const known = atVersion === undefined ? undefined : this.keys.get(atVersion);
    if (atVersion !== undefined && known !== undefined) {
      return treeModelOf(this.options.cache.get(atVersion, known), 'This view');
    }
    const head = await this.options.log.modelHead();
    if (head.modelKey === undefined) {
      return emptyLoadedModel(head.version);
    }
    this.remember(head.version, head.modelKey);
    return treeModelOf(this.options.cache.get(head.version, head.modelKey), 'This view');
  }

  /** Builds a response once per model version and resource. */
  private async respond<T>(
    atVersion: number | undefined,
    resource: string,
    build: (model: LoadedModel) => T,
  ): Promise<T> {
    const model = await this.model(atVersion);
    let built = this.responses.get(model);
    if (built === undefined) {
      built = new Map();
      this.responses.set(model, built);
    }
    if (!built.has(resource)) {
      built.set(resource, build(model));
    }
    return built.get(resource) as T;
  }
}

/** A dimension's members in id order, as `encodeMembers` takes them. */
export function membersOf(model: LoadedModel, dimensionId: string): MembersResponse['members'] {
  const index = model.dimensionIndexById.get(dimensionId);
  const dimension =
    index === undefined ? undefined : (model.document.dimensions[index] as DocumentDimension);
  if (dimension === undefined) {
    throw new NotFoundError('Dimension', dimensionId);
  }
  const { members } = dimension;
  const depthOf = new Map(dimension.levels.map((level) => [level.id, level.depth]));
  const hasChildren = new Set(members.parentIds.filter((id): id is string => id !== null));
  const isTime = dimension.kind === 'time';
  const rows = members.ids.map((id, row) => ({ id, row })).sort(byNumericId);
  return encodeMembers(
    rows.map(({ id, row }) => {
      const levelId = members.levelIds[row] ?? null;
      const depth = levelId === null ? undefined : depthOf.get(levelId);
      const parentId = members.parentIds[row] ?? null;
      return {
        id,
        code: members.codes[row] as string,
        name: members.names[row] as string,
        parentId: parentId ?? undefined,
        // The system root sits above level 0.
        levelIndex: depth === undefined ? 0 : depth + 1,
        sortOrder: members.sortOrders[row] as number,
        isLeaf: !hasChildren.has(id),
        attributes: {
          ...memberAttributes(members, row),
          ...(isTime
            ? {
                startDate: members.startDates?.[row] ?? null,
                endDate: members.endDates?.[row] ?? null,
                status: members.statuses?.[row] ?? null,
              }
            : {}),
        },
      };
    }),
  );
}
