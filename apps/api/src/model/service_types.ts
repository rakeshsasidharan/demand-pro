import type {
  Cube,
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
  Scenario,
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

/** The result of a model change: what it produced and the model version it created. */
export interface Mutated<T> {
  data: T;
  modelVersion: number;
}

export interface CubeView extends Cube {
  code: string;
}

export interface GenerateIntersectionsResult {
  /** Combinations the selection describes. */
  combinations: number;
  created: number;
  alreadyExisting: number;
}

export interface ScenarioView extends Scenario {
  code: string;
}

export interface CopyScenarioResult {
  scenario: ScenarioView;
  copiedValues: number;
}

export interface TimeConfigurationResult {
  configuration: TimeConfiguration;
  addedMembers: number;
  removedMembers: number;
  statusChanges: number;
}

/**
 * What the admin routes call (tech spec §8.1): every model change of the admin pages. The model
 * document implements it (`ModelChangeService`).
 */
export interface AdminModelService {
  // Dimensions and levels
  createDimension(actor: string, input: CreateDimension): Promise<Mutated<Dimension>>;
  updateDimension(actor: string, id: string, input: UpdateDimension): Promise<Mutated<Dimension>>;
  deleteDimension(actor: string, id: string): Promise<Mutated<null>>;
  addLevel(actor: string, dimensionId: string, input: CreateLevel): Promise<Mutated<Dimension>>;
  renameLevel(
    actor: string,
    dimensionId: string,
    levelId: string,
    name: string,
  ): Promise<Mutated<Dimension>>;
  deleteLevel(actor: string, dimensionId: string, levelId: string): Promise<Mutated<Dimension>>;
  reorderLevels(
    actor: string,
    dimensionId: string,
    input: ReorderLevels,
  ): Promise<Mutated<Dimension>>;
  createMember(actor: string, dimensionId: string, input: CreateMember): Promise<Mutated<Member>>;
  updateMember(
    actor: string,
    dimensionId: string,
    memberId: string,
    input: UpdateMember,
  ): Promise<Mutated<Member>>;
  reorderMembers(
    actor: string,
    dimensionId: string,
    input: ReorderMembers,
  ): Promise<Mutated<{ memberIds: string[] }>>;
  deleteMember(
    actor: string,
    dimensionId: string,
    memberId: string,
    cascade?: boolean,
  ): Promise<Mutated<{ deletedMembers: number; deletedIntersections: number }>>;
  updateTimeConfiguration(
    actor: string,
    input: TimeConfiguration,
  ): Promise<Mutated<TimeConfigurationResult>>;
  createCube(actor: string, input: CreateCube): Promise<Mutated<CubeView>>;
  updateCube(actor: string, id: string, input: UpdateCube): Promise<Mutated<CubeView>>;
  deleteCube(actor: string, id: string): Promise<Mutated<null>>;
  generateIntersections(
    actor: string,
    cubeId: string,
    input: GenerateIntersections,
  ): Promise<Mutated<GenerateIntersectionsResult>>;
  createMeasure(actor: string, input: CreateMeasure): Promise<Mutated<MeasureDefinition>>;
  updateMeasure(
    actor: string,
    id: string,
    input: UpdateMeasure,
  ): Promise<Mutated<MeasureDefinition>>;
  deleteMeasure(actor: string, id: string): Promise<Mutated<null>>;
  createWorksheet(actor: string, input: CreateWorksheet): Promise<Mutated<Worksheet>>;
  updateWorksheet(actor: string, id: string, input: UpdateWorksheet): Promise<Mutated<Worksheet>>;
  deleteWorksheet(actor: string, id: string): Promise<Mutated<null>>;
  createScenario(actor: string, input: CreateScenario): Promise<Mutated<ScenarioView>>;
  updateScenario(actor: string, id: string, input: UpdateScenario): Promise<Mutated<ScenarioView>>;
  copyScenario(
    actor: string,
    sourceId: string,
    input: CopyScenario,
  ): Promise<Mutated<CopyScenarioResult>>;
}
