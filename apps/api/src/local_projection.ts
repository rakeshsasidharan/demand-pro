import { auditItemsOf, type AuditStore } from './event_log/audit_projection';
import type { BlobStore, LogStore } from './event_log/log_store';

/** The scenarios of the head model: all the projection needs of the model document. */
export interface ScenarioSource {
  current(): Promise<
    | { readonly document: { readonly scenarios: ReadonlyArray<{ readonly id: string }> } }
    | undefined
  >;
}

export interface LocalAuditProjectionOptions {
  readonly log: LogStore;
  readonly blobs: BlobStore;
  readonly audit: AuditStore;
  readonly documents: ScenarioSource;
  /** How often the log is looked at, in milliseconds. Default 250. */
  readonly intervalMs?: number;
  /** Called with a failed pass; the next pass tries again from the same version. */
  readonly onError?: (error: unknown) => void;
}

/**
 * The audit projection (design §5.6) for a server that has no DynamoDB stream: the local server on
 * the memory stores or on DynamoDB Local, as the acceptance suite runs it. In AWS the table's
 * stream feeds `projection_lambda.ts`; here this class looks at the tail of every scenario's log
 * and projects the entries it has not seen, so the history of a cell (D30) works the same way.
 * It starts from the tail it finds, so it projects the edits made while it runs and not the
 * import that seeded the environment.
 */
export class LocalAuditProjection {
  private readonly projected = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<number> | undefined;

  public constructor(private readonly options: LocalAuditProjectionOptions) {}

  /** Remembers where every scenario's log stands now and projects what follows from here on. */
  public async start(): Promise<void> {
    await this.forEachScenario(async (scenarioId) => {
      this.projected.set(scenarioId, (await this.options.log.tail(scenarioId))?.version ?? 0);
    });
    this.timer = setInterval(() => {
      void this.projectOnce().catch((error: unknown) => this.options.onError?.(error));
    }, this.options.intervalMs ?? 250);
    this.timer.unref();
  }

  public stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * Projects every entry written since the last pass, and returns how many audit items that
   * wrote. A pass that is already running is waited for instead of started twice.
   */
  public projectOnce(): Promise<number> {
    this.running ??= this.pass().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async pass(): Promise<number> {
    let written = 0;
    await this.forEachScenario(async (scenarioId) => {
      const { log, blobs, audit } = this.options;
      const from = (this.projected.get(scenarioId) ?? 0) + 1;
      const tail = (await log.tail(scenarioId))?.version ?? 0;
      if (tail < from) {
        return;
      }
      for (const entry of await log.range(scenarioId, from, tail)) {
        const items = await auditItemsOf(entry, blobs);
        if (items.length > 0) {
          await audit.putAudit(items);
          written += items.length;
        }
        this.projected.set(scenarioId, entry.version);
      }
    });
    return written;
  }

  private async forEachScenario(visit: (scenarioId: string) => Promise<void>): Promise<void> {
    const head = await this.options.documents.current();
    for (const scenario of head?.document.scenarios ?? []) {
      await visit(scenario.id);
    }
  }
}
