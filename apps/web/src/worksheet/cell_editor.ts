import type {
  AttributeCellEditRequest,
  AttributeHoldRequest,
  CellEditResult,
  EditRejectionReason,
  HoldResult,
  OverrideReason,
  RejectedEdit,
} from '@demandpro/domain';
import type { DimensionIndex, MeasureRowOfPath, TimeColumn } from '@demandpro/hierarchy';
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { AttributeWorksheetController } from './attribute_worksheet_controller';
import type { CellCache, EditedScope } from './cell_cache';
import { parseTsv, formatTsv } from './clipboard';
import { formatEditText, parseEditText } from './edit_text';
import type { CellAddress, CellSelection, InteractionStore } from './interaction_store';
import { pasteTargets, rangeAddresses, rangeOf } from './range';
import { summariseRange, type RangeStats } from './range_stats';
import { FLAG_ALL_HELD, FLAG_SOME_HELD, FLAG_SOME_OVERRIDDEN } from './cell_flags';

/** What the editor needs from the API. */
export interface CellEditApi {
  cellsEdit(request: AttributeCellEditRequest): Promise<CellEditResult>;
  /** `POST /holds`; without it the cells cannot be held or released. */
  setHeld?(request: AttributeHoldRequest): Promise<HoldResult>;
  /** `GET /override-reasons`: the active reason codes. Without it no reason can be chosen. */
  overrideReasons?(): Promise<readonly OverrideReason[]>;
}

/** One reason code the user can pick. */
export interface ReasonChoice {
  readonly code: string;
  readonly name: string;
}

/** What the user answered in the reason popover (UI spec §5.2). */
export interface ReasonAnswer {
  readonly reasonCode?: string;
  readonly note?: string;
}

/** The reason popover that is open: which cell it hangs on and why it opened. */
export interface ReasonPrompt {
  readonly cell: CellAddress;
  /** Without a reason the edit cannot be saved (D22). */
  readonly required: boolean;
  /** The server's explanation, when it was the server that asked. */
  readonly message: string | undefined;
  /** A paste asks once for every edit in it; `count` is how many need the reason. */
  readonly paste: { readonly count: number } | undefined;
}

/** A clear of overrides waiting for the user's confirmation (D21). */
export interface ClearConfirmation {
  readonly cells: readonly CellAddress[];
  /** Leaf cells in the cleared scopes, from the dry run. */
  readonly leafCount: number;
  /** Held leaves in those scopes that keep their overrides (D23). */
  readonly heldCount: number;
  /** Some cell is above a leaf: it clears every override below it. */
  readonly aggregate: boolean;
  readonly pending: boolean;
}

/** What the cell menu offers for a cell (UI spec §5.3). */
export interface CellMenuState {
  /** The cell can be edited, so "Edit with reason…" is offered. */
  readonly editable: boolean;
  /** "Clear override": only on an override measure; enabled when something is overridden. */
  readonly clearOverride: 'hidden' | 'disabled' | 'enabled';
  /** "Hold": some cell in scope is not held. */
  readonly canHold: boolean;
  /** "Release hold": some cell in scope is held. */
  readonly canRelease: boolean;
}

/** What holding or releasing did. */
export type HoldOutcome =
  | { readonly ok: true; readonly leafCount: number }
  | { readonly ok: false; readonly message: string };

/** What clearing overrides did. */
export interface ClearSummary {
  readonly cleared: number;
  readonly rejected: number;
}

/** The message of every rejection reason the server can give (tech spec §8.4). */
export const EDIT_REJECTION_MESSAGES: Readonly<Record<EditRejectionReason, string>> = {
  not_editable: 'This cell cannot be edited.',
  not_spreadable: 'This value cannot be spread to the cells below.',
  validation: 'This value is not valid for the measure.',
  conflict: 'Someone else changed this cell while you were editing.',
  no_basis:
    'There is nothing to spread in proportion to: every cell below is empty or zero. Edit the cells below instead.',
  locked_in_scope: 'Some of the cells below are in a closed period and cannot be changed.',
  held_in_scope: 'Every cell below is held, so there is nothing to change.',
  mixed_sign:
    'The cells below mix positive and negative values, so the value cannot be spread in proportion.',
  scope_too_large: 'This cell covers too many cells to edit at once. Edit it at a lower level.',
  reason_required: 'This edit needs a reason.',
  unknown_reason: 'The reason given for this edit is not recognised.',
};

/** Shown when the request itself failed (network, server error), not when an edit was refused. */
export const EDIT_REQUEST_FAILED = 'The edit could not be saved. Check your connection and retry.';

/**
 * Whether a measure row's cells aggregate several main items (UI spec §4.2): some dimension of the
 * measure's cube has no main item step on the row's path, so the row spans more than one of its
 * main items (a dimension that is not on the rows totals over all of it, D28).
 */
export function isAggregateRow(
  row: Pick<MeasureRowOfPath, 'path'>,
  cubeDimensionIds: readonly string[],
  mainItemAttributes: ReadonlyMap<string, string>,
): boolean {
  const steps = new Set(row.path.map((step) => step.attributeId));
  return cubeDimensionIds.some((dimensionId) => {
    const mainItem = mainItemAttributes.get(dimensionId);
    return mainItem === undefined || !steps.has(mainItem);
  });
}

/** The key of a cell address in the editor's maps. */
export function addressKey(cell: CellAddress): string {
  return `${cell.rowKey}\u0000${cell.columnKey}`;
}

/** An edit the user made that is not confirmed by the server yet; its value is shown meanwhile. */
export interface PendingEdit {
  readonly value: number | null;
}

/** An edit the server refused. The cell shows its old value again and says why. */
export interface CellRejection {
  /** `action_failed`: a clear the server refused or could not be sent; it has no value to retry. */
  readonly reason: EditRejectionReason | 'request_failed' | 'action_failed';
  readonly message: string;
  /** The value the cell holds now, for a conflict. */
  readonly currentValue?: number | null;
  /** What the user tried to save; Retry sends it again. */
  readonly attempted: number | null;
}

/** An aggregate edit waiting for the user's confirmation (tech spec §10.4). */
export interface EditConfirmation {
  readonly cell: CellAddress;
  readonly value: number | null;
  readonly leafCount: number;
  /** Held leaves in scope that keep their values (D23). */
  readonly heldCount: number;
  /** The reason the user gave for this edit, sent again when they confirm. */
  readonly reason?: ReasonAnswer | undefined;
}

/** What a paste did (tech spec §10.4): applied, never sent, and refused by the server. */
export interface PasteSummary {
  readonly applied: number;
  /** Values not sent: a cell that is read-only, not loaded, outside the grid, unchanged or not a number. */
  readonly skipped: number;
  /** Values not sent because the cell is in a closed period (D13); not counted in `skipped`. */
  readonly closed: number;
  readonly rejected: number;
}

/** The server takes at most this many edits in one request (tech spec §8.4). */
export const MAX_EDITS_PER_REQUEST = 5000;

export interface DraftError {
  readonly cell: CellAddress;
  readonly message: string;
}

export interface EditSessionState {
  /** Optimistic values by {@link addressKey}. */
  readonly pending: Readonly<Record<string, PendingEdit>>;
  readonly rejections: Readonly<Record<string, CellRejection>>;
  readonly confirmation: EditConfirmation | undefined;
  /** Why the text in the open editor cannot be saved. */
  readonly draftError: DraftError | undefined;
  /** False once the user turned the aggregate confirmation off for this session. */
  readonly confirmAggregates: boolean;
  /** The reason popover, while it is open. */
  readonly reasonPrompt: ReasonPrompt | undefined;
  /** The active reason codes once loaded; `undefined` until then. */
  readonly reasons: readonly ReasonChoice[] | undefined;
  /** Why the reason codes could not be loaded. */
  readonly reasonsError: string | undefined;
  /** The reason given last in this session, offered again by default and applied to pastes. */
  readonly lastReason: ReasonAnswer | undefined;
  readonly clearConfirmation: ClearConfirmation | undefined;
}

export type EditSessionStore = StoreApi<EditSessionState>;

function omit<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([entry]) => entry !== key));
}

interface Located {
  readonly address: CellAddress;
  readonly row: MeasureRowOfPath;
  readonly column: TimeColumn;
}

export interface CellEditorOptions {
  readonly worksheetId: string;
  readonly controller: AttributeWorksheetController;
  readonly cache: CellCache;
  readonly interaction: InteractionStore;
  readonly api: CellEditApi;
  /** The time tree the cache's overlap check needs (row paths need no index, §6.3). */
  readonly timeIndex: DimensionIndex;
  /** Weight measure id → the measures weighted by it (tech spec §10.3). */
  readonly dependants: ReadonlyMap<string, readonly string[]>;
  readonly locale: string;
  /** A cell above the leaf on either axis (needs the confirmation of §10.4). */
  isAggregate(row: MeasureRowOfPath, column: TimeColumn): boolean;
  /** The percentage from which an edit of this measure needs a reason (D22), when it has one. */
  reasonThreshold?(measureId: string): number | undefined;
  /** Whether the measure overrides a baseline (D21): only then can its overrides be cleared. */
  isOverrideMeasure?(measureId: string): boolean;
}

/** Whether a change from `before` to `value` reaches the threshold; the server applies the same test. */
export function reachesReasonThreshold(
  before: number | null,
  value: number | null,
  threshold: number | undefined,
): boolean {
  if (threshold === undefined || value === null) {
    return false;
  }
  return (
    before === null ||
    before === 0 ||
    (Math.abs(value - before) / Math.abs(before)) * 100 >= threshold
  );
}

/**
 * The edit lifecycle of tech spec §10.4, without React. It opens and closes the inline editor
 * (through the interaction store), checks the text, asks for confirmation before an aggregate
 * edit (with a dry run for the leaf count), saves one edit at a time in the order the user made
 * them (D1e), shows the new value optimistically, and rolls it back with a message on a
 * rejection. After a save it drops the cached cells the edit can have changed and waits for the
 * visible ones to be fetched again (§10.3).
 */
export class CellEditor {
  readonly session: EditSessionStore = createStore<EditSessionState>()(() => ({
    pending: {},
    rejections: {},
    confirmation: undefined,
    draftError: undefined,
    confirmAggregates: true,
    reasonPrompt: undefined,
    reasons: undefined,
    reasonsError: undefined,
    lastReason: undefined,
    clearConfirmation: undefined,
  }));
  /** Resolves the reason popover that is open; undefined when it was cancelled. */
  private reasonResolver: ((answer: ReasonAnswer | undefined) => void) | undefined;
  /** The cell whose next commit offers the reason popover even when none is required. */
  private reasonFor: string | undefined;
  /** The reason each cell's last save was made with, for a retry. */
  private readonly answers = new Map<string, ReasonAnswer>();
  private reasonsLoad: Promise<void> | undefined;
  /** Saves run one after the other, so each edit's expected value is the previous one's result. */
  private queue: Promise<void> = Promise.resolve();
  private index:
    | { model: unknown; rows: Map<string, MeasureRowOfPath>; columns: Map<string, TimeColumn> }
    | undefined;

  constructor(private readonly options: CellEditorOptions) {}

  /** The cell at an address, when it is a value cell of the current view. */
  private locate(address: CellAddress): Located | undefined {
    const model = this.options.controller.getViewModel();
    if (this.index?.model !== model) {
      const rows = new Map<string, MeasureRowOfPath>();
      for (const row of model.rows) {
        if (row.kind === 'measure') {
          rows.set(row.key, row);
        }
      }
      this.index = {
        model,
        rows,
        columns: new Map(model.columns.map((column) => [column.key, column])),
      };
    }
    const row = this.index.rows.get(address.rowKey);
    const column = this.index.columns.get(address.columnKey);
    return row === undefined || column === undefined ? undefined : { address, row, column };
  }

  private cached(located: Located) {
    const { scenarioId } = this.options.controller.getViewModel();
    return scenarioId === undefined
      ? undefined
      : this.options.cache.getCell(
          scenarioId,
          located.row.path,
          located.row.measureId,
          located.column.periodId,
        );
  }

  /** Whether the cell is in a fully closed period (D13): its edits are blocked up front. */
  private inClosedPeriod(located: Located): boolean {
    return this.options.cache.closedPeriodIds.has(located.column.periodId);
  }

  /** Whether the cell is loaded, in an open period, and the server says it can be edited. */
  canEdit(address: CellAddress): boolean {
    const located = this.locate(address);
    return (
      located !== undefined &&
      this.cached(located)?.meta.editable === true &&
      !this.inClosedPeriod(located)
    );
  }

  /**
   * Opens the editor on a cell. With `typed`, the editor starts with that character (the user
   * began typing); without it, it starts on the current value, selected. Returns false when the
   * cell cannot be edited (not loaded, read-only, locked) and nothing changes.
   */
  begin(address: CellAddress, typed?: string): boolean {
    if (!this.canEdit(address)) {
      return false;
    }
    const located = this.locate(address) as Located;
    this.dismissNotice();
    this.session.setState({ draftError: undefined });
    const text = typed ?? formatEditText(this.cached(located)?.value ?? null, this.options.locale);
    this.options.interaction.getState().startEdit(address, text, typed === undefined);
    return true;
  }

  /**
   * "Edit with reason…" (UI spec §5.2): opens the editor as {@link begin} does, and the next
   * commit asks for a reason even when the measure does not require one.
   */
  beginWithReason(address: CellAddress): boolean {
    if (!this.begin(address)) {
      return false;
    }
    this.reasonFor = addressKey(address);
    return true;
  }

  /** Escape: closes the editor and drops what was typed. */
  cancel(): void {
    this.reasonFor = undefined;
    this.options.interaction.getState().endEdit();
    this.session.setState({ draftError: undefined });
  }

  /**
   * Enter, Tab or leaving the editor. An invalid text keeps the editor open with a message, or,
   * with `leaving`, closes it without saving. An unchanged value closes it without a request.
   */
  async commit(options: { leaving?: boolean } = {}): Promise<void> {
    const { interaction } = this.options;
    const edit = interaction.getState().edit;
    if (edit === undefined) {
      return;
    }
    const located = this.locate(edit.cell);
    const parsed = parseEditText(edit.draft, this.options.locale);
    if (located === undefined || !parsed.ok) {
      if (located === undefined || options.leaving === true) {
        this.cancel();
      } else if (!parsed.ok) {
        this.session.setState({ draftError: { cell: edit.cell, message: parsed.message } });
      }
      return;
    }
    const cell = this.cached(located);
    interaction.getState().endEdit();
    this.session.setState({ draftError: undefined });
    const offered = this.reasonFor === addressKey(edit.cell);
    this.reasonFor = undefined;
    if (cell === undefined || !cell.meta.editable || parsed.value === cell.value) {
      return;
    }
    let reason: ReasonAnswer | undefined;
    const required = reachesReasonThreshold(
      cell.value,
      parsed.value,
      this.options.reasonThreshold?.(located.row.measureId),
    );
    if (required || offered) {
      // The value shows, in italics, while the popover is open; Esc drops the edit (UI spec §5.2).
      const key = addressKey(located.address);
      this.setPending(key, parsed.value);
      reason = await this.askReason(located.address, { required });
      if (reason === undefined) {
        this.rollback(key);
        return;
      }
    }
    if (
      this.options.isAggregate(located.row, located.column) &&
      this.session.getState().confirmAggregates
    ) {
      await this.preview(located, parsed.value, reason);
    } else {
      await this.save(located, parsed.value, undefined, reason);
    }
  }

  /**
   * The values of a selection as rows of cells, top to bottom and left to right: `undefined` for
   * a cell that is not loaded yet. Group rows have no values and are not in it.
   */
  private selectedValues(selection: CellSelection | undefined): (number | null | undefined)[][] {
    const model = this.options.controller.getViewModel();
    const range = rangeOf(model, selection);
    if (range === undefined) {
      return [];
    }
    return rangeAddresses(model, range).map((row) =>
      row.map((address) => {
        const located = this.locate(address);
        const key = addressKey(address);
        const pending = this.session.getState().pending[key];
        return pending !== undefined
          ? pending.value
          : located === undefined
            ? undefined
            : this.cached(located)?.value;
      }),
    );
  }

  /** The cell count and the sum of a selection, for the status bar. */
  stats(selection: CellSelection | undefined): RangeStats | undefined {
    const rows = this.selectedValues(selection);
    return rows.length === 0 ? undefined : summariseRange(rows.flat());
  }

  /**
   * The selection as tab-separated text of raw values (an empty cell is empty text), in the
   * locale's number notation so that a paste reads it back unchanged.
   */
  copy(selection: CellSelection | undefined): string | undefined {
    const rows = this.selectedValues(selection);
    if (rows.length === 0) {
      return undefined;
    }
    return formatTsv(
      rows.map((row) => row.map((value) => formatEditText(value ?? null, this.options.locale))),
    );
  }

  /**
   * Pastes clipboard text with its top-left value at `anchor` (tech spec §10.4, D1e). Every
   * value that lands on an editable, loaded cell and changes it becomes one edit; the edits go
   * to the server in one ordered batch, top to bottom and then left to right, so each sees the
   * result of those before it, and a parent edited before its children is spread first. The
   * others are skipped without a request. Pasted values show at once and roll back, with the
   * server's reason, on a rejection.
   */
  paste(anchor: CellAddress, text: string): Promise<PasteSummary> {
    const matrix = parseTsv(text);
    const model = this.options.controller.getViewModel();
    const width = matrix.reduce((most, row) => Math.max(most, row.length), 0);
    const targets = pasteTargets(model, anchor, matrix.length, width);
    let skipped = 0;
    let closed = 0;
    const batch: PastedEdit[] = [];
    matrix.forEach((values, y) => {
      values.forEach((raw, x) => {
        const target = targets[y]?.[x];
        const located = target === undefined ? undefined : this.locate(target);
        const cell = located === undefined ? undefined : this.cached(located);
        const parsed = parseEditText(raw, this.options.locale);
        if (located !== undefined && cell?.meta.editable === true && this.inClosedPeriod(located)) {
          // Counted apart from the other skips, so the user hears why (D13).
          closed += 1;
          return;
        }
        if (
          located === undefined ||
          cell === undefined ||
          !cell.meta.editable ||
          !parsed.ok ||
          parsed.value === cell.value
        ) {
          skipped += 1;
          return;
        }
        batch.push({ located, value: parsed.value, expected: cell.value });
      });
    });
    if (batch.length === 0) {
      return Promise.resolve({ applied: 0, skipped, closed, rejected: 0 });
    }
    this.dismissNotice();
    const needing = batch.filter((edit) =>
      reachesReasonThreshold(
        edit.expected,
        edit.value,
        this.options.reasonThreshold?.(edit.located.row.measureId),
      ),
    );
    const start = async (): Promise<PasteSummary> => {
      let reason = this.session.getState().lastReason;
      if (needing.length > 0 && reason?.reasonCode === undefined) {
        // Nothing to reuse: ask once for the whole paste (UI spec §5.2).
        reason = await this.askReason(anchor, {
          required: true,
          paste: { count: needing.length },
        });
        if (reason === undefined) {
          return { applied: 0, skipped: skipped + batch.length, closed, rejected: 0 };
        }
      }
      const withReason = new Set(needing);
      const sent = batch.map((edit) =>
        withReason.has(edit) && reason !== undefined ? { ...edit, reason } : edit,
      );
      const pending = { ...this.session.getState().pending };
      for (const edit of sent) {
        pending[addressKey(edit.located.address)] = { value: edit.value };
      }
      this.session.setState({ pending });
      const run = async (): Promise<PasteSummary> => {
        const summary = await this.sendBatch(sent);
        return { ...summary, skipped, closed };
      };
      const next = this.queue.then(run, run);
      this.queue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };
    return start();
  }

  /** Sends pasted edits in requests of at most {@link MAX_EDITS_PER_REQUEST}, in order. */
  private async sendBatch(
    batch: readonly PastedEdit[],
  ): Promise<Omit<PasteSummary, 'skipped' | 'closed'>> {
    const { scenarioId } = this.options.controller.getViewModel();
    let applied = 0;
    let rejected = 0;
    const settle = (edit: PastedEdit, refusal?: CellRejection): void => {
      const key = addressKey(edit.located.address);
      const state = this.session.getState();
      this.session.setState({
        pending: omit(state.pending, key),
        rejections:
          refusal === undefined ? state.rejections : { ...state.rejections, [key]: refusal },
      });
    };
    for (let from = 0; from < batch.length; from += MAX_EDITS_PER_REQUEST) {
      const chunk = batch.slice(from, from + MAX_EDITS_PER_REQUEST);
      const items = chunk.map((edit) =>
        this.editItem(edit.located, edit.value, edit.expected, edit.reason),
      );
      if (scenarioId === undefined || items.some((item) => item === undefined)) {
        for (const edit of batch.slice(from)) {
          settle(edit, failure(edit.value));
        }
        return { applied, rejected: rejected + batch.length - from };
      }
      let result: CellEditResult;
      try {
        result = await this.options.api.cellsEdit({
          scenarioId,
          worksheetId: this.options.worksheetId,
          edits: items as AttributeCellEditRequest['edits'],
        });
      } catch {
        // Later chunks depend on this one's result, so none of them is sent.
        for (const edit of batch.slice(from)) {
          settle(edit, failure(edit.value));
        }
        return { applied, rejected: rejected + batch.length - from };
      }
      const refused = new Map(result.rejected.map((entry) => [entry.index, entry]));
      const done = new Set(result.applied.map((entry) => entry.index));
      await this.options.cache.acknowledgeEdit(scenarioId, result.versions);
      chunk.forEach((edit, index) => {
        const refusal = refused.get(index);
        if (refusal !== undefined) {
          rejected += 1;
          settle(edit, rejection(refusal, edit.value));
        } else if (done.has(index)) {
          applied += 1;
          const scope = this.editedScope(edit.located);
          if (scope !== undefined) {
            this.options.cache.invalidateOverlapping(
              scope,
              this.options.timeIndex,
              this.options.dependants,
            );
          }
        } else {
          rejected += 1;
          settle(edit, failure(edit.value));
        }
      });
      await this.options.cache.idle();
      // The refetched values replace the optimistic ones only now, so no cell flickers.
      for (const edit of chunk) {
        if (this.session.getState().rejections[addressKey(edit.located.address)] === undefined) {
          settle(edit);
        }
      }
    }
    return { applied, rejected };
  }

  /** Asks the server how many leaves an aggregate edit reaches, then waits for the user. */
  private async preview(
    located: Located,
    value: number | null,
    given?: ReasonAnswer,
  ): Promise<void> {
    const key = addressKey(located.address);
    this.setPending(key, value);
    const { attempt, reason } = await this.sendAskingReason(located, value, true, undefined, given);
    if (attempt === undefined) {
      this.rollback(key);
    } else if (attempt.kind !== 'applied') {
      this.rollback(key, attempt.rejection(value));
    } else {
      this.session.setState({
        confirmation: {
          cell: located.address,
          value,
          leafCount: attempt.applied.leafCount,
          heldCount: attempt.applied.heldCount,
          reason,
        },
      });
    }
  }

  /** The user confirmed the aggregate edit: save it. */
  async confirm(): Promise<void> {
    const { confirmation } = this.session.getState();
    if (confirmation === undefined) {
      return;
    }
    this.session.setState({ confirmation: undefined });
    const located = this.locate(confirmation.cell);
    if (located === undefined) {
      this.rollback(addressKey(confirmation.cell));
      return;
    }
    await this.save(located, confirmation.value, undefined, confirmation.reason);
  }

  /** The user declined the aggregate edit: the old value shows again. */
  decline(): void {
    const { confirmation } = this.session.getState();
    if (confirmation !== undefined) {
      this.session.setState({
        confirmation: undefined,
        pending: omit(this.session.getState().pending, addressKey(confirmation.cell)),
      });
    }
  }

  /** "Do not ask again": aggregate edits save at once for the rest of the session. */
  setConfirmAggregates(confirm: boolean): void {
    this.session.setState({ confirmAggregates: confirm });
  }

  /** Retry after a conflict or a failed request: sends the same value against the current one. */
  async retry(address: CellAddress): Promise<void> {
    const key = addressKey(address);
    const rejection = this.session.getState().rejections[key];
    const located = this.locate(address);
    this.session.setState({ rejections: omit(this.session.getState().rejections, key) });
    if (rejection === undefined || located === undefined) {
      return;
    }
    // A conflict carries the value the server holds; the retry expects exactly that.
    await this.save(located, rejection.attempted, rejection.currentValue, this.answers.get(key));
  }

  /** Closes the message of a rejection. */
  dismiss(address: CellAddress): void {
    this.session.setState({
      rejections: omit(this.session.getState().rejections, addressKey(address)),
    });
  }

  /** The active reason codes, loaded once; a failure is shown in the popover and retried on the next one. */
  private ensureReasons(): Promise<void> {
    if (this.session.getState().reasons !== undefined) {
      return Promise.resolve();
    }
    const load = this.options.api.overrideReasons;
    if (load === undefined) {
      this.session.setState({ reasons: [] });
      return Promise.resolve();
    }
    this.reasonsLoad ??= load
      .call(this.options.api)
      .then(
        (reasons) => {
          this.session.setState({
            reasons: reasons
              .filter((reason) => reason.active)
              .sort((a, b) => a.sortOrder - b.sortOrder)
              .map((reason) => ({ code: reason.code, name: reason.name })),
            reasonsError: undefined,
          });
        },
        () => {
          this.session.setState({ reasonsError: 'The reasons could not be loaded. Try again.' });
        },
      )
      .finally(() => {
        this.reasonsLoad = undefined;
      });
    return this.reasonsLoad;
  }

  /**
   * Opens the reason popover on a cell and waits for the answer: the reason and note, or
   * `undefined` when the user cancelled (UI spec §5.2). A popover still open is cancelled.
   */
  private askReason(
    cell: CellAddress,
    options: {
      required: boolean;
      message?: string;
      paste?: { count: number };
    },
  ): Promise<ReasonAnswer | undefined> {
    this.reasonResolver?.(undefined);
    return new Promise((resolve) => {
      this.reasonResolver = resolve;
      this.session.setState({
        reasonPrompt: {
          cell,
          required: options.required,
          message: options.message,
          paste: options.paste,
        },
      });
      void this.ensureReasons();
    });
  }

  /** The user chose a reason and confirmed. */
  answerReason(answer: ReasonAnswer): void {
    const resolve = this.reasonResolver;
    this.reasonResolver = undefined;
    this.session.setState({
      reasonPrompt: undefined,
      ...(answer.reasonCode === undefined ? {} : { lastReason: answer }),
    });
    resolve?.(answer);
  }

  /** Esc or Cancel in the reason popover: the edit is dropped. */
  cancelReason(): void {
    const resolve = this.reasonResolver;
    this.reasonResolver = undefined;
    this.session.setState({ reasonPrompt: undefined });
    resolve?.(undefined);
  }

  /**
   * Sends an edit and, when the server wants a reason (a threshold the client did not know, or a
   * reason that was deactivated meanwhile), asks for one and sends it again. `attempt` is
   * `undefined` when the user cancelled the question.
   */
  private async sendAskingReason(
    located: Located,
    value: number | null,
    dryRun: boolean,
    expected: number | null | undefined,
    given: ReasonAnswer | undefined,
  ): Promise<{ attempt: SendOutcome | undefined; reason: ReasonAnswer | undefined }> {
    let reason = given;
    let attempt = await this.send(located, value, dryRun, expected, reason);
    if (
      attempt.kind === 'rejected' &&
      (attempt.code === 'reason_required' || attempt.code === 'unknown_reason')
    ) {
      if (attempt.code === 'unknown_reason') {
        this.session.setState({ reasons: undefined });
      }
      reason = await this.askReason(located.address, { required: true, message: attempt.message });
      if (reason === undefined) {
        return { attempt: undefined, reason: undefined };
      }
      attempt = await this.send(located, value, dryRun, expected, reason);
    }
    return { attempt, reason };
  }

  /**
   * The cells a menu action on `address` reaches: the selected range when it holds the cell,
   * otherwise the cell alone (UI spec §5.3).
   */
  private targets(address: CellAddress): Located[] {
    const model = this.options.controller.getViewModel();
    const range = rangeOf(model, this.options.interaction.getState().selection);
    const inRange =
      range === undefined
        ? []
        : rangeAddresses(model, range)
            .flat()
            .filter((candidate) => addressKey(candidate) === addressKey(address));
    const addresses =
      inRange.length > 0 && range !== undefined ? rangeAddresses(model, range).flat() : [address];
    return addresses.flatMap((candidate) => {
      const located = this.locate(candidate);
      return located === undefined ? [] : [located];
    });
  }

  /** What the cell menu offers for a cell and the selection it sits in. */
  menuState(address: CellAddress): CellMenuState {
    const targets = this.targets(address);
    const flags = targets.map((target) => this.cached(target)?.flags ?? 0);
    const first = this.locate(address);
    const overrideMeasure =
      first !== undefined && this.options.isOverrideMeasure?.(first.row.measureId) === true;
    const editable = this.canEdit(address);
    const anyOverridden = flags.some((value) => (value & FLAG_SOME_OVERRIDDEN) !== 0);
    const canHoldAll = this.options.api.setHeld !== undefined && targets.length > 0;
    return {
      editable,
      clearOverride: !overrideMeasure
        ? 'hidden'
        : editable && anyOverridden
          ? 'enabled'
          : 'disabled',
      canHold: canHoldAll && flags.some((value) => (value & FLAG_ALL_HELD) === 0),
      canRelease: canHoldAll && flags.some((value) => (value & FLAG_SOME_HELD) !== 0),
    };
  }

  /** Holds or releases the open leaves under the target cells (D23) and refreshes their markers. */
  async setHeld(address: CellAddress, held: boolean): Promise<HoldOutcome> {
    const { scenarioId } = this.options.controller.getViewModel();
    const targets = this.targets(address);
    const api = this.options.api;
    if (scenarioId === undefined || api.setHeld === undefined || targets.length === 0) {
      return { ok: false, message: 'These cells cannot be held.' };
    }
    try {
      const result = await api.setHeld({
        scenarioId,
        worksheetId: this.options.worksheetId,
        cells: targets.map((target) => ({
          path: [...target.row.path],
          measureId: target.row.measureId,
          periodId: target.column.periodId,
        })),
        held,
      });
      await this.options.cache.acknowledgeEdit(scenarioId, result.versions);
      for (const target of targets) {
        const scope = this.editedScope(target);
        if (scope !== undefined) {
          this.options.cache.invalidateOverlapping(
            scope,
            this.options.timeIndex,
            this.options.dependants,
          );
        }
      }
      await this.options.cache.idle();
      return { ok: true, leafCount: result.results.reduce((sum, item) => sum + item.leafCount, 0) };
    } catch {
      return {
        ok: false,
        message: held
          ? 'The cells could not be held. Check your connection and retry.'
          : 'The hold could not be released. Check your connection and retry.',
      };
    }
  }

  /** The clear request of the cells that hold an override, or undefined when there is none. */
  private clearRequest(
    targets: readonly Located[],
    dryRun: boolean,
  ): { request: AttributeCellEditRequest; cells: Located[] } | undefined {
    const { scenarioId } = this.options.controller.getViewModel();
    const cells = targets.filter((target) => {
      const cell = this.cached(target);
      return (
        cell !== undefined &&
        cell.meta.editable &&
        (cell.flags & FLAG_SOME_OVERRIDDEN) !== 0 &&
        this.options.isOverrideMeasure?.(target.row.measureId) === true &&
        !this.inClosedPeriod(target)
      );
    });
    if (scenarioId === undefined || cells.length === 0) {
      return undefined;
    }
    return {
      cells,
      request: {
        scenarioId,
        worksheetId: this.options.worksheetId,
        edits: cells.map((target) => ({
          path: [...target.row.path],
          measureId: target.row.measureId,
          periodId: target.column.periodId,
          value: null,
          expectedValue: this.cached(target)?.value ?? null,
          clear: true,
        })),
        ...(dryRun ? { dryRun: true } : {}),
      },
    };
  }

  /**
   * "Clear override": asks the server, with a dry run, how many leaves the clear reaches, and
   * waits for the user's confirmation (D21, UI spec §5.3). Returns false when no target cell
   * holds an override or the server refused.
   */
  async beginClear(address: CellAddress): Promise<boolean> {
    const prepared = this.clearRequest(this.targets(address), true);
    if (prepared === undefined) {
      return false;
    }
    let result: CellEditResult;
    try {
      result = await this.options.api.cellsEdit(prepared.request);
    } catch {
      this.showRejection(address, EDIT_REQUEST_FAILED);
      return false;
    }
    const refused = result.rejected[0];
    if (refused !== undefined) {
      const cell = prepared.cells[refused.index]?.address ?? address;
      this.showRejection(
        cell,
        refused.message === '' ? EDIT_REJECTION_MESSAGES[refused.reason] : refused.message,
      );
      return false;
    }
    this.session.setState({
      clearConfirmation: {
        cells: prepared.cells.map((cell) => cell.address),
        leafCount: result.applied.reduce((sum, item) => sum + item.leafCount, 0),
        heldCount: result.applied.reduce((sum, item) => sum + item.heldCount, 0),
        aggregate: prepared.cells.some((cell) => this.options.isAggregate(cell.row, cell.column)),
        pending: false,
      },
    });
    return true;
  }

  /** The user confirmed: clears the overrides and waits for the cells to be fetched again. */
  async confirmClear(): Promise<ClearSummary> {
    const { clearConfirmation } = this.session.getState();
    if (clearConfirmation === undefined) {
      return { cleared: 0, rejected: 0 };
    }
    this.session.setState({ clearConfirmation: { ...clearConfirmation, pending: true } });
    const targets = clearConfirmation.cells.flatMap((cell) => {
      const located = this.locate(cell);
      return located === undefined ? [] : [located];
    });
    const prepared = this.clearRequest(targets, false);
    const done = (): void => this.session.setState({ clearConfirmation: undefined });
    if (prepared === undefined) {
      done();
      return { cleared: 0, rejected: targets.length };
    }
    const { scenarioId } = prepared.request;
    const run = async (): Promise<ClearSummary> => {
      let result: CellEditResult;
      try {
        result = await this.options.api.cellsEdit(prepared.request);
      } catch {
        this.showRejection(clearConfirmation.cells[0] as CellAddress, EDIT_REQUEST_FAILED);
        return { cleared: 0, rejected: prepared.cells.length };
      }
      const refused = result.rejected[0];
      if (refused !== undefined) {
        const cell = prepared.cells[refused.index]?.address ?? clearConfirmation.cells[0];
        this.showRejection(
          cell as CellAddress,
          refused.message === '' ? EDIT_REJECTION_MESSAGES[refused.reason] : refused.message,
        );
      }
      await this.options.cache.acknowledgeEdit(scenarioId, result.versions);
      for (const entry of result.applied) {
        const target = prepared.cells[entry.index];
        const scope = target === undefined ? undefined : this.editedScope(target);
        if (scope !== undefined) {
          this.options.cache.invalidateOverlapping(
            scope,
            this.options.timeIndex,
            this.options.dependants,
          );
        }
      }
      await this.options.cache.idle();
      return { cleared: result.applied.length, rejected: result.rejected.length };
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    const summary = await next;
    done();
    return summary;
  }

  /** The user declined the clear. */
  declineClear(): void {
    this.session.setState({ clearConfirmation: undefined });
  }

  private showRejection(address: CellAddress, message: string): void {
    const state = this.session.getState();
    const refusal: CellRejection = { reason: 'action_failed', message, attempted: null };
    this.session.setState({
      rejections: { ...state.rejections, [addressKey(address)]: refusal },
    });
  }

  private dismissNotice(): void {
    this.session.setState({ rejections: {}, draftError: undefined });
  }

  private setPending(key: string, value: number | null): void {
    this.session.setState({
      pending: { ...this.session.getState().pending, [key]: { value } },
      rejections: omit(this.session.getState().rejections, key),
    });
  }

  private rollback(key: string, rejection?: CellRejection): void {
    const state = this.session.getState();
    this.session.setState({
      pending: omit(state.pending, key),
      rejections:
        rejection === undefined ? state.rejections : { ...state.rejections, [key]: rejection },
    });
  }

  /** One edit of a request: the cell's row path, measure and period, the new value and the expected one. */
  private editItem(
    located: Located,
    value: number | null,
    expectedValue: number | null,
    reason?: ReasonAnswer,
  ): AttributeCellEditRequest['edits'][number] | undefined {
    const { scenarioId } = this.options.controller.getViewModel();
    if (scenarioId === undefined) {
      return undefined;
    }
    return {
      path: [...located.row.path],
      measureId: located.row.measureId,
      periodId: located.column.periodId,
      value,
      expectedValue,
      ...(reason?.reasonCode === undefined ? {} : { reasonCode: reason.reasonCode }),
      ...(reason?.note === undefined ? {} : { note: reason.note }),
    };
  }

  private request(
    located: Located,
    value: number | null,
    expectedValue: number | null,
    dryRun: boolean,
    reason?: ReasonAnswer,
  ): AttributeCellEditRequest | undefined {
    const { scenarioId } = this.options.controller.getViewModel();
    const edit = this.editItem(located, value, expectedValue, reason);
    if (scenarioId === undefined || edit === undefined) {
      return undefined;
    }
    return {
      scenarioId,
      worksheetId: this.options.worksheetId,
      edits: [edit],
      ...(dryRun ? { dryRun: true } : {}),
    };
  }

  /** The scope a saved edit changed, for dropping the cached cells it can have changed. */
  private editedScope(located: Located): EditedScope | undefined {
    const { scenarioId } = this.options.controller.getViewModel();
    return scenarioId === undefined
      ? undefined
      : {
          scenarioId,
          measureId: located.row.measureId,
          periodId: located.column.periodId,
          path: located.row.path,
        };
  }

  /** Sends one edit and sorts the answer into applied, rejected or failed. */
  private async send(
    located: Located,
    value: number | null,
    dryRun: boolean,
    expected?: number | null,
    reason?: ReasonAnswer,
  ): Promise<SendOutcome> {
    const cell = this.cached(located);
    const request = this.request(
      located,
      value,
      expected === undefined ? (cell?.value ?? null) : expected,
      dryRun,
      reason,
    );
    if (request === undefined) {
      return { kind: 'failed', rejection: (attempted) => failure(attempted) };
    }
    try {
      const result = await this.options.api.cellsEdit(request);
      const rejected = result.rejected.find((entry) => entry.index === 0);
      if (rejected !== undefined) {
        return {
          kind: 'rejected',
          code: rejected.reason,
          message: rejected.message,
          rejection: (attempted) => rejection(rejected, attempted),
        };
      }
      const applied = result.applied.find((entry) => entry.index === 0);
      return applied === undefined
        ? { kind: 'failed', rejection: (attempted) => failure(attempted) }
        : { kind: 'applied', applied, result };
    } catch {
      return { kind: 'failed', rejection: (attempted) => failure(attempted) };
    }
  }

  /** Saves an edit after the ones before it, showing the value at once. */
  private save(
    located: Located,
    value: number | null,
    expected?: number | null,
    given?: ReasonAnswer,
  ): Promise<void> {
    const key = addressKey(located.address);
    this.setPending(key, value);
    const run = async (): Promise<void> => {
      const { attempt, reason } = await this.sendAskingReason(
        located,
        value,
        false,
        expected,
        given,
      );
      if (attempt === undefined) {
        this.rollback(key);
        return;
      }
      if (attempt.kind !== 'applied') {
        this.rollback(key, attempt.rejection(value));
        return;
      }
      if (reason === undefined) {
        this.answers.delete(key);
      } else {
        this.answers.set(key, reason);
      }
      const edited = this.editedScope(located);
      if (edited !== undefined) {
        // Versions first, so the refetch that follows does not see its own edit as a change.
        await this.options.cache.acknowledgeEdit(edited.scenarioId, attempt.result.versions);
        this.options.cache.invalidateOverlapping(
          edited,
          this.options.timeIndex,
          this.options.dependants,
        );
        await this.options.cache.idle();
      }
      // The refetched values replace the optimistic one only now, so the cell never flickers.
      this.session.setState({ pending: omit(this.session.getState().pending, key) });
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }
}

interface PastedEdit {
  readonly located: Located;
  readonly value: number | null;
  readonly expected: number | null;
  readonly reason?: ReasonAnswer;
}

type SendOutcome =
  | { kind: 'applied'; applied: CellEditResult['applied'][number]; result: CellEditResult }
  | {
      kind: 'rejected';
      code: EditRejectionReason;
      message: string;
      rejection: (attempted: number | null) => CellRejection;
    }
  | { kind: 'failed'; rejection: (attempted: number | null) => CellRejection };

function rejection(entry: RejectedEdit, attempted: number | null): CellRejection {
  const message =
    entry.reason === 'validation' && entry.message !== ''
      ? entry.message
      : EDIT_REJECTION_MESSAGES[entry.reason];
  return {
    reason: entry.reason,
    message,
    attempted,
    ...(entry.currentValue === undefined ? {} : { currentValue: entry.currentValue }),
  };
}

function failure(attempted: number | null): CellRejection {
  return { reason: 'request_failed', message: EDIT_REQUEST_FAILED, attempted };
}
