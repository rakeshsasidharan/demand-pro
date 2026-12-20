import type {
  CopyScenario,
  CreateCube,
  CreateDimension,
  CreateLevel,
  CreateMeasure,
  CreateMember,
  CreateScenario,
  CreateWorksheet,
  Dimension,
  GenerateIntersections,
  MeasureDefinition,
  Member,
  ReorderLevels,
  ReorderMembers,
  TimeConfiguration,
  UpdateCube,
  UpdateDimension,
  UpdateMeasure,
  UpdateMember,
  UpdateScenario,
  UpdateWorksheet,
  Worksheet,
} from '@demandpro/domain';
import type pg from 'pg';
import {
  createCube,
  deleteCube,
  generateIntersections,
  updateCube,
  type CubeView,
  type GenerateIntersectionsResult,
} from './cubes';
import {
  addLevel,
  createDimension,
  deleteDimension,
  deleteLevel,
  renameLevel,
  reorderLevels,
  updateDimension,
} from './dimensions';
import { createMeasure, deleteMeasure, updateMeasure } from './measures';
import { createMember, deleteMember, reorderMembers, updateMember } from './members';
import {
  copyScenario,
  createScenario,
  updateScenario,
  type CopyScenarioResult,
  type ScenarioView,
} from './scenarios';
import { updateTimeConfiguration, type TimeConfigurationResult } from './time_configuration';
import {
  runMutation,
  type Mutated,
  type ModelServiceOptions,
  type MutationOutcome,
  type Tx,
} from './transaction';
import { createWorksheet, deleteWorksheet, updateWorksheet } from './worksheets';

/**
 * Server-side model administration (tech spec §4.5, §8.1 admin, D7, D16).
 *
 * Every method is one transaction: it validates the change against D16, applies it, increments
 * `model_version`, writes the change log and, after the commit, asks for a fresh cube snapshot
 * (#43). A change that is rejected, or that changes nothing, leaves `model_version` alone.
 */
export class ModelService {
  private readonly isRegistered: (name: string) => boolean;

  constructor(
    private readonly pool: pg.Pool,
    private readonly options: ModelServiceOptions = {},
  ) {
    this.isRegistered = options.isCustomAggregatorRegistered ?? (() => false);
  }

  private async mutate<T>(
    actor: string,
    reason: string,
    work: (tx: Tx) => Promise<MutationOutcome<T>>,
  ): Promise<Mutated<T>> {
    const outcome = await runMutation(this.pool, actor, work);
    if (outcome.changed && this.options.snapshots !== undefined) {
      try {
        await this.options.snapshots.requestSnapshot({
          modelVersion: outcome.modelVersion,
          reason,
        });
      } catch (error) {
        // The change is committed; the cube reloads from the database on the next version check.
        this.options.onSnapshotError?.(error);
      }
    }
    return { data: outcome.data, modelVersion: outcome.modelVersion };
  }

  // Dimensions and levels
  createDimension(actor: string, input: CreateDimension): Promise<Mutated<Dimension>> {
    return this.mutate(actor, 'dimension.create', (tx) => createDimension(tx, input));
  }
  updateDimension(actor: string, id: string, input: UpdateDimension): Promise<Mutated<Dimension>> {
    return this.mutate(actor, 'dimension.update', (tx) => updateDimension(tx, id, input));
  }
  deleteDimension(actor: string, id: string): Promise<Mutated<null>> {
    return this.mutate(actor, 'dimension.delete', (tx) => deleteDimension(tx, id));
  }
  addLevel(actor: string, dimensionId: string, input: CreateLevel): Promise<Mutated<Dimension>> {
    return this.mutate(actor, 'level.create', (tx) => addLevel(tx, dimensionId, input));
  }
  renameLevel(
    actor: string,
    dimensionId: string,
    levelId: string,
    name: string,
  ): Promise<Mutated<Dimension>> {
    return this.mutate(actor, 'level.update', (tx) => renameLevel(tx, dimensionId, levelId, name));
  }
  deleteLevel(actor: string, dimensionId: string, levelId: string): Promise<Mutated<Dimension>> {
    return this.mutate(actor, 'level.delete', (tx) => deleteLevel(tx, dimensionId, levelId));
  }
  reorderLevels(
    actor: string,
    dimensionId: string,
    input: ReorderLevels,
  ): Promise<Mutated<Dimension>> {
    return this.mutate(actor, 'level.reorder', (tx) => reorderLevels(tx, dimensionId, input));
  }

  // Members
  createMember(actor: string, dimensionId: string, input: CreateMember): Promise<Mutated<Member>> {
    return this.mutate(actor, 'member.create', (tx) => createMember(tx, dimensionId, input));
  }
  updateMember(
    actor: string,
    dimensionId: string,
    memberId: string,
    input: UpdateMember,
  ): Promise<Mutated<Member>> {
    return this.mutate(actor, 'member.update', (tx) =>
      updateMember(tx, dimensionId, memberId, input),
    );
  }
  reorderMembers(
    actor: string,
    dimensionId: string,
    input: ReorderMembers,
  ): Promise<Mutated<{ memberIds: string[] }>> {
    return this.mutate(actor, 'member.reorder', (tx) => reorderMembers(tx, dimensionId, input));
  }
  deleteMember(
    actor: string,
    dimensionId: string,
    memberId: string,
    cascade = false,
  ): Promise<Mutated<{ deletedMembers: number; deletedIntersections: number }>> {
    return this.mutate(actor, 'member.delete', (tx) =>
      deleteMember(tx, dimensionId, memberId, cascade),
    );
  }

  // Time
  updateTimeConfiguration(
    actor: string,
    input: TimeConfiguration,
  ): Promise<Mutated<TimeConfigurationResult>> {
    return this.mutate(actor, 'time.update', (tx) => updateTimeConfiguration(tx, input));
  }

  // Cubes and intersections
  createCube(actor: string, input: CreateCube): Promise<Mutated<CubeView>> {
    return this.mutate(actor, 'cube.create', (tx) => createCube(tx, input));
  }
  updateCube(actor: string, id: string, input: UpdateCube): Promise<Mutated<CubeView>> {
    return this.mutate(actor, 'cube.update', (tx) => updateCube(tx, id, input));
  }
  deleteCube(actor: string, id: string): Promise<Mutated<null>> {
    return this.mutate(actor, 'cube.delete', (tx) => deleteCube(tx, id));
  }
  generateIntersections(
    actor: string,
    cubeId: string,
    input: GenerateIntersections,
  ): Promise<Mutated<GenerateIntersectionsResult>> {
    return this.mutate(actor, 'intersection.generate', (tx) =>
      generateIntersections(tx, cubeId, input),
    );
  }

  // Measures
  createMeasure(actor: string, input: CreateMeasure): Promise<Mutated<MeasureDefinition>> {
    return this.mutate(actor, 'measure.create', (tx) =>
      createMeasure(tx, input, this.isRegistered),
    );
  }
  updateMeasure(
    actor: string,
    id: string,
    input: UpdateMeasure,
  ): Promise<Mutated<MeasureDefinition>> {
    return this.mutate(actor, 'measure.update', (tx) =>
      updateMeasure(tx, id, input, this.isRegistered),
    );
  }
  deleteMeasure(actor: string, id: string): Promise<Mutated<null>> {
    return this.mutate(actor, 'measure.delete', (tx) => deleteMeasure(tx, id));
  }

  // Worksheets
  createWorksheet(actor: string, input: CreateWorksheet): Promise<Mutated<Worksheet>> {
    return this.mutate(actor, 'worksheet.create', (tx) => createWorksheet(tx, input));
  }
  updateWorksheet(actor: string, id: string, input: UpdateWorksheet): Promise<Mutated<Worksheet>> {
    return this.mutate(actor, 'worksheet.update', (tx) => updateWorksheet(tx, id, input));
  }
  deleteWorksheet(actor: string, id: string): Promise<Mutated<null>> {
    return this.mutate(actor, 'worksheet.delete', (tx) => deleteWorksheet(tx, id));
  }

  // Scenarios
  createScenario(actor: string, input: CreateScenario): Promise<Mutated<ScenarioView>> {
    return this.mutate(actor, 'scenario.create', (tx) => createScenario(tx, input));
  }
  updateScenario(actor: string, id: string, input: UpdateScenario): Promise<Mutated<ScenarioView>> {
    return this.mutate(actor, 'scenario.update', (tx) => updateScenario(tx, id, input));
  }
  copyScenario(
    actor: string,
    sourceId: string,
    input: CopyScenario,
  ): Promise<Mutated<CopyScenarioResult>> {
    return this.mutate(actor, 'scenario.copy', (tx) => copyScenario(tx, sourceId, input));
  }
}
