import type { RowPath } from '@demandpro/domain';
import { rowPathKey } from '@demandpro/hierarchy';
import { ChevronDown, ChevronUp, Search } from 'lucide-react';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { Button } from '@/components/ui/button';
import { Command, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Kbd } from '@/components/ui/kbd';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type {
  AttributeSearchResult,
  AttributeWorksheetController,
} from '../worksheet/attribute_worksheet_controller';
import type { AttributeWorksheetStore } from '../worksheet/attribute_worksheet_store';

/** Matches listed at most; the count says when there are more. */
export const SEARCH_LIMIT = 500;

const NO_RESULT: AttributeSearchResult = { matches: [], truncated: false };

/** True on Apple platforms, where the shortcut is ⌘F rather than Ctrl+F. */
function isApple(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
}

export interface WorksheetSearchProps {
  readonly controller: AttributeWorksheetController;
  readonly store: AttributeWorksheetStore;
}

/**
 * Search over the row values (tech spec §9.5, §10.7; UI spec §4.1): a `Command` in a `Popover`,
 * opened with Ctrl/Cmd+F. It lists every row where a matching value of a row attribute appears,
 * within the filter, and says "n of N". Previous and Next reveal a match, scroll to it and highlight it
 * while the search stays open; choosing a match goes there, closes the search and focuses the
 * row. Closing the search after Previous or Next also focuses the current match.
 */
export function WorksheetSearch({ controller, store }: WorksheetSearchProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  // The matches depend on the filter as well as the text.
  const filter = useStore(store, (state) => state.filter);
  // Nothing is searched while the search is closed.
  const result = useMemo(() => {
    void filter;
    return open ? controller.search(deferredQuery, SEARCH_LIMIT) : NO_RESULT;
  }, [controller, open, deferredQuery, filter]);
  // The position in the matches it was set for; new matches start the count again.
  const [position, setPosition] = useState<{ result: typeof result; index: number }>();
  const current = position?.result === result ? position.index : undefined;
  const setCurrent = (index: number) => setPosition({ result, index });
  // The match shown last by Previous or Next, or chosen; focused when the search closes.
  const shown = useRef<RowPath | undefined>(undefined);
  const inputRef = useRef<HTMLInputElement>(null);

  // Ctrl/Cmd+F opens the search instead of the browser's find (§10.7).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setOpen(true);
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const matches = result.matches;
  const total = matches.length;
  const keys = useMemo(() => matches.map((path) => rowPathKey(path)), [matches]);
  // The highlighted item: the user's (arrow keys, pointer) while it is listed, else the current
  // match, else the first, so Enter always has a match to go to.
  const [highlight, setHighlight] = useState('');
  const highlighted = keys.includes(highlight) ? highlight : (keys[current ?? 0] ?? '');
  const step = (delta: 1 | -1) => {
    if (total === 0) {
      return;
    }
    const next =
      current === undefined ? (delta === 1 ? 0 : total - 1) : (current + delta + total) % total;
    const path = matches[next] as RowPath;
    setCurrent(next);
    setHighlight(keys[next] ?? '');
    shown.current = path;
    controller.goToMatch(path, { focus: false });
  };

  // The row takes focus once the popover has closed (below), so the trigger does not take it back.
  const choose = (index: number) => {
    shown.current = matches[index];
    setCurrent(index);
    setOpen(false);
  };

  const count =
    deferredQuery.trim() === ''
      ? ''
      : total === 0
        ? 'No matches'
        : current === undefined
          ? `${total.toLocaleString('en-US')}${result.truncated ? '+' : ''} ${
              total === 1 ? 'match' : 'matches'
            }`
          : `${(current + 1).toLocaleString('en-US')} of ${total.toLocaleString('en-US')}${
              result.truncated ? '+' : ''
            }`;
  const shortcut = isApple() ? '⌘F' : 'Ctrl F';

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          aria-keyshortcuts="Control+F Meta+F"
          className="text-muted-foreground"
        >
          <Search aria-hidden="true" />
          Search
          <Kbd aria-hidden="true">{shortcut}</Kbd>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-96 p-0"
        onCloseAutoFocus={(event) => {
          const path = shown.current;
          shown.current = undefined;
          if (path !== undefined && controller.goToMatch(path, { focus: true })) {
            event.preventDefault();
          }
        }}
      >
        <Command
          shouldFilter={false}
          label="Search rows"
          loop
          value={highlighted}
          onValueChange={setHighlight}
        >
          <CommandInput
            ref={inputRef}
            value={query}
            onValueChange={(value) => {
              setQuery(value);
              shown.current = undefined;
              if (value.trim() === '') {
                controller.clearMatch();
              }
            }}
            placeholder="Search row values by name or code"
            onKeyDown={(event) => {
              // F3 and Shift+F3 step through the matches, as in a browser's find.
              if (event.key === 'F3') {
                event.preventDefault();
                step(event.shiftKey ? -1 : 1);
              }
            }}
          />
          <div className="flex items-center gap-1 border-b px-3 py-1">
            <span role="status" aria-live="polite" className="text-xs text-muted-foreground">
              {count}
            </span>
            <Button
              variant="ghost"
              size="icon-sm"
              className="ml-auto"
              aria-label="Previous match"
              disabled={total === 0}
              onClick={() => step(-1)}
            >
              <ChevronUp aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Next match"
              disabled={total === 0}
              onClick={() => step(1)}
            >
              <ChevronDown aria-hidden="true" />
            </Button>
          </div>
          {total === 0 ? null : (
            <CommandList>
              {matches.map((path, index) => (
                <SearchMatch
                  key={keys[index]}
                  value={keys[index] as string}
                  controller={controller}
                  path={path}
                  current={index === current}
                  onSelect={() => choose(index)}
                />
              ))}
            </CommandList>
          )}
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function SearchMatch({
  value,
  controller,
  path,
  current,
  onSelect,
}: {
  value: string;
  controller: AttributeWorksheetController;
  path: RowPath;
  current: boolean;
  onSelect: () => void;
}) {
  const { name, context } = controller.describeMatch(path);
  return (
    <CommandItem value={value} onSelect={onSelect} aria-current={current || undefined}>
      <span className="flex min-w-0 flex-col">
        <span className="truncate">{name}</span>
        {context === '' ? null : (
          <span className="truncate text-xs text-muted-foreground">{context}</span>
        )}
      </span>
    </CommandItem>
  );
}
