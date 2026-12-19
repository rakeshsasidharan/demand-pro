import {
  columnFilteringFeature,
  createFilteredRowModel,
  createPaginatedRowModel,
  createSortedRowModel,
  filterFns,
  globalFilteringFeature,
  rowPaginationFeature,
  rowSortingFeature,
  sortFns,
  tableFeatures,
  useTable,
  type ColumnDef,
  type RowData,
} from '@tanstack/react-table';
import { ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon, SearchIcon, SearchXIcon } from 'lucide-react';
import { useMemo } from 'react';
import type * as React from 'react';
import { Link } from 'react-router';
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

/** Rows per page; paging appears once a list is longer (UI spec §10.4). */
export const PAGE_SIZE = 20;
/** The filter appears once a list is longer than this. */
export const FILTER_THRESHOLD = 10;

/** An attribute column. */
export interface DataTableColumn<TData> {
  readonly id: string;
  readonly header: string;
  /** The value that sorts and filters the column. */
  readonly value: (row: TData) => string | number;
  /** What the cell shows; the value as text when left out. */
  readonly cell?: (row: TData) => React.ReactNode;
  readonly sortable?: boolean;
  /** Numbers are right-aligned. */
  readonly align?: 'start' | 'end';
  /** Classes for the column's header and cells, such as a `max-w-40` that makes text truncate. */
  readonly className?: string;
}

/** The first column: the row's name, linking to its detail page when there is one. */
export interface DataTableNameColumn<TData> {
  readonly header: string;
  readonly value: (row: TData) => string;
  /** Leave out for rows with no page of their own, such as the lines of a report. */
  readonly href?: (row: TData) => string;
}

export interface DataTableProps<TData> {
  /** Names the table for assistive technology, for example "Dimensions". */
  readonly label: string;
  readonly data: readonly TData[];
  readonly getRowId: (row: TData) => string;
  readonly name: DataTableNameColumn<TData>;
  readonly columns?: readonly DataTableColumn<TData>[];
  /** The row's `RowActions`, in a right-aligned final column. */
  readonly actions?: (row: TData) => React.ReactNode;
  /** The filter's accessible name and placeholder, for example "Filter dimensions". */
  readonly filterLabel?: string;
  /** What the page shows when there are no rows at all. */
  readonly empty: {
    readonly icon: React.ReactNode;
    readonly title: string;
    readonly description: string;
    readonly action?: React.ReactNode;
  };
}

const features = tableFeatures({
  rowSortingFeature,
  columnFilteringFeature,
  globalFilteringFeature,
  rowPaginationFeature,
  sortedRowModel: createSortedRowModel(),
  filteredRowModel: createFilteredRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  sortFns,
  filterFns,
});

const NAME_COLUMN_ID = '__name';

/**
 * An admin list (UI spec §10.4): shadcn `Table` driven by the headless TanStack Table. The name
 * column links to the detail page, headers sort, a filter appears above 10 rows, paging above
 * 20, and `Empty` takes the table's place when there are no rows.
 */
export function DataTable<TData extends RowData>({
  label,
  data,
  getRowId,
  name,
  columns = [],
  actions,
  filterLabel,
  empty,
}: DataTableProps<TData>) {
  const definitions = useMemo<ColumnDef<typeof features, TData, unknown>[]>(
    () => [
      { id: NAME_COLUMN_ID, accessorFn: name.value, header: name.header },
      ...columns.map((column) => ({
        id: column.id,
        accessorFn: column.value,
        header: column.header,
        enableSorting: column.sortable ?? true,
      })),
    ],
    [name, columns],
  );
  const rows = useMemo(() => [...data], [data]);
  const table = useTable({
    features,
    columns: definitions,
    data: rows,
    getRowId,
    globalFilterFn: 'includesString',
    initialState: { pagination: { pageIndex: 0, pageSize: PAGE_SIZE } },
  });

  if (data.length === 0) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">{empty.icon}</EmptyMedia>
          <EmptyTitle>{empty.title}</EmptyTitle>
          <EmptyDescription>{empty.description}</EmptyDescription>
        </EmptyHeader>
        {empty.action === undefined ? null : <EmptyContent>{empty.action}</EmptyContent>}
      </Empty>
    );
  }

  const matching = table.getPrePaginatedRowModel().rows.length;
  const { pageIndex, pageSize } = table.state.pagination;
  const first = pageIndex * pageSize + 1;
  const last = Math.min(matching, (pageIndex + 1) * pageSize);
  const filterValue = String(table.state.globalFilter ?? '');
  const headerOf = (id: string) =>
    id === NAME_COLUMN_ID ? name.header : (columns.find((c) => c.id === id)?.header ?? id);

  return (
    <div data-slot="data-table" className="flex flex-col gap-4">
      {data.length > FILTER_THRESHOLD ? (
        <InputGroup className="max-w-sm">
          <InputGroupAddon>
            <SearchIcon aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            aria-label={filterLabel ?? `Filter ${label.toLowerCase()}`}
            placeholder={filterLabel ?? `Filter ${label.toLowerCase()}`}
            value={filterValue}
            onChange={(event) => table.setGlobalFilter(event.target.value)}
          />
        </InputGroup>
      ) : null}
      <Table aria-label={label}>
        <TableHeader>
          <TableRow>
            {table.getAllLeafColumns().map((column) => {
              const sorted = column.getIsSorted();
              const spec = columns.find((c) => c.id === column.id);
              const align = spec?.align ?? 'start';
              return (
                <TableHead
                  key={column.id}
                  aria-sort={
                    sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : undefined
                  }
                  className={cn(align === 'end' && 'text-right', spec?.className)}
                >
                  {column.getCanSort() ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className={cn('-mx-2 max-w-full', align === 'end' && 'ml-auto')}
                      onClick={column.getToggleSortingHandler()}
                    >
                      {/* A long header truncates; the button keeps its accessible name. */}
                      <span className="truncate">{headerOf(column.id)}</span>
                      {sorted === 'asc' ? (
                        <ArrowUpIcon aria-hidden="true" />
                      ) : sorted === 'desc' ? (
                        <ArrowDownIcon aria-hidden="true" />
                      ) : (
                        <ArrowUpDownIcon aria-hidden="true" className="text-muted-foreground" />
                      )}
                    </Button>
                  ) : (
                    headerOf(column.id)
                  )}
                </TableHead>
              );
            })}
            {actions === undefined ? null : (
              <TableHead className="w-12">
                <span className="sr-only">Actions</span>
              </TableHead>
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {table.getRowModel().rows.map((row) => (
            <TableRow key={row.id}>
              <TableCell className="max-w-64 font-medium">
                {/* Long names truncate; the tooltip gives the whole name (UI spec §10.3). */}
                <Tooltip>
                  <TooltipTrigger asChild>
                    {name.href === undefined ? (
                      <span className="block truncate">{name.value(row.original)}</span>
                    ) : (
                      <Link to={name.href(row.original)} className="block truncate hover:underline">
                        {name.value(row.original)}
                      </Link>
                    )}
                  </TooltipTrigger>
                  <TooltipContent>{name.value(row.original)}</TooltipContent>
                </Tooltip>
              </TableCell>
              {columns.map((column) => (
                <TableCell
                  key={column.id}
                  className={cn(
                    column.align === 'end' && 'text-right tabular-nums',
                    column.className,
                  )}
                >
                  {column.cell === undefined
                    ? String(column.value(row.original))
                    : column.cell(row.original)}
                </TableCell>
              ))}
              {actions === undefined ? null : (
                <TableCell className="w-12 text-right">{actions(row.original)}</TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {matching === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <SearchXIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>No matches</EmptyTitle>
            <EmptyDescription>
              No {label.toLowerCase()} match “{filterValue}”.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : null}
      {matching > PAGE_SIZE ? (
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm text-muted-foreground">
            Showing {first}–{last} of {matching}
          </p>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={!table.getCanPreviousPage()}
              onClick={() => table.previousPage()}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!table.getCanNextPage()}
              onClick={() => table.nextPage()}
            >
              Next
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
