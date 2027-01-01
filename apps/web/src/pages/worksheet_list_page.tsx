import { useQuery } from '@tanstack/react-query';
import { SearchIcon, SearchXIcon, TableIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ANY_MODEL_KEY } from './use_worksheet_data';
import { ErrorPage } from '../components/error_page';
import { LinkCard } from '../components/link_card';
import { PageContainer } from '../components/page_container';
import { PageHeader } from '../components/page_header';
import { PageSkeleton } from '../components/page_skeleton';
import { useIsAdmin } from '../session/session';
import { useWorksheetOpenedAt } from '../shell/recent_worksheets';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input_group';
import { ItemGroup } from '@/components/ui/item';

/** "Last opened Dec 18, 2026", or that it has not been opened in this browser. */
export function openedCaption(iso: string | undefined): string {
  if (iso === undefined) {
    return 'Not opened yet';
  }
  const date = new Date(iso);
  return `Last opened ${date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  })}`;
}

const measureCount = (count: number): string => `${count} ${count === 1 ? 'measure' : 'measures'}`;

/** `/`: the worksheets as a grid of cards, with a search box (UI spec §10.10). */
export function WorksheetListPage() {
  const endpoints = useEndpoints();
  const isAdmin = useIsAdmin();
  const openedAt = useWorksheetOpenedAt();
  const [search, setSearch] = useState('');
  const query = useQuery({
    queryKey: ['worksheets', 'any'],
    queryFn: ({ signal }) => endpoints.anyWorksheets(signal),
  });
  // The cube is a nicety of the description: the cards do not wait for it, and a failure is not
  // reported.
  const model = useQuery({
    queryKey: ANY_MODEL_KEY,
    queryFn: ({ signal }) => endpoints.anyModel(signal),
    retry: false,
  });
  const cubeOf = useMemo(() => {
    const cubes = new Map((model.data?.cubes ?? []).map((cube) => [cube.id, cube.name]));
    const measures = new Map(
      (model.data?.measures ?? []).map((measure) => [measure.id, measure.cubeId]),
    );
    return (measureIds: readonly string[]): string | undefined => {
      const first = measureIds[0];
      const cubeId = first === undefined ? undefined : measures.get(first);
      return cubeId === undefined ? undefined : cubes.get(cubeId);
    };
  }, [model.data]);

  if (query.isPending) {
    return (
      <PageContainer>
        <PageSkeleton label="Loading worksheets" shape="cards" />
      </PageContainer>
    );
  }
  if (query.isError) {
    return (
      <PageContainer>
        <ErrorPage
          title="Worksheets could not be loaded"
          error={query.error}
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageContainer>
    );
  }

  const needle = search.trim().toLowerCase();
  const worksheets = query.data.filter((worksheet) =>
    worksheet.name.toLowerCase().includes(needle),
  );
  const searchBox =
    query.data.length === 0 ? undefined : (
      <InputGroup className="w-64">
        <InputGroupAddon>
          <SearchIcon aria-hidden="true" />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          aria-label="Search worksheets"
          placeholder="Search worksheets"
          autoComplete="off"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </InputGroup>
    );

  return (
    <PageContainer>
      <PageHeader
        title="Worksheets"
        description="Pick a worksheet to plan in."
        actions={searchBox}
      />
      {query.data.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <TableIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>No worksheets yet</EmptyTitle>
            <EmptyDescription>
              {isAdmin
                ? 'Create a worksheet to start planning.'
                : 'Nothing has been set up to plan in yet. Ask an administrator to create a worksheet.'}
            </EmptyDescription>
          </EmptyHeader>
          {isAdmin ? (
            <EmptyContent>
              <Button asChild>
                <Link to="/admin/worksheets/new">Create worksheet</Link>
              </Button>
            </EmptyContent>
          ) : null}
        </Empty>
      ) : worksheets.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <SearchXIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>No matches</EmptyTitle>
            <EmptyDescription>No worksheets match “{search.trim()}”.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ItemGroup aria-label="Worksheets" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {worksheets.map((worksheet) => (
            <LinkCard
              key={worksheet.id}
              to={`/worksheets/${encodeURIComponent(worksheet.id)}`}
              title={worksheet.name}
              description={[cubeOf(worksheet.measureIds), measureCount(worksheet.measureIds.length)]
                .filter((part) => part !== undefined)
                .join(' · ')}
              footer={openedCaption(openedAt[worksheet.id])}
            />
          ))}
        </ItemGroup>
      )}
    </PageContainer>
  );
}
