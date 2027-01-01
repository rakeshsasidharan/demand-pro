import { isAttributeFilterActive } from '@demandpro/hierarchy';
import { Check, ChevronsUpDown, ListFilter } from 'lucide-react';
import { useDeferredValue, useMemo, useState } from 'react';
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import type {
  AttributeWorksheetController,
  FilterAttributeOption,
} from '../worksheet/attribute_worksheet_controller';
import type { AttributeWorksheetStore } from '../worksheet/attribute_worksheet_store';
import { matchPickerItems } from '../worksheet/picker_search';
import { PickerFooter } from './picker_footer';

/** The value pickers of one row dimension, under its tab. */
interface DimensionTab {
  readonly dimensionId: string;
  readonly name: string;
  readonly attributes: readonly FilterAttributeOption[];
}

export interface WorksheetFilterProps {
  readonly controller: AttributeWorksheetController;
  readonly store: AttributeWorksheetStore;
  /** Every attribute (and main item) of every dimension on the rows, as the controller lists them. */
  readonly filters: readonly FilterAttributeOption[];
  /** Dimension id → name, for the tabs. */
  readonly dimensionNames: Readonly<Record<string, string>>;
}

/**
 * The row filter (tech spec §9.5, D6; UI spec §4.1): a tab per row dimension, each with one
 * searchable value picker per attribute of that dimension, on the rows or not, "Any" by
 * default. Several values may be chosen. Every change applies at once. Filters only choose which
 * rows show: totals always include every main item, and the page says so in a banner. The lists
 * search and render only the first matches, so large value lists stay fast.
 */
export function WorksheetFilter({
  controller,
  store,
  filters,
  dimensionNames,
}: WorksheetFilterProps) {
  const filter = useStore(store, (state) => state.filter);
  const active = filter?.values?.size ?? 0;
  const tabs = useMemo(() => {
    const byDimension = new Map<string, FilterAttributeOption[]>();
    for (const option of filters) {
      byDimension.set(option.dimensionId, [...(byDimension.get(option.dimensionId) ?? []), option]);
    }
    return [...byDimension].map(([dimensionId, attributes]): DimensionTab => ({
      dimensionId,
      name: dimensionNames[dimensionId] ?? dimensionId,
      attributes,
    }));
  }, [filters, dimensionNames]);
  if (tabs.length === 0) {
    return null;
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm">
          <ListFilter aria-hidden="true" />
          Filter
          {active === 0 ? null : (
            <Badge variant="secondary" aria-label={`${String(active)} active`}>
              {active}
            </Badge>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 gap-3 p-3">
        {tabs.length === 1 ? (
          <DimensionFilter controller={controller} store={store} tab={tabs[0] as DimensionTab} />
        ) : (
          <Tabs defaultValue={tabs[0]?.dimensionId}>
            <TabsList>
              {tabs.map((tab) => (
                <TabsTrigger key={tab.dimensionId} value={tab.dimensionId}>
                  {tab.name}
                </TabsTrigger>
              ))}
            </TabsList>
            {tabs.map((tab) => (
              <TabsContent key={tab.dimensionId} value={tab.dimensionId}>
                <DimensionFilter controller={controller} store={store} tab={tab} />
              </TabsContent>
            ))}
          </Tabs>
        )}
        <div className="flex justify-end">
          <Button
            variant="ghost"
            size="sm"
            disabled={!isAttributeFilterActive(filter)}
            onClick={() => controller.clearFilters()}
          >
            Clear filters
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function DimensionFilter({
  controller,
  store,
  tab,
}: {
  controller: AttributeWorksheetController;
  store: AttributeWorksheetStore;
  tab: DimensionTab;
}) {
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2">
      {tab.attributes.map((attribute) => (
        <ValuePicker
          key={attribute.attributeId}
          controller={controller}
          store={store}
          attribute={attribute}
        />
      ))}
    </div>
  );
}

const NO_VALUES: ReadonlySet<string> = new Set();

/** One attribute's values as a searchable multiple choice: a `Command` in a `Popover`. */
function ValuePicker({
  controller,
  store,
  attribute,
}: {
  controller: AttributeWorksheetController;
  store: AttributeWorksheetStore;
  attribute: FilterAttributeOption;
}) {
  const chosen = useStore(
    store,
    (state) => state.filter?.values?.get(attribute.attributeId) ?? NO_VALUES,
  );
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const matches = useMemo(
    () => matchPickerItems(attribute.values, deferredQuery),
    [attribute.values, deferredQuery],
  );
  const toggle = (valueId: string) => {
    const ids = new Set(chosen);
    if (ids.has(valueId)) {
      ids.delete(valueId);
    } else {
      ids.add(valueId);
    }
    controller.setFilterValues(attribute.attributeId, [...ids]);
  };
  const summary =
    chosen.size === 0
      ? 'Any'
      : chosen.size === 1
        ? (attribute.values.find((value) => chosen.has(value.id))?.label ?? '1 chosen')
        : `${chosen.size.toLocaleString('en-US')} chosen`;
  return (
    <>
      <Label>{attribute.name}</Label>
      <Popover>
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            role="combobox"
            aria-label={`${attribute.name} filter`}
            className="w-full justify-between font-normal"
          >
            <span className="truncate">{summary}</span>
            <ChevronsUpDown aria-hidden="true" className="opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-72 p-0">
          <Command shouldFilter={false} label={`${attribute.name} values`}>
            <CommandInput
              value={query}
              onValueChange={setQuery}
              placeholder={`Search ${attribute.name.toLowerCase()} by name or code`}
            />
            <CommandList className="max-h-56">
              <CommandGroup>
                {matches.items.map((value) => {
                  const selected = chosen.has(value.id);
                  return (
                    <CommandItem
                      key={value.id}
                      value={value.id}
                      aria-checked={selected}
                      onSelect={() => toggle(value.id)}
                    >
                      <Check
                        aria-hidden="true"
                        className={cn(selected ? 'opacity-100' : 'opacity-0')}
                      />
                      <span className="min-w-0 truncate">{value.label}</span>
                      <span className="ml-auto font-mono text-xs text-muted-foreground">
                        {value.code}
                      </span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
              <PickerFooter
                shown={matches.items.length}
                total={matches.total}
                searching={deferredQuery.trim() !== ''}
                noun="values"
              />
            </CommandList>
          </Command>
          {chosen.size === 0 ? null : (
            <div className="flex justify-end border-t p-1">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => controller.setFilterValues(attribute.attributeId, undefined)}
              >
                Any {attribute.name.toLowerCase()}
              </Button>
            </div>
          )}
        </PopoverContent>
      </Popover>
    </>
  );
}
