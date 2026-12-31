import { MAX_WORKSHEET_ROW_ATTRIBUTES, type WorksheetRow } from '@demandpro/domain';
import { PlusIcon, RowsIcon } from 'lucide-react';
import { useState } from 'react';
import {
  rowDimensionOrder,
  type RowOption,
  type RowOptionGroup,
} from '../admin/attribute_worksheet_rules';
import { RowActions } from './row_actions';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { FieldDescription } from '@/components/ui/field';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

/**
 * The dimension colours of UI spec §2.1, by the dimension's position on the rows. They colour the
 * badge's border only: as text they do not reach the contrast WCAG asks for.
 */
const DIMENSION_BADGES = [
  'border-dim-1',
  'border-dim-2',
  'border-dim-3',
  'border-dim-4',
  'border-dim-5',
] as const;

export function dimensionBadgeClass(order: readonly string[], dimensionId: string): string {
  const index = order.indexOf(dimensionId);
  return DIMENSION_BADGES[(index < 0 ? 0 : index) % DIMENSION_BADGES.length] as string;
}

export interface WorksheetRowsCardProps {
  readonly rows: readonly WorksheetRow[];
  /** Every row attribute of the model by attribute id, to name the rows. */
  readonly options: ReadonlyMap<string, RowOption>;
  /** What "Add row attribute" offers: grouped by dimension, without the rows already listed. */
  readonly available: readonly RowOptionGroup[];
  /** True once a measure is chosen: rows come from the chosen measures' cubes. */
  readonly hasMeasures: boolean;
  onChange(rows: WorksheetRow[]): void;
}

function moved(rows: readonly WorksheetRow[], index: number, by: -1 | 1): WorksheetRow[] {
  const next = [...rows];
  const other = index + by;
  if (other < 0 || other >= next.length) {
    return next;
  }
  [next[index], next[other]] = [next[other] as WorksheetRow, next[index] as WorksheetRow];
  return next;
}

/**
 * The Rows card of the worksheet form (UI spec §10.10, tech spec D28): the row attributes in
 * nesting order as an `ItemGroup` (ordinal, name, a dimension `Badge` in its colour, Move up,
 * Move down and Remove), and "Add row attribute", a `Command` in a `Popover` grouped by
 * dimension. At most {@link MAX_WORKSHEET_ROW_ATTRIBUTES} rows.
 */
export function WorksheetRowsCard({
  rows,
  options,
  available,
  hasMeasures,
  onChange,
}: WorksheetRowsCardProps) {
  const [open, setOpen] = useState(false);
  const order = rowDimensionOrder(rows);
  const full = rows.length >= MAX_WORKSHEET_ROW_ATTRIBUTES;
  const nothingToAdd = available.length === 0;

  function add(option: RowOption): void {
    setOpen(false);
    onChange([...rows, { dimensionId: option.dimensionId, attributeId: option.attributeId }]);
  }

  const addButton = (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={full || nothingToAdd}
          aria-expanded={open}
        >
          <PlusIcon aria-hidden="true" />
          Add row attribute
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-0">
        <Command label="Row attributes">
          <CommandInput placeholder="Search attributes" />
          <CommandList>
            <CommandEmpty>No attributes match.</CommandEmpty>
            {available.map((group) => (
              <CommandGroup key={group.dimensionId} heading={group.dimensionName}>
                {group.options.map((option) => (
                  <CommandItem
                    key={option.attributeId}
                    value={`${group.dimensionName} ${option.name} ${option.code}`}
                    onSelect={() => add(option)}
                  >
                    <span className="min-w-0 truncate">{option.name}</span>
                    {option.isMainItem ? (
                      <Badge variant="secondary" className="ml-auto shrink-0">
                        Main item
                      </Badge>
                    ) : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Rows
        </CardTitle>
        <CardDescription>
          Rows group by these attributes, outermost first, from any dimension of the chosen
          measures&apos; cubes. Time is always the columns.
        </CardDescription>
        <CardAction>{addButton}</CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {rows.length === 0 ? (
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <RowsIcon aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>No row attributes yet</EmptyTitle>
              <EmptyDescription>
                {hasMeasures
                  ? 'Add the attributes to group rows by, such as Family, then Vendor.'
                  : 'Choose measures first: rows come from the dimensions of their cubes.'}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ItemGroup aria-label="Row attributes, outermost first" className="gap-2">
            {rows.map((row, index) => {
              const option = options.get(row.attributeId);
              const name = option?.name ?? row.attributeId;
              return (
                <Item
                  key={row.attributeId}
                  role="listitem"
                  variant="outline"
                  size="sm"
                  className="flex-nowrap"
                >
                  <ItemMedia variant="icon" className="text-xs font-medium tabular-nums">
                    {index + 1}
                  </ItemMedia>
                  <ItemContent className="min-w-0">
                    <ItemTitle className="w-full min-w-0">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="min-w-0 truncate">{name}</span>
                        </TooltipTrigger>
                        <TooltipContent>{name}</TooltipContent>
                      </Tooltip>
                      <Badge
                        variant="outline"
                        className={cn('shrink-0', dimensionBadgeClass(order, row.dimensionId))}
                      >
                        {option?.dimensionName ?? row.dimensionId}
                      </Badge>
                    </ItemTitle>
                  </ItemContent>
                  <ItemActions>
                    <RowActions
                      name={name}
                      actions={[
                        {
                          label: 'Move up',
                          disabled: index === 0,
                          onSelect: () => onChange(moved(rows, index, -1)),
                        },
                        {
                          label: 'Move down',
                          disabled: index === rows.length - 1,
                          onSelect: () => onChange(moved(rows, index, 1)),
                        },
                        {
                          label: 'Remove',
                          onSelect: () => onChange(rows.filter((_row, at) => at !== index)),
                        },
                      ]}
                    />
                  </ItemActions>
                </Item>
              );
            })}
          </ItemGroup>
        )}
        {full ? (
          <FieldDescription>
            A worksheet has at most {MAX_WORKSHEET_ROW_ATTRIBUTES} row attributes.
          </FieldDescription>
        ) : hasMeasures && nothingToAdd && rows.length > 0 ? (
          <FieldDescription>
            Every attribute of the chosen measures&apos; dimensions is on the rows.
          </FieldDescription>
        ) : null}
      </CardContent>
    </Card>
  );
}
