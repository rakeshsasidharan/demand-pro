import { SquareMinus, SquarePlus } from 'lucide-react';
import { useId, useMemo, type ReactNode } from 'react';
import { useStore } from 'zustand';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { AttributeWorksheetController } from '../worksheet/attribute_worksheet_controller';
import type { AttributeWorksheetStore } from '../worksheet/attribute_worksheet_store';
import type { DepthOption, WorksheetToolbarOptions } from '../worksheet/runtime';
import { CellLegend } from './cell_legend';
import { KeyboardHelp } from './keyboard_help';
import { WorksheetFilter } from './worksheet_filter';
import { WorksheetSearch } from './worksheet_search';

export interface WorksheetToolbarProps {
  readonly controller: AttributeWorksheetController;
  readonly store: AttributeWorksheetStore;
  readonly options: WorksheetToolbarOptions;
}

/**
 * The worksheet toolbar (tech spec §10.5, UI spec §4.1): the row depth select ("All", then each
 * row attribute), Expand all and Collapse all per axis, the time depth, the period totals toggle,
 * search over the row values, the row filter and the keyboard shortcuts. There are no slicers
 * (D28). Each control changes one thing in the store through the controller; the grid follows
 * the store.
 */
export function WorksheetToolbar({ controller, store, options }: WorksheetToolbarProps) {
  const showTotals = useStore(store, (state) => state.showTotals);
  const totalsId = useId();
  const rowDepths = useMemo(() => controller.rowDepthOptions(), [controller]);
  const filters = useMemo(() => controller.filterAttributes(), [controller]);

  return (
    <div
      role="toolbar"
      aria-label="Worksheet view"
      className="flex flex-wrap items-center gap-x-3 gap-y-2"
    >
      <DepthSelect
        store={store}
        label="Row depth"
        options={rowDepths}
        readDepth={() => controller.rowDepth()}
        onChange={(depth) => controller.setRowDepth(depth)}
      />
      <AxisButtons
        axis="rows"
        onExpand={() => controller.expandAllRows()}
        onCollapse={() => controller.collapseAllRows()}
      />
      <Separator orientation="vertical" className="data-[orientation=vertical]:h-6" />
      <DepthSelect
        store={store}
        label="Time depth"
        options={options.timeDepths}
        readDepth={() => controller.timeDepth()}
        onChange={(depth) => controller.setTimeDepth(depth)}
      />
      <AxisButtons
        axis="periods"
        onExpand={() => controller.expandAllColumns()}
        onCollapse={() => controller.collapseAllColumns()}
      />
      <Separator orientation="vertical" className="data-[orientation=vertical]:h-6" />
      <div className="flex items-center gap-2">
        <Checkbox
          id={totalsId}
          checked={showTotals}
          onCheckedChange={(checked) => controller.setShowTotals(checked === true)}
        />
        <Label htmlFor={totalsId}>Period totals</Label>
      </div>
      <Separator orientation="vertical" className="data-[orientation=vertical]:h-6" />
      <WorksheetSearch controller={controller} store={store} />
      <WorksheetFilter
        controller={controller}
        store={store}
        filters={filters}
        dimensionNames={options.dimensionNames}
      />
      <CellLegend />
      <KeyboardHelp />
    </div>
  );
}

function DepthSelect({
  store,
  label,
  options,
  readDepth,
  onChange,
}: {
  store: AttributeWorksheetStore;
  label: string;
  options: readonly DepthOption[];
  /** Reads the shown depth from the store's state; re-read on every store change. */
  readDepth: () => number;
  onChange: (depth: number) => void;
}) {
  const id = useId();
  const depth = useStore(store, readDepth);
  return (
    <div className="flex items-center gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Select value={String(depth)} onValueChange={(value) => onChange(Number(value))}>
        <SelectTrigger id={id} size="sm">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.depth} value={String(option.depth)}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function AxisButtons({
  axis,
  onExpand,
  onCollapse,
}: {
  axis: 'rows' | 'periods';
  onExpand: () => void;
  onCollapse: () => void;
}) {
  return (
    <div className="flex items-center gap-1">
      <IconButton label={`Expand all ${axis}`} onClick={onExpand}>
        <SquarePlus aria-hidden="true" />
      </IconButton>
      <IconButton label={`Collapse all ${axis}`} onClick={onCollapse}>
        <SquareMinus aria-hidden="true" />
      </IconButton>
    </div>
  );
}

function IconButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="outline" size="icon-sm" aria-label={label} onClick={onClick}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
