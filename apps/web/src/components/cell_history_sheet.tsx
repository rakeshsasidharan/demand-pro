import type {
  AttributeHistoryEntry,
  AttributeHistoryResult,
  HistoryShare,
  NumberFormat,
} from '@demandpro/domain';
import { History } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { DEFAULT_LOCALE, formatMeasureValue } from '@/format/number_format';

export interface CellHistorySheetProps {
  readonly open: boolean;
  onOpenChange(open: boolean): void;
  /** The cell, as the grid names it ("Vendor = Altos, Q1 · Units"). */
  readonly cellLabel: string;
  readonly numberFormat: NumberFormat;
  /**
   * One page of `GET /cells/history`; `cursor` is the `next` of the page before. Pass a stable
   * function (`useCallback`): a new one reloads the history from the newest entry.
   */
  loadPage(cursor: string | undefined): Promise<AttributeHistoryResult>;
  readonly locale?: string;
  /** Where focus goes when the sheet closes: the cell it was opened from (it has no trigger). */
  readonly returnFocus?: HTMLElement | null;
}

const METHOD_LABELS: Record<AttributeHistoryEntry['method'], string> = {
  set: 'Set',
  proportional: 'Spread',
  equal: 'Spread evenly',
  clear: 'Clear',
  hold: 'Hold',
  release: 'Release',
};

/** "Turin, Q1": the row and period the edit was made on (the All row has no path). */
function scopeText(entry: AttributeHistoryEntry): string {
  const row =
    entry.scope.path.length === 0 ? 'All' : entry.scope.path.map((step) => step.label).join(', ');
  return entry.scope.periodName === null ? row : `${row}, ${entry.scope.periodName}`;
}

/**
 * This row's part of the edit (UI spec §5.4): "+40 to this row" for a sum measure, otherwise
 * "12 of this row's cells changed".
 */
export function shareText(share: HistoryShare, format: NumberFormat, locale: string): string {
  const cells =
    share.changedCells === 1
      ? '1 cell of this row changed'
      : `${String(share.changedCells)} of this row's cells changed`;
  if (!('change' in share) || share.change === null) {
    return cells;
  }
  if (share.change === 0) {
    return 'No net change to this row';
  }
  const sign = share.change > 0 ? '+' : '';
  return `${sign}${formatMeasureValue(share.change, format, locale)} to this row`;
}

function HistoryEntry({
  entry,
  format,
  locale,
  dates,
}: {
  entry: AttributeHistoryEntry;
  format: NumberFormat;
  locale: string;
  dates: Intl.DateTimeFormat;
}) {
  const valued = entry.method !== 'hold' && entry.method !== 'release';
  return (
    <li className="flex flex-col gap-1 border-b py-3 last:border-b-0">
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <time dateTime={entry.at}>{dates.format(new Date(entry.at))}</time>
        <span className="truncate">{entry.user ?? 'System'}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant="secondary">{METHOD_LABELS[entry.method]}</Badge>
        <span className="font-medium">
          {scopeText(entry)}
          {valued
            ? `: ${formatMeasureValue(entry.oldAggregate, format, locale)} → ${formatMeasureValue(entry.newAggregate, format, locale)}`
            : ''}
        </span>
      </div>
      {!entry.sameCell && entry.share !== undefined ? (
        <p className="text-sm tabular-nums">{shareText(entry.share, format, locale)}</p>
      ) : null}
      {entry.scope.legacy === true ? (
        <p className="text-xs text-muted-foreground">Recorded before attribute dimensions</p>
      ) : null}
      {entry.reasonCode !== null ? (
        <p className="text-sm">
          <span className="text-muted-foreground">Reason: </span>
          {entry.reasonName ?? entry.reasonCode}
        </p>
      ) : null}
      {entry.note !== null ? <p className="text-sm whitespace-pre-wrap">{entry.note}</p> : null}
    </li>
  );
}

type Load = { state: 'loading' } | { state: 'ready' } | { state: 'failed'; message: string };

/** The sheet's body. It mounts each time the sheet opens, so every open starts from the newest. */
function HistoryBody({
  numberFormat,
  loadPage,
  locale,
}: Pick<CellHistorySheetProps, 'numberFormat' | 'loadPage'> & { locale: string }) {
  const [entries, setEntries] = useState<AttributeHistoryEntry[]>([]);
  const [next, setNext] = useState<string | undefined>(undefined);
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const mounted = useRef(true);
  const sentinel = useRef<HTMLDivElement | null>(null);
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });

  const receive = useCallback(
    (request: Promise<AttributeHistoryResult>, replace: boolean) =>
      request.then(
        (page) => {
          if (!mounted.current) {
            return;
          }
          setEntries((previous) => (replace ? page.entries : [...previous, ...page.entries]));
          setNext(page.next);
          setLoad({ state: 'ready' });
        },
        (error: unknown) => {
          if (mounted.current) {
            setLoad({
              state: 'failed',
              message: error instanceof Error ? error.message : 'The history could not be loaded',
            });
          }
        },
      ),
    [],
  );

  useEffect(() => {
    mounted.current = true;
    void receive(loadPage(undefined), true);
    return () => {
      mounted.current = false;
    };
  }, [loadPage, receive]);

  const fetchPage = useCallback(
    (cursor: string | undefined, replace: boolean) => {
      setLoad({ state: 'loading' });
      void receive(loadPage(cursor), replace);
    },
    [loadPage, receive],
  );

  const loadMore = useCallback(() => {
    if (load.state === 'ready' && next !== undefined) {
      fetchPage(next, false);
    }
  }, [load.state, next, fetchPage]);

  useEffect(() => {
    const target = sentinel.current;
    if (target === null || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver((seen) => {
      if (seen.some((item) => item.isIntersecting)) {
        loadMore();
      }
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [loadMore]);

  return (
    <div className="flex-1 overflow-y-auto px-4 pb-4">
      {entries.length > 0 ? (
        <ol aria-label="Edits">
          {entries.map((entry, at) => (
            <HistoryEntry
              key={`${entry.at}-${String(at)}`}
              entry={entry}
              format={numberFormat}
              locale={locale}
              dates={dates}
            />
          ))}
        </ol>
      ) : null}
      {load.state === 'loading' && entries.length === 0 ? (
        <div className="flex flex-col gap-3" aria-label="Loading history">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : null}
      {load.state === 'ready' && entries.length === 0 && next === undefined ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <History aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>No edits changed this cell yet</EmptyTitle>
            <EmptyDescription>A new edit can take a second to appear.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : null}
      {load.state === 'failed' ? (
        <Alert variant="destructive" className="mt-3">
          <AlertDescription className="flex items-center justify-between gap-2">
            <span>{load.message}</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => fetchPage(next, entries.length === 0)}
            >
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {next !== undefined ? (
        <div ref={sentinel} className="flex justify-center py-3">
          {load.state === 'loading' ? (
            <Spinner aria-label="Loading more" />
          ) : load.state === 'ready' ? (
            <Button size="sm" variant="ghost" onClick={loadMore}>
              Load more
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The history `Sheet` of a cell (UI spec §5.4, TS D30): the edits that changed any cell in the
 * row's scope, on whatever grouping they were made, newest first. Each entry shows the whole edit
 * and, unless it was made on this very cell, this row's share of it. History lags a commit by
 * about a second, so the sheet reloads each time it opens; it loads more as it scrolls.
 */
export function CellHistorySheet({
  open,
  onOpenChange,
  cellLabel,
  numberFormat,
  loadPage,
  locale = DEFAULT_LOCALE,
  returnFocus,
}: CellHistorySheetProps) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-full sm:max-w-120"
        onCloseAutoFocus={(event) => {
          if (returnFocus?.isConnected === true) {
            event.preventDefault();
            returnFocus.focus();
          }
        }}
      >
        <SheetHeader>
          <SheetTitle>History</SheetTitle>
          <SheetDescription>{cellLabel}</SheetDescription>
        </SheetHeader>
        {open ? (
          <HistoryBody numberFormat={numberFormat} loadPage={loadPage} locale={locale} />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
