import { Check, ChevronsUpDown } from 'lucide-react';
import { useDeferredValue, useId, useMemo, useState } from 'react';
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
import { cn } from '@/lib/utils';
import { matchPickerMembers } from '../worksheet/picker_search';
import type { SlicerControl } from '../worksheet/runtime';
import { PickerFooter } from './picker_footer';

/** The cmdk value of the default choice; member values are prefixed, so none clash. */
const ALL_MEMBERS = 'all';
const memberValue = (memberId: string): string => `m:${memberId}`;

export interface SlicerPickerProps {
  readonly slicer: SlicerControl;
  /** The chosen member; undefined, or a member no longer in the dimension, reads as All. */
  readonly memberId: string | undefined;
  /** `undefined` chooses All (D10). */
  onChange(memberId: string | undefined): void;
}

/**
 * A slicer's member picker (UI spec §4.1): a `Command` in a `Popover` that searches member names
 * and codes and shows each match with its parent path. "All" is always the first choice (D10).
 * Only the first matches are rendered, so a dimension with thousands of members opens and
 * filters without delay.
 */
export function SlicerPicker({ slicer, memberId, onChange }: SlicerPickerProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const current = useMemo(
    () =>
      memberId === undefined ? undefined : slicer.members.find((member) => member.id === memberId),
    [slicer.members, memberId],
  );
  const matches = useMemo(
    () => (open ? matchPickerMembers(slicer.members, deferredQuery) : undefined),
    [open, slicer.members, deferredQuery],
  );

  const choose = (chosen: string | undefined) => {
    setOpen(false);
    setQuery('');
    onChange(chosen);
  };

  return (
    <div className="flex items-center gap-2">
      <Label htmlFor={id}>{slicer.name}</Label>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) {
            setQuery('');
          }
        }}
      >
        <PopoverTrigger asChild>
          <Button
            id={id}
            variant="outline"
            size="sm"
            role="combobox"
            aria-expanded={open}
            className="max-w-56 justify-between font-normal"
          >
            <span className="min-w-0 truncate">{current?.name ?? slicer.allLabel}</span>
            <ChevronsUpDown aria-hidden="true" className="opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80 p-0">
          <Command shouldFilter={false} label={`${slicer.name} members`}>
            <CommandInput
              value={query}
              onValueChange={setQuery}
              placeholder={`Search ${slicer.name.toLowerCase()} by name or code`}
            />
            <CommandList>
              <CommandGroup>
                <CommandItem value={ALL_MEMBERS} onSelect={() => choose(undefined)}>
                  <Check
                    aria-hidden="true"
                    className={cn(current === undefined ? 'opacity-100' : 'opacity-0')}
                  />
                  {slicer.allLabel}
                </CommandItem>
                {matches?.members.map((member) => (
                  <CommandItem
                    key={member.id}
                    value={memberValue(member.id)}
                    onSelect={() => choose(member.id)}
                  >
                    <Check
                      aria-hidden="true"
                      className={cn(current?.id === member.id ? 'opacity-100' : 'opacity-0')}
                    />
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate">{member.name}</span>
                      {member.path === '' ? null : (
                        <span className="truncate text-xs text-muted-foreground">
                          {member.path}
                        </span>
                      )}
                    </span>
                    <span className="ml-auto font-mono text-xs text-muted-foreground">
                      {member.code}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
              <PickerFooter
                shown={matches?.members.length ?? 0}
                total={matches?.total ?? 0}
                searching={deferredQuery.trim() !== ''}
              />
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
}
