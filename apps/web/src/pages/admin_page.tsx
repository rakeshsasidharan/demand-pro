import type { AnyModelResponse } from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import {
  CalendarClockIcon,
  GitCompareArrowsIcon,
  LayersIcon,
  ListTreeIcon,
  SigmaIcon,
  Table2Icon,
  type LucideIcon,
} from 'lucide-react';
import type * as React from 'react';
import { useEndpoints } from '../api/api_context';
import { ADMIN_MODEL_KEY, ADMIN_WORKSHEETS_KEY } from '../admin/admin_model';
import { LinkCard } from '../components/link_card';
import { PageContainer } from '../components/page_container';
import { PageHeader } from '../components/page_header';
import { Badge } from '@/components/ui/badge';
import { ItemGroup } from '@/components/ui/item';
import { Skeleton } from '@/components/ui/skeleton';

interface Area {
  readonly to: string;
  readonly label: string;
  readonly hint: string;
  readonly icon: LucideIcon;
  /** The badge text, or undefined while the number is not known. */
  readonly count: (counts: Counts) => string | undefined;
}

interface Counts {
  readonly model: AnyModelResponse | undefined;
  readonly worksheets: number | undefined;
}

const AREAS: readonly Area[] = [
  {
    to: '/admin/dimensions',
    label: 'Dimensions and members',
    hint: 'Hierarchies and their members',
    icon: ListTreeIcon,
    count: ({ model }) => model?.dimensions.length.toLocaleString(),
  },
  {
    to: '/admin/time',
    label: 'Time',
    hint: 'Calendar, horizon and closed periods',
    icon: CalendarClockIcon,
    count: ({ model }) =>
      model === undefined
        ? undefined
        : model.timeConfiguration === null
          ? 'Not set'
          : `${model.timeConfiguration.horizonStartYear}–${model.timeConfiguration.horizonEndYear}`,
  },
  {
    to: '/admin/cubes',
    label: 'Cubes and intersections',
    hint: 'Which dimensions combine',
    icon: LayersIcon,
    count: ({ model }) => model?.cubes.length.toLocaleString(),
  },
  {
    to: '/admin/measures',
    label: 'Measures',
    hint: 'Definitions and aggregation rules',
    icon: SigmaIcon,
    count: ({ model }) => model?.measures.length.toLocaleString(),
  },
  {
    to: '/admin/worksheets',
    label: 'Worksheets',
    hint: 'Layouts planners work in',
    icon: Table2Icon,
    count: ({ worksheets }) => worksheets?.toLocaleString(),
  },
  {
    to: '/admin/scenarios',
    label: 'Scenarios',
    hint: 'Plan versions to compare',
    icon: GitCompareArrowsIcon,
    count: ({ model }) => model?.scenarios.length.toLocaleString(),
  },
];

/**
 * `/admin` (UI spec §10.10): a grid of area cards with an icon, a one-line description and a
 * count. The counts come from queries the shell shares; a card never waits for them or reports
 * a failure to load one.
 */
export function AdminPage() {
  const endpoints = useEndpoints();
  const model = useQuery({
    queryKey: ADMIN_MODEL_KEY,
    queryFn: ({ signal }) => endpoints.anyModel(signal),
    retry: false,
  });
  const worksheets = useQuery({
    queryKey: ADMIN_WORKSHEETS_KEY,
    queryFn: ({ signal }) => endpoints.anyWorksheets(signal),
    retry: false,
  });
  const counts: Counts = { model: model.data, worksheets: worksheets.data?.length };
  const badge = (area: Area, pending: boolean): React.ReactNode => {
    const text = area.count(counts);
    if (text !== undefined) {
      return <Badge variant="secondary">{text}</Badge>;
    }
    return pending ? <Skeleton className="h-5 w-10" aria-hidden="true" /> : undefined;
  };
  return (
    <PageContainer>
      <PageHeader title="Administration" description="Manage the planning model." />
      <ItemGroup aria-label="Admin areas" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {AREAS.map((area) => (
          <LinkCard
            key={area.to}
            to={area.to}
            title={area.label}
            description={area.hint}
            icon={<area.icon aria-hidden="true" className="size-4 shrink-0" />}
            badge={badge(
              area,
              area.to === '/admin/worksheets' ? worksheets.isPending : model.isPending,
            )}
          />
        ))}
      </ItemGroup>
    </PageContainer>
  );
}
