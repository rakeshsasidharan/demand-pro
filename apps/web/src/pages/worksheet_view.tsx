import type { AttributeWorksheet } from '@demandpro/domain';
import { CircleAlert } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { describeError, ErrorPage } from '../components/error_page';
import { NotConverted } from '../components/not_converted';
import { PageSkeleton } from '../components/page_skeleton';
import { useCallback, useEffect, useState } from 'react';
import { useEndpoints } from '../api/api_context';
import type { CellDetailRequest, HistoryRequest } from '../api/endpoints';
import { StalenessMonitor } from '../worksheet/cell_cache';
import { createWorksheetRuntime } from '../worksheet/runtime';
import { browserStorage } from '../worksheet/storage';
import { WorksheetGridView } from '../worksheet/grid/worksheet_grid_view';
import { ScenarioSelect } from '../components/scenario_select';
import { WorksheetToolbar } from '../components/worksheet_toolbar';
import { FilterStatus } from '../components/filter_status';
import { PageActions } from '../shell/page_actions';
import { useWorksheetData, type WorksheetData } from './use_worksheet_data';

/** The worksheet's grid with its loading and error states (tech spec §10.5). */
export function WorksheetView({ worksheet }: { worksheet: AttributeWorksheet }) {
  const state = useWorksheetData(worksheet);
  if (state.status === 'loading') {
    return <PageSkeleton label="Loading worksheet data" />;
  }
  if (state.status === 'not_converted') {
    return <NotConverted title="This worksheet cannot open yet" opens="Worksheets" />;
  }
  if (state.status === 'error') {
    return (
      <ErrorPage
        title="The worksheet data could not be loaded"
        error={state.error}
        onRetry={state.retry}
        retrying={state.retrying}
      />
    );
  }
  // A new model version builds a new runtime, so the grid never shows structure from two versions.
  return (
    <LoadedWorksheet key={state.data.model.modelVersion} worksheet={worksheet} data={state.data} />
  );
}

function LoadedWorksheet({
  worksheet,
  data,
}: {
  worksheet: AttributeWorksheet;
  data: WorksheetData;
}) {
  const endpoints = useEndpoints();
  const [cellError, setCellError] = useState<unknown>(undefined);
  // The runtime owns only objects of its own (stores, controller, cache), which are collected
  // with it. Only the staleness monitor touches the window, and the effect below stops it.
  const [runtime] = useState(() =>
    createWorksheetRuntime({
      worksheet,
      ...data,
      fetcher: { cellsQuery: endpoints.attribute.cellsQuery, versions: endpoints.versions },
      storage: browserStorage(),
      editApi: {
        cellsEdit: endpoints.attribute.cellsEdit,
        setHeld: endpoints.attribute.setHeld,
        overrideReasons: () => endpoints.overrideReasons(),
      },
      onCellError: setCellError,
    }),
  );
  const loadHistory = useCallback(
    (request: HistoryRequest) => endpoints.attribute.history(request),
    [endpoints],
  );
  const worksheetId = worksheet.id;
  const loadCellDetail = useCallback(
    (request: Omit<CellDetailRequest, 'worksheetId'>) =>
      endpoints.attribute.cellDetail({ ...request, worksheetId }),
    [endpoints, worksheetId],
  );
  useEffect(() => {
    const monitor = new StalenessMonitor({
      cache: runtime.cache,
      fetcher: { versions: endpoints.versions },
      getScenarioId: () => runtime.store.getState().scenarioId,
      onError: setCellError,
    });
    monitor.start();
    return () => monitor.stop();
  }, [runtime, endpoints]);

  return (
    <div className="flex h-[calc(100svh-7rem)] min-h-0 flex-col gap-2">
      {cellError === undefined ? null : (
        <Alert variant="destructive">
          <CircleAlert aria-hidden="true" />
          <AlertTitle>Some values could not be loaded</AlertTitle>
          <AlertDescription>
            {describeError(cellError)}
            <Button
              variant="outline"
              size="sm"
              className="mt-2"
              onClick={() => {
                setCellError(undefined);
                void runtime.cache.refresh();
              }}
            >
              Retry loading values
            </Button>
          </AlertDescription>
        </Alert>
      )}
      <PageActions>
        <ScenarioSelect
          controller={runtime.controller}
          store={runtime.store}
          scenarios={runtime.toolbar.scenarios}
        />
      </PageActions>
      <WorksheetToolbar
        controller={runtime.controller}
        store={runtime.store}
        options={runtime.toolbar}
      />
      <FilterStatus controller={runtime.controller}>
        <WorksheetGridView
          controller={runtime.controller}
          cache={runtime.cache}
          interaction={runtime.interaction}
          editor={runtime.editor}
          dimensions={runtime.dimensions}
          dimensionNames={runtime.dimensionNames}
          timeIndex={runtime.timeIndex}
          measures={runtime.measures}
          loadHistory={loadHistory}
          loadCellDetail={loadCellDetail}
        />
      </FilterStatus>
    </div>
  );
}
