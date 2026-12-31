import { BLANK_VALUE_CODE } from '@demandpro/domain';
import { Check, ChevronsUpDown } from 'lucide-react';
import { useDeferredValue, useMemo, useState } from 'react';
import { matchValues, type AttributeColumn } from '../admin/main_items';
import { PickerFooter } from './picker_footer';
import { Button } from '@/components/ui/button';
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

export interface ValuePickerProps {
  readonly attribute: AttributeColumn;
  /** The value now chosen; undefined reads as the blank value. */
  readonly valueId: string | undefined;
  /** The accessible name of the trigger, such as "Family of TURIN-1S-64C". */
  readonly label: string;
  readonly disabled?: boolean;
  /** `outline` in forms, `ghost` (the default) in table cells. */
  readonly variant?: 'ghost' | 'outline';
  /** Runs when a value other than the current one is picked. */
  onPick(valueId: string): void;
}

/**
 * An attribute value picker (UI spec §10.10, tech spec D29): a `Button` showing the value's
 * description (the blank value `-` muted) that opens a `Command` in a `Popover` listing the
 * attribute's values by description, with the code muted. Values are only picked, never typed;
 * the first {@link VALUE_PICKER_LIMIT} matches are listed, then a count.
 */
export function ValuePicker({
  attribute,
  valueId,
  label,
  disabled = false,
  variant = 'ghost',
  onPick,
}: ValuePickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const current = attribute.byId.get(valueId ?? attribute.blankId ?? '');
  const blank = current === undefined || current.code === BLANK_VALUE_CODE;
  const matches = useMemo(
    () => (open ? matchValues(attribute.values, deferredQuery) : undefined),
    [open, attribute.values, deferredQuery],
  );
  const choose = (chosen: string): void => {
    setOpen(false);
    setQuery('');
    if (chosen !== current?.id) {
      onPick(chosen);
    }
  };
  return (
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
          type="button"
          variant={variant}
          size="sm"
          role="combobox"
          aria-expanded={open}
          aria-label={label}
          disabled={disabled}
          className={cn(
            'w-full min-w-0 justify-between font-normal',
            variant === 'outline' && 'max-w-56',
          )}
        >
          <span className={cn('min-w-0 truncate', blank && 'text-muted-foreground')}>
            {current?.description ?? BLANK_VALUE_CODE}
          </span>
          <ChevronsUpDown aria-hidden="true" className="opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-0">
        <Command shouldFilter={false} label={`${attribute.name} values`}>
          <CommandInput
            value={query}
            onValueChange={setQuery}
            placeholder={`Search ${attribute.name.toLowerCase()} by description or code`}
          />
          <CommandList>
            <CommandGroup>
              {matches?.values.map((value) => (
                <CommandItem
                  key={value.id}
                  value={`v:${value.id}`}
                  onSelect={() => choose(value.id)}
                >
                  <Check
                    aria-hidden="true"
                    className={cn(current?.id === value.id ? 'opacity-100' : 'opacity-0')}
                  />
                  <span
                    className={cn(
                      'min-w-0 truncate',
                      value.code === BLANK_VALUE_CODE && 'text-muted-foreground',
                    )}
                  >
                    {value.description}
                  </span>
                  <span className="ml-auto shrink-0 font-mono text-xs text-muted-foreground">
                    {value.code}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
            <PickerFooter
              shown={matches?.values.length ?? 0}
              total={matches?.total ?? 0}
              searching={deferredQuery.trim() !== ''}
              noun="values"
            />
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
