# Demand Planning Worksheet — Technical Specification

**Document type:** Technical design / implementation specification
**Status:** v3, approved for issue breakdown. Generalized model, serverless AWS hosting. All §3 decisions confirmed by the product owner on 2026-11-27.
**Source:** [demand-planning-worksheet-spec.md](demand-planning-worksheet-spec.md), referred to here as *the product spec*. "PS §x" points to its sections.
**Date:** 2026-11-26

> **Planned change: S3 + DynamoDB backend.** Aurora Serverless v2, PostgreSQL
> and the VPC are being replaced by a DynamoDB log plus immutable S3 blobs,
> with every Lambda outside the VPC. The design, its measurements and the
> accepted decisions are in
> [storage-consistency-protocol.md](storage-consistency-protocol.md). The work
> is tracked in #140–#155. **Until the switch (#152) ships, this spec still
> describes the running system.** A note like this one marks each section that
> will change; #155 rewrites them after the switch.

---

## 1. Purpose and scope

This document turns the product spec into a buildable design. It covers
technology choices, the configurable planning model, the algorithms,
the API contracts, the UI architecture, testing, and a phased delivery plan
that maps to GitHub issues.

### 1.1 Scope changes from the product spec

The product owner has changed three things. Where the product spec and this
document disagree, **this document takes precedence**.

| # | Product spec position | Revised position |
|---|---|---|
| S1 | Product, Category, Family, Type and Product Name read as the model. PS §3 lists "arbitrary user-defined cube modeling" as a non-goal. | Those names are **examples only**. Administrators **define dimensions** (any number, each with up to 10 levels), their members, and **measures**. Each measure is defined over a chosen set of dimensions. The system generates and manages the **time dimension** from configuration. |
| S2 | Aggregation is described as product roll-up plus time roll-up. | A measure aggregates across **every dimension it is defined over**. There is one rule by default, with optional overrides per dimension (§6). |
| S3 | Edits to parent cells are read-only until an allocation policy is defined (PS §3, §5.6). | **Cells at any level of aggregation can be edited.** The entered value spreads down to the leaf cells **in proportion to each leaf's existing value**. The policy is in §7. |

These parts of the product spec still apply:

- Measures are shown as rows under the visible row members.
- Time is shown on the columns.
- Row and column hierarchies expand and collapse independently, both
  globally and node by node.
- Rendering is virtualized.
- Grid library selection is decided by a proof of concept.
- The testing expectations stand.

### 1.2 Guiding principles

1. **The grid renders a projection of the planning model; it does not define
   it.** (PS §16)
2. **The model is data, not code.** No dimension, level, or measure name
   appears in application code. Seed data and tests use the product spec's
   examples (Product, Location and so on) only as fixtures.
3. **Aggregation and spreading live in one server-side implementation.** The
   browser never computes roll-ups or allocations (PS §11).
4. **Hierarchy projection is a pure TypeScript module.** It has no React or
   grid dependency.
5. **The grid library is replaceable.** It sits behind an adapter interface.

---

## 2. Technology stack

> **Planned change (#152, #153):** the database becomes one on-demand DynamoDB
> table per environment plus a versioned S3 data bucket (both created in
> #141). Drizzle, `pg` and the migrate Lambda go. Docker Compose already runs
> DynamoDB Local next to Postgres; Postgres leaves it in #153.
> [design](storage-consistency-protocol.md) §2, §17, §18.

| Concern | Choice | Rationale |
|---|---|---|
| Language | TypeScript 6.0, `strict: true` | Shared types across client and server. TypeScript 7 is not yet supported by typescript-eslint (peer range `<6.1`). |
| Monorepo | pnpm 10 workspaces, pinned via `packageManager` and run through Corepack | Shared packages without publishing |
| Runtime | Node.js 22 LTS (≥ 22.22) | Matches the Lambda `nodejs22.x` runtime |
| Frontend | React 19.3 + Vite 8 | Required by the product spec |
| UI components and styling | Tailwind CSS v4, shadcn/ui (Radix), lucide-react, sonner; theme from a tweakcn export (D19) | One set of CSS-variable tokens for components, grid and charts; components owned in the repo |
| Server state | TanStack Query 5 | Caching, retry, staleness |
| View state | Zustand 5 | Small store that can be tested outside React |
| Grid | **Decided by proof of concept (#10, §11).** Candidates: AG Grid (Community; Enterprise evaluated) and a TanStack Table + TanStack Virtual grid styled with shadcn tokens. | Required by PS §9.4; must theme from the D19 tokens |
| API server | Fastify 5 | Schema-first and fast |
| Contracts | Zod 3, shared by client and server | One schema per payload |
| Database | PostgreSQL 16: Aurora Serverless v2 in AWS, plain Postgres locally | Relational model, `COPY` bulk I/O, scales to zero |
| DB access / migrations | Drizzle ORM + drizzle-kit | Type-safe, versioned migrations |
| Tests | Vitest 5 (projects), React Testing Library 16, jsdom 29, fast-check, Testcontainers, Playwright | Unit, component, property, integration, and end-to-end tests |
| Lint / format | ESLint 10 (flat config) with typescript-eslint, react-hooks and check-file (snake_case names), plus Prettier 3 | Zero warnings, enforced in CI |
| Logging | pino | Structured logs |
| Packaging | Lambda bundles built with esbuild (ARM64); static web assets. Docker Compose (Postgres) for local development. | No containers to run or pay for |
| Hosting | **AWS serverless:** CloudFront + S3, API Gateway HTTP API, Lambda, Aurora Serverless v2 scaling to 0 ACU (§15) | No compute charges while idle |
| Lambda adapter | `@fastify/aws-lambda` | The same Fastify app runs locally as an HTTP server and in Lambda |
| Infrastructure as code | AWS CDK v2 (TypeScript) in `infra/` | Same language as the app; reviewable in PRs |
| CI/CD | GitHub Actions, using OIDC to assume an AWS deploy role | No long-lived AWS keys |

### 2.1 Repository layout

```
demandpro/
├── apps/
│   ├── web/          React app: worksheet, grid adapter, model admin
│   ├── api/          Fastify: routes, cube, spread, model and import services, db,
│   │                 plus Lambda handlers (api, import, snapshot, migrate)
│   └── auth/         auth Lambda: Google OAuth + PKCE, session/refresh cookies, allowlist
├── packages/
│   ├── domain/       types + zod contracts (shared)
│   ├── hierarchy/    pure projection + expansion state (shared)
│   ├── aggregation/  aggregator registry (server)
│   └── calendar/     time generation + validation
├── tools/            datagen, importer CLI, bench
├── infra/            AWS CDK app (§15)
├── e2e/              Playwright
├── design/           specs and reports
└── docker-compose.yml  local Postgres
```

Import boundaries are enforced by ESLint:
- `packages/*` must never import from `apps/*`.
- Only `apps/web/src/grid/` may import the grid library.

**Naming:**

- File names use `snake_case`.
- Classes, types and React components use `PascalCase`.
- Functions and variables use `camelCase`.

---

## 3. Decisions

The product owner confirmed every decision below on 2026-11-27. Changing
one now means a spec revision plus updates to the issues that depend on it.

| # | Topic | Status | Rule |
|---|---|---|---|
| D1 | Editing level | **Decided** | Any cell at any level of every dimension, including time, can be edited for an editable measure. The value spreads proportionally to the leaves (§7). |
| D1a | Spread when the existing total is 0 or null | **Decided** | **Fallback per measure:** `equal` (default) spreads evenly across the valid leaf cells in scope. `reject` refuses the edit with an explanation. |
| D1b | Spread when the scope contains locked leaves (closed periods) | **Decided** | Locked leaves keep their values. The remainder spreads proportionally across the open leaves. This is allowed **only for sum-aggregated measures**. For other measures the edit is rejected. |
| D1c | Mixed-sign scope | **Decided** | Reject when the scope contains both positive and negative leaf values. Proportional spread is unstable there. |
| D1d | Rounding | **Decided** | Leaf values are rounded to the measure's stored precision using **largest-remainder rounding**, so the sum of the leaves equals the entered value exactly. |
| D1e | Batch / paste order | **Decided** | Edits in one batch apply in order: top to bottom, then left to right. Each edit sees the result of the edits before it. |
| D2 | Aggregation | **Decided** | A measure aggregates across all of its dimensions. Each measure has a default rule and optional per-dimension overrides, with a defined evaluation order (§6). |
| D3 | Time dimension | **Decided** | The system generates it from a **time configuration**. Supported types: Gregorian ISO weeks, where a week belongs to the month containing its Thursday, and fiscal 4-4-5 / 4-5-4 / 5-4-4 with a configurable start. Levels are fixed: Year → Quarter → Month → Week. Week is the base grain. |
| D4 | Global-depth precedence | **Decided** | Changing a dimension's global depth clears the local overrides for that dimension. Expand all and Collapse all are global-depth changes. |
| D5 | Measure-group collapse | **Decided** | Measures are always visible in v1. |
| D6 | Filter semantics | **Decided** | Aggregates always reflect all descendants. A banner reads "Filtered view — totals include all members". |
| D7 | Scenarios | **Decided** | Every value is scoped by scenario. Seed data has a single `baseline` scenario. The selector shows when there is more than one scenario. |
| D8 | View-state persistence | **Decided** | View state is saved per worksheet in browser `localStorage`. |
| D9 | Save workflow | **Decided** | Each edit or paste batch saves immediately. The UI shows the new value optimistically and rolls it back on error. Conflicts are detected by expected value (§8.4). |
| D10 | Worksheet axes | **Decided** | **Rows** nest one or more non-time dimensions in a configured order. **Columns** are always time. Dimensions on neither axis become **slicers**, each with a selected member; the default is the dimension's root, "All". |
| D11 | Time total columns | **Decided** | An expanded period shows as a group header. A "Show period totals" toggle (default off) adds a total column for each expanded period. |
| D12 | Authentication and roles | **Decided:** Google sign-in | An auth Lambda signs users in with **Google** (OAuth code flow with PKCE, §15.4). It issues a short-lived ES256 session JWT, which the API verifies with the public key. Locally, a dev-only identity stub is enabled by `AUTH_MODE=dev`. **Access is an explicit email allowlist** (decided). Planners on `allowed-emails` can view and edit values. Admins on `admin-emails` can also change the model. Anyone not listed is denied. |
| D13 | Period status | **Decided** | Periods are `open` or `closed`. Admins set a "closed through" date. Leaves in closed weeks are locked against **worksheet edits** for every measure. **Admin imports may write to closed weeks**, so late-arriving actuals can still be loaded. Each such import is audited with `source = 'import'`. |
| D14 | Time on measures | **Decided** | Every measure includes time, because worksheet columns are time. Measures with no time dimension are deferred. |
| D15 | Measure not defined over a row dimension | **Decided** | Example: Price is defined over Product × Time, and the worksheet rows nest Product > Location. Price is shown under each Location row with its **product-level value**, a "not by Location" indicator, and muted styling. Editing it edits the product-level value. A worksheet option can hide such rows instead. |
| D16 | Model changes once data exists | **Decided** | Allowed: renaming, adding members, re-parenting members, adding levels below the leaf level, adding measures. **Blocked while values exist:** removing a dimension from a measure or cube, deleting a member that has values, and changing the time configuration type. Extending the time horizon is always allowed. |
| D17 | Valid combinations | **Decided** | Each cube stores an explicit **intersection set**: the valid leaf member combinations, such as a product-location assortment. Only valid intersections hold values, appear in rows, and receive spread values. |
| D18 | Hosting | **Decided** | **AWS serverless, `us-west-2` (Oregon), single region.** Nothing bills compute while idle. The region is a CDK context parameter (`region`), so no code depends on it. Two environments, `dev` and `prod`, both in **one AWS account** (decided 2026-11-29, to get CI/CD running sooner; staging dropped 2026-12-09, #83). They are separated by environment-prefixed stack and resource names and by environment-scoped IAM. Prod deploys automatically once dev succeeds; the `prod` GitHub Environment only restricts deploys to `main` (#90). Full design in §15. |
| D19 | Frontend stack | **Decided** (2026-12-12, #101) | Tailwind CSS v4 and **shadcn/ui** (Radix), themed by a **tweakcn** export of CSS variables. One token set styles the components, the worksheet grid and charts, in light and dark mode. Details in `design/ui-design-spec.md` §2. |
| D20 | Navigation | **Decided** (2026-12-12, #101) | An app shell built on the shadcn **Sidebar**: a Planning group (recent worksheets, all worksheets), an Admin group shown to admins only, and a user menu with role, theme and sign-out. It collapses to icons (Ctrl/Cmd+B) and is off-canvas on small screens. UI spec §3. |
| D21 | Overrides | **Decided** (2026-12-12, #101) | A measure can be the **override** of a read-only **baseline** measure in the same cube (for example Consensus Forecast over Statistical Forecast). Override values are stored sparsely at the leaves. A leaf's **effective** value is its override if present, otherwise the baseline. The override measure displays and aggregates effective values, spreads use effective values as their basis, and **clearing** an override restores the baseline. Every cell reports whether it is overridden (all, some or no leaves). §4.2, §7.1, §8.3–8.5. |
| D22 | Override reasons | **Decided** (2026-12-12, #101) | Admins maintain a list of reason codes. An override measure can require a reason when the relative change of an edit reaches a threshold (`reasonRequiredAbovePct`; always required when the old value is null or 0). The reason code and an optional note (≤ 500 characters) are stored on the `edit_operation`. |
| D23 | Holds | **Decided** (2026-12-12, #101) | Planners can **hold** leaf cells of an editable measure in a scenario, or every open leaf under an aggregate. Spreads treat held leaves like closed leaves (D1b: they keep their values, sum measures only, otherwise `held_in_scope`). A held leaf can still be edited directly. Holds are shared by everyone working on the scenario and are audited. |

---

## 4. Planning model

### 4.1 Concepts

| Concept | Definition |
|---|---|
| **Dimension** | A configured hierarchy, for example "Product" or "Location", with 1–10 ordered **levels**. Each dimension has a system root member "All". |
| **Member** | A node in a dimension: code, name, level, parent, sort order, and attributes. Leaf members are the base grain. |
| **Time dimension** | A system dimension generated from the time configuration (D3). It is read-only to users, apart from horizon and period status. |
| **Cube** | A **dimensionality**: an ordered set of non-time dimensions plus time, and an intersection set (D17). Measures belong to exactly one cube. |
| **Intersection** | One valid combination of leaf members, with one member from each of the cube's non-time dimensions. |
| **Measure** | A named value series on a cube. It has aggregation rules, editability, spread fallback, validation and format. |
| **Base cell** | intersection × week × measure × scenario. This is the only level where values are stored. |
| **Scenario** | A version of all base values, for example Baseline or Working Forecast. |
| **Worksheet** | A saved view definition: row dimensions in nesting order, slicer dimensions, measures to show, time horizon, and default depths. |

Example configuration, used as fixtures only:

```
Dimensions:  Product (Category › Family › Type › Product)
             Location (Region › Country › Site)
             Customer (Segment › Account)
Cube "Demand":  Product × Location × Time   → Unconstrained, P50, Consensus, Actual Orders
Cube "Pricing": Product × Time              → Avg Selling Price
Worksheet "Demand review": rows = Product › Location, slicer = none, measures = all 5
```

### 4.2 Domain types (`packages/domain`)

```ts
interface Dimension {
  id: string;
  code: string;                 // stable, user-facing
  name: string;
  kind: 'standard' | 'time';
  levels: DimensionLevel[];     // ordered top → leaf; ≤ 10 (time: fixed 4)
}
interface DimensionLevel { id: string; name: string; depth: number }

interface Member {
  id: string;
  dimensionId: string;
  code: string;
  name: string;
  parentId?: string;            // undefined only for the system root "All"
  levelId: string;
  sortOrder: number;
  isLeaf: boolean;              // server-computed
  attributes?: Record<string, string | number | boolean | null>;
}

interface Cube {
  id: string;
  name: string;
  dimensionIds: string[];       // ordered, non-time; time is implicit (D14)
}

type AggregationRule =
  | 'sum' | 'average' | 'weightedAverage' | 'min' | 'max'
  | 'first' | 'last'            // meaningful on ordered dimensions (time)
  | 'custom';

interface MeasureDefinition {
  id: string;
  code: string;
  name: string;
  cubeId: string;
  displayOrder: number;
  aggregation: {
    default: AggregationRule;
    overrides?: { dimensionId: string; rule: AggregationRule }[];   // incl. time dimension id
    order?: string[];            // dimension ids; default: cube order, then time
    weightMeasureId?: string;    // weightedAverage; must be in the same cube
    customAggregator?: string;   // registry key
  };
  editable: boolean;
  editableLevels?: Record<string, string[]>;   // optional per-dimension restriction
  spreadFallback: 'equal' | 'reject';          // D1a
  validation?: { min?: number; max?: number; integer?: boolean };
  override?: {                                 // D21: this measure overrides a baseline
    baselineMeasureId: string;                 // same cube, same aggregation; not itself an override
    reasonRequiredAbovePct?: number;           // D22: e.g. 10 = a reason for changes of 10% or more
  };
  numberFormat: {
    decimals: number;            // also the stored precision used for rounding (D1d)
    thousandsSeparator: boolean;
    prefix?: string;
    suffix?: string;
    negativeStyle: 'minus' | 'parentheses';
    nullDisplay: string;         // default '—'
  };
}

interface TimeConfiguration {
  type: 'gregorian_iso' | 'fiscal_445' | 'fiscal_454' | 'fiscal_544';
  fiscalYearStart?: { month: number; weekday: number };   // fiscal types
  weekStartDay: 1 | 7;                                    // ISO Monday, or Sunday
  horizonStartYear: number;
  horizonEndYear: number;
  closedThrough?: string;                                 // ISO date (D13)
}

interface Worksheet {
  id: string;
  name: string;
  rowDimensionIds: string[];          // nesting order (D10)
  slicerDimensionIds: string[];
  measureIds: string[];               // may span cubes
  horizon: { startPeriodId: string; endPeriodId: string };
  defaultView: { rowDepths: Record<string, number>; timeDepth: number };
  hideNonDimensionedMeasures: boolean; // D15
}
```

### 4.3 Database schema

> **Planned change (#143–#149):** these tables go. The model tables become one
> model document per model version in S3 (built in #142, served by #145).
> `model_version` and `model_change` become `MODEL/HEAD` and `MODELLOG`.
> `planning_value`, `cell_hold` and `scenario_version` become per-scenario log
> entries and bases (#146). `edit_operation` becomes audit rows projected into
> `AUDIT#` items, and `override_reason` becomes `CONFIG/REASONS` (#147).
> `import_job` becomes `JOB#` items (#149). Constraints and triggers become
> the `validateDocument` and `validateTransition` rules.
> [design](storage-consistency-protocol.md) §12.1, §13, §14.

| Table | Key columns | Notes |
|---|---|---|
| `dimension` | `id`, `code` (unique), `name`, `kind` | Exactly one `time` row |
| `dimension_level` | `id`, `dimension_id`, `name`, `depth` | Unique `(dimension_id, depth)`; at most 10 per dimension |
| `member` | `id bigint`, `dimension_id`, `code`, `name`, `parent_id`, `level_id`, `sort_order`, `is_leaf`, `attributes jsonb`, `start_date`/`end_date` (time only), `status` (time only) | Unique `(dimension_id, code)`; index on `parent_id`. Time members are written only by the generator. |
| `time_configuration` | single row, as in §4.2 | Changing `type` is blocked while values exist (D16) |
| `cube` | `id`, `name` | |
| `cube_dimension` | `cube_id`, `dimension_id`, `position` | |
| `intersection` | `id bigint`, `cube_id`, `member_ids bigint[]` (in cube dimension order) | Unique `(cube_id, member_ids)`; only leaf members allowed (trigger-validated) |
| `measure` | definition columns as in §4.2 (`aggregation jsonb`, `number_format jsonb`, …) | |
| `scenario` | `id`, `name`, `is_default`, `status` | |
| `worksheet` | definition columns as in §4.2 | |
| `planning_value` | PK `(scenario_id, measure_id, intersection_id, period_id)`, `value numeric(18,6) NULL`, `version bigint`, `updated_at`, `updated_by` | Base grain only. Aggregates are never persisted. `version` is the `scenario_version` that last changed the row. Index `(scenario_id, version)` supports cube catch-up (§15.2). |
| `import_job` | `id`, `type`, `s3_key`, `status` (`pending`, `running`, `succeeded`, `failed`), `report jsonb`, `created_by`, timestamps | Status of asynchronous imports |
| `edit_operation` | `id`, `scenario_id`, `measure_id`, `scope jsonb` (member per dimension + period), `old_aggregate`, `new_aggregate`, `method` (`set`, `proportional`, `equal`, `clear`, `hold`, `release`), `factor`, `leaf_count`, `held_count`, `source` (`ui`, `paste`, `import`), `reason_code` (nullable, D22), `note` (nullable, ≤ 500), `user`, `at` | One row per user edit, clear or hold change, however many leaves it touches. This is the audit trail. Index `(scenario_id, measure_id, at)` serves the history endpoint. |
| `override_reason` | `id`, `code` (unique), `name`, `active`, `sort_order` | Admin-managed reason codes (D22). Inactive codes stay valid on old audit rows. |
| `cell_hold` | PK `(scenario_id, measure_id, intersection_id, period_id)`, `held_by`, `held_at` | Leaf holds (D23). Only leaves of editable measures, never in closed weeks. Copied with the scenario (`:copy`). Holds are not versioned rows (a release deletes one), so every hold change also sets `scenario_version.holds_version` to the new scenario version; an instance whose cube holds an older `holds_version` reads the scenario's hold set again while it catches up (§6.4). |
| `model_version` | single row `version bigint` | Incremented on every model change. Clients and the cube reload when it changes. |
| `scenario_version` | `scenario_id`, `version bigint` | Incremented on every committed value change |

### 4.4 Time generation (`packages/calendar`)

- `generateTimeMembers(config)` returns `Year → Quarter → Month → Week`
  members with explicit parents and dates:
  - **Gregorian ISO:** a week belongs to the month that contains its Thursday,
    which gives 52 or 53 weeks per year.
  - **Fiscal:** 4-4-5 / 4-5-4 / 5-4-4 week patterns. In a 53-week year the
    extra week goes into the last month.
- `validateTime(members)` checks that each week has exactly one parent chain,
  that siblings have contiguous dates with no overlaps, that `sortOrder` is
  monotonic, and that each child's dates lie inside its parent's. The API
  refuses to start on an invalid calendar.
- Regeneration is **additive**. Extending the horizon appends members, and
  existing period ids never change (D16). Membership comes from parent links,
  never from labels (PS §5.3.2).

### 4.5 Model administration

> **Planned change (#143, #144):** the transaction becomes freeze, prepare and
> switch. `prepare` reads model document N, applies and validates the change
> in memory, and writes document N+1. One `TransactWriteItems` then moves the
> head and every scenario. Two delete rules change: a cleared cell no longer
> blocks a delete, and edit history no longer blocks deleting a measure.
> [design](storage-consistency-protocol.md) §5.3, §13.4, §14.5.

Admins (D12) manage the model in a **Model Admin** area:

| Area | Capabilities |
|---|---|
| Dimensions | Create or rename. Add, rename and reorder levels. |
| Members | Tree editor (add, rename, re-parent, reorder, edit attributes) and CSV import |
| Time | Edit the time configuration, extend the horizon, set the closed-through date |
| Cubes | Create with a dimension set. Manage intersections by CSV import or by generating all combinations of selected members. |
| Measures | Create or edit the definition (§4.2), with live validation of the rules |
| Worksheets | Choose row dimensions and their order, slicers, measures, horizon, and default depths |
| Scenarios | Create, copy from another scenario, archive |

Every model change runs in one transaction:

1. Validate the change against D16.
2. Apply it.
3. Increment `model_version`.
4. Rebuild the affected cubes in memory after the commit (§6.4).

---

## 5. Data import and synthetic data

> **Planned change (#149):** imports validate in memory against the model
> document instead of `COPY` into staging tables, and commit values as one
> base per scenario. An import into several scenarios becomes atomic per
> scenario, not across all of them. [design](storage-consistency-protocol.md)
> §5.5, §15.3, §16.

- **`tools/importer`** (CLI) and **admin CSV upload** share one import service.
  In AWS, the browser uploads files straight to the private imports S3
  bucket using a presigned PUT URL. The upload starts the import Lambda
  (§15.2), so large files never pass through the API Gateway and Lambda
  payload limits.
  1. Load the CSV files with `COPY` into staging tables.
  2. Validate: orphan parents, cycles, level/depth consistency, intersections
     that point to non-leaf members, unknown codes.
  3. Merge into the live tables in one transaction.
  4. For value imports, write an `edit_operation` with `source = 'import'`
     and increment `scenario_version`. This is how late-arriving actuals are
     loaded.
- **`tools/datagen`** is a deterministic, seeded generator for a configurable
  model. Default fixture: Product (4 levels) × Location (3 levels), with
  1k, 10k or 50k intersections (the product spec's scale target, PS §10),
  2 years of weeks, and 5 measures across 2 cubes.

---

## 6. Aggregation engine (server)

### 6.1 Rules

1. **Scope of a displayed cell.** A cell is one member per cube dimension,
   at any level, plus a period at any level. For each dimension, the
   worksheet row supplies the member if the dimension is on rows, otherwise
   the slicer does, otherwise it is "All". The cell's **leaf scope** is every
   intersection whose members are descendants-or-self of those members,
   crossed with every week in the period.
2. **Aggregation across all dimensions.** The measure's `default` rule
   applies to every dimension in the cube, including time. Overrides replace
   it for individual dimensions. Example: inventory uses `sum` by default
   with `time: last`.
3. **Evaluation order.** If every effective rule is the same mergeable rule,
   order does not matter, and the engine uses a single-pass fast path (§6.3).
   Otherwise dimensions are reduced one at a time in `aggregation.order`.
   The default order is the cube's dimension order, then time. Each step
   groups by the dimensions that remain and applies that dimension's rule.
   The order is shown on the measure definition screen.
4. **Nulls.** `null` means *missing*, never zero. `sum`, `min`, `max` and
   `average` ignore nulls. If every input is null, the result is null.
   `weightedAverage` ignores pairs where the value or the weight is null, and
   a weight total of 0 gives null. `first` and `last` take the first or last
   non-null value in dimension order. Zero is a real value.
5. **Ragged hierarchies** are allowed. A leaf can sit above the deepest
   level.
6. **No double counting.** Every result is derived from base cells.
7. **Partial periods.** A period that extends past the horizon shows a
   "partial" header marker.

### 6.2 Aggregator registry (`packages/aggregation`)

```ts
interface Aggregator<P> {
  id: AggregationRule | string;
  init(): P;
  add(p: P, value: number | null, weight?: number | null): P;
  merge(a: P, b: P): P;
  finalize(p: P): number | null;
  ordered: boolean;        // first/last need positional inputs
  homogeneous: boolean;    // f(k·x) = k·f(x); required for spreading (§7)
}
```

The built-in aggregators are `sum`, `average`, `weightedAverage`, `min`,
`max`, `first` and `last`. All of them are homogeneous. A custom aggregator is
registered in code under a key and declares `homogeneous`. Nothing is ever
evaluated from data (PS §7.3).

Each built-in has property tests (fast-check) that check:
- merging any partition gives the same result as a single pass
- the homogeneity claim holds

### 6.3 In-memory cube (`apps/api/src/cube`)

> **Planned change (#146, #148):** the cube loads from the scenario's latest
> base and catches up from the DynamoDB log, instead of from an S3 snapshot
> and Postgres. The snapshot Lambda becomes the compactor that writes bases.
> The indexes, computation and memory figures below do not change.
> [design](storage-consistency-protocol.md) §5.1, §5.4.

One in-memory structure exists per **cube × scenario** in each warm `api`
Lambda instance. It loads on first use from the latest S3 snapshot and then
catches up from Postgres (§15.2). Each instance keeps an LRU of loaded
scenarios, with a configurable size.

**Indexes:**

- **Members:** for each dimension, members are numbered in depth-first order
  using `sortOrder`. Each member stores the contiguous range `[leafLo, leafHi)`
  of the leaf positions under it.
- **Intersections:** stored as an `Int32Array` of leaf positions, row-major,
  sorted by those positions with the cube's dimension order as the sort key.
  The first dimension therefore always selects a contiguous slice.
- **Weeks:** weeks in the horizon get a dense index, and each period stores
  its contiguous `[weekLo, weekHi)`.
- **Values:** one `Float64Array(intersectionCount × weekCount)` per measure,
  with `NaN` meaning null.

**Computing cells:**

1. **Scope resolution.** For a member tuple, binary-search the first
   dimension's range to get a slice, then filter the slice by the other
   dimensions' ranges. The result is an `Int32Array` of intersection
   indexes, cached in an LRU keyed by the tuple.
2. **Weekly vector, fast path** (one mergeable rule). For each week, merge
   the partials of the scoped intersections. Cache the vector per
   `(scenario, measure, scopeKey)`.
3. **Period cell.** Reduce the weekly vector over `[weekLo, weekHi)`. The cost
   is O(weeks), so all the visible period columns for a row come out of one
   vector.
4. **General path** (mixed rules or a custom order). Group-reduce along
   `aggregation.order` with typed-array hash grouping. The result is cached
   the same way.

At the scale target of 50k intersections × 106 weeks, the worst uncached
scope ("All" everywhere) is about 5.3M merges per measure, roughly 10–20 ms.
Cached scopes cost under 1 µs per cell.

**Memory:** 50k × 106 × 8 B ≈ 42 MB per measure. Five measures come to about
212 MB per scenario, which fits the 3 GB `api` Lambda (§15.5). Each cube
logs its footprint at load, and the Phase 6 benchmark confirms the numbers.

**Invalidation:** an edit marks its leaf scope as dirty. A cached weekly
vector or scope list is dropped when its scope overlaps the dirty scope on
every dimension, which is an O(dimensions) range check per cache entry.
Dropping a `weightedAverage` measure's weight measure also drops the
dependent measure's cached vectors.

**Multiple instances:** any number of Lambda instances may each hold a copy
of the cube. Each copy is a version-checked cache over Postgres. Before
every request it catches up on rows whose `version` is newer than its own,
so instances never drift apart (§6.4, §15.2).

### 6.4 DB and cube consistency

> **Planned change (#146):** the advisory lock and `scenario_version` give way
> to the log. An edit catches up, checks `expectedValue`, and commits as one
> conditional `PutItem` of the next log version; that put is also the lock.
> Model changes use the fence described under §4.5.
> [design](storage-consistency-protocol.md) §4, §5.1–§5.3.

**Value edits:**

1. Begin the transaction and take the per-scenario advisory lock.
2. **Catch up** the local cube to the current `scenario_version`.
3. Check `expectedValue` and compute the spread (§7).
4. Write the base rows, stamped with `version = scenario_version + 1`.
5. Write the `edit_operation`.
6. Increment `scenario_version`.
7. Commit.
8. Apply the change to the local cube. Other instances pick it up on their
   next request.

**Reads:** every request compares the local version with `scenario_version`,
which is one indexed row, and catches up if it is behind.

**Model changes:**
1. Commit the change and increment `model_version`.
2. Write a fresh snapshot.
3. Instances that see the new `model_version` reload their cube from that
   snapshot.
4. Clients see the new version and reload their metadata.

---

## 7. Spreading edits (D1)

### 7.1 Algorithm

Input: a cell scope S (§6.1), a measure M, a target value T, and
`expectedValue` (the aggregate the user saw).

1. **Eligibility.**
   - M is `editable`.
   - Every level in S is allowed by `editableLevels`.
   - Every aggregator in M's rules is `homogeneous`. If not, the edit is
     rejected with `not_spreadable`.
2. **Concurrency.** Compute the current aggregate A of S. If
   `A ≠ expectedValue` at stored precision, return `conflict` with A.
3. **Partition** the leaf cells in S:
   - **locked:** leaves in closed weeks (D13), and **held** leaves (D23)
   - **open:** all others

   For an override measure (D21), every value in steps 2–8 is the leaf's
   **effective** value (override, else baseline), and the spread writes an
   override to every open leaf it changes, including leaves that had none.
   When locked leaves are present because of holds only, a rejection in
   step 6 uses `held_in_scope` instead of `locked_in_scope`.
4. **Single leaf.** If S is exactly one open leaf, set it to T and finish.
5. **No locked leaves:**
   - If A is not null and not 0, and the scope is not mixed-sign (D1c), scale
     every open leaf by `k = T / A`. Null leaves stay null. Because every rule
     is homogeneous, the new aggregate equals T.
   - If A is null or 0, apply the fallback (D1a):
     - `equal`: for a `sum` measure, every open leaf cell (every valid
       intersection × week in S) gets `T / n`. For any other rule, every open
       leaf gets `T`.
     - `reject`: return `no_basis`.
6. **Locked leaves present:**
   - Only allowed if every rule is `sum` (D1b). Otherwise return
     `locked_in_scope`.
   - Let `R = T − Σlocked` and `O = Σopen`.
   - If O ≠ 0, scale the open leaves by `R / O`.
   - If O = 0, apply the fallback with target R over the open leaves.
7. **Rounding (D1d).**
   - Round to `numberFormat.decimals`, or to integers if `validation.integer`.
   - For `sum` measures, use largest-remainder rounding, so that the rounded
     leaves add up exactly to T (or R).
   - For other rules, round each leaf to the nearest value. The displayed
     aggregate may then differ from T by at most half a unit of stored
     precision, and the edit response reports that.
8. **Validation.** Apply `validation` min/max to the entered T **and** to every
   resulting leaf. Any violation rejects the edit as a whole.
9. **Size cap.** If S has more than `SPREAD_MAX_LEAF_CELLS` leaf cells
   (default 2,000,000), return `scope_too_large`.
10. **Reason (D22).** For an override measure with `reasonRequiredAbovePct`,
    when `|T − A| / |A| × 100` reaches the threshold, or A is null or 0, the
    edit needs a `reasonCode` of an active reason. Otherwise it is rejected
    with `reason_required`.

**Clear (D21).** An edit with `clear: true` on an override measure deletes
the override values of every open leaf in S, so they show the baseline again.
Held leaves keep their overrides. It is audited with method `clear` and
needs no reason. `expectedValue` is checked as in step 2.
Closed leaves keep theirs too. A cleared override is stored as a `planning_value`
row with a null value, stamped with the new scenario version, rather than a
deleted row, so that instances catching up from the version log (§6.4) see the
clear. On an override measure, a blank entry on a single leaf is a clear of that
leaf, and an entry on a single leaf is always recorded as an override, even when
it equals the baseline.

### 7.2 Persistence

> **Planned change (#146):** the new leaf values become one delta log entry
> carrying the audit rows, stored in S3 when it is over 64 KiB, instead of
> `COPY` and `UPDATE`. The budgets below stay.
> [design](storage-consistency-protocol.md) §5.2, §15.2.

1. The new leaf values go into a temporary table with `COPY`.
2. `planning_value` is updated from it with `UPDATE … FROM`. Rows that the
   equal fallback creates are inserted.
3. One `edit_operation` row is written with the method, factor and leaf count.
4. The cube applies the same values in memory, then invalidates (§6.3).

Performance budget: p95 ≤ 2 s for 500k leaf cells, and ≤ 300 ms for scopes
under 10k leaf cells.

### 7.3 Worked example (sum)

Laptops = 100, made up of Product A = 60 and Product B = 40, in week W1 at
Site X. The user sets Laptops × Q1 to 150. Q1 contains 13 weeks with
existing values. Every leaf cell scales by 1.5, so Product A × W1 becomes
90, and Q1 for Laptops becomes 150. Rounding then adjusts the largest
remainders so the total is exactly 150.

---

## 8. API

Base path `/api`. Every body is validated with Zod (`packages/domain/contracts`).
Errors look like `{ error: { code, message, details? } }`.

### 8.1 Endpoints

> **Planned change (#145):** `GET /health` no longer waits for a database. It
> answers `resuming` only while a cube loads. The other endpoints keep their
> contracts.

| Method & path | Purpose |
|---|---|
| `GET /health` | `200` when the database is reachable and the cube is loaded; `503 { status: "resuming" }` while Aurora resumes or the cube loads (§15.3) |
| `GET /me` | `200 { email, role }` for the signed-in user (`role` is `planner` or `admin`, from the verified session). `401` without a valid session; the SPA then calls `POST /auth/refresh` and retries once. With `AUTH_MODE=dev` it answers the fixed dev user (refused when `NODE_ENV=production`). |
| `GET /model` | Dimensions, levels, cubes, measures, time configuration, scenarios, and `model_version` |
| `GET /dimensions/:id/members` | Members in compact columnar format (§8.2), with ETag |
| `GET /cubes/:id/intersections` | Intersections as compact leaf-position arrays, with ETag |
| `GET /worksheets` · `GET /worksheets/:id` | Worksheet definitions |
| `POST /cells/query` | Aggregated values (§8.3) |
| `PATCH /cells` | Batch of edits at any level (§8.4) |
| `GET /versions?scenarioId=` | `{ model, scenario }` versions, for staleness checks |
| **Admin** (D12) | |
| `POST/PATCH/DELETE /admin/dimensions[/:id]`, `…/levels` | Dimension and level management |
| `POST/PATCH/DELETE /admin/dimensions/:id/members[/:mid]` | Member tree editing |
| `POST /admin/imports` (`{ type, fileName }`) | Creates an `import_job` and returns `{ importId, uploadUrl }`, a presigned S3 PUT (15-minute expiry, 500 MB max). The upload itself starts the import. Locally, `uploadUrl` is a local API endpoint. |
| `GET /admin/imports/:id` | Import status and validation report |
| `PUT /admin/time-configuration` | Time configuration, horizon, closed-through date |
| `POST/PATCH/DELETE /admin/cubes[/:id]`, `POST /admin/cubes/:id/intersections:generate` | Cube management |
| `POST/PATCH/DELETE /admin/measures[/:id]` | Measure management |
| `POST/PATCH/DELETE /admin/worksheets[/:id]` | Worksheet management |
| `POST/PATCH /admin/scenarios[/:id]`, `POST /admin/scenarios/:id:copy` | Scenario management |

Access (D12, §15.4): every route needs a verified session (`401 unauthenticated`
otherwise, except `GET /health`), and every `/admin/*` route also needs
`role = admin` (`403 forbidden`, "Administrator access is required for this
action", for a planner). The API exposes the session as `request.user { email,
role }` and logs each denial and each admin decision with the user and role.

Every admin mutation is checked against D16. A violation returns `409
model_constraint` and lists the blocking data, for example "measure X has
12,400 values".

### 8.2 Compact payloads

Members are sent as parallel arrays: `ids`, `codes`, `names`, `parentIndex`
(−1 for the root), `levelIndex`, `sortOrder`, `isLeaf`, and the attribute
columns. Intersections are sent as a flat `Int32Array` (base64) of leaf
positions, `stride = cube dimension count`. The budget for the 50k fixture is
≤ 2 MB compressed in total.

### 8.3 Cell query

```ts
interface CellQuery {
  scenarioId: string;
  worksheetId: string;
  rows: { members: Record<string /*dimensionId*/, string /*memberId*/> }[];  // ≤ 500
  slicers: Record<string, string>;
  measureIds: string[];      // ≤ 30
  periodIds: string[];       // ≤ 400, any level
}
interface CellQueryResult {
  versions: { model: number; scenario: number };
  values: (number | null)[][][];               // [row][measure][period]
  meta: {                                       // per [row][measure]
    editable: boolean;
    reason?: 'read_only_measure' | 'level_not_editable' | 'not_spreadable';
    nonDimensioned?: string[];                  // row dimensions M ignores (D15)
  }[][];
  lockedPeriods: string[];                      // periods fully closed
  cellFlags: number[][][];                      // [row][measure][period], bit set below
}
// cellFlags bits (D21, D23). 0 means none of these apply.
//   1 = some leaf in scope is overridden     2 = every leaf in scope is overridden
//   4 = some leaf in scope is held           8 = every leaf in scope is held
// A leaf cell sets 1|2 or 4|8 together. Measures that are not overrides never set 1 or 2.
```

### 8.4 Cell edit

```ts
interface CellEditRequest {
  scenarioId: string;
  worksheetId: string;
  edits: {                                       // ≤ 5,000, applied in order (D1e)
    members: Record<string, string>;             // row + slicer members
    measureId: string;
    periodId: string;
    value: number | null;                        // null only on a single leaf
    expectedValue: number | null;
    clear?: boolean;                             // D21: remove overrides in scope; value ignored
    reasonCode?: string;                         // D22
    note?: string;                               // D22, ≤ 500 characters
  }[];
  dryRun?: boolean;                              // validate and report; writes nothing
  source?: 'ui' | 'paste';                       // audit trail; default 'ui'
}
interface CellEditResult {
  versions: { model: number; scenario: number };
  applied: { index: number; method: 'set' | 'proportional' | 'equal' | 'clear';
             leafCount: number; heldCount: number; resultingValue: number | null }[];
  rejected: { index: number;
              reason: 'not_editable' | 'not_spreadable' | 'validation' | 'conflict'
                    | 'no_basis' | 'locked_in_scope' | 'held_in_scope' | 'mixed_sign'
                    | 'scope_too_large' | 'reason_required' | 'unknown_reason';
              currentValue?: number | null; message: string }[];
}
```

A batch is atomic **per edit**. Valid edits commit together, and rejected
edits are reported individually. With `dryRun`, each edit is still evaluated
against the result of the ones before it, but nothing is written and the
versions returned are the current ones. Every applied edit gets one
`edit_operation` row. A batch is retried internally if the model changes
between reading it and locking; if that keeps happening the request fails with
`409 model_changed`. Unknown scenarios, worksheets, measures, dimensions or
periods fail the whole request with `404` or `400`.

### 8.5 Holds, history and reason codes (D21–D23)

> **Planned change (#147):** history is read from audit rows that a DynamoDB
> Streams consumer projects, so it can lag a commit by about a second. Reason
> codes live in one `CONFIG/REASONS` item.
> [design](storage-consistency-protocol.md) §5.6.

| Method & path | Purpose |
|---|---|
| `POST /holds` | `{ scenarioId, worksheetId, cells: { members, measureId, periodId }[] (≤ 500), held: boolean }`. Holds or releases every open leaf in each cell's scope. Returns `{ versions, results: { index, leafCount }[] }`. Same size cap as spreads (`scope_too_large`). Audited as `hold` / `release`. Bumps the scenario version, so other clients refetch `cellFlags`. |
| `GET /cells/history` | `?scenarioId&measureId&periodId&members=<json>&limit≤100`. The `edit_operation` rows whose scope overlaps the cell's scope, newest first: `{ at, user, method, oldAggregate, newAggregate, leafCount, reasonCode, reasonName, note, scope }`. |
| `GET /override-reasons` | Active reason codes, for the reason picker. |
| `POST/PATCH /admin/override-reasons[/:id]` | Admin management of reason codes. Codes are deactivated, never deleted, so old audit rows stay readable. |

Measure administration (§4.5) validates `override`: the baseline is in the same
cube, has the same aggregation rules and is not editable and not itself an
override; the override measure is editable.

---

## 9. Hierarchy and projection engine (`packages/hierarchy`)

These are pure functions shared by the web app and the server.

### 9.1 Indexes

- `buildDimensionIndex(payload)` builds children lists sorted by sort order
  and then name, depth, ancestors, `idToIndex`, and leaf ranges.
- `buildIntersectionIndex(cubes, rowDims, slicers)` projects each cube's
  intersections onto the worksheet's row dimensions, keeping only those
  inside the slicer members. It then takes the **union across the
  worksheet's cubes**, so that only member combinations that actually exist
  produce rows (D17).

### 9.2 Expansion state

```ts
interface AxisExpansion {
  globalDepth: Record<string /*dimensionId*/, number>;
  overrides: Map<string /*pathKey*/, 'expanded' | 'collapsed'>;
}
// pathKey = outer tuple prefix + node, e.g. "prod:123/loc:45"
isExpanded(path) = overrides.get(path.key) ?? (path.node.depth < globalDepth[path.dim])
```

Overrides are keyed by **path**. Expanding Site X under Laptops therefore
does not expand Site X under Desktops, which keeps selective drill-down
working in nested layouts.

| Operation | Effect |
|---|---|
| `setGlobalDepth(dim, d)` | Sets the depth and clears that dimension's overrides (D4) |
| `expandAll()` / `collapseAll()` | Per dimension, or all dimensions |
| `toggle(path)` | Stores an override, or removes it if it equals the default |
| `reveal(path)` | Expands every ancestor on the path |

Time uses the same structure with a single dimension.

### 9.3 Row projection (nested dimensions)

`projectRows(indexes, expansion, worksheet, filter, sort)`:

- Run a DFS over row dimension D1, starting at its roots. The root "All" is
  shown when `globalDepth = 0`.
- A D1 node is **terminal** when it is collapsed or a leaf. At a terminal
  node with more row dimensions to come, nest D2's tree, restricted to the
  D2 members that co-occur with that D1 node in the intersection index.
  Continue the same way through Dk.
- At a terminal node of the last row dimension, emit one measure row per
  worksheet measure, in `displayOrder`. With
  `hideNonDimensionedMeasures`, skip measures that do not use one of the
  row dimensions (D15).
- An expanded node emits its child rows and **no measure rows** (PS §5.2).
- Row types:
  - `{ kind: 'member', key, dimensionId, memberId, path, depth, levelName, hasChildren, expanded }`
  - `{ kind: 'measure', key, path, measureId }`
- Keys are stable path strings.
- Sorting reorders siblings only. Filtering keeps a node if it or a
  descendant matches.
- Memoized on input identity.
- Budget: ≤ 75 ms for a fully expanded 50k-intersection, two-dimension
  layout. If the benchmark misses it, fall back to incremental splicing.

### 9.4 Column projection

`projectColumns(timeIndex, expansion, { showTotals })` works as follows:

- An expanded period emits its children, plus a total column `ts:{id}` when
  `showTotals` is on.
- A collapsed period emits a single column `t:{id}`.

`buildHeaderBands(columns)` then produces 4 header bands with spans, which
the grid adapter renders.

### 9.5 Search

Search is a substring match over members of the row dimensions. It returns
every *path* where the member appears ("3 matches"), within the slicers and
the row filters, so every match is a row the view can show. Next/previous calls
`reveal(path)`, scrolls to the row, and focuses it (UI spec §4.1).

A row filter (`MemberFilter`) combines text, attribute equality and **level
membership** (`memberIds`: chosen members keep their whole subtrees, and the
text and attribute conditions apply inside them). Filters choose rows only;
aggregates still include every descendant (D6).

---

## 10. Web application

### 10.1 State ownership

| State | Owner |
|---|---|
| Model, members, intersections, worksheet | TanStack Query (ETag, invalidated on `model_version` change) |
| Cell values | `CellCache` (§10.3) |
| Expansion, depths, slicers, filter, sort, scenario, totals toggle | Zustand `worksheet_store`, persisted (D8) |
| Selection, focus, edit in progress | Zustand `interaction_store` |
| Admin forms | Local form state (react-hook-form + Zod resolvers) |

### 10.2 Worksheet controller

`WorksheetController` is a plain TypeScript class. It:

- Derives rows, columns and header bands through `packages/hierarchy`.
- Exposes a `WorksheetViewModel` to the grid adapter.
- Fetches missing cells for the viewport plus overscan (20 rows, 5 columns),
  debounced by 30 ms and batched within the API limits.
- Runs the edit lifecycle (§10.4).
- Maps keyboard commands to hierarchy actions.

### 10.3 Cell cache

- **Key:** `scenario|slicerKey|rowPathKey|measure|period`, holding
  `{ value, meta }`. Keys are by member, so expanding and collapsing never
  invalidates entries.
- **After an edit:** a spread can change any cell whose scope overlaps the
  edited scope, so the client invalidates every cached entry for that measure
  (and for any dependent weighted measure) whose row-path members and period
  are ancestors-or-self **or descendants** of the edited cell's members and
  period. It then refetches the visible cells. Overlap is checked with the
  client-side leaf ranges (§9.1).
- **Staleness:** the client polls `/versions` on focus and every 60 s. A new
  scenario version clears that scenario's entries. A new model version
  reloads metadata, then clears the cache.
- LRU limit of 200k entries.

### 10.4 Editing

- Any cell the server marks `editable` can be edited. Enter, F2 or a digit
  starts editing. Escape cancels. Enter or Tab commits.
- **Aggregate cells** show a confirmation popover before saving, for example:
  "Spread 150 across 26 leaf cells in proportion to current values". The
  leaf count comes from a cheap `dryRun` flag on `PATCH /cells`. Users can
  turn the popover off for the session.
- **Optimistic update:** the edited cell shows the target immediately. On
  success, the client invalidates (§10.3) and refetches. On rejection, the
  cell rolls back and shows an inline message for the rejection reason.
  `conflict` shows the current value and a Retry action.
- **Copy / paste:** TSV in both directions. Paste builds an ordered edit
  batch (D1e) from the editable target cells and skips the rest. A toast
  summarizes "N applied, M skipped, K rejected".
- **Non-editable cells** show a lock glyph and a tooltip that gives the
  reason (PS §12), so the state is never shown by color alone.
- **Overrides and holds (D21–D23):** the override marker, hold glyph, reason
  popover, cell context menu (Clear override, Hold, Release hold, Show
  history) and history sheet are specified in `design/ui-design-spec.md` §4.4
  and §5. The aggregate confirmation also states how many held leaves keep
  their values. After a clear or a hold change, the client invalidates the
  same cache entries as after an edit (§10.3).

### 10.5 Worksheet layout

Every page renders inside the app shell (D20, UI spec §3): the shadcn Sidebar
on the left and a top bar with the sidebar toggle, breadcrumb and page actions.
The worksheet fills the rest of the width; the scenario selector sits in the
top bar's actions. Visual details for rows, headers and cell states are in UI
spec §4.

```
┌ Toolbar ──────────────────────────────────────────────────────────────────┐
│ Worksheet ▾ │ Scenario ▾ │ Slicers: Customer [All ▾]                      │
│ Rows: Product depth ▾ · Location depth ▾ [Expand all][Collapse all]       │
│ Time depth ▾ [Expand all][Collapse all] │ ☐ Period totals │ 🔍 │ Filter ▾ │
├ Filter banner (D6) ───────────────────────────────────────────────────────┤
│ Rows (frozen)                     │ 2026 ▸ │ 2027 ▾                       │
│                                   │        │ Q1 ▸ │ Q2 ▾ …                │
│ ▾ Electronics      [Category]     │        │      │ Apr ▸ │ May ▾ …       │
│   ▸ Laptops        [Type]         │        │                              │
│     ▾ EMEA         [Region]       │        │                              │
│        Consensus Forecast         │ 12,400 │ …                            │
│        Avg Selling Price ⓘ        │ 899.00 │   (not by Location, D15)     │
├ Status: rows · selection Σ / count · save state ──────────────────────────┤
```

- **Frozen tree column:**
  - Indentation shows nesting.
  - A dimension-colored left rule plus the dimension name in the level badge
    marks which dimension a member row belongs to.
  - Member rows have chevrons. Measure rows are a distinct, lighter style.
- Formatting goes through `format_value(value, numberFormat)`, built on a
  cached `Intl.NumberFormat`. Null renders as `nullDisplay` in muted text,
  so it is never shown as 0.
- **States:**
  - A skeleton while metadata loads.
  - A shimmer on cells while values load.
  - A full error page with Retry if metadata fails.
  - A banner with Retry if a cell query fails.
  - An empty-filter state.

### 10.6 Model Admin UI

These are routes under `/admin`, shown only to admins:

- **Dimensions:** list and detail pages. The level editor uses drag reorder.
  A virtualized member tree editor supports inline rename, a drag-to-reparent
  confirmation, an attribute grid, and CSV import with a validation report.
- **Time:** the configuration form, a preview of the generated calendar
  (first and last weeks, 53-week years highlighted), horizon extension, and
  the closed-through date.
- **Cubes:** a dimension picker, intersection import, "generate all
  combinations of selected members", and the intersection count.
- **Measures:** a definition form. It includes a rule builder (default rule,
  per-dimension overrides, drag order), the spread fallback, validation,
  format with a live preview, and editable levels.
- **Worksheets:** row-dimension ordering, slicers, measure picker, horizon,
  and defaults.
- **Measures (override):** the measure form lets an editable measure name its
  baseline measure and the reason threshold (D21, D22), with the validation of
  §8.5.
- **Reason codes:** a list with add, rename, reorder and deactivate (D22).
- Any mutation blocked by D16 shows the server's list of blocking data.

### 10.7 Keyboard map

| Focus | Key | Action |
|---|---|---|
| Value cell | Arrow keys | Navigate; ↑/↓ skip member rows, ← from the first column goes to the tree column |
| Value cell | Tab / Shift+Tab | Next / previous cell, wrapping to the next / previous row; past the first or last cell, focus leaves the grid |
| Value cell | Home / End | First / last cell of the row |
| Value cell, tree column | Ctrl/Cmd+Home / End | First / last cell (tree column: first / last row) |
| Value cell, tree column | Page Up / Page Down | Move by one screen of rows |
| Value cell | Enter / F2 / digit | Edit, if editable |
| Value cell | Esc | Cancel |
| Value cell | Alt+→ / Alt+← | Expand the focused period / collapse it (a total column) or the period it sits in; the first visible level does not collapse |
| Value cell | Alt+↓ / Alt+↑ | Expand the innermost member of the focused row / collapse the nearest expanded member above it |
| Tree column | ↑ / ↓ | Previous / next row, member and measure rows alike |
| Tree column | → / ← | Expand / collapse, or move to child / parent (a measure label moves into its first cell / to its member) |
| Tree column | Enter / Space | Toggle |
| Any | Ctrl/Cmd+C / V / F | Copy / paste / search |

These keys are checked for conflicts with the grid and browsers in the proof
of concept. Alt+← is always consumed in the grid, so it never goes back in
the browser's history. Expansion keeps focus on the same logical row: the row
itself when it stays, otherwise the first row of the same measure whose
members are the old ones, their ancestors or their descendants; the column
follows the same rule along the time axis.

The grid is one tab stop with a roving `tabindex`. The focus is held in the
interaction store as a cell address; the tree column uses the reserved column
key `#tree`. The key-to-command map and the movement rules live in
`keyboard_navigation.ts`, framework-free, and the controller's
`runGridCommand` applies them, so any grid adapter gets the same behaviour.
The toolbar's "Keyboard shortcuts" popover lists this map from the same table.

### 10.8 Grid adapter boundary and accessibility

The grid adapter receives the `WorksheetViewModel` and emits these
callbacks:

- `onViewportChange`
- `onToggleMember(path)`
- `onTogglePeriod`
- `onCellEditCommit`
- `onCopy` / `onPaste`
- `onSelectionChange`

The adapter never calls the API and contains no business rules.

**Accessibility:**
- Accessible names:
  - Member row: "{member}, {dimension} {level}, expanded". The level is the
    member's own (`levelIndex` `i` is the model's level `i - 1`); the root
    "All" belongs to no level, so it reads "{member}, {dimension}, expanded"
    and shows no level badge.
  - Cell: "{measure} for {path}, {period}: {value}, editable/read-only"
- A visible focus ring with contrast of at least 3:1 against every cell
  background, in light and dark mode (checked by a unit test on the theme).
- Selection is shown by both fill and border.
- The proof of concept tests a canvas grid with a screen reader (PS §12).

---

## 11. Grid library proof of concept (Phase 2)

Two adapters are built against the same view model, using datagen data with
50k intersections and Product › Location nesting (candidates revised
2026-12-12, #101):

- **AG Grid Community**, themed with `themeQuartz.withParams` from the D19
  tokens. The tree column is a custom renderer over the controller's flattened
  rows (no Enterprise tree data needed). Enterprise features (cell range
  selection, clipboard) are evaluated against building §10.4 copy and paste
  on Community, and the licence cost is recorded.
- **TanStack Table + TanStack Virtual**, a DOM grid styled with Tailwind and
  the shadcn tokens, starting from an open-source shadcn data grid (tablecn
  or ReUI Data Grid).

Glide Data Grid (canvas, cannot read CSS variables, no evidence of tree rows)
and RevoGrid (tree rows in the paid Pro tier) are no longer candidates.

Each is scored pass, partial or fail on:

- PS §9.4 criteria 1–10
- (11) multi-band mixed-depth headers
- (12) nested two-dimension row tree
- (13) ~~screen-reader reachability~~ (removed by the product owner on
  2026-12-16: accessibility is not a requirement; the other numbers are kept)
- (14) Alt+arrow and clipboard handling
- (15) licence fit
- (16) bundle size
- (17) theming from the D19 tokens, including a live light/dark switch
- (18) rendering the cell states of UI spec §4.4 (override marker, hold and
  lock glyphs) through a custom cell renderer
- (19) cell context menu and anchoring a popover to a cell (UI spec §5)

Output: `design/grid-poc-report.md` with a recommendation. The **product owner
signs off** on the choice, and the proof-of-concept code is then discarded.

---

## 12. Performance budgets

> **Planned change (#152):** with no Aurora resume, the first request after an
> idle period is expected to take about 2 s instead of up to 25 s (measured in
> [design](storage-consistency-protocol.md) §18.2). The warm budgets do not
> change.

Measured with the 50k-intersection fixture: 2 dimensions on rows, a 2-year
horizon, 5 measures, a mid-range laptop running Chrome.

| Interaction | Budget |
|---|---|
| Load to interactive (warm API) | ≤ 3 s |
| Metadata payload (members + intersections), compressed | ≤ 2 MB |
| Row projection, fully expanded | ≤ 75 ms |
| Expand/collapse to repaint | ≤ 100 ms |
| `cells/query` per viewport, server p95 | ≤ 50 ms (cached scopes), ≤ 150 ms (cold) |
| Leaf edit round trip p95 | ≤ 300 ms |
| Spread edit ≤ 10k leaf cells, round trip p95 | ≤ 300 ms |
| Spread edit 500k leaf cells, round trip p95 | ≤ 2 s |
| Scrolling | No long task > 50 ms in a 10 s trace |
| Lambda cold start, including snapshot load and catch-up, at scale target | ≤ 5 s |
| First request after idle, including Aurora resume | ≤ 25 s, with the "waking up" screen shown |
| Model change to fresh snapshot | ≤ 60 s |

All other budgets are for **warm** requests.

The results go in `design/benchmark-report.md`.

---

## 13. Testing strategy

> **Planned change (#152, #153):** service and API tests move from
> Testcontainers Postgres to the in-memory stores, which a contract suite ties
> to DynamoDB and S3. Only the adapter tests need DynamoDB Local, so most of
> the suite runs without Docker. [design](storage-consistency-protocol.md)
> §17.

| Layer | Scope | Tooling |
|---|---|---|
| `hierarchy` | Projection at each depth, selective and mixed depth, nested dimensions, path-keyed overrides, D4, intersection restriction, D15 hide/show, header bands, search paths | Vitest |
| `aggregation` | Every rule, nulls and zeros, merge = single pass, homogeneity, evaluation order with mixed overrides, weighted dependency | Vitest + fast-check |
| `calendar` | ISO Thursday rule, 53-week years (2026 has 53 ISO weeks), fiscal patterns, additive regeneration, validator failures | Vitest |
| Cube | Scope resolution, fast path = general path when the rules are uniform, incremental edits = full rebuild (randomized), snapshot round-trip, two instances converge after interleaved edits through version catch-up | Vitest + fast-check + Testcontainers |
| Spread | Proportional, equal fallback, reject fallback, locked leaves (sum vs non-sum), mixed sign, rounding sums exactly, validation, size cap, ordered batches, conflict | Vitest + fast-check |
| Component | Toolbar, tree cell, formatting, states, edit popover, admin forms, controller with fake adapter | Vitest + RTL |
| API integration | Every endpoint on Testcontainers Postgres. Aggregates are checked against a **brute-force SQL oracle**. Spreads persist exactly. D16 blocks. Import and model-version flow. | Vitest + Testcontainers |
| E2E | PS Scenarios A–E with the generic model, aggregate edit with spread and roll-up refresh, paste, slicer change, filter banner, search reveal, admin creates a dimension, measure and worksheet and then plans in it, error/retry | Playwright |

CI runs typecheck, lint (zero warnings), unit, component, integration, and
E2E on the 1k fixture for every PR. The 50k E2E and the benchmarks run
nightly.

---

## 14. Security and operations

> **Planned change (#141, #152):** encryption at rest becomes AWS-managed
> encryption for DynamoDB and S3; there is no Lambda-to-database link any
> more. Each function's role is limited to its own environment's table and to
> its own partitions with `dynamodb:LeadingKeys`, and no role may hold
> `dynamodb:Scan`. Only the projection consumer can write the audit trail.
> [design](storage-consistency-protocol.md) §18.3.

- Zod validation of every input. Body-size limits. Array caps (§8.3, §8.4).
  Spread size cap (§7.1).
- Parameterized SQL only. Custom aggregators come only from the registry.
- Admin routes are gated by D12. The web app and API share one origin, so
  CORS stays disabled.
- **Encryption:** TLS 1.2+ at CloudFront, AWS-managed encryption for Aurora
  and S3, and TLS from the Lambdas to Aurora.
- **`api` environment variables**, validated at startup:
  - `DB_HOST`, `DB_NAME`, `DB_USER` (IAM authentication). Locally,
    `DATABASE_URL` is used instead.
  - `AUTH_MODE` (`session` | `dev`). `dev` is refused when
    `NODE_ENV=production`.
  - `SESSION_PUBLIC_KEY`, `ORIGIN_VERIFY_SECRET`, `APP_ORIGIN`.
  - `IMPORT_BUCKET`, `SNAPSHOT_BUCKET`, `CUBE_MAX_SCENARIOS`,
    `SPREAD_MAX_LEAF_CELLS`.
- **`auth` environment variables:**
  - `GOOGLE_SECRET_ARN`, `SESSION_KEY_SECRET_ARN`.
  - `ACCESS_PARAMETER_PATH`. Locally, the `ALLOWED_EMAILS` and
    `ADMIN_EMAILS` env vars are used instead.
  - `APP_ORIGIN`.
- Structured logs never contain cell values. `edit_operation` is the value
  audit trail. Model changes are logged with the user and a diff summary.

---

## 15. Hosting and deployment (AWS, serverless)

> **Planned change (#141, #150–#153):** the hosting below loses the VPC,
> Aurora, the migrate Lambda and AWS Backup. It gains a DynamoDB table and a
> versioned data bucket per environment, a stream consumer, a blob garbage
> collector and a daily DR bundle in us-east-1. Each subsection that changes
> carries its own note. [design](storage-consistency-protocol.md) §7, §18,
> §19.

**Design goal: no compute charges while the app is idle.** When nobody is
using DemandPro, the only charges are storage and a few fixed per-resource
fees, about USD 2–4 per environment per month (§15.6). Everything that
bills by the hour is excluded: NAT gateways, interface VPC endpoints, load
balancers, RDS Proxy, provisioned databases, containers, and (by default)
WAF.

### 15.1 Architecture

> **Planned change (#152, #153):** every Lambda runs outside the VPC (accepted
> 2026-12-20) and reaches DynamoDB and S3 through their public endpoints, so
> `NetworkStack` and the S3 gateway endpoint go. Three Lambdas are added: the
> audit projection consumer (#147), the garbage collector (#150) and the DR
> bundle job (#151). The migrate Lambda goes.
> [design](storage-consistency-protocol.md) §18.1.

```
Browser ──HTTPS──▶ CloudFront  (demandpro.rpillai.dev; ACM cert in us-east-1)
                     │  /*       → S3 web bucket (Origin Access Control; SPA assets)
                     │  /auth/*  → API Gateway HTTP API → auth Lambda    (outside VPC)
                     │  /api/*   → API Gateway HTTP API → api Lambda     (inside VPC)
                     ▼
 auth Lambda ──▶ Google OAuth (internet) · SSM allowlists · Secrets Manager
 api Lambda  ──▶ Aurora Serverless v2 PostgreSQL 16 (scales to 0 ACU, auto-pause)
             └─▶ S3 via gateway endpoint (free): cube snapshots, import files
 import Lambda   (in VPC) ◀── S3 ObjectCreated on imports/
 snapshot Lambda (in VPC) ◀── S3 ObjectCreated on snapshot-requests/
 migrate Lambda  (in VPC) ◀── invoked by the deploy pipeline
```

| Component | Service | Charge while idle |
|---|---|---|
| Web assets | S3 + CloudFront | ~0. Charged per request and per GB served. |
| API routing | API Gateway HTTP API | 0. USD 1.00 per million requests. |
| Compute | Lambda (Node.js 22, ARM64) | 0 |
| Database | Aurora Serverless v2 PostgreSQL 16, **min 0 ACU**, auto-pause after 10 min without connections | Storage and backup only |
| Cube snapshots, imports | S3 | Storage only |
| Secrets | Secrets Manager (Google client, session signing key, RDS-managed master) | USD 0.40 per secret |
| Access lists | SSM Parameter Store (standard tier) | 0 |
| DNS | Route 53 hosted zone | USD 0.50 per zone |
| Logs and metrics | CloudWatch Logs with Embedded Metric Format | Per GB ingested; ~0 while idle |

**Network:**
- A VPC across 2 AZs with **private isolated subnets only**: no NAT
  gateway and no interface endpoints.
- In-VPC Lambdas reach S3 through the free **gateway endpoint**, and reach
  Aurora directly.
- Lambdas in the VPC never call other AWS APIs. Tokens for database IAM
  authentication and presigned S3 URLs are signed locally with the
  function's credentials, so no network call is needed.
- Anything that needs the internet or other AWS APIs (Google OAuth, SSM,
  Secrets Manager) lives in the auth Lambda, which runs outside the VPC.

### 15.2 How the application runs on Lambda

> **Planned change (#146, #148, #152):** snapshots and catch-up from Postgres
> become bases and catch-up from the log. Migrations are replaced by a format
> number on every stored object and two-step releases: the first release reads
> the new format, the second writes it.
> [design](storage-consistency-protocol.md) §5, §18.5.

- **One codebase.** The API stays a Fastify app. `@fastify/aws-lambda`
  adapts it to Lambda, and the same app runs as a plain HTTP server
  locally.
- **Cube cache per Lambda instance.** Every warm `api` instance holds its own
  copy of the cube (§6.3). Postgres stays the only source of truth, so any
  number of concurrent instances is safe:
  - Every committed value change stamps the affected rows with
    `planning_value.version = <new scenario_version>`.
  - On each request, the instance reads `scenario_version`, one indexed
    row. If it is behind, it applies the changed rows
    `WHERE scenario_id = $1 AND version > $local`, using the index
    `(scenario_id, version)`.
  - An edit takes the per-scenario advisory lock and **catches up inside the
    lock** before it checks `expectedValue` and computes the spread. This
    means conflicts and spreads are always computed on current data.
  - If `model_version` has changed, the instance reloads the cube.
- **Cold start from an S3 snapshot.** Rebuilding a cube from tens of
  millions of Postgres rows on every cold start would be too slow.
  - Each (cube, scenario) has a **binary snapshot** in S3, stored at
    `snapshots/<cube>/<scenario>/<modelVersion>-<scenarioVersion>.bin` with
    a `latest.json` pointer.
  - The snapshot holds a header (versions, intersection order, week index)
    and one gzip (level 1) `Float64Array` per measure.
  - On cold start, the instance downloads the latest snapshot and then
    catches up from Postgres.
  - **Who writes snapshots:**
    - The import Lambda and model changes write a fresh snapshot after they
      commit.
    - An `api` instance whose catch-up applied more than 100k cells drops a
      small marker object into `snapshot-requests/`. The S3 event starts the
      snapshot Lambda, so no Lambda-invoke endpoint is needed.
    - Writes use S3 conditional puts (`If-None-Match`), so concurrent
      writers cannot clobber each other.
  - **Retention:** an S3 lifecycle rule keeps snapshots for 7 days. Snapshots
    are disposable and can always be rebuilt from Postgres.
- **Database connections:**
  - Each instance uses a `pg` pool with a maximum of 2 connections and a
    30-second `idleTimeoutMillis`. Idle Lambdas therefore release their
    connections, which lets Aurora pause.
  - Connections use IAM database authentication, a short-lived token
    signed locally, and require TLS.
- **No timers.** No scheduled jobs touch the database. A schedule would keep
  waking Aurora and defeat scaling to zero.
- **Imports:**
  1. The browser uploads with a presigned PUT to `imports/<jobId>/<file>.csv`.
  2. The S3 event starts the import Lambda.
  3. The Lambda streams the file from S3 into `COPY`, runs the import
     service (§5), writes a snapshot, and records progress in `import_job`.
  4. The UI polls `GET /admin/imports/:id`.

  The import Lambda can run for at most 15 minutes. Very large value files,
  over about 10M rows, must be split into several files. The importer
  reports this limit before starting.
- **Migrations** run in the `migrate` Lambda (`pnpm db:migrate` bundled),
  which the pipeline invokes before it shifts traffic.

### 15.3 Cold starts: the "waking up" experience

> **Planned change (#152):** there is no Aurora resume. A cold request costs
> the Lambda init, the model document and one base: about 2 s at the scale
> target, against a measured 22 s typical Aurora wake in prod (78 s worst).
> The web shows "Loading" instead of "Waking up".
> [design](storage-consistency-protocol.md) §18.2.

The first request after an idle period goes through these steps:

| Step | Typical duration |
|---|---|
| Aurora resume from 0 ACU | ~15 s |
| Lambda cold start, snapshot download and parse, catch-up | 1–5 s, depending on cube size |
| Later requests (warm) | §12 budgets apply |

- `GET /api/health` returns `503 { status: "resuming" }` while the database
  connection or cube load is still in progress.
- The SPA shows a "Waking up DemandPro…" screen and retries with backoff
  for up to 60 s before it shows an error with Retry.
- Aurora pauses after **10 minutes** with no connections. The delay can be
  set from 5 minutes to 24 hours: a longer delay costs more in exchange for
  fewer wake-ups.
- AWS keeps Lambda instances warm for a few minutes after use. This is not
  guaranteed, and nothing in the design depends on it.

### 15.4 Authentication (Google, via the auth Lambda)

The auth Lambda runs outside the VPC, so it can reach Google, SSM and Secrets
Manager without any paid endpoints.

| Route | Behavior |
|---|---|
| `GET /auth/login` | Redirects to Google: authorization code flow with **PKCE**, scope `openid email profile`. `state`, `nonce` and the PKCE verifier are kept in a short-lived signed cookie. |
| `GET /auth/callback` | Exchanges the code and validates the ID token: signature against Google's JWKS, `iss`, `aud`, `exp`, `nonce`, and `email_verified = true`. Checks the email allowlist (§15.13), then sets the cookies below and redirects to `/`. |
| `POST /auth/refresh` | Checks the allowlist again and issues a new session cookie. The SPA calls this automatically on any 401. |
| `POST /auth/logout` | Clears both cookies and redirects to a signed-out page |

**Cookies:**
- `__Host-dp_session` is an ES256 JWT with
  `{ sub: email, role: 'planner' | 'admin' }`. It lasts **5 minutes** and is
  `HttpOnly`, `Secure`, `SameSite=Lax`.
- `__Secure-dp_refresh` is an opaque signed token. It lasts **8 hours**,
  uses `Path=/auth`, and is `HttpOnly`, `Secure`, `SameSite=Lax`.

**How the API checks sessions:** the `api` Lambda verifies the session JWT
with the **public** key, supplied as an environment variable because it is
not secret. No network call is needed. The private key and the Google
client secret live in Secrets Manager, which only the auth Lambda can read.

**Revocation:** the allowlist is cached in the auth Lambda for 1 minute.
Removing a user from the list therefore takes effect within about 6
minutes: the session's lifetime plus the cache time.

**CSRF:** cookies are `SameSite=Lax`, every state-changing request must carry
the header `X-DemandPro-Request: 1`, and the API checks that `Origin` equals
the app's hostname.

**Direct API Gateway access:** CloudFront adds a secret `X-Origin-Verify`
header, stored in Secrets Manager and injected at deploy. Both Lambdas
reject requests that do not carry it.

**Local development:** `AUTH_MODE=dev` uses a fixed dev user. It is refused
when `NODE_ENV=production`.

### 15.5 Resource configuration

> **Planned change (#141, #153):** the Aurora rows go; the table is on-demand
> and needs no capacity settings. Reserved concurrency still caps spend, but
> no longer has database connections to protect.
> [design](storage-consistency-protocol.md) §18.4.

| Resource | prod | dev |
|---|---|---|
| `api` Lambda | 3,008 MB (~1.7 vCPU), ARM64, 29 s timeout, reserved concurrency 10 | 2,048 MB, concurrency 3 |
| `auth` Lambda | 256 MB, 10 s | same |
| `import` Lambda | 3,008 MB, 15 min, concurrency 1 | 3,008 MB |
| `snapshot` Lambda | 3,008 MB, 5 min, concurrency 2 | 2,048 MB |
| API Gateway throttling | 50 rps steady, burst 100 | 20 / 40 |
| Aurora Serverless v2 | min 0 / max 8 ACU, auto-pause 10 min, one writer | min 0 / max 2 ACU |
| Backups | 14-day PITR, deletion protection | 1-day |
| Log retention | 30 days | 7 days |

- **No provisioned concurrency.** It would bill while idle.
- **Reserved concurrency** caps both the worst-case Lambda spend and the
  number of Aurora connections.
- **One Aurora writer, no reader.** Aurora storage is already replicated
  across 3 AZs. If the writer instance fails, Aurora replaces it within
  minutes. A standby reader would double the database cost while active,
  so it is not used in v1.
- **Account limit: 3,008 MB per Lambda (#84).** Lambda's documented
  maximum is 10,240 MB, but this AWS account accepts at most 3,008 MB, and
  CloudFormation only rejects a larger size at deploy time. CDK synth fails
  if any function asks for more. The sizes above were 4,096 MB (`api`,
  `snapshot`) and 10,240 MB (`import`) before the limit was found; they
  were chosen mostly for CPU, and the `api` Lambda runs single-threaded
  Node.js, so CPU beyond one vCPU (about 1,769 MB) helps little. The
  Phase 6 benchmark confirms the latency budgets at 3,008 MB. Ask AWS
  Support to raise the limit only if it shows a need.
- **Lambda memory caps the cube size.** At 3,008 MB the in-memory cube is
  limited to roughly 250k–300k intersections × 2 years × 5 measures. That
  is about 5–6 times the product spec's scale target. With the limit
  raised to 10 GB it would be about 20 times. Anything larger needs a
  different design (§17).

### 15.6 Cost estimate (us-west-2)

> **Planned change (#152, #153):** Aurora's storage, backups and ACU-hours and
> the RDS master secret leave the estimate. The new backend's storage, PITR
> and DR bundle come to about USD 1.25 in a typical prod month and about USD
> 0.10 in an idle one. [design](storage-consistency-protocol.md) §7.5, §18.4.

These are list-price estimates, to be checked in the AWS Pricing Calculator.

| Scenario | Estimate |
|---|---|
| **Idle month**, per environment: 3 secrets USD 1.20, Aurora storage and backups for a few GB ~USD 0.50, S3 under USD 0.10, plus about USD 1 of alarms in prod only. No new hosted zones: records go into the existing `rpillai.dev` zone (§15.14). | **≈ USD 1.5–3 per environment**, about USD 4 for both |
| **Typical prod month**: 5 planners, about 4 active hours a day, 22 days. Aurora about 90 h × ~1 ACU at ~USD 0.12/ACU-hour ≈ USD 11. Lambda, API Gateway and CloudFront stay mostly within the free tier or under USD 3. | **≈ USD 15–25** |
| Heavier use | Grows roughly linearly with active hours. The biggest variable is the ACU-hours Aurora uses while awake. |

**Guards:**
- **AWS Budgets** (one account):
  - An account-wide alert at USD 50.
  - Per-environment alerts filtered by the `demandpro:environment` cost
    allocation tag: USD 30 for prod, USD 10 for dev. Every
    resource carries the tag, which is activated once in Billing.
- Lambda reserved concurrency and API Gateway throttling put a ceiling on
  "denial of wallet" traffic.

### 15.7 Edge protection (WAF optional)

AWS WAF costs about USD 5 per web ACL plus USD 1 per rule each month, even
when idle, so it is **off by default**. Without it, protection comes from:

- Authentication on every `/api/*` route.
- API Gateway throttling.
- Lambda reserved concurrency.
- The origin-verify header.
- CloudFront's built-in AWS Shield Standard, which is free.

WAF can be turned on later with the CDK context flag `enableWaf=true`.

### 15.8 Infrastructure as code (`infra/`)

> **Planned change (#141, #151, #153):** `NetworkStack` is deleted.
> `DataStack` loses the Aurora cluster and gains the table and the data bucket
> (#141). `BackupStack` and `BackupVaultStack` give way to the DR bundle and
> its bucket in us-east-1 (#151). The migrate function leaves `AppStack`, and
> `restoredClusters` becomes `restoredTables`.
> [design](storage-consistency-protocol.md) §18.4, §19.3.

| Stack | Region | Contents |
|---|---|---|
| `CertStack` | us-east-1 | ACM certificate for the environment's hostname. CloudFront requires certificates in us-east-1. |
| `NetworkStack` | us-west-2 | VPC, private isolated subnets, S3 gateway endpoint, security groups |
| `DataStack` | us-west-2 | Aurora Serverless v2 cluster (IAM auth, AWS-managed encryption, RDS-managed master secret). S3 buckets: `web`, `imports` (30-day lifecycle), and `snapshots` (7-day lifecycle). All buckets block public access and use SSE-S3. |
| `AppStack` | us-west-2 | Lambdas (`api`, `auth`, `import`, `snapshot`, `migrate`) with a `live` alias each, HTTP API, CloudFront distribution and OAC, Route 53 alias records, S3 event notifications, SSM access parameters (created empty and retained), secrets. The Lambdas arrive in stages (see below). |
| `ObservabilityStack` | us-west-2 | Dashboard, alarms, SNS topic, budgets |
| `DeployAccessStack` | us-west-2 | Shared by all environments: the deploy role and the read-only diff role (§15.9). It **imports** the account's existing GitHub OIDC provider and never creates or deletes it. |

**Lambdas arrive in stages.** `AppStack` defines a Lambda only once its code
exists, so no stub handlers are ever deployed:
- #37 adds `api` (the Fastify app behind `/api/*`) and `migrate` (a real
  migration runner, which applies zero migrations until #11 adds the schema).
  It also provides a shared helper that gives every Lambda a `live` alias,
  reserved concurrency and environment-scoped IAM.
- #39 adds `auth` and the CloudFront `/auth/*` behaviour.
- #40 adds `import` and its S3 notification on `imports/`.
- #43 adds `snapshot` and its S3 notification on `snapshot-requests/`.

**Environment isolation in a single account:**
- Every environment-specific stack is deployed once per environment, named
  `DemandPro-<env>-<Stack>`, for example `DemandPro-prod-Data`.
- Every resource name starts with `demandpro-<env>-`. Parameter and secret
  paths are `/demandpro/<env>/…` and `demandpro/<env>/…`.
- Every resource is tagged `demandpro:environment=<env>`.
- Each environment has its own VPC, Aurora cluster, buckets, Lambdas, HTTP
  API and CloudFront distribution. **Nothing that holds data is shared
  between environments.**
- IAM grants are scoped to the environment's own resource ARNs. For
  example, a `dev` Lambda's role can never read `demandpro-prod-*` buckets,
  prod secrets or the prod database.
- Prod stacks have termination protection. Prod Aurora has deletion
  protection, and prod buckets are retained on stack deletion.
- **CDK bootstrap:** the account is already bootstrapped (`CDKToolkit`) in
  us-west-2 and us-east-1; `CertStack` deploys to us-east-1. DemandPro
  reuses the existing bootstrap and doesn't re-bootstrap.

- AWS-managed KMS keys are used throughout, which avoids the USD 1 per month
  charge for each customer-managed key.
- IAM is least-privilege, within each environment:
  - `api` can read and write `imports/*`, read `snapshots/*`, and write
    `snapshot-requests/*`, and can `rds-db:connect` as `app_user`.
  - `import` and `snapshot` can additionally write `snapshots/*`.
  - `api` and `snapshot` can also list the `snapshots/` prefix (and nothing else in the
    bucket), so S3 answers 404 instead of 403 for a snapshot that does not exist yet.
  - Only `auth` can read the SSM access parameters and the secrets.

### 15.9 Deployment pipeline (GitHub Actions)

> **Planned change (#152):** the migrate step goes, and the pipeline becomes
> `cdk deploy`, alias shift, web upload and smoke test. Backward-compatible
> migrations are replaced by format numbers and two-step releases.
> [design](storage-consistency-protocol.md) §18.5.

1. **PR:** typecheck, lint, tests (§13), `cdk synth`, and `cdk diff` against
   dev using the read-only diff role.
2. **Merge to `main`, deploy to dev:** the job runs on `main` without a
   GitHub Environment, so its OIDC subject is `ref:refs/heads/main`.
   - Build the web app (Vite) and the Lambda bundles (esbuild, ARM64).
   - `cdk deploy`.
   - Invoke the `migrate` Lambda.
   - Publish new Lambda versions and shift the `live` aliases.
   - Upload the web assets to S3. Hashed files are cached as immutable;
     `index.html` is `no-cache`.
   - Invalidate `/index.html` in CloudFront.
   - Smoke test `GET /api/health` through CloudFront.
   - Delete old Lambda versions. Each function keeps the version `live`
     points at, the 3 versions before it, any newer ones (left by a
     rollback) and any version another alias uses. The version CDK
     publishes is retained by CloudFormation, so pinning `live` never
     makes it delete a version in use (#189).
3. **Prod:** the same build artefacts (by git SHA) are promoted from dev
   automatically, as soon as the dev deploy, migration and smoke test have
   passed. There is no manual approval (#90) and no staging environment
   (#83).
4. **Zero downtime:**
   - Alias shifts are atomic. Old Lambda instances drain on their own.
   - Old and new instances can safely run side by side, because cubes are
     version-checked caches (§15.2).
   - Migrations must be backward-compatible (expand/contract), because old
     code can briefly run against the new schema.
   - A failed migration stops the pipeline before the alias shift.
5. **Rollback:** shift the aliases back to the previous version, and restore
   the previous web assets, which are kept under their build-SHA prefix.
   Only the last 3 releases before the current one can be restored: older
   Lambda versions are deleted, and the rollback refuses such a release
   before it moves any alias. Migrations are never rolled back
   automatically.

**Deploy access (single account):**
- **OIDC provider:** the account already has the GitHub OIDC provider
  (`token.actions.githubusercontent.com`), shared with other projects and
  not managed by any stack. `DeployAccessStack` **imports** it with
  `OpenIdConnectProvider.fromOpenIdConnectProviderArn` and must never create,
  modify or delete it.
- **Deploy role:** one role, `demandpro-github-deploy`, created by
  `DeployAccessStack`. No long-lived AWS keys exist.
- The role's trust policy accepts only this repository's `main` branch and
  its `prod` GitHub Environment.
- The role can deploy only `DemandPro-*` stacks, through the CDK bootstrap
  roles.
- **Diff role:** `demandpro-github-diff`, also created by
  `DeployAccessStack`. It is read-only and trusted only for this
  repository's `pull_request` subject. It is limited to the CDK bootstrap
  lookup role and CloudFormation read actions, so pull requests can run
  `cdk diff` but can never deploy.
- Promotion to prod has no required reviewers (#90). It is gated by a
  successful dev deploy of the same artefacts, and the `prod` GitHub
  Environment accepts deployments from `main` only.
- **Configuration:** workflows read the account ID, role ARNs, region and
  hosted zone ID from GitHub repository variables. The account ID is never
  hard-coded.
- **First deploy:** `DeployAccessStack` must exist before the pipeline can
  sign in, so the repository owner deploys it once by hand with local AWS
  credentials. Every later deploy goes through the pipeline.

### 15.10 Monitoring and alarms (prod)

> **Planned change (#141, #147, #150–#153):** the Aurora ACU alarm and
> dashboard widget go. New alarms cover DynamoDB `ThrottledRequests` and
> `SystemErrors`, the stream's `IteratorAge` (projection lag), and failures of
> the garbage collector and the DR job.
> [design](storage-consistency-protocol.md) §18.4.

- **Alarms:**
  - Lambda error rate above 1% over 5 minutes.
  - API Gateway 5xx.
  - Warm p95 latency above 1 s. Resume requests are excluded using a
    metric dimension.
  - Any Lambda throttle, meaning the concurrency cap was hit.
  - Import failures.
  - Aurora at max ACU for 15 minutes.
  - Budget threshold reached.
- **Dashboard:**
  - Requests and latency.
  - Cold starts (`InitDuration`).
  - Snapshot load time.
  - Catch-up rows per request.
  - Aurora ACU utilization and pause/resume events.
  - Spread durations.
- **How metrics are emitted:** all custom metrics are written with CloudWatch
  Embedded Metric Format through the logs. That way, in-VPC Lambdas never
  need a CloudWatch API endpoint.

### 15.11 Backup and disaster recovery

> **Planned change (#151):** point-in-time recovery on the table keeps the
> 5-minute RPO; a restore goes into a new table, followed by a reference
> check. A daily, self-checking DR bundle in us-east-1 replaces the AWS Backup
> copy, with an RPO of up to 24 hours for the loss of the region.
> [design](storage-consistency-protocol.md) §7.3, §7.4; `dr-runbook.md` is
> rewritten in #151.

- **RPO:** 5 minutes, using Aurora point-in-time recovery.
- **RTO:** 2 hours. Restore the cluster to a point in time, then point
  `DataStack` at it with a context parameter.
- **Second region:** AWS Backup copies a daily prod cluster snapshot to
  `us-east-1`. This is charged for storage only and stays within the US.
  us-east-1 is already used for the CloudFront certificates, so the app
  only ever deploys to us-west-2 and us-east-1.
- Cube snapshots in S3 hold no unique data and are never backed up.

### 15.12 Local development

> **Planned change (#153):** `pnpm db:up` already starts DynamoDB Local next
> to Postgres (added with the research, #133); Postgres leaves Docker Compose
> in #153. [design](storage-consistency-protocol.md) §17.

`docker compose up` starts Postgres. `pnpm dev` runs the Fastify API as a
normal HTTP server, with snapshots on the local disk instead of S3, and Vite
proxies `/api` and `/auth` to it. `AUTH_MODE=dev` uses a fixed user. Imports
go through a local upload endpoint, which runs the same import service the
Lambda uses.

### 15.13 Google sign-in configuration

- **Google Cloud setup, once per environment:**
  1. Create an OAuth 2.0 **Web application** client.
  2. Set the authorized redirect URI to `https://<env-host>/auth/callback`.
     For example, prod uses `https://demandpro.rpillai.dev/auth/callback`.
  3. Consent screen:
     - User type **External**, with publishing status **In production**.
       "Testing" status caps the app at 100 test users and expires sessions
       after 7 days.
     - Only the non-sensitive scopes `openid email profile` are requested,
       so Google's app verification is not required.
- **Credentials:** the client ID and secret are stored in Secrets Manager
  (`demandpro/<env>/google-oauth`) and are never committed.
- **Access allowlist (decided: explicit email list).** A user gets in only
  if their email is in `allowed-emails` or `admin-emails`. Matching ignores
  case and surrounding whitespace.
  - **Storage:** two SSM Parameter Store `StringList` parameters per
    environment:
    - `/demandpro/<env>/access/allowed-emails`: planners, who can view and
      edit values.
    - `/demandpro/<env>/access/admin-emails`: admins, who can also change
      the model. Admins are implicitly allowed.
  - **Editing:** the lists are edited in the AWS console or with
    `aws ssm put-parameter`. CDK creates both parameters empty and never
    overwrites them, so manual edits survive deploys.
  - **Fail closed:**
    - If both lists are empty, or SSM cannot be read, nobody can sign in.
    - If a later refresh fails, the auth Lambda keeps the last list it read
      successfully and logs an alarmed error.
    - Anyone who signs in with Google but is not listed sees the message
      "Your account does not have access to DemandPro".
  - Every allow or deny decision is logged with the email and the result.
- **Identity:** the user's identity is their email, normalized to lowercase.
  This is what `updated_by` and the audit records store.
- **Sign-out:** signing out of DemandPro does not end the user's Google
  session.

### 15.14 Domains and DNS

The public hosted zone `rpillai.dev` already exists in Route 53, in the
same AWS account that DemandPro deploys to. All environments use it directly.
**No new hosted zones and no NS delegation are needed.**

| Environment | Hostname | Hosted zone |
|---|---|---|
| prod | `demandpro.rpillai.dev` | `rpillai.dev` (existing) |
| dev | `dev.demandpro.rpillai.dev` | `rpillai.dev` (existing) |

- **Referencing the zone:** CDK references the zone by ID through
  `HostedZone.fromHostedZoneAttributes`; the ID comes from CDK context
  `hostedZoneId`. CDK never owns or modifies the zone itself.
- **Records:** each environment's stacks create and delete only their own
  records: the alias records and the certificate's validation records. The
  zone's other records are never touched.
- **Deploy role:** limited to `route53:ChangeResourceRecordSets` on that zone
  for names under `demandpro.rpillai.dev`, using the
  `route53:ChangeResourceRecordSetsNormalizedRecordNames` condition.
- **TLS:** each environment's ACM certificate lives in us-east-1
  (`CertStack`) and is validated by DNS records in `rpillai.dev`. It renews
  automatically.
- **Records:** `A`/`AAAA` alias records from each hostname to that
  environment's CloudFront distribution.
- **Direct access:** the S3 web bucket is reachable only through CloudFront,
  using OAC. API Gateway rejects traffic that does not carry the
  origin-verify header (§15.4).

---

## 16. Delivery plan and issues

> **Planned change:** the move to S3 + DynamoDB is tracked separately in
> #140–#155, in this order: adapters and infrastructure (#140, #141), the
> model document and model changes (#142–#144), reads, cells, history and
> compaction (#145–#148), imports (#149), garbage collection and DR (#150,
> #151), then the switch (#152), the decommission (#153), support tooling
> (#154) and the spec rewrite (#155).
> [design](storage-consistency-protocol.md) §19.

Each item is a GitHub issue in `rakeshsasidharan/demand-pro`, created on
2026-11-27. **Item numbers equal GitHub issue numbers (#1–#44).** Each issue
has its own acceptance criteria and tests and is built on its own branch.
When an issue and this list disagree, the issue is authoritative.

**Phase 0 — Foundation**
1. `[FEATURE]` Monorepo scaffold: pnpm, TS strict, ESLint/Prettier, Vitest, CI, Docker Compose
2. `[FEATURE]` Generic domain types and Zod contracts (dimensions, members, cubes, measures, time, worksheets)

**Phase 1 — Core engines**
3. `[FEATURE]` Time generation: ISO and fiscal 4-4-5 family, additive horizon extension, validator
4. `[FEATURE]` Dimension and intersection indexes (leaf ranges, worksheet projection of intersections)
5. `[FEATURE]` Expansion state with path-keyed overrides and global-depth precedence
6. `[FEATURE]` Nested multi-dimension row projection with measure rows, filter, sort, search paths
7. `[FEATURE]` Time column projection with header bands and period totals
8. `[FEATURE]` Aggregator registry with homogeneity flags and property tests
9. `[FEATURE]` Configurable synthetic data generator and CSV fixtures

**Phase 2 — Grid selection**
10. `[FEATURE]` Grid library proof of concept and selection report — *needs product-owner sign-off*

**Phase 3 — Backend**
11. `[FEATURE]` Database schema and migrations for the generic model, plus example seed
12. `[FEATURE]` Model service: dimension, level, member, cube, measure, worksheet, scenario CRUD with D16 guards and model versioning
13. `[FEATURE]` Import service (members, intersections, values) with staging validation, plus CLI
14. `[FEATURE]` In-memory cube: indexes, scope resolution, fast/general aggregation paths, caches, invalidation
15. `[FEATURE]` Spread engine: proportional, fallbacks, locked leaves, rounding, validation, caps
16. `[FEATURE]` Read API: model, members, intersections, worksheets, versions, health
17. `[FEATURE]` Cell query endpoint with editability metadata
18. `[FEATURE]` Cell edit endpoint: ordered batches, dry run, conflict detection, audit, cube apply
19. `[FEATURE]` Admin authorization plugin (`admin-emails` list) on top of the identity from issue 39

**Phase 4 — Worksheet frontend**
20. `[FEATURE]` Web shell: providers, routing, API client, error boundary, loading/error states
21. `[FEATURE]` Worksheet store, persistence, and controller
22. `[FEATURE]` Cell cache: viewport batching, overlap invalidation, staleness polling
23. `[FEATURE]` Production grid adapter: virtualization, frozen nested tree column, multi-band headers
24. `[FEATURE]` Toolbar: per-dimension depths, expand/collapse all, slicers, scenario, totals toggle
25. `[FEATURE]` Search with path navigation, filters, filter banner, empty state
26. `[FEATURE]` Number formatting and null-vs-zero display
27. `[FEATURE]` Editing at any level: editor, spread confirmation, optimistic save, rollback, conflicts, lock indicators
28. `[FEATURE]` Keyboard map and accessibility labels
29. `[FEATURE]` Range selection, copy, and ordered paste batches

**Phase 5 — Model Admin frontend**
30. `[FEATURE]` Admin: dimensions, levels, and member tree editor with CSV import
31. `[FEATURE]` Admin: time configuration, calendar preview, horizon, closed-through date
32. `[FEATURE]` Admin: cubes and intersections
33. `[FEATURE]` Admin: measure definition with rule builder and format preview
34. `[FEATURE]` Admin: worksheets and scenarios

**Phase 6 — Verification**
35. `[FEATURE]` E2E acceptance suite (PS A–E on the generic model, spread, admin-to-plan flow)
36. `[FEATURE]` Performance benchmarks against the §12 budgets, report, and optimization

**Phase 7 — Hosting (AWS serverless)**
37. `[FEATURE]` CDK infrastructure in one account: environment-prefixed Cert (us-east-1), Network (no NAT), Data (Aurora Serverless v2 at 0 ACU, S3), App (Lambdas, HTTP API, CloudFront), Observability, plus a shared DeployAccess stack
38. `[FEATURE]` GitHub Actions deploy pipeline: single OIDC deploy role, esbuild bundles, migrate Lambda, alias shifting, web asset upload and invalidation, gated promotion
39. `[FEATURE]` Auth Lambda with Google sign-in: OAuth + PKCE, ID-token validation, session and refresh cookies, fail-closed email allowlist from SSM, logout, CSRF and origin-verify, dev mode
40. `[FEATURE]` S3 presigned import uploads with S3-triggered import Lambda and `import_job` status
41. `[FEATURE]` CloudWatch dashboard, alarms (EMF metrics), AWS Budgets alerts, AWS Backup cross-region copy, DR runbook
42. `[FEATURE]` DNS and TLS: records in the existing `rpillai.dev` zone, us-east-1 ACM certificates, CloudFront aliases
43. `[FEATURE]` Cube snapshots in S3 and version catch-up for consistency across Lambda instances
44. `[FEATURE]` Cold-start handling: health `resuming` state, "waking up" screen with backoff, `pg` idle release so Aurora can pause

**Phase 8 — UI foundation and overrides** (added 2026-12-12, #101)
101. `[FEATURE]` UI design spec: shadcn and tweakcn, sidebar navigation, grid candidates, override UX
102. `[FEATURE]` Tailwind v4, shadcn/ui and tweakcn theme foundation; restyle existing pages
103. `[FEATURE]` App shell with shadcn Sidebar navigation, breadcrumb and user menu
104. `[FEATURE]` Override measures: effective values, clear override, reason codes and cell history (API)
105. `[FEATURE]` Cell holds excluded from aggregate spreads (API)
106. `[FEATURE]` Worksheet override and hold UX: markers, reason popover, context menu, history sheet
107. `[FEATURE]` Public Terms of Service and Privacy Policy pages, without sign-in

**Phase 9 — UI quality** (added 2026-12-12, #115)
112. `[BUG]` Sidebar logo and account icon misaligned and clipped when the sidebar is collapsed
114. `[FEATURE]` Playwright browser tests for the app shell, themes and public pages
115. `[FEATURE]` UI spec: page layout, spacing and shadcn-only composition rules
116. `[FEATURE]` shadcn building blocks for page layout: Field, Item, Empty, dialogs, PageHeader, DataTable, RowActions
117. `[FEATURE]` Redesign dimension pages: list, levels, member tree, attributes and CSV import
118. `[FEATURE]` Redesign time, cube and general pages: worksheet list, admin overview, sign-in and error states
119. `[FEATURE]` Redesign measure, worksheet and scenario admin pages

**Priorities.** Issues carry a `priority: P0`–`priority: P3` label. The issue
routine works in priority order, then by issue number, and only on issues whose
"blocked by" links are all closed or have an open PR to stack on.

| Priority | Issues |
|---|---|
| P0 | #101, #102, #103, #115, #116 |
| P1 | #10, #23, #104, #105, #107, #112, #114, #117, #118, #119 |
| P2 | #24–#29, #33, #34, #106 |
| P3 | #35, #36, #92, #96 |

**Dependencies.** This table matches the "Depends on" section of each GitHub issue.

| Issue | Depends on | | Issue | Depends on |
|---|---|---|---|---|
| #1 | none | | #23 | #10, #22, #103 |
| #2 | #1 | | #24 | #23 |
| #3 | #2 | | #25 | #6, #23 |
| #4 | #2 | | #26 | #23 |
| #5 | #4 | | #27 | #18, #23 |
| #6 | #5 | | #28 | #23 |
| #7 | #3, #5 | | #29 | #27 |
| #8 | #2 | | #30 | #12, #20 |
| #9 | #2 | | #31 | #3, #12, #20 |
| #10 | #6, #7, #9, #102 | | #32 | #12, #13, #20 |
| #11 | #1, #2 | | #33 | #8, #12, #20, #103, #104 |
| #12 | #11 | | #34 | #12, #20, #103 |
| #13 | #9, #11 | | #35 | #24–#34, #114 |
| #14 | #4, #8, #11 | | #36 | #9, #14, #23, #43 |
| #15 | #14 | | #37 | #1 |
| #16 | #12, #14 | | #38 | #37 |
| #17 | #14, #15 | | #39 | #37, #42 |
| #18 | #15, #43 | | #40 | #13, #37 |
| #19 | #12, #39 | | #41 | #37 |
| #20 | #1, #2 | | #42 | #37 |
| #21 | #5, #6, #7, #20 | | #43 | #14, #37 |
| #22 | #17, #21 | | #44 | #16, #20 |
| #92 | #30, #102, #117 | | #96 | #33, #119 |
| #101 | none | | #104 | #18, #101 |
| #102 | #101 | | #105 | #104 |
| #103 | #102 | | #106 | #23, #27, #103, #104, #105, #116 |
| #112 | none | | #107 | #102 |
| #114 | #103, #107, #112 | | #115 | none |
| #116 | #115 | | #117 | #114, #116 |
| #118 | #114, #116 | | #119 | #114, #116 |

**Critical path:**
- **Backend:** #1 → #2 → #4 → #8 → #11 → #14 → #15 / #43 → #18 → #27
- **Frontend:** #101 → #102 → #10 (needs product-owner sign-off) → #23 (also needs #103) → #27 → #106
- **Overrides:** #101 → #104 → #105 → #106

#37 (infrastructure) can start in parallel right after #1. It must be done
before anything is deployed to prod.

---

## 17. Risks

> **Planned change (#152):** the Aurora risks below (resume wait, connections
> that stop it pausing, writer failure) end with the switch. The new design's
> failure modes and how each is handled are in
> [design](storage-consistency-protocol.md) §8.

| Risk | Mitigation |
|---|---|
| A large aggregate spread (for example "All" × Year) touches millions of cells | Size cap, a dry-run count in the confirmation popover, and set-based `COPY` + `UPDATE` |
| Users find proportional spread surprising on sparse or zero data | Explicit fallbacks (D1a), a confirmation that shows the leaf count, and an `edit_operation` audit |
| Model changes invalidate live data | D16 guards, additive time regeneration, and a full cube rebuild on `model_version` |
| Mixed-rule aggregation is slow | Fast path for uniform rules, caching of the general path, benchmark gate |
| Nested row projection is slow with large intersection sets | Intersections restricted per terminal node, memoization, incremental-splice fallback |
| No grid handles multi-band headers or a nested tree well | Bands and tree are computed outside the grid, with a fallback custom header strip |
| Canvas grid accessibility | Scored in the proof of concept, with RevoGrid as the alternate |
| About 15–25 s wait for the first request after idle (Aurora resume) | "Waking up" screen with automatic retry. The auto-pause delay can be raised (for example to 1 h during business hours), trading a little cost for fewer waits. |
| Warm Lambdas hold DB connections and stop Aurora from pausing, so costs rise | `pg` idle timeout of 30 s, plus an alarm on Aurora hours far above active usage |
| Cube catch-up is slow after a burst of edits on another instance | Catch-up is indexed by `version`. A marker past 100k changed cells triggers a fresh snapshot. |
| Cube outgrows Lambda memory (3,008 MB account limit, #84) | About 5–6 times headroom over the scale target. Next step: ask AWS Support to raise the limit to 10,240 MB, about 20 times headroom. Beyond that, move the cube to a container service, accepting that it bills while idle. |
| Aurora writer instance failure | Aurora replaces the instance within minutes. Storage is replicated across 3 AZs, so no data is lost. |
| Runaway traffic drives up the bill | Reserved concurrency, API Gateway throttling, Budgets alerts, and WAF available behind a flag |
| One account for all environments: a dev mistake could reach prod | Environment-scoped IAM on resource ARNs, `demandpro-<env>-` prefixes, no shared data resources, prod termination and deletion protection, and prod deploys only from `main` after the same build passed dev (§15.8, §15.9). Splitting into separate accounts later is possible, because stacks are already parameterized by environment. |
| CDK changes break other records in the shared `rpillai.dev` zone | The zone is referenced, never owned. The deploy role can only change records under `demandpro.rpillai.dev`. |
| Import Lambda hits its 15-minute limit | The importer checks file size up front and asks for the file to be split |
