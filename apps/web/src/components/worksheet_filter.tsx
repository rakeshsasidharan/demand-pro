import type { AttributeValue } from '@demandpro/domain';
import { isFilterActive, type MemberFilter } from '@demandpro/hierarchy';
import { Check, ListFilter } from 'lucide-react';
import { useDeferredValue, useId, useMemo, useState } from 'react';
import { useStore } from 'zustand';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { matchPickerMembers } from '../worksheet/picker_search';
import type { FilterControl } from '../worksheet/runtime';
import type { WorksheetController } from '../worksheet/worksheet_controller';
import type { WorksheetStore } from '../worksheet/worksheet_store';
import { PickerFooter } from './picker_footer';

/** The Select value of "any value"; attribute values are JSON, so none clash. */
const ANY_VALUE = 'any';

export interface WorksheetFilterProps {
  readonly controller: WorksheetController;
  readonly store: WorksheetStore;
  /** One per row dimension. */
  readonly filters: readonly FilterControl[];
}

/**
 * The row filters (PS §5.8, D6; UI spec §4.1): per row dimension, members chosen from a level
 * (level membership) and attribute values. Every change applies at once. Filters only choose
 * which rows show: totals always include every member, and the page says so in a banner.
 * The member lists search and render only the first matches, so large dimensions stay fast.
 */
export function WorksheetFilter({ controller, store, filters }: WorksheetFilterProps) {
  const active = useStore(store, (state) =>
    filters.reduce(
      (count, control) => count + (isFilterActive(state.filters[control.dimensionId]) ? 1 : 0),
      0,
    ),
  );
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm">
          <ListFilter aria-hidden="true" />
          Filter
          {active === 0 ? null : (
            <Badge variant="secondary" aria-label={`${active} active`}>
              {active}
            </Badge>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 gap-3 p-3">
        {filters.length === 1 ? (
          <DimensionFilter
            controller={controller}
            store={store}
            control={filters[0] as FilterControl}
          />
        ) : (
          <Tabs defaultValue={filters[0]?.dimensionId}>
            <TabsList>
              {filters.map((control) => (
                <TabsTrigger key={control.dimensionId} value={control.dimensionId}>
                  {control.name}
                </TabsTrigger>
              ))}
            </TabsList>
            {filters.map((control) => (
              <TabsContent key={control.dimensionId} value={control.dimensionId}>
                <DimensionFilter controller={controller} store={store} control={control} />
              </TabsContent>
            ))}
          </Tabs>
        )}
      </PopoverContent>
    </Popover>
  );
}

function DimensionFilter({
  controller,
  store,
  control,
}: {
  controller: WorksheetController;
  store: WorksheetStore;
  control: FilterControl;
}) {
  const levelId = useId();
  const filter = useStore(store, (state) => state.filters[control.dimensionId]);
  const [depth, setDepth] = useState(control.levels[0]?.depth ?? 0);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const chosen = useMemo(() => new Set(filter?.memberIds ?? []), [filter]);
  const matches = useMemo(
    () =>
      matchPickerMembers(control.members, deferredQuery, {
        include: (member) => member.depth === depth,
      }),
    [control.members, deferredQuery, depth],
  );
  const level = control.levels.find((candidate) => candidate.depth === depth);

  const update = (change: Partial<MemberFilter>) => {
    const next: MemberFilter = { ...filter, ...change };
    if (next.memberIds?.length === 0) {
      delete next.memberIds;
    }
    if (next.attributes !== undefined && Object.keys(next.attributes).length === 0) {
      delete next.attributes;
    }
    controller.setFilter(control.dimensionId, next);
  };
  const toggleMember = (memberId: string) => {
    const ids = new Set(chosen);
    if (ids.has(memberId)) {
      ids.delete(memberId);
    } else {
      ids.add(memberId);
    }
    update({ memberIds: [...ids] });
  };
  const setAttribute = (name: string, value: AttributeValue | undefined) => {
    const attributes = { ...filter?.attributes };
    if (value === undefined) {
      delete attributes[name];
    } else {
      attributes[name] = value;
    }
    update({ attributes });
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <Label htmlFor={levelId}>Level</Label>
        <Select
          value={String(depth)}
          onValueChange={(value) => {
            setDepth(Number(value));
            setQuery('');
          }}
        >
          <SelectTrigger id={levelId} size="sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {control.levels.map((option) => (
              <SelectItem key={option.depth} value={String(option.depth)}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span className="ml-auto text-xs text-muted-foreground">
          {chosen.size === 0 ? 'All members' : `${chosen.size.toLocaleString('en-US')} chosen`}
        </span>
      </div>
      <Command shouldFilter={false} label={`${control.name} members`} className="rounded-md border">
        <CommandInput
          value={query}
          onValueChange={setQuery}
          placeholder={`Search ${(level?.label ?? control.name).toLowerCase()} by name or code`}
        />
        <CommandList className="max-h-56">
          <CommandGroup>
            {matches.members.map((member) => {
              const selected = chosen.has(member.id);
              return (
                <CommandItem
                  key={member.id}
                  value={member.id}
                  aria-checked={selected}
                  onSelect={() => toggleMember(member.id)}
                >
                  <Check
                    aria-hidden="true"
                    className={cn(selected ? 'opacity-100' : 'opacity-0')}
                  />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{member.name}</span>
                    {member.path === '' ? null : (
                      <span className="truncate text-xs text-muted-foreground">{member.path}</span>
                    )}
                  </span>
                  <span className="ml-auto font-mono text-xs text-muted-foreground">
                    {member.code}
                  </span>
                </CommandItem>
              );
            })}
          </CommandGroup>
          <PickerFooter
            shown={matches.members.length}
            total={matches.total}
            searching={deferredQuery.trim() !== ''}
          />
        </CommandList>
      </Command>
      {control.attributes.length === 0 ? null : (
        <>
          <Separator />
          <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2">
            {control.attributes.map((attribute) => (
              <AttributeSelect
                key={attribute.name}
                name={attribute.name}
                values={attribute.values}
                value={filter?.attributes?.[attribute.name]}
                onChange={(value) => setAttribute(attribute.name, value)}
              />
            ))}
          </div>
        </>
      )}
      <div className="flex justify-end">
        <Button
          variant="ghost"
          size="sm"
          disabled={!isFilterActive(filter)}
          onClick={() => controller.setFilter(control.dimensionId, undefined)}
        >
          Clear {control.name.toLowerCase()} filter
        </Button>
      </div>
    </div>
  );
}

function AttributeSelect({
  name,
  values,
  value,
  onChange,
}: {
  name: string;
  values: readonly AttributeValue[];
  value: AttributeValue | undefined;
  onChange: (value: AttributeValue | undefined) => void;
}) {
  const id = useId();
  // A saved value that no member has any more is still listed, so the choice reads correctly.
  const options = value === undefined || values.includes(value) ? values : [value, ...values];
  return (
    <>
      <Label htmlFor={id}>{name}</Label>
      <Select
        value={value === undefined ? ANY_VALUE : JSON.stringify(value)}
        onValueChange={(next) =>
          onChange(next === ANY_VALUE ? undefined : (JSON.parse(next) as AttributeValue))
        }
      >
        <SelectTrigger id={id} size="sm" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ANY_VALUE}>Any</SelectItem>
          {options.map((option) => (
            <SelectItem key={JSON.stringify(option)} value={JSON.stringify(option)}>
              {String(option)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </>
  );
}
