export type ImportType = 'members' | 'items' | 'intersections' | 'values' | 'holds';

/** What a report is about: an import job's type, or an attribute value file (imported directly). */
export type ReportType = ImportType | 'attribute_values';

/** One problem found in a file. `row` is the file line number (the header is row 1); 0 means the file as a whole. */
export interface ImportIssue {
  readonly file: string;
  readonly row: number;
  readonly column?: string;
  readonly reason: string;
}

/** What a value import did to one scenario (design §5.5: an import is atomic per scenario). */
export interface ScenarioOutcome {
  readonly scenario: string;
  /** `unchanged`: the file changes nothing in it, so nothing was written. */
  readonly status: 'committed' | 'unchanged' | 'failed';
  /** The version the scenario reached, for `committed`. */
  readonly version?: number;
  /** Why nothing was written, for `failed`. */
  readonly message?: string;
}

export interface ImportReport {
  readonly type: ReportType;
  /** True when the merge was committed. Any issue aborts the merge, so ok implies no issues. */
  readonly ok: boolean;
  /** At most `maxIssues` issues, in file and row order. */
  readonly issues: readonly ImportIssue[];
  /** Every issue found, including those not listed. */
  readonly totalIssues: number;
  readonly truncated: boolean;
  /** Counts of what was read and what changed, for example `membersCreated`. */
  readonly stats: Readonly<Record<string, number>>;
  /** Version each scenario reached through a value import, by scenario code. */
  readonly scenarioVersions?: Readonly<Record<string, number>>;
  /** One entry per scenario of a value import on the new stores, in file order. */
  readonly scenarioOutcomes?: readonly ScenarioOutcome[];
  readonly durationMs: number;
}

export const DEFAULT_MAX_ISSUES = 200;

/** Collects issues up to a cap while still counting the rest. */
export class IssueLog {
  private readonly listed: ImportIssue[] = [];
  private count = 0;

  public constructor(public readonly cap: number = DEFAULT_MAX_ISSUES) {}

  public add(issue: ImportIssue): void {
    this.count += 1;
    if (this.listed.length < this.cap) {
      this.listed.push(issue);
    }
  }

  /** Records issues found by a query that already counted all of them. */
  public addCounted(total: number, listed: readonly ImportIssue[]): void {
    this.count += total;
    for (const issue of listed) {
      if (this.listed.length < this.cap) {
        this.listed.push(issue);
      }
    }
  }

  public get remaining(): number {
    return Math.max(this.cap - this.listed.length, 0);
  }

  public get total(): number {
    return this.count;
  }

  public get hasIssues(): boolean {
    return this.count > 0;
  }

  public get issues(): readonly ImportIssue[] {
    return [...this.listed].sort((a, b) =>
      a.file === b.file ? a.row - b.row : a.file.localeCompare(b.file),
    );
  }

  public get truncated(): boolean {
    return this.count > this.listed.length;
  }
}

/** Thrown for a bad request (an unknown cube, a file too large); problems in data go into the report. */
export class ImportError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ImportError';
  }
}
