import type { LoadedModel } from '../model_document/loaded_model';
import type { QueryContext, QueryMeasure } from './query_context';

const contexts = new WeakMap<LoadedModel, QueryContext>();

/**
 * What a cell request needs to know about the model, read from a model document instead of
 * tables (design §13). A document is immutable, so the context is built once per loaded model.
 */
export function queryContextOf(model: LoadedModel): QueryContext {
  const cached = contexts.get(model);
  if (cached !== undefined) {
    return cached;
  }
  const { document } = model;
  const levelIndexById = new Map<string, number>();
  const closedWeekIds = new Set<string>();
  const hasChildren = new Map<string, Set<string>>();
  for (const dimension of document.dimensions) {
    for (const level of dimension.levels) {
      // The system root sits above level 0.
      levelIndexById.set(level.id, level.depth + 1);
    }
    hasChildren.set(
      dimension.id,
      new Set(dimension.members.parentIds.filter((id): id is string => id !== null)),
    );
    if (dimension.kind === 'time') {
      const parents = hasChildren.get(dimension.id) as Set<string>;
      dimension.members.ids.forEach((id, row) => {
        if (dimension.members.statuses?.[row] === 'closed' && !parents.has(id)) {
          closedWeekIds.add(id);
        }
      });
    }
  }
  const measures = new Map<string, QueryMeasure>(
    document.measures.map((measure) => [
      measure.id,
      {
        id: measure.id,
        cubeId: measure.cubeId,
        aggregation: measure.aggregation,
        editable: measure.editable,
        spreadFallback: measure.spreadFallback,
        validation: measure.validation,
        numberFormat: { decimals: measure.numberFormat.decimals },
        override: measure.override,
        editableLevels: measure.editableLevels,
      },
    ]),
  );
  const context: QueryContext = {
    modelVersion: document.modelVersion,
    worksheets: new Map(
      document.worksheets.map((worksheet) => [
        worksheet.id,
        {
          id: worksheet.id,
          rowDimensionIds: worksheet.rowDimensionIds,
          slicerDimensionIds: worksheet.slicerDimensionIds,
          measureIds: worksheet.measureIds,
        },
      ]),
    ),
    measures,
    levelIndexById,
    closedWeekIds,
    scenarioIds: new Set(document.scenarios.map((scenario) => scenario.id)),
  };
  contexts.set(model, context);
  return context;
}
