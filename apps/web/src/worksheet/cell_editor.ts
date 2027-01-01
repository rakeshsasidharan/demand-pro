import type {
  AttributeCellEditRequest,
  CellEditResult,
  EditRejectionReason,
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

/** What the editor needs from the API. */
export interface CellEditApi {
  cellsEdit(request: AttributeCellEditRequest): Promise<CellEditResult>;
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
  readonly reason: EditRejectionReason | 'request_failed';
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
  }));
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

  /** Escape: closes the editor and drops what was typed. */
  cancel(): void {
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
    if (cell === undefined || !cell.meta.editable || parsed.value === cell.value) {
      return;
    }
    if (
      this.options.isAggregate(located.row, located.column) &&
      this.session.getState().confirmAggregates
    ) {
      await this.preview(located, parsed.value);
    } else {
      await this.save(located, parsed.value);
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
    const pending = { ...this.session.getState().pending };
    for (const edit of batch) {
      pending[addressKey(edit.located.address)] = { value: edit.value };
    }
    this.session.setState({ pending });
    const run = async (): Promise<PasteSummary> => {
      const summary = await this.sendBatch(batch);
      return { ...summary, skipped, closed };
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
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
      const items = chunk.map((edit) => this.editItem(edit.located, edit.value, edit.expected));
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
  private async preview(located: Located, value: number | null): Promise<void> {
    const key = addressKey(located.address);
    this.setPending(key, value);
    const attempt = await this.send(located, value, true);
    if (attempt.kind === 'rejected') {
      this.rollback(key, attempt.rejection(value));
    } else if (attempt.kind === 'failed') {
      this.rollback(key, attempt.rejection(value));
    } else {
      this.session.setState({
        confirmation: {
          cell: located.address,
          value,
          leafCount: attempt.applied.leafCount,
          heldCount: attempt.applied.heldCount,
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
    await this.save(located, confirmation.value);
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
    await this.save(located, rejection.attempted, rejection.currentValue);
  }

  /** Closes the message of a rejection. */
  dismiss(address: CellAddress): void {
    this.session.setState({
      rejections: omit(this.session.getState().rejections, addressKey(address)),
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
    };
  }

  private request(
    located: Located,
    value: number | null,
    expectedValue: number | null,
    dryRun: boolean,
  ): AttributeCellEditRequest | undefined {
    const { scenarioId } = this.options.controller.getViewModel();
    const edit = this.editItem(located, value, expectedValue);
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
  ): Promise<SendOutcome> {
    const cell = this.cached(located);
    const request = this.request(
      located,
      value,
      expected === undefined ? (cell?.value ?? null) : expected,
      dryRun,
    );
    if (request === undefined) {
      return { kind: 'failed', rejection: (attempted) => failure(attempted) };
    }
    try {
      const result = await this.options.api.cellsEdit(request);
      const rejected = result.rejected.find((entry) => entry.index === 0);
      if (rejected !== undefined) {
        return { kind: 'rejected', rejection: (attempted) => rejection(rejected, attempted) };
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
  private save(located: Located, value: number | null, expected?: number | null): Promise<void> {
    const key = addressKey(located.address);
    this.setPending(key, value);
    const run = async (): Promise<void> => {
      const attempt = await this.send(located, value, false, expected);
      if (attempt.kind !== 'applied') {
        this.rollback(key, attempt.rejection(value));
        return;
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
}

type SendOutcome =
  | { kind: 'applied'; applied: CellEditResult['applied'][number]; result: CellEditResult }
  | { kind: 'rejected'; rejection: (attempted: number | null) => CellRejection }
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
