import { SquareMinus, SquarePlus } from 'lucide-react';
import { useId, type ReactNode } from 'react';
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
import type {
  DepthOption,
  ScenarioOption,
  SlicerControl,
  WorksheetToolbarOptions,
} from './runtime';
import type { WorksheetController } from './worksheet_controller';
import type { WorksheetStore } from './worksheet_store';

/** The Select value of a slicer's default choice; member values are prefixed, so none clash. */
const ALL_MEMBERS = 'all';
const memberValue = (memberId: string): string => `m:${memberId}`;

export interface WorksheetToolbarProps {
  readonly controller: WorksheetController;
  readonly store: WorksheetStore;
  readonly options: WorksheetToolbarOptions;
}

/**
 * The worksheet toolbar (tech spec §10.5, UI spec §4.1): slicers, a depth selector per row
 * dimension and for time, Expand all and Collapse all per axis, and the period totals toggle.
 * Each control changes one thing in the store through the controller; the grid follows the store.
 */
export function WorksheetToolbar({ controller, store, options }: WorksheetToolbarProps) {
  const slicers = useStore(store, (state) => state.slicers);
  const showTotals = useStore(store, (state) => state.showTotals);
  const totalsId = useId();

  return (
    <div
      role="toolbar"
      aria-label="Worksheet view"
      className="flex flex-wrap items-center gap-x-3 gap-y-2"
    >
      {options.slicers.length === 0 ? null : (
        <>
          {options.slicers.map((slicer) => (
            <SlicerSelect
              key={slicer.dimensionId}
              slicer={slicer}
              memberId={slicers[slicer.dimensionId]}
              onChange={(memberId) => controller.setSlicer(slicer.dimensionId, memberId)}
            />
          ))}
          <Separator orientation="vertical" className="data-[orientation=vertical]:h-6" />
        </>
      )}
      {options.rowDepths.length === 0 ? null : (
        <>
          {options.rowDepths.map((control) => (
            <DepthSelect
              key={control.dimensionId}
              store={store}
              label={`${control.name} depth`}
              options={control.options}
              readDepth={() => controller.rowDepth(control.dimensionId)}
              onChange={(depth) => controller.setRowDepth(control.dimensionId, depth)}
            />
          ))}
          <AxisButtons
            axis="rows"
            onExpand={() => controller.expandAllRows()}
            onCollapse={() => controller.collapseAllRows()}
          />
          <Separator orientation="vertical" className="data-[orientation=vertical]:h-6" />
        </>
      )}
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
  store: WorksheetStore;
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

function SlicerSelect({
  slicer,
  memberId,
  onChange,
}: {
  slicer: SlicerControl;
  memberId: string | undefined;
  onChange: (memberId: string | undefined) => void;
}) {
  const id = useId();
  // A saved member that is no longer in the dimension reads as the default.
  const known = memberId !== undefined && slicer.members.some((member) => member.id === memberId);
  return (
    <div className="flex items-center gap-2">
      <Label htmlFor={id}>{slicer.name}</Label>
      <Select
        value={known ? memberValue(memberId) : ALL_MEMBERS}
        onValueChange={(value) =>
          onChange(value === ALL_MEMBERS ? undefined : value.slice(memberValue('').length))
        }
      >
        <SelectTrigger id={id} size="sm">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL_MEMBERS}>{slicer.allLabel}</SelectItem>
          {slicer.members.map((member) => (
            <SelectItem
              key={member.id}
              value={memberValue(member.id)}
              style={{ paddingInlineStart: `${0.5 + (member.depth + 1) * 0.75}rem` }}
            >
              {member.name}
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

export interface ScenarioSelectProps {
  readonly controller: WorksheetController;
  readonly store: WorksheetStore;
  readonly scenarios: readonly ScenarioOption[];
}

/**
 * The scenario selector for the top bar (UI spec §4.1), since it changes every value on the
 * page. Shown only when there is more than one scenario to choose from (D7).
 */
export function ScenarioSelect({ controller, store, scenarios }: ScenarioSelectProps) {
  const scenarioId = useStore(store, (state) => state.scenarioId);
  if (scenarios.length < 2) {
    return null;
  }
  return (
    <Select value={scenarioId ?? ''} onValueChange={(value) => controller.setScenario(value)}>
      <SelectTrigger size="sm" aria-label="Scenario">
        <SelectValue placeholder="Scenario" />
      </SelectTrigger>
      <SelectContent>
        {scenarios.map((scenario) => (
          <SelectItem key={scenario.id} value={scenario.id}>
            {scenario.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
