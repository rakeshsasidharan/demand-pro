import type { PathStep, RowPath } from '@demandpro/domain';
import type {
  AttributeModelDocument,
  StandardAttributeDimension,
  TimeAttributeDimension,
} from '../model_document/attribute_document';

/** A step of a row path as the cube resolves it: positions instead of ids. */
export interface ResolvedStep {
  readonly attributeId: string;
  /** The cube dimension number the attribute belongs to. */
  readonly dimension: number;
  /** `true` for the dimension's main item; `value` is then a main item position. */
  readonly mainItem: boolean;
  /** The position of the value in the attribute's list, or of the main item in the dimension. */
  readonly value: number;
}

/** A row path that names something the model does not have (`400 invalid_path`, tech spec §8.3). */
export class InvalidPathError extends Error {
  public readonly code = 'invalid_path';

  public constructor(
    message: string,
    public readonly step?: number,
  ) {
    super(message);
    this.name = 'InvalidPathError';
  }
}

interface AttributeColumns {
  readonly attributeId: string;
  readonly dimension: number;
  /** For each main item position, the position of its value in the attribute's list. */
  readonly valueIndex: Int32Array;
  readonly valueIds: readonly string[];
  readonly valueOf: ReadonlyMap<string, number>;
}

/**
 * The shape of one cube in the attribute model, shared by every scenario (tech spec §6.3):
 * main items by position, one value-index column per attribute, the intersections as main item
 * positions sorted by the cube's dimension order, and **value postings**: for every attribute
 * value and every main item, the sorted intersection rows that have it.
 */
export class AttributeCubeStructure {
  public readonly cubeId: string;
  public readonly dimensionIds: readonly string[];
  public readonly timeDimensionId: string;
  public readonly stride: number;
  public readonly rowCount: number;
  public readonly weekCount: number;
  /** Main item positions, row-major (`stride` per row), sorted lexicographically. */
  public readonly positions: Int32Array;
  public readonly rowIds: readonly string[];
  public readonly rowOf: ReadonlyMap<string, number>;
  public readonly weekIds: readonly string[];
  /** Period member id → `[weekLo, weekHi)`. */
  public readonly periodWeeks: ReadonlyMap<string, readonly [number, number]>;
  public readonly mainItemIds: readonly (readonly string[])[];
  private readonly mainItemAttribute: readonly string[];
  private readonly mainItemOf: readonly Map<string, number>[];
  private readonly attributes: ReadonlyMap<string, AttributeColumns>;
  /** Attribute ids of the dimensions this model has that the cube lacks (D15: ignored in paths). */
  private readonly foreign: ReadonlyMap<string, ReadonlySet<string>>;
  private readonly postings = new Map<string, Int32Array>();
  private readonly everyRow: Int32Array;
  private weekOf: Map<string, number> | undefined;

  public constructor(document: AttributeModelDocument, cubeId: string) {
    const cube = document.cubes.find((candidate) => candidate.id === cubeId);
    if (cube === undefined) {
      throw new RangeError(`cube "${cubeId}" does not exist`);
    }
    const time = document.dimensions.find(
      (dimension): dimension is TimeAttributeDimension => dimension.kind === 'time',
    );
    if (time === undefined) {
      throw new RangeError('the model has no time dimension');
    }
    this.cubeId = cubeId;
    this.dimensionIds = cube.dimensionIds;
    this.timeDimensionId = time.id;
    this.stride = cube.dimensionIds.length;
    const standard = cube.dimensionIds.map((id) => {
      const dimension = document.dimensions.find((candidate) => candidate.id === id);
      if (dimension?.kind !== 'standard') {
        throw new RangeError(`cube dimension "${id}" is not a standard dimension`);
      }
      return dimension;
    });

    // Weeks and periods.
    const weeks = time.members.ids
      .map((id, at) => ({ id, at }))
      .filter(({ at }) => time.members.levels[at] === 'week')
      .sort(
        (a, b) =>
          (time.members.startDates[a.at] as string).localeCompare(
            time.members.startDates[b.at] as string,
          ) || a.at - b.at,
      );
    this.weekIds = weeks.map((week) => week.id);
    this.weekCount = weeks.length;
    const starts = weeks.map((week) => time.members.startDates[week.at] as string);
    const firstAtOrAfter = (date: string, strictlyAfter: boolean): number => {
      let low = 0;
      let high = starts.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        const start = starts[middle] as string;
        if (strictlyAfter ? start <= date : start < date) {
          low = middle + 1;
        } else {
          high = middle;
        }
      }
      return low;
    };
    const periods = new Map<string, readonly [number, number]>();
    time.members.ids.forEach((id, at) => {
      periods.set(id, [
        firstAtOrAfter(time.members.startDates[at] as string, false),
        firstAtOrAfter(time.members.endDates[at] as string, true),
      ]);
    });
    this.periodWeeks = periods;

    // Main items, value columns and which attributes belong to which cube dimension.
    this.mainItemIds = standard.map((dimension) => dimension.mainItems.ids);
    this.mainItemAttribute = standard.map((dimension) => dimension.mainItem.attributeId);
    this.mainItemOf = standard.map(
      (dimension) => new Map(dimension.mainItems.ids.map((id, at) => [id, at])),
    );
    const attributes = new Map<string, AttributeColumns>();
    standard.forEach((dimension, d) => {
      for (const attribute of dimension.attributes) {
        attributes.set(attribute.id, {
          attributeId: attribute.id,
          dimension: d,
          valueIndex: dimension.mainItems.valueIndex[attribute.id] as Int32Array,
          valueIds: attribute.values.ids,
          valueOf: new Map(attribute.values.ids.map((id, at) => [id, at])),
        });
      }
    });
    this.attributes = attributes;
    const foreign = new Map<string, ReadonlySet<string>>();
    for (const dimension of document.dimensions) {
      if (dimension.kind === 'standard' && !cube.dimensionIds.includes(dimension.id)) {
        foreign.set(dimension.mainItem.attributeId, new Set(dimension.mainItems.ids));
        for (const attribute of dimension.attributes) {
          foreign.set(attribute.id, new Set(attribute.values.ids));
        }
      }
    }
    this.foreign = foreign;

    // Intersections sorted by their main item positions.
    const count = cube.intersections.ids.length;
    const order = Array.from({ length: count }, (_, at) => at);
    const raw = cube.intersections.members.map((column, d) =>
      column.map((id) => {
        const position = this.mainItemOf[d]?.get(id);
        if (position === undefined) {
          throw new RangeError(`intersection names "${id}", which is not a main item of the cube`);
        }
        return position;
      }),
    );
    order.sort((a, b) => {
      for (let d = 0; d < this.stride; d += 1) {
        const difference = (raw[d]?.[a] as number) - (raw[d]?.[b] as number);
        if (difference !== 0) {
          return difference;
        }
      }
      return 0;
    });
    this.rowCount = count;
    this.positions = new Int32Array(count * this.stride);
    const rowIds: string[] = [];
    const rowOf = new Map<string, number>();
    order.forEach((source, row) => {
      const id = cube.intersections.ids[source] as string;
      rowIds.push(id);
      rowOf.set(id, row);
      for (let d = 0; d < this.stride; d += 1) {
        this.positions[row * this.stride + d] = raw[d]?.[source] as number;
      }
    });
    this.rowIds = rowIds;
    this.rowOf = rowOf;
    this.everyRow = Int32Array.from({ length: count }, (_, row) => row);
    this.buildPostings(standard);
  }

  private buildPostings(standard: readonly StandardAttributeDimension[]): void {
    const { stride, rowCount, positions } = this;
    standard.forEach((dimension, d) => {
      // The main item: one posting per main item.
      const items = dimension.mainItems.ids.length;
      const lists = Array.from({ length: items }, () => [] as number[]);
      for (let row = 0; row < rowCount; row += 1) {
        lists[positions[row * stride + d] as number]?.push(row);
      }
      lists.forEach((list, item) => {
        this.postings.set(postingKey(dimension.mainItem.attributeId, item), Int32Array.from(list));
      });
      for (const attribute of dimension.attributes) {
        const column = dimension.mainItems.valueIndex[attribute.id] as Int32Array;
        const byValue = attribute.values.ids.map(() => [] as number[]);
        for (let row = 0; row < rowCount; row += 1) {
          byValue[column[positions[row * stride + d] as number] as number]?.push(row);
        }
        byValue.forEach((list, value) => {
          this.postings.set(postingKey(attribute.id, value), Int32Array.from(list));
        });
      }
    });
  }

  /** The intersection rows that have a value or main item (empty when none does). */
  public posting(step: ResolvedStep): Int32Array {
    return this.postings.get(postingKey(step.attributeId, step.value)) ?? new Int32Array(0);
  }

  public get allRows(): Int32Array {
    return this.everyRow;
  }

  /** The position of a main item in cube dimension `dimension`, or -1 when it has none. */
  public mainItemPosition(dimension: number, mainItemId: string): number {
    return this.mainItemOf[dimension]?.get(mainItemId) ?? -1;
  }

  /** The attribute id that names the main item of cube dimension `dimension`. */
  public mainItemAttributeOf(dimension: number): string | undefined {
    return this.mainItemAttribute[dimension];
  }

  /** The position of a week, or -1 when the model has no such week. */
  public weekPosition(weekId: string): number {
    this.weekOf ??= new Map(this.weekIds.map((id, at) => [id, at]));
    return this.weekOf.get(weekId) ?? -1;
  }

  /** The value position a main item has for an attribute of its dimension. */
  public valuePosition(attributeId: string, mainItem: number): number {
    const columns = this.attributes.get(attributeId);
    return (columns?.valueIndex[mainItem] as number | undefined) ?? -1;
  }

  /** Whether the row of an intersection satisfies a step. */
  public matches(row: number, step: ResolvedStep): boolean {
    const item = this.positions[row * this.stride + step.dimension] as number;
    return step.mainItem
      ? item === step.value
      : this.valuePosition(step.attributeId, item) === step.value;
  }

  /**
   * Checks a row path against the model and resolves it for this cube. Steps on dimensions the
   * cube lacks are ignored (D15); a step that names no attribute, no value of that attribute,
   * or an attribute twice, throws `InvalidPathError`.
   */
  public resolvePath(path: RowPath): ResolvedStep[] {
    const seen = new Set<string>();
    const steps: ResolvedStep[] = [];
    path.forEach((step: PathStep, at) => {
      if (seen.has(step.attributeId)) {
        throw new InvalidPathError(`attribute ${step.attributeId} appears twice in the path`, at);
      }
      seen.add(step.attributeId);
      const mainDimension = this.mainItemAttribute.indexOf(step.attributeId);
      if (mainDimension >= 0) {
        const item = this.mainItemOf[mainDimension]?.get(step.valueId);
        if (item === undefined) {
          throw new InvalidPathError(
            `${step.valueId} is not a main item of attribute ${step.attributeId}`,
            at,
          );
        }
        steps.push({
          attributeId: step.attributeId,
          dimension: mainDimension,
          mainItem: true,
          value: item,
        });
        return;
      }
      const columns = this.attributes.get(step.attributeId);
      if (columns !== undefined) {
        const value = columns.valueOf.get(step.valueId);
        if (value === undefined) {
          throw new InvalidPathError(
            `${step.valueId} is not a value of attribute ${step.attributeId}`,
            at,
          );
        }
        steps.push({
          attributeId: step.attributeId,
          dimension: columns.dimension,
          mainItem: false,
          value,
        });
        return;
      }
      const other = this.foreign.get(step.attributeId);
      if (other === undefined) {
        throw new InvalidPathError(`attribute ${step.attributeId} does not exist`, at);
      }
      if (!other.has(step.valueId)) {
        throw new InvalidPathError(
          `${step.valueId} is not a value of attribute ${step.attributeId}`,
          at,
        );
      }
    });
    return steps;
  }
}

export function postingKey(attributeId: string, value: number): string {
  return `${attributeId}\u0000${String(value)}`;
}
