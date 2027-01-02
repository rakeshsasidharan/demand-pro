# Demand Planning Worksheet — Technical Specification

**Document type:** Technical design / implementation specification
**Status:** v3, approved for issue breakdown. Generalized model, serverless AWS hosting. All §3 decisions confirmed by the product owner on 2026-11-27.
**Source:** [demand-planning-worksheet-spec.md](demand-planning-worksheet-spec.md), referred to here as *the product spec*. "PS §x" points to its sections.
**Date:** 2026-11-26 (storage and hosting sections revised 2026-12, #155; later releases designed in §18, #217)

> **History.** The first version of this spec stored everything in Aurora
> Serverless v2 (PostgreSQL) behind a VPC. Issues #140–#155 replaced that
> backend with a DynamoDB log table plus immutable S3 blobs, and every Lambda
> now runs outside any VPC. This document describes the system as it runs now.
> The design, its measurements and the accepted decisions are in
> [storage-consistency-protocol.md](storage-consistency-protocol.md), referred
> to here as *the storage protocol*. "SP §x" points to its sections.
>
> **Attribute dimensions (2026-12-30, #225).** Dimensions are no longer trees.
> Each standard dimension has one **main item** and a set of **attributes**,
> and a worksheet groups its rows by any attributes in any order (D27–D31).
> The sections on the model, import, aggregation, spreading, the API,
> projection and the web app describe that design. It is built by the Phase 11
> issues (§16). The web app has no tree pages any more (#260): a tree model
> that is not converted yet shows a "cannot open yet" notice until an
> administrator converts it (§4.6).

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
| S1 | Product, Category, Family, Type and Product Name read as the model. PS §3 lists "arbitrary user-defined cube modeling" as a non-goal. | Those names are **examples only**. Administrators **define dimensions** (any number, each with a main item and its attributes, D27), their main items, and **measures**. Each measure is defined over a chosen set of dimensions. The system generates and manages the **time dimension** from configuration. |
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
| Storage | **DynamoDB** (one on-demand table per environment: scenario logs, model head, audit trail, import jobs) and **S3** (immutable blobs: model documents, bases, large deltas). Locally, in-memory stores and a local-disk blob store. | A conditional write is the lock, there is no schema to host, and nothing bills while idle (§4.3, §6.4) |
| Storage access | `@aws-sdk/client-dynamodb` and `@aws-sdk/client-s3` behind a small `LogStore` / `BlobStore` interface (`apps/api/src/event_log`) | Store-agnostic protocol; the same code runs on the memory stores in tests |
| Format changes | A `format` number on every stored object, and two-step releases (§15.2). There are no migrations. | No shared schema to change before the aliases move |
| Tests | Vitest 5 (projects), React Testing Library 16, jsdom 29, fast-check, Testcontainers (DynamoDB Local, store adapter tests only), Playwright | Unit, component, property, integration, and end-to-end tests |
| Lint / format | ESLint 10 (flat config) with typescript-eslint, react-hooks and check-file (snake_case names), plus Prettier 3 | Zero warnings, enforced in CI |
| Logging | pino | Structured logs |
| Packaging | Lambda bundles built with esbuild (ARM64); static web assets. Docker Compose runs DynamoDB Local, needed only by the store adapter tests. | No containers to run or pay for |
| Hosting | **AWS serverless:** CloudFront + S3, API Gateway HTTP API, Lambda, DynamoDB on demand (§15) | No compute charges while idle |
| Lambda adapter | `@fastify/aws-lambda` | The same Fastify app runs locally as an HTTP server and in Lambda |
| Infrastructure as code | AWS CDK v2 (TypeScript) in `infra/` | Same language as the app; reviewable in PRs |
| CI/CD | GitHub Actions, using OIDC to assume an AWS deploy role | No long-lived AWS keys |

### 2.1 Repository layout

```
demandpro/
├── apps/
│   ├── web/          React app: worksheet, grid adapter, model admin;
│   │                 e2e/ holds its Playwright browser tests and, in
│   │                 e2e/acceptance/, the end-to-end acceptance suite (§13)
│   ├── api/          Fastify: routes, cube, spread, event log, model document,
│   │                 import services, plus Lambda handlers (api, import,
│   │                 snapshot, compaction, projection, gc, dr-bundle)
│   └── auth/         auth Lambda: Google OAuth + PKCE, session/refresh cookies, allowlist
├── packages/
│   ├── domain/       types + zod contracts (shared)
│   ├── hierarchy/    pure projection + expansion state (shared)
│   ├── aggregation/  aggregator registry (server)
│   └── calendar/     time generation + validation
├── tools/            datagen, importer CLI, bench
├── infra/            AWS CDK app (§15)
├── design/           specs and reports
└── docker-compose.yml  DynamoDB Local (store adapter tests, E2E acceptance suite)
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

D32–D44 (added by #217) are **Proposed**: the design of a release 2 or 3
feature, with business rules that still await the product owner's answers in
product spec §15 (items 11–37). A proposed decision is not built until its
questions are answered; then its status becomes Decided.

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
| D4 | Global-depth precedence | **Decided** (rows revised 2026-12-30, #225) | Changing the global depth of an axis clears that axis's local overrides. Rows have **one** depth over the worksheet's row attributes (D28); time has its own. Expand all and Collapse all are global-depth changes. |
| D5 | Measure-group collapse | **Decided** | Measures are always visible. Collapsing them was considered for release 2 and withdrawn by the product owner (D35). |
| D6 | Filter semantics | **Decided** | Aggregates always reflect all descendants. A banner reads "Filtered view — totals include all members". |
| D7 | Scenarios | **Decided** | Every value is scoped by scenario. Seed data has a single `baseline` scenario. The selector shows when there is more than one scenario. |
| D8 | View-state persistence | **Decided** | View state is saved per worksheet in browser `localStorage`. |
| D9 | Save workflow | **Decided** | Each edit or paste batch saves immediately. The UI shows the new value optimistically and rolls it back on error. **Last write wins** (decided 2027-01-01): an edit applies in the order the server receives it, even when the author's screen was out of date, and history shows every edit with each cell's previous value. The expected-value check (§8.4) is removed by #300; until that ships, the code still refuses a stale edit with `conflict`. |
| D10 | Worksheet axes | **Replaced by D28** (2026-12-30, #225) | Was: rows nest whole dimensions in a configured order, and dimensions on neither axis become slicers. Columns are still always time. |
| D11 | Time total columns | **Decided** | An expanded period shows as a group header. A "Show period totals" toggle (default off) adds a total column for each expanded period. |
| D12 | Authentication and roles | **Decided:** Google sign-in | An auth Lambda signs users in with **Google** (OAuth code flow with PKCE, §15.4). It issues a short-lived ES256 session JWT, which the API verifies with the public key. Locally, a dev-only identity stub is enabled by `AUTH_MODE=dev`. **Access is an explicit email allowlist** (decided). Planners on `allowed-emails` can view and edit values. Admins on `admin-emails` can also change the model. Anyone not listed is denied. |
| D13 | Period status | **Decided** | Periods are `open` or `closed`. Admins set a "closed through" date. Leaves in closed weeks are locked against **worksheet edits** for every measure. **Admin imports may write to closed weeks**, so late-arriving actuals can still be loaded. Each such import is recorded in the scenario's log as a `base` entry with the importing user and the commit id `import:<jobId>:<scenario>`. |
| D14 | Time on measures | **Decided** | Every measure includes time, because worksheet columns are time. Measures with no time dimension are deferred to a later release, as one case of general measure domains (D37). |
| D15 | Measure not defined over a row dimension | **Decided** (reworded 2026-12-30, #225) | Example: Price is defined over Product × Time, and the worksheet rows group by Family › Region (Region is an attribute of Location). Price is shown under each Region row with its **value for the Product attributes on the row's path**, a "not by Location" indicator, and muted styling. Editing it edits that value. A worksheet option can hide such rows instead. |
| D16 | Model changes once data exists | **Decided** (revised 2026-12-30, #225) | Allowed: renaming a dimension, attribute or main item, editing an attribute value's description, adding main items, attributes and attribute values, changing a main item's attribute value (D29), adding measures. **Blocked while values exist:** removing a dimension from a measure or cube, deleting a main item that has values, and changing the time configuration type. **Always blocked:** changing a code (dimension, attribute, attribute value, main item), deleting an attribute a worksheet uses, and deleting an attribute value a main item uses. Extending the time horizon is always allowed. |
| D17 | Valid combinations | **Decided** (reworded 2026-12-30, #225) | Each cube stores an explicit **intersection set**: the valid main-item combinations, such as a product-location assortment. Only valid intersections hold values, appear in rows, and receive spread values. |
| D18 | Hosting | **Decided** | **AWS serverless, `us-west-2` (Oregon), single region.** Nothing bills compute while idle. The region is a CDK context parameter (`region`), so no code depends on it. Two environments, `dev` and `prod`, both in **one AWS account** (decided 2026-11-29, to get CI/CD running sooner; staging dropped 2026-12-09, #83). They are separated by environment-prefixed stack and resource names and by environment-scoped IAM. Prod deploys automatically once dev succeeds; the `prod` GitHub Environment only restricts deploys to `main` (#90). Full design in §15. |
| D19 | Frontend stack | **Decided** (2026-12-12, #101) | Tailwind CSS v4 and **shadcn/ui** (Radix), themed by a **tweakcn** export of CSS variables. One token set styles the components, the worksheet grid and charts, in light and dark mode. Details in `design/ui-design-spec.md` §2. |
| D20 | Navigation | **Decided** (2026-12-12, #101; order changed 2026-12-30, #214) | An app shell built on the shadcn **Sidebar**: an Admin group shown to admins only (the model pages), then a Planning group (Worksheets with recent worksheets, all worksheets and, for admins, manage worksheets; then Scenarios for admins, with no sublinks), and a user menu with role, theme and sign-out. It collapses to icons (Ctrl/Cmd+B) and is off-canvas on small screens. UI spec §3. |
| D21 | Overrides | **Decided** (2026-12-12, #101) | A measure can be the **override** of a read-only **baseline** measure in the same cube (for example Consensus Forecast over Statistical Forecast). Override values are stored sparsely at the leaves. A leaf's **effective** value is its override if present, otherwise the baseline. The override measure displays and aggregates effective values, spreads use effective values as their basis, and **clearing** an override restores the baseline. Every cell reports whether it is overridden (all, some or no leaves). §4.2, §7.1, §8.3–8.5. |
| D22 | Override reasons | **Decided** (2026-12-12, #101) | Admins maintain a list of reason codes. An override measure can require a reason when the relative change of an edit reaches a threshold (`reasonRequiredAbovePct`; always required when the old value is null or 0). The reason code and an optional note (≤ 500 characters) are stored on the audit row of the edit (§4.3). |
| D23 | Holds | **Decided** (2026-12-12, #101) | Planners can **hold** leaf cells of an editable measure in a scenario, or every open leaf under an aggregate. Spreads treat held leaves like closed leaves (D1b: they keep their values, sum measures only, otherwise `held_in_scope`). A held leaf can still be edited directly. Holds are shared by everyone working on the scenario and are audited. |
| D24 | Storage backend | **Decided** (2026-12-19, #133) | The source of truth is a **DynamoDB log** (one on-demand table per environment) plus **immutable S3 blobs** (model documents, bases, large deltas). The newest log entry is a scenario's version, and a conditional put on the next version is the lock. The relational database, the VPC, the migration step and AWS Backup are gone, and every Lambda runs outside any VPC (accepted 2026-12-20). §4.3, §6.4, §15. |
| D25 | Edits during a model change | **Decided** (2026-12-19) | A model change **freezes** every scenario for its whole duration: freeze, prepare, switch (§4.5). Edits wait up to 5 s and then get a retryable `409 model_changing`. The freeze lease is 30 s. |
| D26 | Accepted behaviour changes | **Decided** (2026-12-19 and 2026-12-20) | (1) An import into several scenarios is **atomic per scenario**, and resumable (§5). (2) History lags a commit by about a second (§8.5). (3) A **cleared cell no longer blocks** deleting a measure or member, because the guards count non-null cells. (4) **Edit history no longer blocks** deleting a measure. (5) `PATCH /cells` and `POST /holds` accept client idempotency keys (§6.4); the HTTP layer does not read them yet. |
| D27 | Attribute dimensions | **Decided** (2026-12-30, #225) | A standard dimension is **not a tree**. It has one **main item** list, its primary key (for example Server Type), and any number of **attributes** of the main item (for example Family, Vendor, CPU). Every main item has **exactly one value** per attribute, so "Altos Computing" is one Vendor value shared by every server type it supplies. A value is never blank: a blank is stored and shown as the value `-`. Each attribute is **its own list of values**, each with a **code** that never changes and an editable **description**. Every attribute behaves the same way, including today's free-form member attributes. A dimension has **no attribute order**. Attribute values have no attributes of their own (no snowflake); the document format leaves room for them. If a main item can have several values of something, that thing is a dimension of its own in the cube. **Time keeps its fixed tree**, Year → Quarter → Month → Week (D3). §4.1, §4.2. |
| D28 | Worksheet rows by attributes | **Decided** (2026-12-30, #225; replaces D10) | **Rows** are an ordered list of **1 to 10 row attributes**, each an attribute or the main item of one of the worksheet cubes' dimensions, in any order, with no rule inside a dimension. One **All** row sits at the top, and each row attribute is its own nested level below it. Rows cover only the values that occur in the cubes' **intersections** (D17). Measures sit under the deepest visible row: a collapsed row shows its measures, aggregated, directly under it. A dimension with no row attribute is **aggregated over all of it**; there are no slicers. **Columns** are always time. One row depth replaces the per-dimension depths (D4). Any row aggregates over every main item that matches the values on its path, so skipping an attribute never changes a total. An editable measure is editable at **every** grouping: the "editable levels" setting is gone, and an edit spreads by D1. §9.3. |
| D29 | Changing a main item's attribute value; import | **Decided** (2026-12-30, #225) | An admin can change a main item's value for an attribute, picking from that attribute's list. The change applies to **every week at once**: the item's values move to the new group, and history on grouped rows uses today's values (D30). Dated changes with a changeover date are **Reattribution**, a later feature (PS §17.2, added by #216). Main items and attribute values are imported in **one file per dimension** (§5); a value code must already be in the attribute's list: the main items file adds no values, and an unknown code is rejected with its row, column and code (#264). Values come from the attribute's value page or its own value file, one per attribute (#226, §5), so those are loaded first. |
| D30 | History on grouped rows | **Decided** (2026-12-30, #225) | A row's history lists every edit that changed any cell in its scope, on whatever grouping it was made. Each entry shows **the whole edit** (the row it was made on, old → new, who, when, reason) and **this row's share**: the change to this row for a `sum` measure ("+40 to this row"), otherwise the number of this row's cells it changed. Shares come from a change summary the audit projection keeps per edit (§8.5). Holds and reason codes work as before. |
| D31 | Conversion of tree models | **Decided** (2026-12-30, #225) | Existing models are converted once (§4.6). Leaf members become main items with the same ids, so values, holds and intersections stay as they are. Each level above the leaves becomes an attribute. Members of one level with the same name merge into **one value**, whose code is made from the name (upper case, every run of characters other than A–Z and 0–9 becomes `-`, no leading or trailing `-`, for example `ALTOS-COMPUTING`) and whose description is the name. Worksheets get their row dimensions' levels in today's order. |
| D32 | Live editing | **Proposed** (release 2, #217) | Push, not polling: an **API Gateway WebSocket API** behind CloudFront (`/ws`) with a session-JWT authorizer that reads the session cookie the browser sends on connect (CloudFront forwards it; no token goes in the URL). Connections are items in the log table (`CONN#<scenario>`, ttl 2 h). A `fanout` Lambda on the table's stream posts `{ scenario, version, epoch, scopes }` to the scenario's connections; it carries no values. The client invalidates by the overlap test (§6.3) and refetches. **Polling stays** as the fallback and reconciliation (60 s and on focus). Presence is worksheet-level and held on the connection items. Conflicts stay expected-value conflicts (D9). Nothing bills while nobody is connected. §18.2. |
| D33 | Imports page | **Proposed** (release 2, #217) | `/admin/imports` over the existing import API, plus one new read: `GET /admin/imports`, served from an immutable `JOBINDEX` item written with each job (no scan, no index). The page polls a running job. No new import type. Admins can cancel a job (the import is stopped and what it landed is undone, except cells edited since) and re-run a failed one (#299). The page shows a job's first 200 issues, and the full list is a CSV file stored with the job. Jobs are kept for ever. §18.3. |
| D34 | Idempotency keys | **Proposed** (release 2, #217; completes D26 (5)) | `Idempotency-Key` and `If-Scenario-Version` are read by `PATCH /cells` and `POST /holds`. The commit id is `idem:<hash(user, key)>`. A retry looks for that commit id in the entries after the client's version (bounded at 1,000 entries) and replays the **reply stored in the delta**. A different body under the same key is `422`. Readers ship first (#285), writers one release later (#298). §18.4. |
| D35 | Collapsible measure rows | **Withdrawn** (2027-01-01, product owner) | Not wanted. D5 stands: measure rows stay visible. The number is kept so references stay valid. |
| D36 | Conditional formatting | **Proposed**, moved to **release 3** after formulas (2027-01-01: a rule is a formula that switches a style on or off, each rule has a level (leaf, totals or both), styles are a fixed named set; **more specification is required**) | Earlier proposal: up to 5 rules per measure in the model document (`formatRules`): constant comparisons with a style from a fixed semantic set, first match wins, evaluated on the client on the displayed value. No effect on values or the log. §18.6. |
| D37 | Measures without time | **Proposed**, moved to a **later release**; **more specification is required** (2027-01-01: a measure is defined over any combination of attributes and aggregates over the others by a rule the user sets; time is one case) | Earlier narrow proposal: a measure may omit time. It has one value per intersection, stored as a flat column (snapshot format bump, `week = null` in deltas). It is shown in every period cell, muted, like D15, and never aggregated or spread over time. §18.7. |
| D38 | Charts | **Proposed** (release 2, #217) | A client-only panel over the cell cache and `cells/query`: line or column, at most 8 series × 106 points, line and column only, two y-axes for two units (three or more are refused), only the most detailed selected time level is plotted, shadcn Chart lazy-loaded, styled by the theme's chart tokens (D19). No saved charts in release 2: saving and sharing per worksheet move to a later release (more specification required). §18.8. |
| D39 | Formulas | **Proposed** (release 3, #217) | **Calculated measures**, not cell formulas. An expression (arithmetic, a fixed function list, measure references) in the measure definition, parsed to a validated AST (no `eval`). Read-only. Each calculated measure declares `leaf` (evaluate per leaf cell, then aggregate with its rule) or `aggregate` (evaluate on aggregated inputs). Evaluated in the cube at query time: no stored values, no log effect. §18.9. |
| D40 | Statistical forecasting | **Proposed** (release 3, #217) | A `forecast` job, run like an import (`JOB#<id>`, own Lambda, per scenario, resumable) that writes a read-only baseline measure as one `base` entry per scenario. Methods are a registry (`packages/forecast`). Only open future weeks; overrides and holds are untouched (D21, D23). §18.10. |
| D41 | Drag-and-drop pivot | **Proposed** (release 3, #217; revisits D10 and D28) | A per-view layout (D8): reorder, add and remove row attributes (1 to 10) and pick a **slicer** value, with a keyboard alternative. Columns stay time. Scopes are already sets of attribute steps (§6.3), so the server needs no change for rows; slicers add fixed steps. §18.11. |
| D42 | Split-week allocation | **Proposed** (release 3, #217; revisits D3) | A time-configuration policy `weekToMonth`: `whole` (today) or `days`. Weeks stay the leaves. A week gets day fractions for its months, and roll-ups use weighted week ranges. No effect on stored values. §18.12. |
| D43 | Separate AWS accounts | **Proposed** (release 3, #217; revisits D18) | The current account stays prod; a new dev account is added under one AWS Organization. Stacks are already parameterised by environment, so the change is pipeline, bootstrap, IAM and DNS delegation. No data moves. §18.13. |
| D44 | Reattribution | **Proposed** (release 3, #217; extends D29) | A main item's attribute value becomes a **timeline** of `(fromWeek, valueId)` in the model document. Stored values do not move: only which group a leaf cell counts in, by week. Recording one is a model change. §18.14. |

---

## 4. Planning model

### 4.1 Concepts

| Concept | Definition |
|---|---|
| **Dimension** | A configured classification, for example "Product" or "Location" (D27). A standard dimension has one **main item** list and a set of **attributes**. It has no levels, no parents and no root member. |
| **Main item** | One entry of a dimension's primary key, for example one server type: code, name, sort order, and exactly one value per attribute. Main items are unique in the dimension and are the base grain. |
| **Attribute** | A property of the main item, for example Family or Vendor: code, name, and its own **value list**. |
| **Attribute value** | One entry of an attribute's list: code (never changes), description (editable), sort order. Every list has the value `-`, which stands for blank. |
| **Row attribute** | An attribute, or the main item itself, chosen as one level of a worksheet's rows (D28). |
| **Time dimension** | A system dimension generated from the time configuration (D3). It keeps its fixed tree (Year → Quarter → Month → Week) and is read-only to users, apart from horizon and period status. |
| **Cube** | A **dimensionality**: an ordered set of non-time dimensions plus time, and an intersection set (D17). Measures belong to exactly one cube. |
| **Intersection** | One valid combination of main items, with one main item from each of the cube's non-time dimensions. |
| **Measure** | A named value series on a cube. It has aggregation rules, editability, spread fallback, validation and format. |
| **Base cell** | intersection × week × measure × scenario. This is the only level where values are stored. |
| **Scenario** | A version of all base values, for example Baseline or Working Forecast. |
| **Worksheet** | A saved view definition: row attributes in nesting order, measures to show, time horizon, and default depths. |

Example configuration, used as fixtures only:

```
Dimensions:  Product   main item Product;  attributes Category, Family, Type, Brand
             Location  main item Site;     attributes Region, Country
             Customer  main item Account;  attributes Segment
Cube "Demand":  Product × Location × Time   → Unconstrained, P50, Consensus, Actual Orders
Cube "Pricing": Product × Time              → Avg Selling Price
Worksheet "Demand review": rows = Family › Region › Product, measures = all 5
                           (Customer is not on rows, so every row totals all customers)
```

### 4.2 Domain types (`packages/domain`)

```ts
interface Dimension {
  id: string;
  code: string;                 // never changes (D16)
  name: string;
  kind: 'standard' | 'time';
  mainItem: {                   // standard only (D27)
    attributeId: string;        // names the main item in row paths and row attributes
    name: string;               // e.g. "Server Type"
  };
  attributes: Attribute[];      // standard only; ≤ 50; no order (D27)
}

interface Attribute {
  id: string;                   // unique across the model
  dimensionId: string;
  code: string;                 // never changes
  name: string;
}

interface AttributeValue {
  id: string;
  attributeId: string;
  code: string;                 // never changes; '-' is the blank value every list has
  description: string;          // editable; '-' for the blank value
  sortOrder: number;
  // Reserved: attributes of a value (snowflake, D27) would go here.
}

interface MainItem {
  id: string;
  dimensionId: string;
  code: string;                 // never changes
  name: string;
  sortOrder: number;
  values: Record<string /*attributeId*/, string /*valueId*/>;   // exactly one per attribute
}

interface TimeMember {          // the time dimension keeps its tree (D3)
  id: string;
  code: string;
  name: string;
  parentId?: string;            // undefined for years
  level: 'year' | 'quarter' | 'month' | 'week';
  sortOrder: number;
  startDate: string;
  endDate: string;
  status: 'open' | 'closed';
}

// One step of a row's path: an attribute (or a dimension's main item, by its
// mainItem.attributeId) and one of its values (a main item id for the main item).
interface PathStep { attributeId: string; valueId: string }
type RowPath = PathStep[];      // [] is the All row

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
  editable: boolean;                           // at every grouping (D28); no level restriction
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
  rows: { dimensionId: string; attributeId: string }[];   // 1–10, nesting order (D28);
                                      // attributeId may be the dimension's mainItem.attributeId
  measureIds: string[];               // may span cubes
  horizon: { startPeriodId: string; endPeriodId: string };
  defaultView: { rowDepth: number; timeDepth: number };   // rowDepth 0…rows.length
  hideNonDimensionedMeasures: boolean; // D15
}
```

Rules the validators enforce (§4.3):

- Every main item has exactly one value for every attribute of its dimension,
  and that value is in the attribute's list. A new attribute starts with `-`
  for every main item.
- Codes are unique within their list: dimension codes in the model, attribute
  codes in the dimension (and different from the main item's code `@main`),
  value codes in the attribute, main item codes in the dimension.
- A worksheet's row attributes are distinct, belong to dimensions of at least
  one of the worksheet's cubes, and at least one cube has every row dimension.

### 4.3 Storage model

Nothing is stored in a relational database. State lives in one DynamoDB
table per environment (`demandpro-<env>-log`, on demand) and in immutable S3
objects in the environment's data bucket (`demandpro-<env>-data-<account>`).
The write protocol is in §6.4, and the full layout is in SP §2.

**The model document.** The model of §4.2 (time configuration, dimensions with
their attributes, value lists and main items, cubes with their intersections,
measures, worksheets and scenarios) is one gzip-compressed JSON document per
model version. It is written once under a fresh key (`models/<writeId>.json.gz`),
never changed, and named by the item `MODEL/HEAD`.

- **Contents:**
  - `format`, `modelVersion` and `nextId`, the counter that allocates ids;
  - the time configuration;
  - each standard dimension with its main item name and attribute id, its
    attributes, and per attribute its value list as columns (ids, codes,
    descriptions, sort orders);
  - each standard dimension's main items as columns: ids, codes, names, sort
    orders, and one **value-index column per attribute** (the position of the
    item's value in that attribute's list, an `Int32Array` in base64);
  - the time dimension with its members as columns (ids, codes, names, parent
    ids, levels, sort orders, start and end dates, status);
  - each cube with its dimension ids and its intersections as one
    main-item-id column per dimension;
  - measures, worksheets, and scenarios (code, name, default flag, status);
  - `legacyScopes`, written by the conversion (§4.6): each former non-leaf
    member id with the path it became, so audit rows written before the
    conversion still resolve.
- **Not in it:** override reasons (they change without freezing edits), import
  jobs, and the values, holds and audit trail.
- **Derived structures are not stored.** Main-item positions, the value
  postings of §6.3 and the compact API payloads (§8.2) are computed when an
  instance loads the
  document, and cached per model version. Ids are kept exactly, so audit rows
  and bases written earlier still resolve.
- **Size and load time** (SP §13.1, measured on Node 22; Lambda's ARM cores
  are 2–3 times slower):

  | Model | Members | Intersections | gzip | Load |
  |---|---|---|---|---|
  | Scale target: 5,000 products × 10 locations | 5,410 | 50k | 68 KB (340 KB with varied names) | ≈ 5 ms |
  | Memory ceiling: 30,000 × 10 | 30,410 | 300k | 354 KB (2 MB with varied names) | ≈ 27 ms |
  | 50,000 products × 1 location, varied names | 50,401 | 50k | 3.3 MB | ≈ 40 ms |

  These were measured on the tree format. The attribute format replaces the
  parent and level columns with one value-index column per attribute (4 bytes
  per main item each, before compression), so 50k main items with 10
  attributes add about 2 MB raw, much less compressed. The model-document
  issue of Phase 11 measures it again.

  An S3 `GET` returned its first byte in about 25 ms. One document is enough:
  split it into content-addressed parts only if a model ever passes about
  16 MB compressed.

**DynamoDB items** (no secondary index: every access is a key lookup or a
query on one partition):

| Item | `pk` / `sk` | Contents |
|---|---|---|
| Log entry | `SCN#<scenario>` / `V#<version, 12 digits>` | `kind` (`genesis`, `delta`, `base`, `freeze`, `thaw`), `epoch` (the model version it was computed against), `commitId`, `payload` (≤ 64 KiB) or `blobKey`, `freezeUntil`, audit rows, `at`, `user`, `ttl` |
| Base pointer | `SCN#<scenario>` / `BASE` | `version`, `epoch`, `blobKey` of the latest base |
| Model head | `MODEL` / `HEAD` | `version`, the model document's key, and the change that produced it (`user`, `entity`, `entityId`, `action`, `summary`) |
| Model change log | `MODELLOG` / `<version>` | One row per model change, projected from the head by the stream consumer |
| Audit | `AUDIT#<scenario>#<measure>` / `<at>#<version>#<n>` | One row per user edit, clear or hold change, projected from the log entries by the stream consumer |
| Override reasons | `CONFIG` / `REASONS` | `reasons` (id, code, name, active, sortOrder), `nextId`, `rev` |
| Import job | `JOB#<id>` / `JOB` | `type`, `s3Key`, `params`, `status`, `leaseUntil`, per-scenario progress, `report` (≤ 200 issues), `createdBy`, timestamps |

**S3 objects** (never overwritten: every write uses `If-None-Match: *` and a
fresh `writeId`):

| Key | Contents |
|---|---|
| `models/<writeId>.json.gz` | The model document of one model version |
| `bases/<scenario>/<epoch>-<version>-<writeId>.bin` | The whole scenario state at one version: a manifest plus the per-cube snapshot format (§15.2), with holds and the value-count section |
| `deltas/<scenario>/<version>-<writeId>.bin` | Payload of a delta over 64 KiB (large spreads, pastes) |
| `audit-changes/<scenario>/<version>-<n>.bin` | The change summary of one audit row over 64 KiB (D30, §8.5). Written by the projection consumer; kept as long as the audit trail, so `gc` never deletes it |

**What a scenario stores.**

- **Values** are kept at the base grain only. Aggregates are never persisted.
  A cleared cell is stored as a null value, not as a missing one, so that
  instances catching up from the log see the clear.
- **Holds** (D23) are part of the scenario state, in the same bases and
  deltas as the values. Only leaves of editable measures can be held, never in
  closed weeks. A scenario copy takes its source's holds. A change that
  removes a row, week or measure removes its holds with it.
- **The scenario version** is the version of the newest log entry. There is no
  separate counter and no lock item.
- **The audit trail** is the log itself. A delta carries one audit row per
  user edit, however many leaves it touches: `scope` (the row path, D28, and
  the period), `method` (`set`, `proportional`, `equal`, `clear`, `hold`,
  `release`), `oldAggregate`, `newAggregate`, `factor`, `leafCount`,
  `heldCount`, `source` (`ui`, `paste`, `import`), `reasonCode` (D22),
  `note` (≤ 500 characters), `user` and `at`. A delta also carries each
  changed cell's previous value, so the projection consumer can build each
  row's **change summary** (D30): the changed cells as main-item id tuples and
  week ids with their old and new values. The consumer copies the audit rows
  into `AUDIT#` items, with the summary inline when it is at most 64 KiB and
  otherwise under `audit-changes/`. They serve the history endpoint (§8.5).
- **Override reasons** (D22) are one `CONFIG/REASONS` item. Inactive codes stay
  valid on old audit rows. Codes are unique, which is checked in code under a
  condition on `rev`.
- **Ids** are counters: `nextId` in the model document for model entities and
  scenarios, and `CONFIG/REASONS.nextId` for reasons. Import job ids are UUIDs.

**Integrity rules.** There are no foreign keys, unique constraints or triggers.
Every rule runs in the `prepare` step of a model change (§4.5) as one of three
checks, all in `apps/api/src/model_document` (SP §14):

1. `validateDocument(next)`: shapes, uniqueness (codes, names, one
   intersection per main-item tuple), references, exactly one time dimension
   with a valid tree, at most 50 attributes per dimension, one value per
   attribute for every main item (§4.2), a `-` value in every list, and the
   worksheet row rules of §4.2.
2. `validateTransition(current, next)`: rules that compare model N with N+1,
   for example that the horizon only grows, that a main item, attribute or
   value never changes dimension or attribute, that **no code changes**, that
   an attribute a worksheet uses is not deleted, and that a value a main item
   uses is not deleted (D16).
3. The **D16 value guards**, which need to know whether values exist. They read
   a **value-count index** that the log keeps: each base records the non-null
   count per measure and intersection, and each delta records its effect on
   them. The counts at a frozen version are the base's counts plus the effects
   of the entries after it, so no cube is loaded. Only the four guarded
   changes read it (measure delete or move, cube dimension change, calendar
   structure change, main item delete). A base recounts from the
   values when it is written, never from effects, so a wrong effect cannot
   outlive the next compaction.

The validators return the errors the API always returned: `422 model_invalid`
with the issue path, `409 duplicate` naming the field, and `409
model_constraint` with the `blocking` list.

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

Admins (D12) manage the model in a **Model Admin** area:

| Area | Capabilities |
|---|---|
| Dimensions | Create (code, name, main item name) or rename. Add, rename and delete attributes (D16). |
| Members | A table of main items, one column per attribute: add, rename, delete (D16), and change an attribute value by picking it from that attribute's list (D29). CSV import of main items with their values (§5). |
| Attribute values | View and edit each attribute's list (#226): add a value (code, description), edit its description, delete it when no main item uses it (D16), see how many main items use each value, export the list and import a value file per attribute (§5). Codes never change, and the blank value `-` is fixed. |
| Time | Edit the time configuration, extend the horizon, set the closed-through date |
| Cubes | Create with a dimension set. Manage intersections by CSV import or by generating all combinations of selected main items. |
| Measures | Create or edit the definition (§4.2), with live validation of the rules |
| Worksheets | Choose the row attributes and their order, measures, horizon, and default depths |
| Scenarios | Create, copy from another scenario, archive, delete (not the default, not the baseline; #223) |

Every model change runs in three steps (SP §5.3, §13.4):

1. **Freeze.** The change appends a `freeze` entry to every scenario's log with
   the same conditional put that edits use. Edits that arrive meanwhile wait
   (up to `freezeWaitMs`, 5 s) and then fail with `409 model_changing`, which
   is retryable. The freeze carries a 30 s lease, so an admin Lambda that
   crashes cannot block edits for ever. Clocks decide only when an abandoned
   freeze stops blocking writers, never what is safe.
2. **Prepare.** On the frozen states, which cannot move, the service reads
   model document N, applies the change in memory, validates it (§4.3: the
   integrity rules, and the D16 guards against the value-count index) and
   writes document N+1 under a fresh key. `prepare` must stay short:
   it validates and writes blobs only. A scenario copy writes its base blob
   here, so it needs no bulk insert.
3. **Switch.** One `TransactWriteItems` moves `MODEL/HEAD` from N to N+1 (with
   the change's `user`, `entity`, `action` and `summary`), puts a `thaw`
   in every scenario and a `genesis` for every new scenario. It is all or
   nothing. If a freeze expired and a writer already thawed a scenario, the
   whole switch fails. A cancelled or failed change thaws every scenario under
   N, and an unknown outcome is settled by reading one thaw slot.

Consequences:

- Edits are held for the whole change, not only its commit: about 0.2–0.3 s
  for a typical admin change (SP §13.4), which covers the freeze appends, the
  validation pass (about 20 ms at the scale target, up to 180 ms at the
  ceiling), the S3 `PUT` (50–150 ms for up to 3.3 MB) and the transaction
  (about 30 ms). A held edit that waits longer than `freezeWaitMs` gets the
  retryable `409 model_changing`. A "model is being updated" notice that
  retries with backoff and keeps the user's pending edits is part of the
  accepted decision (SP §11, decision 1); the web client does not show it yet.
- Two admins changing the model at once: the second gets a conflict and
  retries on document N+1.
- One transaction holds 100 items, so a change can switch at most 99
  scenarios (the head is the 100th).
- Cubes do not rebuild after the commit. Each replica **rebases** onto the new
  document lazily, when it applies the `thaw` (§6.4), and clients see the new
  model version in their next response and reload their metadata.
- Two delete rules differ from the old relational behaviour (accepted
  2026-12-20, SP §14.5):
  - **A cleared cell no longer blocks a deletion.** The value guards count
    non-null cells, so a measure whose cells were all cleared can be deleted.
    This matches the error message ("has values").
  - **Edit history no longer blocks deleting a measure.** An edited measure can
    be deleted. The audit rows keep its id and code, and history keeps
    showing the code.

### 4.6 Converting a tree model (D31)

A model written in the tree format is converted once, by the model change
`convert-attributes`. The release that adds attribute dimensions reads both
formats (the two-step release of §15.2). The conversion is a one-off: the
owner runs it by hand (`convert:attributes`, README) with their own AWS
credentials, once per environment after the API is live, dev first and prod
after checking dev (#275). The deploy does not run it, so the deploy role keeps
no access to the log table or the data bucket (§15.9). The change is a no-op
when the head is already in the attribute format. Once every environment is
converted, the converter and the tree format reader are removed (#295). Seeds
and datagen write the attribute format directly.

For each standard dimension:

1. **Main items.** Every leaf member becomes a main item with the **same id**,
   code and name, in depth-first order. The main item's name (for example
   "Server Type") is the deepest level's name. The root "All" is dropped.
2. **Attributes from levels.** Every level above the deepest becomes an
   attribute, with its name and a code made by the code rule below.
3. **Values.** In each level, members with the **same name** become one value
   (D31): its code is made from the name, its description is the name, and its
   sort order is where the name first appears in depth-first order. Two names
   that give the same code get `-2`, `-3`… in that order.
4. **A main item's values** are its ancestors at each level. A leaf above the
   deepest level gets its own name at its own level and `-` below it.
5. **Free-form attributes** of leaf members become attributes too (D27): each
   key is an attribute named after the key, each distinct value (numbers and
   booleans as text) is a value, and a missing or null value is `-`. A key
   whose code is taken by a level attribute gets the suffix `-ATTR`.
   Attributes of non-leaf members are dropped, since values have no
   attributes (D27).
6. **Old audit scopes.** Each former member id is recorded in `legacyScopes`
   with the path it became (its ancestors-or-self, as attribute values; "All"
   becomes the All row), so history written before the conversion resolves.

**The code rule:** upper case; every run of characters other than A–Z and 0–9
becomes `-`; no leading or trailing `-`. "Altos Computing" becomes
`ALTOS-COMPUTING`.

Then:

- **Cubes, values and holds** do not change: intersections already name leaf
  members, which are now main items with the same ids.
- **Worksheets** get, for each former row dimension in order, its level
  attributes top to bottom and then its main item. A worksheet past 10 row
  attributes keeps the first 10. The row depth becomes the old first
  dimension's depth if it was not fully expanded, otherwise the number of its
  levels plus the next dimension's depth, and so on. Slicers are dropped, so
  those dimensions total over all of their main items.
- **Measures** lose `editableLevels`.
- **Browser view state** (D8) saved for a worksheet is dropped when its row
  attributes change, since its paths no longer match.
- **Cell requests** in the release that reads both formats: the cell
  endpoints (§8.3 to §8.5) take member tuples while a scenario is on the tree
  format and row paths once it is converted, telling them apart by whether
  the rows, edits or cells carry a `path` (`GET /cells/history`: a `path`
  parameter). A request in the other shape answers `409 model_changed`, so a
  client loaded before the conversion reloads.
- The change's `summary` lists everything that was dropped or cut: worksheets
  cut to 10 row attributes, slicers that were not "All", measures that had
  editable levels, and attributes of non-leaf members.

---

## 5. Data import and synthetic data

- **`tools/importer`** (CLI) and **admin CSV upload** share one import service.
  In AWS, the browser uploads files straight to the private imports S3
  bucket using a presigned PUT URL. The upload starts the import Lambda
  (§15.2), so large files never pass through the API Gateway and Lambda
  payload limits.
  The job is an item `JOB#<id>` in the log table. A runner claims it with a
  lease (`pending`, or `running` with an expired lease) and renews the lease
  while it works. A redelivered S3 event is therefore skipped, and a crashed
  run resumes.
  1. **Validate in memory** against the cached model document: the file
     format below, duplicate codes, code patterns, unknown main-item codes in
     intersections and values, and the document rules of §4.3. If any row is
     invalid, the job reports it with file row numbers and writes nothing.
  2. **Main items and intersections** are applied as one model change (§4.5).
  3. **Values** are read in two passes (SP §15.3). Pass 1 streams the file once
     and records where each scenario's lines lie. Pass 2 takes one scenario
     at a time, merges it one measure at a time (empty cells keep the current
     value), and commits one `base` log entry for the scenario with the
     commit id `import:<jobId>:<scenario>`. This is how late-arriving actuals
     are loaded, including into closed weeks (D13).
  4. The import report records the outcome of each scenario.
- **An import into several scenarios is atomic per scenario, not across all of
  them** (accepted 2026-12-19, SP §11, decision 2). Each scenario's commit id
  is fixed, so a retried or resumed job skips the scenarios that landed and
  finishes the rest. The report shows each scenario as done,
  pending or failed until all are done. A timeout is resumable rather
  than lost. If an edit lands while a scenario is merged, the import re-reads
  only the entries after the version it merged from, and the file's cells win,
  as if the import had come after the edit.
- **Main items file** (D29), one per dimension, import type `items` with the
  dimension's code in the job's `params` (`dimensionCode`). It replaces the
  `levels` and `members` files of the tree model, whose import type (`members`)
  is gone: a job of that type is refused (`400`, #271), and a tree model has no
  way to add members until it is converted. On a tree model an `items` job
  fails until the model is converted:

  ```csv
  code,name,FAMILY,VENDOR,CPU
  TURIN-1S-64C,Turin 1S 64-core,TURIN,ALTOS-COMPUTING,EPYC-9555
  GENOA-2S-96C,Genoa 2S 96-core,GENOA,ALTOS-COMPUTING,
  ```

  - `code` and `name` are the main item's. Every other column is headed by an
    **attribute code**. A header that names no attribute of the dimension adds
    one, with the header as its code and name. Its list starts with `-` alone,
    so its cells can only be blank until its own value file is imported.
  - Each cell holds a **value code** that the attribute's list already has
    (#264). A blank cell is `-`, which every list has. The file never adds a
    value. A code the list does not have is a problem of its row: the report
    names the row, the column (the attribute code) and the code, and says to
    add it on the attribute's value page or import its value file first.
  - A row whose code is a new main item adds it. A row whose code exists
    updates its name and its values for the columns in the file; that is a
    D29 change and moves its values to the new groups.
  - Attributes left out of the file, and main items left out of it, keep
    what they have. The import never deletes.
  - Any problem, an unknown value code included, aborts the import and
    changes nothing; every problem is reported by file row (capped, with the
    total counted). So a new environment loads the value lists first (the seed
    and the importer CLI do), then the main items files.
- **Attribute value file** (#226), one per attribute, imported on the
  attribute's value page with `POST /admin/dimensions/:id/attributes/:aid/values:import`
  (`{ csv, fileName? }`; the body is the file text, not an import job, since a
  value list is small). The report has type `attribute_values`:

  ```csv
  code,description
  ALTOS-COMPUTING,Altos Computing
  BETA-SYSTEMS,Beta Systems
  ```

  - `code` is required; `description` is optional. A code the list does not
    have is added (described by its code when the description is empty). A code
    it has gets the description of the file when that is not empty.
  - The blank value `-` cannot be in the file. Values left out of the file
    keep what they have. The import never deletes.
  - Any problem (empty or duplicate code, over 100 or 200 characters, wrong
    header or column count) aborts the import, changes nothing, and is
    reported by row. The export on the value page writes this same file.
- **Values and holds files** (import types `values` and `holds`, with the
  cube's code in `cubeCode`) keep their layout on a model in the attribute
  format. Each key column is headed by a dimension code of the cube and holds
  the code of one of its **main items**; each week column holds a week code of
  the time dimension. The import reads the head model in either format: on a
  tree model the key columns name leaf members as before. An unknown code is
  reported as `unknown main item code "X" in dimension "D"`, an unknown or
  non-week period as on the tree model, and a line whose main items form no
  intersection as `no intersection for (...)`. The merge and the one `base`
  commit per scenario are the same for both formats.
- **`tools/datagen`** is a deterministic, seeded generator for a configurable
  model. Default fixture: Product (main item, 3 attributes from its levels and
  3 free-form attributes) × Location (main item, 2 attributes from its levels
  and the same 3 free-form attributes), with
  1k, 10k or 50k intersections (the product spec's scale target, PS §10),
  2 years of weeks, and 5 measures across 2 cubes. It writes the attribute
  format directly, not the tree files: per dimension one main items file
  (`items_<dimension>.csv`, the format above), and `attributes.csv`, which
  names each dimension's attributes and says which of them a worksheet groups
  its rows by, and `attribute_values.csv`, the value lists of the attributes
  from levels. Each level above the deepest becomes an attribute whose values
  are the names at that level, as codes by the code rule of §4.6 described by
  the name, so a value shared by several parents (the cloud hardware fixture's
  Vendor `ALTOS-COMPUTING` under every family) is one value. The seed creates
  the attributes, loads the fixture through this `items` import, sets the
  descriptions with the attribute value files, then imports the intersections
  and values, and needs no conversion; an intersections file names main items by code, in the
  attribute format as it names leaf members in the tree format.

---

## 6. Aggregation engine (server)

### 6.1 Rules

1. **Scope of a displayed cell.** A cell is a row path (D28: a list of
   attribute values, `[]` for All) plus a period at any level. The cell's
   **leaf scope** is every intersection whose main items match **every**
   value on the path (each main item has the path's value for each of its
   dimension's attributes on the path), crossed with every week in the
   period. A dimension with nothing on the path is not restricted, so the
   cell totals all of it (D28). Path steps on a dimension the measure's cube
   lacks are ignored for that measure (D15).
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
   non-null value in dimension order (main-item sort order; period order for
   time). Zero is a real value.
5. **Grouping order does not change totals.** A row's scope depends only on
   the set of values on its path, so Family › Vendor and Vendor › Family give
   the same cell for Turin and Altos, and skipping an attribute never changes
   a total.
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

One in-memory structure exists per **cube × scenario** in each warm `api`
Lambda instance. It loads on first use from the scenario's latest base in S3 and then
catches up from the DynamoDB log (§6.4, §15.2). Each instance keeps an LRU of loaded
scenarios, with a configurable size.

**Indexes:**

- **Main items:** for each dimension, main items are numbered by
  `sortOrder`. Each attribute has an `Int32Array` from main-item position to
  value position (the model document's value-index column).
- **Intersections:** stored as an `Int32Array` of main-item positions,
  row-major, sorted with the cube's dimension order as the sort key.
- **Value postings:** for every attribute value of every cube dimension, and
  for every main item, the sorted `Int32Array` of the intersections that
  have it. They are built at load with one counting pass per attribute:
  O(intersections × attributes), and 4 bytes per intersection per attribute
  (about 3 MB for 50k intersections and 15 attributes).
- **Weeks:** weeks in the horizon get a dense index, and each period stores
  its contiguous `[weekLo, weekHi)`.
- **Values:** one `Float64Array(intersectionCount × weekCount)` per measure,
  with `NaN` meaning null.

**Computing cells:**

1. **Scope resolution.** For a row path, keep the steps on the cube's
   dimensions. With none, the scope is every intersection. Otherwise take the
   **shortest posting list** among the steps and keep the intersections whose
   main items have the other steps' values (one array lookup per step). The
   cost is O(shortest list × steps). The result is an `Int32Array` of
   intersection indexes, cached in an LRU keyed by the path's steps sorted by
   attribute id, so the order of the path never matters (§6.1 rule 5).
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

**Invalidation:** an edit marks its scope (path and weeks) as dirty. A cached
weekly vector is **kept only when the two scopes cannot overlap**: some
attribute is on both paths with different values (a main item has one value
per attribute, so no cell is in both), or their weeks do not meet. Otherwise
it is dropped. The test is O(path length) per cache entry. It may drop an
entry that did not overlap (for example Family = Turin against Vendor = Beta
when no Turin is Beta), which costs a recompute, but it never keeps a stale
one. A D29 change is a model change, so it rebuilds the postings and drops
the caches on rebase (§6.4).
Dropping a `weightedAverage` measure's weight measure also drops the
dependent measure's cached vectors.

**Multiple instances:** any number of Lambda instances may each hold a copy
of the cube. Each copy is a replica of the scenario's log: before every
request it reads the newest log version and applies the entries that are
newer than its own, so instances never drift apart (§6.4, §15.2).

### 6.4 Log and cube consistency

The source of truth for a scenario is its **log**: the entries `V#000000000001`,
`V#000000000002`, … under the partition `SCN#<scenario>`, plus immutable
base blobs in S3 (SP §2–§5). **The newest log entry is the scenario's version.**
There is no version row and no lock item: a conditional `PutItem` on the next
version (`attribute_not_exists(pk)`) is the lock. Every cube in memory is a
replica of that log. Properties, all property-tested (SP §4):

- A scenario's versions are 1..n with no gaps and no duplicates.
- A request's commit id appears at most once, and exactly once if it was
  acknowledged.
- Every delta was planned on the state at the version before it, so there are
  no lost updates.
- Every replica that catches up to version n equals a sequential replay of
  1..n.
- Bases are exact, and no entry or pointer names a blob that does not exist.
- The newest entry of every scenario carries the current model version
  (`epoch`), so one read answers both versions a request reports.

**Reads** (`cells/query` and every other use of a cube):

1. Query the log tail: `pk = SCN#<scenario>`, newest first, `Limit 1`,
   strongly consistent (4–5 ms at p95 in the spike). This replaces a version
   check against a database row.
2. If the replica is behind, read the entries after its version in pages of
   100, fetch their blobs and model documents in parallel, then apply them in
   order. Fetching happens before applying, so a failed read leaves the
   replica whole at its previous version.
3. If the tail is behind the replica (a restore), or the first entry it needs
   has expired, reload from the base pointer.
4. If an entry fails to apply, drop the replica. The next use reloads it.

Work on one replica is serialised inside an instance.

**Value edits** (edits, holds, paste):

1. Sync to the tail (the read steps above).
2. If an earlier attempt of this request already landed, return its result.
3. If the tail is a live `freeze`, wait up to `freezeWaitMs` and then fail with
   `409 model_changing` (retryable). If it is an expired freeze, append a
   `thaw` first.
4. If the replica's model version differs from the request's, return
   `409 model_changed`.
5. Compute the spread (§7) on the current state. (Until #300 ships the code first checks `expectedValue`; after it, there is no such check: last write wins, D9.)
   If nothing changes, return `unchanged`.
6. Put the delta blob in S3 first if the payload is over 64 KiB
   (`If-None-Match`).
7. `PutItem` `V#<version + 1>`, conditional on the key not existing. If it
   wins, apply the change to the local cube and reply. If it loses, another
   writer took that version: back off (full jitter, at most 200 ms) and
   start again at step 1. The planner replans the edit on the state that now
   includes the winner and applies it (last write wins, D9). Until #300 ships,
   it returns `conflict` for the edit, because the aggregate the user saw is no
   longer current.

- **Ambiguous writes.** Each request has a commit id. Before it retries or
  gives up, an attempt reads back every version it may have landed on. A late
  landing cannot cause a second copy, because a retry only targets a version
  after one that is already taken. Each of lost races, failed writes and
  thaw attempts gives up after 25 tries: `409 scenario_busy` (retryable), or
  the store's error.
- **Client retries.** The server generates the commit id of a request. Accepted
  design (SP §11, decision 4): `PATCH /cells` and `POST /holds` take an
  `Idempotency-Key` header (a UUID per batch, reused on every retry of that
  batch) and `If-Scenario-Version`, and the server uses the key as the commit
  id and returns the original result if it finds it. The lookup cannot see an
  attempt that is still in flight; if both land, a hold set twice has the same
  effect as once, and an edit sets the same absolute value again (history shows
  both). Until #300 ships, the required `expectedValue` turns the second into a
  conflict. After it, this lookup is the only protection against a double apply. The headers are not yet sent or read by the HTTP layer.
- **Cost.** One `PutItem` per commit (1 WCU per KB) and about 2 reads.
- **Why strongly consistent reads:** an eventually consistent tail could be
  stale and make a writer race for a version already taken, and it could miss
  a freeze.

**Model changes** (§4.5): freeze, prepare, switch. The switch writes a `thaw`
carrying the new epoch and the key of the new model document into every
scenario. A replica applies it by **rebasing**: it remaps its values by id
onto the new document. Rows, weeks and measures are kept by id, new ones start
empty, and dropped ones must hold no values (D16 guarantees it; a violation
fails as `CorruptLogError`). Most changes need no remap, since values are
indexed by intersection and week: renames, description edits, new attributes
and values, a main item's new attribute value (D29), worksheet changes and
period status changes only rebuild the structure and the postings. A
remap took 33 ms at the scale target (50k rows × 106 weeks × 5 measures, 1% of
rows inserted) and 200 ms at the 300k ceiling. Clients see the new version in
their next response and reload their metadata.

**Compaction.** The `compaction` Lambda builds the state at the
tail from the latest base plus the entries after it, put a new base under a
fresh key, advance the base pointer (forward only) and set a 3-day `ttl` on
entries below it. The newest entry always stays. A request that applied more
than 100k cells while catching up drops a marker object under
`compaction-requests/`, which starts the compaction (§15.2). Imports and
model changes write a base themselves.

**Audit and history.** Each delta carries its audit rows. A DynamoDB Streams
consumer (the projection Lambda) writes them as `AUDIT#` items, idempotently by
version and row index. History therefore lags a commit by about a second
(accepted 2026-12-19, SP §11, decision 3). The log itself remains the complete
audit trail, and only the projection consumer may write the projection.

---

## 7. Spreading edits (D1)

### 7.1 Algorithm

Input: a cell scope S (§6.1), a measure M, a target value T, and
and, until #300 ships, `expectedValue` (the aggregate the user saw).

1. **Eligibility.**
   - M is `editable`. It is then editable at every grouping (D28).
   - Every aggregator in M's rules is `homogeneous`. If not, the edit is
     rejected with `not_spreadable`.
2. **Concurrency.** None after #300: last write wins (D9), and the spread uses
   the current values. Until #300 ships: compute the current aggregate A of S and,
   if `A ≠ expectedValue` at stored precision, return `conflict` with A.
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
needs no reason. Step 2 applies as for an edit.
Closed leaves keep theirs too. A cleared override is stored as a null value
in the delta, rather than as a missing one, so that instances catching up
from the log (§6.4) see the clear. On an override measure, a blank entry on a single leaf is a clear of that
leaf, and an entry on a single leaf is always recorded as an override, even when
it equals the baseline.

### 7.2 Persistence

1. The planner computes the changed cells on the current state of the replica
   (§6.4): the new leaf values, plus the holds that change.
2. They become one **delta** log entry: packed arrays of the changed cells and
   holds, with the audit rows (method, scope, factor, leaf count, reason). The
   entry holds the payload itself when it is at most 64 KiB, and otherwise
   names a delta blob in S3 that was written first (zstd-compressed).
   Rows that the equal fallback creates are ordinary changed cells.
3. A conditional `PutItem` of the next log version commits the entry. One
   `PutItem` costs 1 WCU per KB, half of a transaction (§6.4).
4. The cube applies the same values in memory, then invalidates (§6.3).

A 500k-cell spread was measured at 148 ms in the spike, a leaf edit at 28 ms
(SP §1), and the large operations of SP §15 fit the budgets. A catch-up past
100k cells requests a compaction, so a large spread is folded into a base soon
after it lands.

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

| Method & path | Purpose |
|---|---|
| `GET /health` | `200` when `MODEL/HEAD` can be read and the cube is loaded; `503 { status: "resuming" }` only while a cube loads (§15.3). It never waits for a database, because there is none to wake. |
| `GET /me` | `200 { email, role }` for the signed-in user (`role` is `planner` or `admin`, from the verified session). `401` without a valid session; the SPA then calls `POST /auth/refresh` and retries once. With `AUTH_MODE=dev` it answers the fixed dev user (refused when `NODE_ENV=production`). |
| `GET /model` | Dimensions with their attributes, cubes, measures, time configuration, scenarios, and the model version |
| `GET /dimensions/:id/members` | Main items with their attribute values, and every attribute's value list, in compact columnar format (§8.2), with ETag. For the time dimension, its members. |
| `GET /cubes/:id/intersections` | Intersections as compact leaf-position arrays, with ETag |
| `GET /worksheets` · `GET /worksheets/:id` | Worksheet definitions |
| `POST /cells/query` | Aggregated values (§8.3) |
| `PATCH /cells` | Batch of edits at any level (§8.4) |
| `GET /versions?scenarioId=` | `{ model, scenario }` versions, for staleness checks |
| **Admin** (D12) | |
| `POST/PATCH/DELETE /admin/dimensions[/:id]` | Dimension management (code, name, main item name) |
| `POST/PATCH/DELETE /admin/dimensions/:id/attributes[/:aid]` | Add (code, name), rename, delete an attribute (D16: `409 model_constraint` naming the worksheets that use it) |
| `POST/PATCH/DELETE /admin/dimensions/:id/attributes/:aid/values[/:vid]` | An attribute's value list (#226): add (`code`, optional `description`), change the `description` (the code is fixed, D16), delete. `409 duplicate` for a taken code; `422` for the blank value `-`; deleting a value that main items use is `409 model_constraint`, whose first entry counts the main items and the next ones (up to 20) name them |
| `POST /admin/dimensions/:id/attributes/:aid/values:import` | An attribute value file as `{ csv, fileName? }` (§5); a file with problems changes nothing and answers `{ data: report }` |
| `POST/PATCH/DELETE /admin/dimensions/:id/members[/:mid]` | Main items: add (`code`, `name`, `values`), rename, change values (`values: { [attributeId]: valueId }`, each from that attribute's list, D29), delete (D16) |
| `POST /admin/imports` (`{ type, fileName }`, plus `dimensionCode` for `items`) | Creates an import job (`JOB#<id>`) and returns `{ importId, uploadUrl }`, a presigned S3 PUT (15-minute expiry, 500 MB max). The upload itself starts the import. Locally, `uploadUrl` is a local API endpoint. |
| `GET /admin/imports/:id` | Import status and validation report |
| `PUT /admin/time-configuration` | Time configuration, horizon, closed-through date |
| `POST/PATCH/DELETE /admin/cubes[/:id]`, `POST /admin/cubes/:id/intersections:generate` | Cube management |
| `POST/PATCH/DELETE /admin/measures[/:id]` | Measure management |
| `POST/PATCH/DELETE /admin/worksheets[/:id]` | Worksheet management |
| `POST/PATCH/DELETE /admin/scenarios[/:id]`, `POST /admin/scenarios/:id:copy` | Scenario management. `DELETE` (#223) is a model change like the others: every scenario is frozen, the scenario leaves the model document, and the change is logged (`entity scenario`, `action delete`, `{ code, name }`). It answers `409 model_constraint` with blocking kind `default_scenario` (make another scenario the default first) or `baseline_scenario` (the scenario coded `baseline`, the seed scenario of D7, in any letter case). Nothing else in the model references a scenario: worksheets are scenario-independent, and a copy is a complete base, not a link to its source. A browser's stored view state that names the deleted scenario falls back to the default scenario when the worksheet opens. The scenario's log and blobs are kept, unreachable from the model; its id is never issued again. Archiving stays the way to hide a scenario and keep its values |
| **Later releases** (proposed, §18; not built) | |
| `GET /admin/imports?limit&cursor` (release 2, D33) | Import jobs newest first with status and per-scenario progress, from the `JOBINDEX` partition (§18.3) |
| `GET /ws` (WebSocket, release 2, D32) | Live updates and presence. Client messages: `subscribe { scenarioId, worksheetId }`, `ping`. Server messages: `version { scenario, version, epoch, scopes \| "many" }`, `presence { users }`. No cell values (§18.2) |
| `Idempotency-Key`, `If-Scenario-Version` headers on `PATCH /cells` and `POST /holds` (release 2, D34) | Replay of a landed commit; `422 idempotency_key_reused` (§18.4) |
| `periodId: null` in `POST /cells/query` and `PATCH /cells` (release 2, D37) | A measure without time (§18.7) |
| `POST/PATCH/DELETE /admin/reattributions[/:id]` (release 3, D44) | Record, change and remove changeovers (§18.14) |
| `POST /admin/forecasts`, `GET /admin/forecasts[/:id]` (release 3, D40) | Start and read forecast runs (§18.10) |

Access (D12, §15.4): every route needs a verified session (`401 unauthenticated`
otherwise, except `GET /health`), and every `/admin/*` route also needs
`role = admin` (`403 forbidden`, "Administrator access is required for this
action", for a planner). The API exposes the session as `request.user { email,
role }` and logs each denial and each admin decision with the user and role.

Every admin mutation is checked against D16. A violation returns `409
model_constraint` and lists the blocking data, for example "measure X has
12,400 values".

The admin routes for dimensions, main items, time, cubes, measures, worksheets
and scenarios, and the read routes (`GET /model`, `GET /dimensions/:id/members`,
`GET /cubes/:id/intersections`, `GET /worksheets`, `GET /worksheets/:id`), serve
both formats: each request goes to the tree or the attribute handler by the
format of the head model. On the attribute model `GET /model` answers `format:
2` with each standard dimension's `mainItem` and `attributes` (no levels), and
the worksheets answer their `rows`; the shared Zod schemas are in
`packages/domain/contracts/read.ts`. On the attribute format a measure body has
no `editableLevels` (D28), a worksheet body has `rows` (`{ dimensionId,
attributeId }`, 1 to 10) and `defaultView: { rowDepth, timeDepth }` instead of
row and slicer dimensions, and `intersections:generate` takes main item ids, one
list per cube dimension (D17). A route of only one format answers `409` on a
model in the other: `model_not_converted` for an attribute route on a tree
model. The tree-only routes (adding, renaming, reordering and deleting levels,
and reordering members) and the `members` import are gone (#271): no client
calls them, and a request for one answers `404`. A tree model that is not
converted yet keeps only what its environment still needs until an
administrator converts it: the routes above that serve both formats, its read
and cell endpoints, and the intersections, values and holds imports, which read
leaf members by code. The web app calls only the attribute routes (and the read
routes, to tell the two formats apart).

### 8.2 Compact payloads

Main items are sent as parallel arrays: `ids`, `codes`, `names`,
`sortOrder`, and per attribute a `valueIndex` `Int32Array` (base64). Each
attribute comes with its value list as parallel arrays: `ids`, `codes`,
`descriptions`, `sortOrder`. Time members keep the tree columns (`parentIndex`,
`level`, dates, status). Intersections are sent as a flat `Int32Array`
(base64) of main-item positions, `stride = cube dimension count`, in
intersection id order; a position indexes the dimension's main items in the
`ids` order of `GET /dimensions/:id/members` at the same model version. The budget
for the 50k fixture is ≤ 2 MB compressed in total.

### 8.3 Cell query

```ts
interface CellQuery {
  scenarioId: string;
  worksheetId: string;
  rows: { path: RowPath }[];  // ≤ 500; §4.2, [] is the All row
  measureIds: string[];      // ≤ 30
  periodIds: string[];       // ≤ 400, any level
}
interface CellQueryResult {
  versions: { model: number; scenario: number };
  values: (number | null)[][][];               // [row][measure][period]
  meta: {                                       // per [row][measure]
    editable: boolean;
    reason?: 'read_only_measure' | 'not_spreadable';
    nonDimensioned?: string[];                  // row dimensions M's cube lacks (D15)
  }[][];
  lockedPeriods: string[];                      // periods fully closed
  cellFlags: number[][][];                      // [row][measure][period], bit set below
}
// cellFlags bits (D21, D23). 0 means none of these apply.
//   1 = some leaf in scope is overridden     2 = every leaf in scope is overridden
//   4 = some leaf in scope is held           8 = every leaf in scope is held
// A leaf cell sets 1|2 or 4|8 together. Measures that are not overrides never set 1 or 2.
```

**Row identity** (#225). A row is named by its **path**, never by a member
id: the attribute values from the All row down to it, as `{ attributeId,
valueId }` steps, where a main-item step uses the dimension's
`mainItem.attributeId` and the main item's id. Every step must name one of the
worksheet's row attributes, at most once, with a value from that attribute's
list (`400 invalid_path` otherwise). The server sorts the steps by attribute id
before it resolves or caches a scope, so the same set of values in any order
is the same cell. Cell cache keys (§10.3), audit scopes (§4.3) and history
queries use the same canonical form.

`GET /cells/detail?scenarioId&worksheetId&measureId&periodId&path=<json>` answers
what the override and hold tooltips (UI spec §4.4) say beyond `cellFlags`:
`{ leafCount, overriddenCount, heldCount, value, baseline?, override?, hold? }`.
The counts and `baseline` (the baseline measure over the same scope, only when a
leaf is overridden) come from the scenario replica. `override` and `hold` are
`{ user, at, reasonName? }` of the newest edit or hold in the cell's history
(`null` where unknown); the history is read only when the cell has a marker. The
grid calls it for a marked cell that has been hovered or focused for 250 ms, never
for every visible cell, and keeps the answer while the cell's value and flags stay
the same.

### 8.4 Cell edit

```ts
interface CellEditRequest {
  scenarioId: string;
  worksheetId: string;
  edits: {                                       // ≤ 5,000, applied in order (D1e)
    path: RowPath;                               // the row's path (§4.2)
    measureId: string;
    periodId: string;
    value: number | null;                        // null only on a single leaf
    expectedValue: number | null;                // removed by #300: optional and ignored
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
versions returned are the current ones. Every applied edit carries one
audit row in the delta. A batch is retried internally if the model changes
between reading it and committing; if that keeps happening the request fails with
`409 model_changed`. While a model change holds the scenario, an edit waits
and then fails with the retryable `409 model_changing`. Lost races on the log
are retried internally, and give up after 25 attempts with `409 scenario_busy`
(§6.4). Unknown scenarios, worksheets, measures, attributes, values or
periods fail the whole request with `404` or `400`.

### 8.5 Holds, history and reason codes (D21–D23)

| Method & path | Purpose |
|---|---|
| `POST /holds` | `{ scenarioId, worksheetId, cells: { path, measureId, periodId }[] (≤ 500), held: boolean }`. Holds or releases every open leaf in each cell's scope. Returns `{ versions, results: { index, leafCount }[] }`. Same size cap as spreads (`scope_too_large`). Audited as `hold` / `release`. Bumps the scenario version, so other clients refetch `cellFlags`. |
| `GET /cells/history` | `?scenarioId&measureId&periodId&path=<json>&limit≤100&cursor`. The edits that changed any cell in the cell's scope, on any grouping (D30), newest first: `{ at, user, method, oldAggregate, newAggregate, leafCount, reasonCode, reasonName, note, scope, share }`. `scope` is the path and period the edit was made on, with value descriptions. `share` is this row's part: `{ change }` for a `sum` measure (new minus old over the changed cells in the cell's scope, nulls as 0, null when every one was null), otherwise `{ changedCells }`. |
| `GET /override-reasons` | Active reason codes, for the reason picker. |
| `POST/PATCH /admin/override-reasons[/:id]` | Admin management of reason codes. Codes are deactivated, never deleted, so old audit rows stay readable. |

History is read from the audit projection: a query on
`AUDIT#<scenario>#<measure>`, newest first, with the sort key as the cursor,
and reason names from `CONFIG/REASONS`. For each audit row, the endpoint first
applies a cheap test that today's attribute values cannot change (periods
that do not meet, or two different main items of one dimension, rule the row
out; a step on any other attribute may name a value its main items no longer
have, D29, so it does not). For the rest, it reads the row's change summary
(§4.3) and keeps the row only if some
changed cell lies in the cell's scope **under today's attribute values**
(D29), summing that row's `share` on the way. A page scans at most 500 audit
rows and returns a cursor when it stops early, so a long history of
unrelated edits never makes one request slow. Audit rows written before the
conversion (§4.6), and any other row without a change summary, resolve their
scope through `legacyScopes`, are kept when that scope passes the overlap
test of §6.3 (an attribute on both paths with different values, or periods
that do not meet, rules the row out), and show the whole edit with no share.
Holds have no change summary either and are matched the same way. A
summary is carried in the delta, which is sealed in entry format 2; readers
accept formats 1 and 2, and the attribute edit writer moves to format 2 one
release after the readers. Because a stream consumer writes the
projection, **history lags a commit by about a second** (accepted, SP §11,
decision 3). The grid shows a user's own edit at once, and the log remains the
complete audit trail. Reason codes are one `CONFIG/REASONS` item. An update is
conditional on its `rev`, uniqueness of codes is checked under that condition,
and ids come from its `nextId`.

Measure administration (§4.5) validates `override`: the baseline is in the same
cube, has the same aggregation rules and is not editable and not itself an
override; the override measure is editable.

---

## 9. Hierarchy and projection engine (`packages/hierarchy`)

These are pure functions shared by the web app and the server.

### 9.1 Indexes

- `buildDimensionIndex(payload)` builds, for a standard dimension, the main
  items by position, `idToIndex`, and per attribute the value list and the
  value-index column (§8.2). For the time dimension it builds the tree:
  children lists by sort order, depth, ancestors and week ranges.
- `buildRowTuples(cubes, worksheet, filter)` turns every intersection of each
  worksheet cube that has **all** the row dimensions into the tuple of its
  values for the row attributes, in row order (a main-item row attribute
  gives the main item itself). Intersections that fail the row filter (§9.5)
  are skipped. It takes the **union across those cubes** and removes
  duplicates, so only value combinations that actually occur produce rows
  (D17, D28). The tuples are sorted level by level, each level by the value's
  sort order and then its description, into one `Int32Array` (50k tuples × 10
  attributes is 2 MB). Every row at level k is then a contiguous run of the
  tuples that share its first k values, so the row tree needs no other
  structure.

### 9.2 Expansion state

```ts
interface AxisExpansion {
  globalDepth: number;            // rows: 0…rows.length (D4, D28); time: 0…3
  overrides: Map<string /*pathKey*/, 'expanded' | 'collapsed'>;
}
// rows: pathKey = the path's steps in row order, e.g. "a12:v301/a7:v44"; level = path length
// time: pathKey = the period id;                                           level = period depth
isExpanded(node) = overrides.get(node.key) ?? (node.level < globalDepth)
```

Overrides are keyed by **path**. Expanding Vendor = Altos under Family = Turin
therefore does not expand Altos under Genoa, which keeps selective drill-down
working at every level.

| Operation | Effect |
|---|---|
| `setGlobalDepth(d)` | Sets the depth and clears the axis's overrides (D4) |
| `expandAll()` / `collapseAll()` | Depth to the last level, or to 0 |
| `toggle(path)` | Stores an override, or removes it if it equals the default |
| `reveal(path)` | Expands every row above the path |

Time uses the same structure on its own axis.

### 9.3 Row projection (attribute grouping, D28)

`projectRows(tuples, expansion, worksheet, filter, sort)`:

- The first row is **All** (path `[]`, level 0), always shown.
- A row at level k < n (n = number of row attributes) has one child per
  distinct value at position k among its run of tuples, in tuple order. A row
  at level n has no children.
- An **expanded** row emits its child rows and **no measure rows** (PS §5.2).
- A **collapsed** row, or a row at level n, emits one measure row per
  worksheet measure directly under it, in `displayOrder`, with the
  measure aggregated over the row's scope (§6.1). There is no extra All row
  between a collapsed row and its measures. With `hideNonDimensionedMeasures`,
  measures whose cube lacks one of the row dimensions are skipped (D15).
- Row types:
  - `{ kind: 'group', key, path, level, dimensionId, attributeId, valueId, label, attributeName, hasChildren, expanded }`
    (the All row has `level` 0 and no attribute; `label` is the value's
    description, or the main item's name)
  - `{ kind: 'measure', key, path, measureId }`
- Keys are stable path strings.
- Sorting reorders siblings only: by sort order (default) or by label.
- Memoized on input identity. The cost is O(tuples × levels) when fully
  expanded and O(visible rows) otherwise, since a collapsed row skips its run.
- Budget: ≤ 75 ms for a fully expanded layout over 50k intersections with up
  to 10 row attributes (§12).
- `createAttributeRowProjector` splices a single toggle: when only one row's
  override changed, it finds that row's run of tuples by binary search and
  projects only its subtree into the previous rows (about 2 ms on the 50k
  layout, inside one frame). Any other change projects in full.

Example, rows Family › Vendor › Server Type, Altos collapsed under Turin:

```
All
  Turin                [Family]
    Altos Computing    [Vendor]      (collapsed)
      Consensus Forecast             ← total of every Turin server type from Altos
    Beta Systems       [Vendor]
      T-1S-64C         [Server Type]
        Consensus Forecast
  Genoa                [Family]      (collapsed)
    Consensus Forecast
```

### 9.4 Column projection

`projectColumns(timeIndex, expansion, { showTotals })` works as follows:

- An expanded period emits its children, plus a total column `ts:{id}` when
  `showTotals` is on.
- A collapsed period emits a single column `t:{id}`.

`buildHeaderBands(columns)` then produces 4 header bands with spans, which
the grid adapter renders.

### 9.5 Search

Search is a substring match over the descriptions and codes of the row
attributes' values (and the names and codes of main items on rows). It
returns every *path* where a matching value appears ("3 matches"), within the
row filter, so every match is a row the view can show. Next/previous calls
`reveal(path)`, scrolls to the row, and focuses it (UI spec §4.1).

A row filter (`RowFilter`) combines text with **attribute values**: for any
attribute of a row dimension (on rows or not), a set of chosen values. An
intersection passes when its main items have one of the chosen values for
every such attribute, and only passing intersections make row tuples (§9.1).
Text keeps a row if its label or a descendant's label matches. Filters choose
rows only; aggregates still include every main item in the row's scope (D6).

---

## 10. Web application

### 10.1 State ownership

| State | Owner |
|---|---|
| Model, main items and attribute values, intersections, worksheet | TanStack Query (ETag, invalidated when the model version changes) |
| Cell values | `CellCache` (§10.3) |
| Expansion, row depth, time depth, filter, sort, scenario, totals toggle | Zustand `worksheet_store`, persisted (D8), keyed by the worksheet and a hash of its row attributes (§4.6) |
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

- **Key:** `scenario|pathKey|measure|period`, holding `{ value, meta }`, where
  `pathKey` is the canonical path of §8.3. Keys are by path, so expanding and
  collapsing never invalidates entries.
- **After an edit:** a spread can change any cell whose scope overlaps the
  edited scope, so the client invalidates every cached entry for that measure
  (and for any dependent weighted measure) that may overlap it, by the test of
  §6.3: an entry is kept only if some attribute is on both paths with
  different values, or its period does not meet the edited one. It then
  refetches the visible cells.
- **Staleness:** the client polls `/versions` on focus and every 60 s. A new
  scenario version clears that scenario's entries. A new model version
  reloads metadata, then clears the cache.
- **Live updates (release 2, D32):** a `version` push replaces the poll as the
  trigger. The client invalidates only the entries that overlap the pushed
  `scopes` (same test as after an edit), clears the scenario on `many` or a
  new `epoch`, and keeps the 60 s and on-focus poll as the fallback (§18.2).
- LRU limit of 200k entries.
- **Closed periods (D13):** the cache also keeps the periods that answers list
  in `lockedPeriods` (fully closed periods at any level). The grid reads the
  set to show the lock, and the editor reads it to block edits. The set is
  cleared with the cache when the model version changes, and is filled again
  by the refetch.

### 10.4 Editing

- Any cell the server marks `editable` can be edited. Enter, F2 or a digit
  starts editing. Escape cancels. Enter or Tab commits. A cell in a fully
  closed period (D13, §10.3) is blocked up front: no editor opens and no
  request is sent. A parent with some open weeks stays editable (D1b).
- **Aggregate cells** show a confirmation popover before saving, for example:
  "Spread 150 across 26 leaf cells in proportion to current values". The
  leaf count comes from a cheap `dryRun` flag on `PATCH /cells`. Users can
  turn the popover off for the session.
- **Optimistic update:** the edited cell shows the target immediately. On
  success, the client invalidates (§10.3) and refetches. On rejection, the
  cell rolls back and shows an inline message for the rejection reason.
  Until #300 ships, `conflict` shows the current value and a Retry action; after it there is no conflict reply, and the last write wins.
- **Copy / paste:** TSV in both directions. Paste builds an ordered edit
  batch (D1e) from the editable target cells and skips the rest. A toast
  summarizes "N applied, M skipped, K rejected", and adds "N cells in closed
  periods were skipped" when the paste met closed periods.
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
│ Worksheet ▾ │ Scenario ▾ │ Rows: depth ▾ [Expand all][Collapse all]       │
│ Time depth ▾ [Expand all][Collapse all] │ ☐ Period totals │ 🔍 │ Filter ▾ │
├ Filter banner (D6) ───────────────────────────────────────────────────────┤
│ Rows (frozen)                     │ 2026 ▸ │ 2027 ▾                       │
│                                   │        │ Q1 ▸ │ Q2 ▾ …                │
│ ▾ All                             │        │      │ Apr ▸ │ May ▾ …       │
│   ▾ Laptops        [Type]         │        │                              │
│     ▸ EMEA         [Region]       │        │                              │
│        Consensus Forecast         │ 12,400 │ …                            │
│        Avg Selling Price ⓘ        │ 899.00 │   (not by Location, D15)     │
├ Status: rows · selection Σ / count · save state ──────────────────────────┤
```

- **Frozen tree column:**
  - Indentation shows nesting.
  - A dimension-colored left rule at the row's depth plus the attribute name
    in the badge marks which dimension and attribute a row belongs to (D28).
  - Group rows have chevrons, except at the last row attribute. Measure rows
    are a distinct, lighter style.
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

- **Dimensions:** list and detail pages. The Attributes tab adds, renames and
  deletes attributes (no order, D27). The Members tab is a virtualized
  **table** of main items, one column per attribute, where each value is
  picked from that attribute's list (a searchable `Command` in a `Popover`),
  never typed (D29). It has add, rename and delete, and CSV import (§5) with
  a validation report. There is no tree and no drag.
- **Time:** the configuration form, a preview of the generated calendar
  (first and last weeks, 53-week years highlighted), horizon extension, and
  the closed-through date.
- **Cubes:** a dimension picker, intersection import, "generate all
  combinations of selected members", and the intersection count.
- **Measures:** a definition form. It includes a rule builder (default rule,
  per-dimension overrides, drag order), the spread fallback, validation,
  and format with a live preview. There are no editable levels (D28).
- **Worksheets:** the row attribute list (up to 10, from the chosen
  measures' cubes, grouped by dimension, in any order), measure picker,
  horizon, and the default row and time depths. No slicers.
- **Measures (override):** the measure form lets an editable measure name its
  baseline measure and the reason threshold (D21, D22), with the validation of
  §8.5.
- **Reason codes:** a list with add, rename, reorder and deactivate (D22).
- Any mutation blocked by D16 shows the server's list of blocking data.

### 10.7 Keyboard map

| Focus | Key | Action |
|---|---|---|
| Value cell | Arrow keys | Navigate; ↑/↓ skip group rows, ← from the first column goes to the tree column |
| Value cell | Tab / Shift+Tab | Next / previous cell, wrapping to the next / previous row; past the first or last cell, focus leaves the grid |
| Value cell | Home / End | First / last cell of the row |
| Value cell, tree column | Ctrl/Cmd+Home / End | First / last cell (tree column: first / last row) |
| Value cell, tree column | Page Up / Page Down | Move by one screen of rows |
| Value cell | Enter / F2 / digit | Edit, if editable |
| Value cell | Esc | Cancel |
| Value cell | Alt+→ / Alt+← | Expand the focused period / collapse it (a total column) or the period it sits in; the first visible level does not collapse |
| Value cell | Alt+↓ / Alt+↑ | Expand the focused row's group row / collapse the nearest expanded row above it |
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
  - Group row: "{label}, {dimension} {attribute}, expanded". The All row
    belongs to no attribute, so it reads "All, expanded" and shows no badge.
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

Measured with the 50k-intersection fixture (50k main items): rows grouped by
up to 10 row attributes from 2 dimensions, a 2-year horizon, 5 measures, a
mid-range laptop running Chrome. The budgets did not change with attribute
grouping (#225).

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
| Lambda cold start, including model document, base load and catch-up, at scale target | ≤ 5 s |
| First request after idle | ≤ 5 s, as for any cold start. About 2 s is expected: Lambda init (about 0.6 s), the model document (about 25 ms to fetch, a few ms to load) and one scenario's base (about 1.5 s at the target), measured in SP §18.2. Nothing pauses, so nothing resumes. The "Loading" screen covers the wait. |
| Push to visible update (release 2, D32), p95 | ≤ 3 s from commit to repaint |
| Conditional formatting, scroll (release 2, D36) | No long task > 50 ms with rules on every measure |
| Chart for a selection of 8 series × 106 points (release 2, D38) | ≤ 200 ms to draw after the data is loaded |
| Calculated measure, `cells/query` (release 3, D39) | Same budgets as a stored measure; to be measured in its build issue |
| Forecast run over 50k series × 106 weeks (release 3, D40) | ≤ 10 min, inside the 15 min Lambda limit |
| Row projection with 2% of main items reattributed once (release 3, D44) | ≤ 100 ms (75 ms without) |
| Model change, edits held while it runs | ≤ 0.3 s for a typical admin change (SP §13.4), measured on 50k main items × 10 attributes. A crashed change releases the scenarios after the 30 s freeze lease. |

All other budgets are for **warm** requests.

The results go in `design/benchmark-report.md`. Every budget is measured on the attribute
model at this scale (`*.benchmark.test.ts` in `apps/api` and `packages/hierarchy`,
`apps/web/e2e/performance.spec.ts`); the server figures use the in-memory stores, so
the S3 and DynamoDB round trips come on top.

---

## 13. Testing strategy

| Layer | Scope | Tooling |
|---|---|---|
| `hierarchy` | Row tuples from intersections across cubes, projection at each row depth, selective and mixed depth, collapsed rows showing measures, any attribute order (the same totals for Family › Vendor and Vendor › Family), path-keyed overrides, D4, D15 hide/show, filters on attributes not on rows, header bands, search paths | Vitest + fast-check |
| `aggregation` | Every rule, nulls and zeros, merge = single pass, homogeneity, evaluation order with mixed overrides, weighted dependency | Vitest + fast-check |
| `calendar` | ISO Thursday rule, 53-week years (2026 has 53 ISO weeks), fiscal patterns, additive regeneration, validator failures | Vitest |
| Cube | Scope resolution by value postings against a brute-force filter over the main items (randomized paths, any step order), the overlap test never keeping a stale entry, fast path = general path when the rules are uniform, incremental edits = full rebuild (randomized), base round-trip, two instances converge after interleaved edits through log catch-up | Vitest + fast-check |
| Event log | The invariants of SP §4 (contiguity, exactly-once commits, no lost updates, convergence, the freeze fence, exact bases, no dangling blobs, the tail carrying the model version). A scheduler picks the order of every store request and reply across 2–3 instances running edits, reads, compactions, model changes and point-in-time restores, with random store faults (`fail_before`, `fail_after`, `lost_ack`). The test asserts that every path was reached, so a run that never reaches a path cannot pass. Replay of every accepted `format` (golden files). | Vitest + fast-check |
| Model document | `validateDocument` and `validateTransition` (every rule of SP §14.1 and §4.3, including one value per attribute, `-` values and fixed codes, with the errors the API returns), the tree-to-attribute conversion (§4.6: merged names, the code rule and its collisions, ragged leaves, free-form attributes, worksheets and depths, `legacyScopes`, values and holds unchanged), the value-count index against a recount of the values, model changes and scenario copy, rebase | Vitest + fast-check |
| Spread | Edits on grouped rows (any attribute, any depth) spreading only to the main items in the group, proportional, equal fallback, reject fallback, locked leaves (sum vs non-sum), mixed sign, rounding sums exactly, validation, size cap, ordered batches, conflict | Vitest + fast-check |
| Component | Toolbar, tree cell, formatting, states, edit popover, admin forms, controller with fake adapter | Vitest + RTL |
| API integration | Every endpoint on the **in-memory stores**. Aggregates are checked against a brute-force sum over the leaf values. Spreads commit exactly. D16 blocks. Import of the main items file (new attributes, `-` for blanks, unknown value codes rejected per row, D29 moves). History on grouped rows with the whole edit and the row's share (D30). Model-version flow. The conversion of a tree model (§4.6): every former category row (`legacyScopes`) and every edited leaf answer the same on row paths. | Vitest |
| Store contract | One suite per interface (`LogStore`, the audit and job stores, `BlobStore`) runs against the in-memory implementation, which is the model in the property tests, and against the DynamoDB adapter on DynamoDB Local. The same suite ties the memory stores to the real ones. | Vitest + Testcontainers |
| E2E | PS Scenarios A–E with the generic model, rows grouped by attributes of two and three dimensions (expanded, partly collapsed and fully collapsed), aggregate edit with spread and roll-up refresh on a grouped row, paste, filter banner, search reveal, an import that moves a product to another value (D29) moving the totals of both, history of a grouped row through the API, admin creates a dimension with a main items file, a cube, a measure and a worksheet and then plans in it, error/retry. The real API runs on DynamoDB Local and local-disk blobs, seeded with a datagen fixture into a table of its own per run (the audit projection runs in the local server, so history works), under a production build of the app (`apps/web/e2e/acceptance`). | Playwright |

**Docker is needed only for the store contract tests and the E2E acceptance
suite**, which both use DynamoDB Local. A service test must use the memory
stores, never DynamoDB Local. Without Docker, the adapter tests skip and
everything else but the acceptance suite runs. DynamoDB Local does not delete expired items
and has no point-in-time recovery, exports, IAM or throttling, so TTL deletion,
restore and the DR bundle are exercised in AWS (the restore drill in
`design/dr-runbook.md`). The memory store's fault injection has no
DynamoDB Local equivalent, so it stays the model in the property tests.
The CDK assertion tests (`iam_isolation.test.ts`, `log_backend.test.ts`) check
at synth time that no role names another environment's table and that no
statement grants `dynamodb:Scan` or `dynamodb:*`.

CI runs typecheck, lint (zero warnings), unit, component, integration (with a
DynamoDB Local service container for the contract tests), and E2E on the 1k
fixture for every PR. The 10k E2E, the 50k E2E (with Scenario E) and the benchmarks run
nightly. The specs choose their rows from the fixture (its first categories, regions and
products with the values they need), never by fixed names, so the same specs pass on every size. The E2E suite never retries a test, so a flaky test shows as a job
that fails and then passes when re-run on the same commit. Each run writes a
summary of its failures and measurements, and the nightly job writes the flake
history of the acceptance job on main over 14 days
(`apps/web/e2e/acceptance/flake_report.ts`).

---

## 14. Security and operations

- Zod validation of every input. Body-size limits. Array caps (§8.3, §8.4).
  Spread size cap (§7.1).
- Custom aggregators come only from the registry. No query language is
  built from user input: every store access is a key lookup or a query on
  one partition, with fixed key shapes.
- Admin routes are gated by D12. The web app and API share one origin, so
  CORS stays disabled.
- **Encryption:** TLS 1.2+ at CloudFront. DynamoDB and S3 use AWS-managed
  encryption at rest, and the Lambdas reach both over TLS through their public
  endpoints. All buckets block public access and use SSE-S3.
- **No VPC.** Every Lambda runs outside any VPC (accepted 2026-12-20, SP §18.6).
  The old VPC did not block egress either: its S3 gateway endpoint allowed
  every bucket. What limits a function is its IAM role. The accepted cost is
  that the app functions can reach the internet, which matters only if a
  dependency is compromised. The `auth` Lambda was already in that position.
- **Least-privilege roles per function and per environment** (SP §18.3):
  - **One table per environment**, `demandpro-<env>-log`, and every role names
    its own environment's table and stream by exact ARN. No wildcard covers
    two environments, so a dev function can never reach prod data.
  - **Leading keys.** A `dynamodb:LeadingKeys` condition limits each role to
    its own partitions: `api` reads `SCN#*`, `MODEL`, `CONFIG`, `JOB#*`,
    `AUDIT#*` and `MODELLOG`, and writes `SCN#*`, `MODEL`, `CONFIG` and
    `JOB#*`; `import` and `snapshot` / `compaction` touch only `SCN#*`, `MODEL`
    and (import) `JOB#*`; the garbage collector only reads.
  - **No role may hold `dynamodb:Scan`.** A scan has no leading key and so
    bypasses the condition. A synth test asserts that no statement grants it.
  - **The audit trail is write-protected from the API.** Only the projection
    consumer can write `AUDIT#*` and `MODELLOG`, so the API cannot forge or
    erase history.
  - **No application function can delete from the data bucket.** Only the
    garbage collector can (SP §7.2). The bucket is versioned, so even its
    deletes can be undone for 7 days.
- **`api` environment variables**, validated at startup:
  - `LOG_TABLE_NAME`, `DATA_BUCKET`, `IMPORTS_BUCKET`, and `SNAPSHOTS_BUCKET`
    (where compaction request markers go). Locally the in-memory stores need
    none of them.
  - `AUTH_MODE` (`session` | `dev`). `dev` is refused when
    `NODE_ENV=production`.
  - `SESSION_PUBLIC_KEY`, `ORIGIN_VERIFY_SECRET`, `APP_ORIGIN`.
  - `CUBE_MAX_SCENARIOS`, `SPREAD_MAX_LEAF_CELLS`.
- **`auth` environment variables:**
  - `GOOGLE_SECRET_ARN`, `SESSION_KEY_SECRET_ARN`.
  - `ACCESS_PARAMETER_PATH`. Locally, the `ALLOWED_EMAILS` and
    `ADMIN_EMAILS` env vars are used instead.
  - `APP_ORIGIN`.
- **Later releases (proposed, §18):**
  - The WebSocket `$connect` authorizer verifies the session JWT and the
    allowlist (D12); messages carry no values; a connection can subscribe only
    to scenarios it may read. The `fanout` role reads the stream, and reads and
    writes `CONN#*` only, with no `dynamodb:Scan`.
  - The `JOBINDEX` partition is added to the `api` role's leading keys.
  - Idempotency commit ids are hashed with the user, so one user cannot replay
    another's result.
  - Formulas are parsed into an AST and evaluated by the server's own code:
    no `eval`, no user code (length and depth caps), like aggregators (§6.2).
  - Forecast methods come from a registry, like aggregators.
  - Chart, pivot, collapse and conditional-formatting state is view state in
    the browser and reaches no server.
- Structured logs never contain cell values. The log's audit rows are the value
  audit trail. Model changes are logged with the user and a diff summary
  (the change record on `MODEL/HEAD`, projected to `MODELLOG`).

---

## 15. Hosting and deployment (AWS, serverless)

**Design goal: no compute charges while the app is idle.** When nobody is
using DemandPro, the only charges are storage and a few fixed per-resource
fees, about USD 1.5–2.5 per environment per month (§15.6). Everything that
bills by the hour is excluded: NAT gateways, interface endpoints, load
balancers, provisioned databases and tables, containers, and (by default)
WAF.

### 15.1 Architecture

```
Browser ──HTTPS──▶ CloudFront  (demandpro.rpillai.dev; ACM cert in us-east-1)
                     │  /*       → S3 web bucket (Origin Access Control; SPA assets)
                     │  /auth/*  → API Gateway HTTP API → auth Lambda
                     │  /api/*   → API Gateway HTTP API → api Lambda
                     ▼
 auth Lambda  ──▶ Google OAuth (internet) · SSM allowlists · Secrets Manager
 api Lambda   ──▶ DynamoDB log table (on demand): scenario logs, model head,
              │   audit, import jobs
              └─▶ S3 data bucket: model documents, bases, large deltas
 import Lambda      ◀── S3 ObjectCreated on imports/
 compaction Lambda  ◀── S3 ObjectCreated on compaction-requests/
 snapshot Lambda    ◀── S3 ObjectCreated on snapshot-requests/ (legacy markers)
 projection Lambda  ◀── DynamoDB Streams of the log table
 gc Lambda          ◀── once a day: retires and deletes unreferenced blobs
 dr-bundle          ◀── once a day: Step Functions + Lambda, copy to us-east-1
```

Every Lambda runs **outside any VPC** and reaches DynamoDB and S3 through
their public endpoints (accepted 2026-12-20, SP §18). There is no Network
stack.

| Component | Service | Charge while idle |
|---|---|---|
| Web assets | S3 + CloudFront | ~0. Charged per request and per GB served. |
| API routing | API Gateway HTTP API | 0. USD 1.00 per million requests. |
| Compute | Lambda (Node.js 22, ARM64) | 0 |
| Data | DynamoDB, one **on-demand** table per environment (`demandpro-<env>-log`): TTL on `ttl`, a `NEW_IMAGE` stream, point-in-time recovery | Storage only |
| Blobs, imports | S3: the data bucket (model documents, bases, large deltas; versioned), imports, and request markers | Storage only |
| Secrets | Secrets Manager (Google client, session signing key, origin-verify header) | USD 0.40 per secret |
| Access lists | SSM Parameter Store (standard tier) | 0 |
| DNS | Route 53 hosted zone | USD 0.50 per zone |
| Logs and metrics | CloudWatch Logs with Embedded Metric Format | Per GB ingested; ~0 while idle |

**Lambdas** (`DemandProFunction`, one `live` alias each):

| Lambda | Started by | Purpose |
|---|---|---|
| `api` | API Gateway (`/api/*`) | The Fastify app (§8) |
| `auth` | API Gateway (`/auth/*`) | Google sign-in (§15.4) |
| `import` | S3 `ObjectCreated` on `imports/` | Import jobs (§5) |
| `compaction` | S3 `ObjectCreated` on `compaction-requests/` | Folds a scenario's log into a new base (§6.4) |
| `snapshot` | S3 `ObjectCreated` on `snapshot-requests/` | Compacts the scenario a legacy marker names. Cube snapshots no longer exist. |
| `projection` | DynamoDB Streams | Writes the `AUDIT#` and `MODELLOG` items (§8.5) |
| `gc` | EventBridge, daily | Blob garbage collection (SP §7.2) |
| `dr-bundle` | Step Functions, daily | Steps of the DR bundle (§15.11) |

**Network:**
- No VPC, no NAT gateway, no interface endpoints. Nothing in the design needs
  one: every call is to a public AWS endpoint, over TLS and signed with the
  function's IAM role.
- Presigned S3 URLs are signed locally with the function's credentials.
- Anything that needs the internet or other AWS APIs (Google OAuth, SSM,
  Secrets Manager) lives in the `auth` Lambda, as before.
- The old VPC added nothing measurable to a cold start (init 104 ms outside
  against 112 ms inside at p50, SP §18.2), so leaving it saves complexity, not
  time. Access control is by IAM: see §14.

### 15.2 How the application runs on Lambda

- **One codebase.** The API stays a Fastify app. `@fastify/aws-lambda`
  adapts it to Lambda, and the same app runs as a plain HTTP server
  locally.
- **Cube cache per Lambda instance.** Every warm `api` instance holds its own
  replica of each scenario's cube (§6.3). The log in DynamoDB, with the S3
  blobs it names, stays the only source of truth, so any number of concurrent
  instances is safe (the protocol is in §6.4):
  - Every committed change is a log entry at the next version. The newest
    entry is the scenario's version.
  - On each request, the instance reads the log tail (one strongly consistent
    query). If it is behind, it applies the entries after its version, in
    pages of 100, fetching their blobs first.
  - An edit syncs to the tail, computes the spread
    on that state (until #300, after checking `expectedValue`), then commits with a conditional put on the next version.
    A lost race replans on the state that now includes the winner, so
    conflicts and spreads are always computed on current data.
  - If the model version has changed, the replica **rebases** onto the new
    model document (§6.4) instead of reloading from scratch.
- **Cold start from a base.** Rebuilding a cube from the whole log on every
  cold start would be too slow.
  - Each scenario has a **base**: its whole state at one version, in S3 at
    `bases/<scenario>/<epoch>-<version>-<writeId>.bin`. The item
    `SCN#<scenario>` / `BASE` points at the latest one.
  - A base is a manifest plus the per-cube snapshot format: a header (row ids,
    week ids, measure ids, intersection order), one gzip (level 1)
    `Float64Array` per measure, the holds, and the value-count section (§4.3).
  - On cold start, the instance reads the model document and the base pointer,
    downloads the base, and applies the entries after it. About 1.5 s for a
    base at the scale target (SP §15.4).
  - **Who writes bases:**
    - The `compaction` Lambda folds a scenario's log into a new base. It
      advances the base pointer (forward only) and sets a 3-day TTL on the
      entries below the base. The newest entry always stays.
    - An `api` instance whose catch-up applied more than 100k cells drops a
      small marker object under `compaction-requests/`, at most once a minute.
      The S3 event starts the `compaction` Lambda, so no Lambda-invoke
      endpoint is needed. Markers for the same scenario collapse into one
      compaction.
    - Large imports and scenario copies write their base themselves.
    - Writes use S3 conditional puts (`If-None-Match`) under a fresh `writeId`,
      so concurrent writers cannot clobber each other and a key is never
      reused, even after a point-in-time restore of the table.
  - **Retention and garbage collection:** unlike the old snapshots, bases
    and large deltas hold unique data. They are never expired by a lifecycle
    rule. The daily `gc` Lambda tags a blob nothing references, and deletes it
    only 16 days after it was retired (the 14-day restore window plus 2 days of
    margin). The bucket is versioned and keeps noncurrent versions 7 days
    (SP §7.2).
- **No connections.** There are no connection pools to size or release. The
  Lambdas call DynamoDB and S3 over HTTPS with their IAM roles.
- **Timers.** Two daily schedules exist (the `gc` Lambda and the DR bundle,
  §15.11). Both touch only storage that bills by use, so neither costs
  anything noticeable while the app is idle, and the DR bundle skips a day on
  which nothing changed.
- **Imports:**
  1. The browser uploads with a presigned PUT to `imports/<jobId>/<file>.csv`.
  2. The S3 event starts the import Lambda.
  3. The Lambda claims the job with a lease, validates the file in memory
     against the model document, applies members and intersections as a model
     change, and commits values as one `base` entry per scenario (§5). It
     records progress per scenario on the job item.
  4. The UI polls `GET /admin/imports/:id`.

  The import Lambda can run for at most 15 minutes, and the upload is capped at
  500 MB (§8.1). The importer checks the file size before it starts and reports
  the limit, asking for very large value files to be split. A timeout is
  resumable, because each scenario commits separately. The storage design
  itself has room beyond that cap: a 6 GB file (about 10M lines) took about
  6.5 minutes of the 15 in the estimate of SP §15.3.
- **Format numbers replace migrations.** The stores have no shared schema:
  every log entry, base and model document is written whole by one version of
  the code.
  - **Every stored object carries a `format` number.** A reader accepts the
    current format and the one before it, and refuses anything else with a
    clear error.
  - **A new format ships in two releases.** The first reads both formats and
    still writes the old one. The second, deployed only once the first is live
    everywhere, writes the new one. Rolling back the second release is then
    always safe, because the first reads what it wrote.
  - **Old formats retire on their own.** Compaction rewrites bases, the next
    model change rewrites the document, and entries below a base expire after
    3 days.
  - Exceptional backfills run as a one-off invocation of the import or
    compaction Lambda, never as a pipeline step.

### 15.3 Cold starts: the "loading" experience

The first request after an idle period goes through these steps. Nothing
pauses while the app is idle, so there is nothing to resume (SP §18.2):

| Step | Typical duration |
|---|---|
| Lambda init (`api`, 2,048–3,008 MB) | about 0.6 s (p50 575 ms in prod over 30 days) |
| Model document: fetch from S3 and load | about 25 ms to fetch, a few ms to load at the scale target (SP §13.1) |
| One scenario's base: download and decode | about 1.5 s at the scale target |
| Catch-up on the entries after the base | Depends on edits since the last compaction; a catch-up past 100k cells requests a compaction |
| **First request after idle** | **about 2 s** |
| Later requests (warm) | §12 budgets apply |

- `GET /api/health` returns `503 { status: "resuming" }` only while a cube is
  loading. It reads `MODEL/HEAD` (one read) and never waits for a database.
- The SPA shows a short "Loading DemandPro…" screen and retries with backoff
  for up to 20 s before it shows an error with Retry.
- AWS keeps Lambda instances warm for a few minutes after use. This is not
  guaranteed, and nothing in the design depends on it.
- The old backend made the same request take about 22 s in prod (78 s once),
  because Aurora had to resume from zero. That wait, and the connection
  handling that let it pause, are gone.

### 15.4 Authentication (Google, via the auth Lambda)

The auth Lambda reaches Google, SSM and Secrets Manager over the public
internet, without any paid endpoints.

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

| Resource | prod | dev |
|---|---|---|
| `api` Lambda | 3,008 MB (~1.7 vCPU), ARM64, 29 s timeout, reserved concurrency 10 | 2,048 MB, concurrency 3 |
| `auth` Lambda | 256 MB, 10 s, concurrency 5 | 256 MB, concurrency 2 |
| `import` Lambda | 3,008 MB, 15 min, concurrency 1 | same |
| `compaction` Lambda | 3,008 MB, 5 min, concurrency 2 | 2,048 MB, concurrency 1 |
| `snapshot` Lambda (legacy markers) | 3,008 MB, 5 min, concurrency 2 | 2,048 MB, concurrency 2 |
| `projection` Lambda | 512 MB, 1 min, concurrency 2 | 512 MB, concurrency 1 |
| `gc` Lambda | 512 MB, 15 min, concurrency 1 | same |
| `dr-bundle` Lambda | 1,024 MB, 15 min | same |
| API Gateway throttling | 50 rps steady, burst 100 | 20 / 40 |
| Log table | DynamoDB on demand, AWS-managed encryption, stream `NEW_IMAGE`, TTL on `ttl`, deletion protection | same, without deletion protection |
| Table backups | Point-in-time recovery, 14 days | 14 days |
| Log retention | 30 days | 7 days |

- **No provisioned concurrency.** It would bill while idle.
- **Reserved concurrency** caps the worst-case Lambda spend. It also bounds
  how many instances load a cube at once.
- **No capacity to plan.** The table is on demand, so there are no read or
  write units to size, and DynamoDB replicates across 3 AZs by itself. There
  is no writer instance that can fail.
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

These are list-price estimates, to be checked in the AWS Pricing Calculator.

| Scenario | Estimate |
|---|---|
| **Idle month**, per environment: 3 secrets USD 1.20, the table's point-in-time recovery, live bases and the DR bucket about USD 0.10 (SP §7.5), web assets in S3 under USD 0.10, plus about USD 1 of alarms in prod only. No new hosted zones: records go into the existing `rpillai.dev` zone (§15.14). | **≈ USD 1.5–2.5 per environment**, about USD 4 for both |
| **Typical prod month**: 5 planners, about 4 active hours a day, 22 days, about 1,000 edits a day, a table of about 0.2 GB and 3–5 scenarios with bases of about 100 MB. Storage, point-in-time recovery, blob garbage collection and the DR bundle come to about USD 1.25 (SP §7.5). Add the secrets (USD 1.20), the alarms (about USD 1) and Lambda, API Gateway and CloudFront, which stay mostly within the free tier or under USD 3. | **≈ USD 4–7** |
| Heavier use | Grows with requests and Lambda run time, not with hours awake: nothing bills by the hour. The variable parts are Lambda GB-seconds, API Gateway requests and DynamoDB requests (one `PutItem` per edit and about 2 reads). |

**Later releases (proposed, #217).** Live editing adds no idle cost: API
Gateway WebSocket pricing is per message (USD 1.00 per million, 32 KB units)
and per connection minute (USD 0.25 per million). For the typical month above
(5 planners, 4 h a day, 22 days: about 26,400 connection minutes, and 22,000
edits pushed to about 4 other users: about 90,000 messages, plus heartbeats)
that is **under USD 0.25**, plus the `fanout` Lambda's free-tier invocations
and a few extra DynamoDB writes for connections. A forecast run is a few
Lambda minutes at 2 GB (well under USD 0.05) and writes one base per
scenario (§7.5 of the storage protocol). Separate accounts add no idle cost of
their own: the per-environment secrets (USD 1.20) already exist, and a
cross-account DNS role and Budgets are free. Charts, collapse, conditional
formatting and the Imports page add no cost.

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

| Stack | Region | Contents |
|---|---|---|
| `CertStack` | us-east-1 | ACM certificate for the environment's hostname. CloudFront requires certificates in us-east-1. |
| `DataStack` | us-west-2 | The DynamoDB log table `demandpro-<env>-log` (on demand, TTL on `ttl`, a `NEW_IMAGE` stream, 14-day point-in-time recovery, AWS-managed encryption, deletion protection in prod). S3 buckets: `web`, `imports` (30-day lifecycle), `snapshots` (7-day lifecycle; holds only the compaction request markers) and `data` (versioned, for `models/`, `bases/` and `deltas/`; noncurrent versions expire after 7 days, current objects never expire). All buckets block public access and use SSE-S3. A context parameter `restoredTables` swaps in a table restored from a point in time (SP §7.3). |
| `DrBucketStack` | us-east-1 | The environment's DR bucket (`demandpro-<env>-dr-<account>`), which receives the daily DR bundle (§15.11). |
| `AppStack` | us-west-2 | Lambdas (`api`, `auth`, `import`, `snapshot`, `compaction`, `projection`, `gc`, `dr-bundle`) with a `live` alias each. HTTP API, CloudFront distribution and OAC, Route 53 alias records, S3 event notifications, the stream event source of `projection`, the daily schedules of `gc` and `dr-bundle`, SSM access parameters (created empty and retained), secrets. |
| `ObservabilityStack` | us-west-2 | Dashboard, alarms, SNS topic, budgets |
| `DeployAccessStack` | us-west-2 | Shared by all environments: the deploy role and the read-only diff role (§15.9). It **imports** the account's existing GitHub OIDC provider and never creates or deletes it. |

There is no network stack: no VPC, subnets, gateway endpoints or security groups.

**Lambdas arrive in stages.** `AppStack` defines a Lambda only once its code
exists, so no stub handlers are ever deployed. Every Lambda comes from one
helper, `DemandProFunction`, which gives it a `live` alias, reserved
concurrency, a dedicated role and environment-scoped IAM. The Lambdas were
added over the project:
- `api` (the Fastify app behind `/api/*`);
- `auth` and the CloudFront `/auth/*` behaviour;
- `import` and its S3 notification on `imports/`;
- `snapshot` and its S3 notification on `snapshot-requests/`, which now
  compacts the scenario a marker names;
- `compaction` (notification on `compaction-requests/`), `projection`,
  `gc` and `dr-bundle`, with the log table and the data bucket.

**Environment isolation in a single account:**
- Every environment-specific stack is deployed once per environment, named
  `DemandPro-<env>-<Stack>`, for example `DemandPro-prod-Data`.
- Every resource name starts with `demandpro-<env>-`. Parameter and secret
  paths are `/demandpro/<env>/…` and `demandpro/<env>/…`.
- Every resource is tagged `demandpro:environment=<env>`.
- Each environment has its own log table, buckets, Lambdas, HTTP API and
  CloudFront distribution. **Nothing that holds data is shared between
  environments.**
- IAM grants are scoped to the environment's own resource ARNs. For
  example, a `dev` Lambda's role can never read `demandpro-prod-*` buckets,
  prod secrets or the prod log table.
- Prod stacks have termination protection. The prod log table has deletion
  protection, and prod buckets, the table, parameters and secrets are
  retained on stack deletion.
- **CDK bootstrap:** the account is already bootstrapped (`CDKToolkit`) in
  us-west-2 and us-east-1; `CertStack` deploys to us-east-1. DemandPro
  reuses the existing bootstrap and doesn't re-bootstrap.

- AWS-managed KMS keys are used throughout, which avoids the USD 1 per month
  charge for each customer-managed key.
- IAM is least-privilege, within each environment (§14, SP §18.3). The
  statements come from one module, `infra/lib/log_access.ts`:
  - **DynamoDB:** every statement names the environment's own table by exact
    ARN and carries a `dynamodb:LeadingKeys` condition, so a function reaches
    only its own partitions. No role holds `dynamodb:Scan`. Only the
    projection consumer can write `AUDIT#*` and `MODELLOG`.
  - **`api`** reads `bases/`, `deltas/` and `models/` and puts `deltas/` and
    `models/` in the data bucket. It can read and write `imports/*`, and put
    request markers under `compaction-requests/`.
  - **`import`** reads `imports/*` and reads and puts the three blob prefixes.
  - **`snapshot` and `compaction`** read the three blob prefixes and put
    `bases/`.
  - **`projection`** reads `deltas/` (large audit batches). **`gc`** lists,
    reads, tags and deletes on the three blob prefixes and never touches an
    item. **`dr-bundle`** reads the blob prefixes and writes the DR bucket.
  - **No application function has `s3:DeleteObject` on the data bucket**; only
    `gc` does.
  - Only `auth` can read the SSM access parameters and the secrets.

### 15.9 Deployment pipeline (GitHub Actions)

1. **PR:** typecheck, lint, tests (§13), `cdk synth`, and `cdk diff` against
   dev using the read-only diff role.
2. **Merge to `main`, deploy to dev:** the job runs on `main` without a
   GitHub Environment, so its OIDC subject is `ref:refs/heads/main`.
   - Build the web app (Vite) and the Lambda bundles (esbuild, ARM64).
   - `cdk deploy`, with every alias pinned to the version it points at now, so
     traffic does not move yet.
   - Publish new Lambda versions and shift the `live` aliases. There is no
     migration step: stored objects carry a format number instead (§15.2).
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
   automatically, as soon as the dev deploy and smoke test have passed. There is no manual approval (#90) and no staging environment
   (#83).
4. **Zero downtime:**
   - Alias shifts are atomic. Old Lambda instances drain on their own.
   - Old and new instances can safely run side by side, because every cube is
     a replica of the log and the protocol of §6.4 is safe across any number
     of instances.
   - Old code can briefly run against data the new code wrote, so a new
     stored format ships in two releases (§15.2): the first reads both
     formats and writes the old one, and the second writes the new one.
5. **Rollback:** shift the aliases back to the previous version, and restore
   the previous web assets, which are kept under their build-SHA prefix.
   Only the last 3 releases before the current one can be restored: older
   Lambda versions are deleted, and the rollback refuses such a release
   before it moves any alias. Data is never rolled back by a rollback:
   rolling back the second release of a format change is safe because the
   first release reads what it wrote.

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

- **Alarms:**
  - Lambda error rate above 1% over 5 minutes.
  - API Gateway 5xx.
  - Warm p95 latency above 1 s. Requests served while a cube loads are
    excluded using a metric dimension.
  - Any Lambda throttle, meaning the concurrency cap was hit.
  - Import failures.
  - DynamoDB `ThrottledRequests` and `SystemErrors` on the log table.
  - The projection lag: the stream's `IteratorAge` above 5 minutes, which
    means the audit trail and history trail the table.
  - Budget threshold reached.
- **Dashboard:**
  - Requests and latency.
  - Cold starts (`InitDuration`).
  - Base load time.
  - Catch-up rows per request.
  - Spread durations.
  - The log table's throttled requests.
- **How metrics are emitted:** all custom metrics are written with CloudWatch
  Embedded Metric Format through the logs, so no function needs a CloudWatch
  API call.

### 15.11 Backup and disaster recovery

- **RPO:** 5 minutes, using point-in-time recovery (PITR) of the log table.
  The restore window is 14 days.
- **RTO:** 2 hours. `RestoreTableToPointInTime` creates a new table, and
  takes at least 20 minutes whatever the size. Then re-apply what a restore
  does not carry over (TTL, the stream, PITR, deletion protection, tags),
  run the read-only **reference check** (every base pointer and entry names a
  blob that exists), and point `DataStack` at the new table with the
  `restoredTables` context parameter. Every Lambda instance starts cold, so no
  cube from the old timeline survives. No S3 action is needed. The audit
  trail is in the same table, so it is restored to the same moment as the
  values, and edits after that moment are lost together with their audit
  rows. The steps are in `design/dr-runbook.md`.
- **Blobs survive a restore.** S3 now holds unique data: bases and large
  deltas exist nowhere else. A blob is therefore never deleted by a lifecycle
  rule. The daily `gc` Lambda records when a blob stopped being referenced
  and deletes it only 16 days later (the 14-day window plus 2 days of margin),
  so a table restored to any moment inside the window finds every blob it
  names (SP §7.2). The data bucket is versioned, and a mistaken delete can be
  undone for 7 days.
- **Keys are unique per write.** A restore reuses versions, so a blob key
  carries a fresh `writeId` and never just a version (SP §7.3).
- **Second region:** a **daily DR bundle** in `us-east-1`, built by a Step
  Functions state machine (`demandpro-<env>-dr-bundle`, about 10:23 UTC) in
  every environment:
  1. Skip the day if no scenario tail and no model head moved.
  2. Export the table to the DR bucket (`ExportTableToPointInTime`, which uses
     no table capacity).
  3. Copy every blob the export references that is not yet there. Keys are
     immutable, so the copy is incremental.
  4. Write `bundles/<T>/manifest.json` **last**. A bundle without a manifest is
     incomplete and is never restored.
  5. Keep the last 7 bundles.

  A region-loss restore imports the newest complete bundle into a new table in
  `us-east-1`, deploys the stacks there and runs the reference check. The RPO
  is up to 24 hours, as before. The RTO is bounded by deploying the whole app
  in a new region, including the identity and secrets setup of §15.4. The
  copy stays within the US. us-east-1 is already used for the CloudFront
  certificates, so the app only ever deploys to us-west-2 and us-east-1.
- **Cost** (SP §7.5): the storage-side items of a typical prod month, point-in-time
  recovery, blobs kept for 16 days, the DR export and the DR bucket,
  come to about USD 1.25 (about USD 0.10 in an idle month). A restore costs
  USD 0.15 per GB, about 3 cents here.

### 15.12 Local development

`pnpm dev` runs the Fastify API as a plain HTTP server on in-memory stores
(the log, the blob store, the audit trail, reasons and import jobs) and seeds
the demo model when it starts (about 400,000 values from
`tools/datagen/fixtures/small`, a few seconds), so there is nothing to
install and nothing to migrate. The data is gone when the server stops.
`DEMANDPRO_SEED=off` starts it empty. Vite proxies `/api` and `/auth` to the
API, and `AUTH_MODE=dev` uses a fixed user. Imports go through a local upload
endpoint (`PUT /api/admin/imports/:id/upload`), which runs the same import
service the Lambda uses.

With `DEMANDPRO_DYNAMODB_URL` set, the same server keeps the log, the audit
trail, reasons and import jobs in a table on DynamoDB Local instead
(`DEMANDPRO_LOG_TABLE`, default `demandpro-local-log`, created when missing)
and the blobs on local disk (`DEMANDPRO_BLOB_DIR`, default `.local/blobs`), so
the data survives a restart. The E2E acceptance suite runs it this way.

`pnpm db:up` starts **DynamoDB Local** (`amazon/dynamodb-local`, host port
8001, data in a Docker volume) with Docker Compose, for the store contract
tests and the E2E acceptance suite (§13). They start a container of their own when it is not running,
and skip when Docker is not available. `pnpm db:seed` seeds a deployed
environment instead: set `LOG_TABLE_NAME`, `DATA_BUCKET` and AWS credentials.
It writes only into an environment without a model. `--replace` puts the
fixture in as a new model version instead: every id follows on from the old
document's `nextId`, so the old scenarios, whose logs stay, are never reused,
and the switch is conditional on the head version read at the start.
DynamoDB Local matches AWS for conditional writes, 100-item transactions,
strongly consistent queries and pagination. It has no point-in-time recovery,
exports, IAM or throttling, and it never deletes expired items.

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

Each item is a GitHub issue in `rakeshsasidharan/demand-pro`, created on
2026-11-27. **Item numbers equal GitHub issue numbers (#1–#44).** Each issue
has its own acceptance criteria and tests and is built on its own branch.
When an issue and this list disagree, the issue is authoritative.

**Later releases.** The features for releases 2 and 3 are defined in product
spec §17 and designed in §18 (decisions D32–D44). #217 did that work. Release 2
has build issues in Phase 12 below. Release 3 has none yet: its issues are
written after release 2 is built and the product owner has answered product
spec §15 items 22–37.

**Later changes.** Issues 1–44 below keep their original titles, which describe
the first backend (a relational database, a migration runner and a database
resume). Several were later superseded by #140–#155, which moved the backend to
a DynamoDB log plus immutable S3 blobs (see Phase 10 below):
- #11 (schema and migrations) by #142–#144 and #147: the model document, the
  validators and format numbers;
- #13 and #40 (staging-table imports and the `import_job` table) by #149;
- #37 (CDK stacks with Network and Aurora) by #141, #152 and #153;
- #38 (the `migrate` Lambda in the pipeline) by #152;
- #41 (AWS Backup copy) by #151;
- #43 (cube snapshots and catch-up from the database) by #146 and #148;
- #44 (health `resuming` on a database wake-up, `pg` idle release) by #145 and
  #152.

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

**Phase 10 — S3 + DynamoDB backend** (added 2026-12, replaces the database backend)
140. `[FEATURE]` S3 blob store adapter and format numbers on stored objects
141. `[FEATURE]` Infrastructure for the new backend: DynamoDB table, data bucket and least-privilege roles
142. `[FEATURE]` Model document: format, loading, indexes and validators
143. `[FEATURE]` Model changes on the model document: dimensions, levels and members
144. `[FEATURE]` Model changes on the model document: cubes, measures, worksheets, time and scenarios
145. `[FEATURE]` Read service on the model document
146. `[FEATURE]` Cell query, edit and holds on the scenario replica
147. `[FEATURE]` Override reasons, audit projection consumer and history on DynamoDB
148. `[FEATURE]` Compaction in the snapshot Lambda
149. `[FEATURE]` Imports on the new stores
150. `[FEATURE]` Blob garbage collector Lambda
151. `[FEATURE]` Daily DR bundle in us-east-1 and the restore runbook
152. `[FEATURE]` Switch the app to the S3 + DynamoDB backend
153. `[FEATURE]` Decommission PostgreSQL, Aurora and the VPC
154. `[FEATURE]` Support tooling: scenario dump to CSV and DuckDB queries over the export
155. `[FEATURE]` Update the tech spec for the S3 + DynamoDB backend

**Phase 11 — Attribute dimensions** (added 2026-12-30, #225; D27–D31)
225. `[FEATURE]` Attribute dimensions and worksheet rows grouped by any attributes (this spec work)
227. `[FEATURE]` Attribute dimensions: domain types, model document format and tree conversion
228. `[FEATURE]` Cube, spread, cell query, edit and holds on attribute row paths
229. `[FEATURE]` Admin API for attributes and main items, and the main items import file
230. `[FEATURE]` Row projection grouped by attributes with one row depth, search and filters
231. `[FEATURE]` History on grouped rows with the whole edit and the row's share
232. `[FEATURE]` Worksheet page with rows grouped by attributes
233. `[FEATURE]` Admin pages for attribute dimensions, main items and worksheet rows
234. `[FEATURE]` Acceptance suite and benchmarks for attribute dimensions
226. `[FEATURE]` Attribute value lists: view and edit each attribute's codes and descriptions, with separate value files (later)

**Phase 12 — Release 2** (added by #217; D32–D34, D38; P2. #288–#291 moved out on 2027-01-01 and are P3: D36 to release 3, D37 to a later release; do not start a feature before its product spec §15 questions are answered)
280. `[FEATURE]` Live editing: WebSocket API, connection registry and version push
281. `[FEATURE]` Live editing: the web client applies pushes and shows remote edits
282. `[FEATURE]` Live editing: presence of other users on the worksheet
283. `[FEATURE]` Import job list endpoint for the Imports page
284. `[FEATURE]` Admin › Imports page (`/admin/imports`)
285. `[FEATURE]` Idempotency keys: the HTTP layer reads them and replays a landed commit
286. `[FEATURE]` Idempotency keys: the web client sends a key per batch and reuses it on retry
287. Withdrawn (D35): collapsible measure rows are not wanted. The issue is closed as not planned.
288. `[FEATURE]` Conditional formatting: rules in the measure model and the admin form
289. `[FEATURE]` Conditional formatting: worksheet rendering and legend
290. `[FEATURE]` Measures without time: model, storage format, cube and spread
291. `[FEATURE]` Measures without time: cell API, worksheet display and editing
292. `[FEATURE]` Charts for a worksheet selection
298. `[FEATURE]` Idempotency keys: writers store the reply and the switch is turned on
299. `[FEATURE]` Imports: cancel a running job, undo what it landed, and re-run a failed job
300. `[FEATURE]` Last write wins: remove the expected-value check from cell edits

**Priorities.** Issues carry a `priority: P0`–`priority: P3` label. The issue
routine works in priority order, then by issue number, and only on issues whose
"blocked by" links are all closed or have an open PR to stack on.

| Priority | Issues |
|---|---|
| P0 | #101, #102, #103, #115, #116, #225–#234 (Phase 11) |
| P1 | #10, #23, #104, #105, #107, #112, #114, #117, #118, #119 |
| P2 | #24–#29, #33, #34, #106, #280–#286, #292, #298–#300 (Phase 12) |
| P3 | #288–#291 (moved out of release 2) |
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
| #225 | none | | #227 | #225 |
| #228 | #227 | | #229 | #227 |
| #230 | #227 | | #231 | #228 |
| #232 | #228, #229, #230 | | #233 | #229 |
| #234 | #231, #232, #233 | | #226 | #225, #229, #233 |
| #280 | none | | #281 | #280 |
| #282 | #280, #281 | | #283 | none |
| #284 | #283, #299 | | #285 | none |
| #286 | #285, #298 | | #287 | withdrawn |
| #288 | none | | #289 | #288 |
| #290 | none | | #291 | #290 |
| #292 | none | | #298 | #285 |
| #299 | #283 | | #300 | #298 |

**Critical path:**
- **Backend:** #1 → #2 → #4 → #8 → #11 → #14 → #15 / #43 → #18 → #27
- **Frontend:** #101 → #102 → #10 (needs product-owner sign-off) → #23 (also needs #103) → #27 → #106
- **Overrides:** #101 → #104 → #105 → #106
- **Attribute dimensions:** #225 → #227 → #228 / #230 → #232 → #234
- **Release 2:** the chains are independent: #280 → #281 → #282, #283 → #299 and #283 → #284 (with #299), #285 → #298 → #286 and #298 → #300. #292 stands alone. #287 is withdrawn. #288 → #289 (release 3, after formulas) and #290 → #291 (a later release, more specification required) are not release 2.

#37 (infrastructure) can start in parallel right after #1. It must be done
before anything is deployed to prod.

---

## 17. Risks

| Risk | Mitigation |
|---|---|
| A large aggregate spread (for example "All" × Year) touches millions of cells | Size cap, a dry-run count in the confirmation popover, and one delta log entry whose payload goes to S3 when it is over 64 KiB. A 500k-cell spread took 148 ms in the spike (SP §1). |
| Users find proportional spread surprising on sparse or zero data | Explicit fallbacks (D1a), a confirmation that shows the leaf count, and an audit row on every edit |
| Model changes invalidate live data | D16 guards (against the value-count index), additive time regeneration, and a rebase of every cube onto the new model document |
| Mixed-rule aggregation is slow | Fast path for uniform rules, caching of the general path, benchmark gate |
| Row projection over 10 row attributes is slow with large intersection sets | Sorted row tuples with contiguous runs per row (§9.1), memoization, incremental-splice fallback |
| Attribute scopes are not contiguous, so scope resolution and invalidation are slower than the old leaf ranges | Value postings with the shortest list first, a scope cache keyed by sorted steps, and a conservative O(path) overlap test (§6.3), all measured by the Phase 11 benchmark |
| The conversion of an existing model (§4.6) loses something an admin relied on | It keeps every value and hold, and its change summary lists everything it dropped or cut; it is tested on the hardware demo model before it runs in prod |
| No grid handles multi-band headers or a nested tree well | Bands and tree are computed outside the grid, with a fallback custom header strip |
| Canvas grid accessibility | Scored in the proof of concept, with RevoGrid as the alternate |
| About 2 s wait for the first request after idle (Lambda init, model document and one base) | "Loading" screen with automatic retry. Nothing pauses, so there is no resume to wait for. |
| Cube catch-up is slow after a burst of edits on another instance | Catch-up reads the log entries after the replica's version. A catch-up past 100k changed cells requests a compaction, which folds the log into a new base. |
| Edits are held while an admin changes the model, and a crashed change blocks them | The hold is about 0.2–0.3 s for a typical change. It is bounded by the 30 s freeze lease, and clocks never decide safety, only when an abandoned freeze stops blocking. An edit that waits longer than 5 s gets a retryable `409 model_changing`. |
| A lost or ambiguous write, or a table restored to an earlier moment, could apply an edit twice or serve the old timeline | Commit ids, read-back of every version an attempt may have landed on, blob keys that are unique per write, and cold instances after a restore. All checked by property tests that include restores (SP §4, §7.3, §9). |
| Blobs are the only copy of values: a delete could lose data | Only the `gc` Lambda can delete, only 16 days after a blob stopped being referenced, in a versioned bucket (SP §7.2), plus the daily DR bundle in us-east-1. |
| Audit history lags a commit by about a second, and imports into several scenarios are atomic per scenario only | Accepted (SP §11). The grid shows a user's own edit at once and the log is the complete trail. Import jobs are resumable and report each scenario. |
| Cube outgrows Lambda memory (3,008 MB account limit, #84) | About 5–6 times headroom over the scale target. Next step: ask AWS Support to raise the limit to 10,240 MB, about 20 times headroom. Beyond that, move the cube to a container service, accepting that it bills while idle. |
| Loss of the region | The daily DR bundle in us-east-1 (table export, referenced blobs and a manifest written last). RPO up to 24 hours (§15.11). |
| The app functions can reach the internet, because no Lambda is in a VPC | Accepted 2026-12-20: the old VPC did not block egress either (its S3 endpoint allowed every bucket). Roles stay least-privilege per environment and per function, with no `dynamodb:Scan` (§14). |
| Runaway traffic drives up the bill | Reserved concurrency, API Gateway throttling, Budgets alerts, and WAF available behind a flag |
| One account for all environments: a dev mistake could reach prod | Environment-scoped IAM on resource ARNs, `demandpro-<env>-` prefixes, no shared data resources, prod termination and deletion protection, and prod deploys only from `main` after the same build passed dev (§15.8, §15.9). Splitting into separate accounts later is possible, because stacks are already parameterized by environment. |
| CDK changes break other records in the shared `rpillai.dev` zone | The zone is referenced, never owned. The deploy role can only change records under `demandpro.rpillai.dev`. |
| Live push fails or lags (release 2) | Polling stays as the fallback and the reconciliation, so a lost socket costs latency and nothing else (§18.2) |
| Split weeks turn the time tree into a weighted graph and month edits touch neighbours (release 3) | The policy is explicit, stored values stay weekly, a month edit spreads only over whole-month weeks, and a benchmark gates the build (§18.12) |
| Reattribution makes group membership depend on the week (release 3) | Only reattributed items get per-week segments, the overlap test stays conservative, and the 50k benchmark runs with 2% reattributed (§18.14) |
| Import Lambda hits its 15-minute limit | The importer checks file size up front and asks for the file to be split |

---

## 18. Later releases: design (#217)

This section designs the features of product spec §17.3 (release 2) and §17.4
(release 3). Every decision here is **Proposed** (D32–D44, §3): it applies the
rules of the product spec's definition, and where a rule is a business
question it follows the proposed default in product spec §15 (items 11–37).
Nothing here changes what runs today. Release 2 has build issues (§16, Phase
12). Release 3 does not, yet.

The storage consequences are summarised in the storage protocol, §20. In short,
only three features touch values or the log: idempotency keys (a reply stored
in the delta), measures without time (a flat column, `week = null`) and
forecasting (a `base` entry like an import). Reattribution and split weeks
change how values are grouped, not where they are stored.

| Decision | Feature | Release | Product spec | UI spec | Build issues |
|---|---|---|---|---|---|
| D32 | Live editing together | 2 | §17.3.1 | §12.1 | #280, #281, #282 |
| D33 | Admin › Imports page | 2 | §17.3.2 | §10.10 | #283, #284, #299 |
| D34 | Idempotency keys | 2 | §17.3.3 | none | #285, #298, #286 |
| D35 | Collapsible measure rows | withdrawn | none | none | #287 (closed) |
| D36 | Conditional formatting | 3 (moved) | §17.3.5 | §12.3 | #288, #289 (P3) |
| D37 | Measures without time | later (moved; more specification required) | §17.3.6 | §12.4 | #290, #291 (P3) |
| D38 | Charts | 2 | §17.3.7 | §12.5 | #292 |
| D39 | Formulas | 3 | §17.4.1 | §12.6 | later |
| D40 | Statistical forecasting | 3 | §17.4.2 | §12.7 | later |
| D41 | Drag-and-drop pivot | 3 | §17.4.3 | §12.8 | later |
| D42 | Split-week allocation | 3 | §17.4.4 | §12.9 | later |
| D43 | Separate AWS accounts | 3 | §17.4.5 | none | later |
| D44 | Reattribution | 3 | §17.4.6 | §12.10 | later |

### 18.1 Release 2 build order

The chains are independent (§16 dependencies). Suggested order: idempotency keys
(small, no UI; the reader step first, the writer step one release later), the Imports
page with cancel and undo, charts, then live editing (most infrastructure).

### 18.2 Live editing together (D32)

**Transport choice.** Three options were weighed.

| Option | Latency | Idle cost | Fit |
|---|---|---|---|
| Faster polling of `/versions` (for example every 5 s) | 0–5 s | 0, but every open tab makes a request every 5 s: about 12 requests a minute a user | No new infrastructure. It is a request and DynamoDB read for every user every 5 s, even when nothing changes. It gives no presence. |
| **API Gateway WebSocket API** | under 1 s | 0 with no connections | Fits the serverless design and the `/ws` path in CloudFront. Pay per message and connection minute. Connections live at most 2 h and idle out at 10 min, so the client sends a heartbeat and reconnects. |
| Server-sent events from a Lambda response stream | under 1 s | A Lambda runs for every open stream | It bills compute while users idle and contradicts D18. Rejected. |

**Chosen:** the WebSocket API, with polling kept as the fallback.

**Model.** No change to the planning model. A connection is a table item:
`pk = CONN#<scenarioId>`, `sk = <connectionId>`, `user`, `worksheetId`,
`connectedAt`, `ttl` (2 h, refreshed by each heartbeat). Presence is the set of
these items for a worksheet. It is never written to the scenario log.

**Flow.**
1. The browser opens `wss://<host>/ws` (CloudFront forwards it to the WebSocket
   API, with the origin-verify header). The browser sends the session cookie on connect (the socket is under the app's own origin, and CloudFront forwards the cookie on the upgrade), and a Lambda authorizer verifies the session JWT in it and the allowlist (D12). No token goes in the URL, so none reaches a log. `subscribe { scenarioId, worksheetId }` writes
   the connection item and returns the current presence list.
2. The projection Lambda already reads the table's stream (§15.1). A second
   consumer, `fanout`, handles each new `V#` entry of kind `delta`, `base` or
   `thaw`. It queries `CONN#<scenario>` and posts `{ scenario, version, epoch,
   scopes }` to each connection through the management API, skipping the
   author's own connection. `scopes` lists the delta's changed scopes (paths and
   periods, at most 20; otherwise `"many"`). A `410 Gone` deletes the item.
3. The client applies the overlap test of §6.3 to its cache, refetches visible
   cells, and highlights the changed ones. It never trusts a push for values:
   values always come from `cells/query`, so a lost or duplicated push only
   costs latency.
4. Polling `/versions` stays (60 s and on focus). It runs alone while the
   socket is down and reconciles when it is up.

**Conflicts.** Decided 2027-01-01 (product spec §15, question 13): **last write wins**. An edit applies in the order the server receives it, and history shows both edits with each cell's previous value. The expected-value check is removed by #300, after the idempotency keys (#298). What live editing adds is the display: a cell being edited keeps its draft and shows the other user's value and name when a push lands (UI spec §12.1), so the author sees what saving will replace.

**Presence.** Worksheet-level: who has the worksheet open, by name, shown to every planner (answers 11 and 12). `presence` messages are
coalesced to one per user change per second.

**Storage protocol.** No effect. The `fanout` Lambda only reads the stream. The
connection items are in the `CONN#` partition, which no reader of the log
touches, and their `ttl` cleans them up.

**Performance.** A push reaches the client within about 1 s of the commit
(stream delivery is the bulk). Budget: commit to repaint p95 ≤ 3 s (§12).
Message size is under 2 KB. With 50 connections on a scenario, each commit is
50 posts from one Lambda invocation.

**Security.** §14: authorizer, no values in messages, least-privilege role, no
`Scan`. The socket shares the origin, so CORS stays off. Rate limits: the
`$default` route is throttled, and the client may send only `subscribe` and
`ping`.

**Cost.** §15.6: under USD 0.25 a month for the typical load, nothing idle.

**Risks.** The 2 h connection limit (reconnect), a burst of commits (one push
per stream batch, not per cell), and API Gateway WebSocket quotas (connection
rate of 500 a second per account by default, far above need).

### 18.3 Admin › Imports page (D33)

- **UI:** UI spec §10.10 (Imports) and §3.3.
- **API:** `POST /admin/imports` and `GET /admin/imports/:id` exist (#40, #149).
  New: `GET /admin/imports?limit&cursor`. The table has no index and no scan is
  allowed, so each job also writes an immutable `JOBINDEX` item
  (`sk = <createdAt>#<jobId>`, with type, file name and creator) in the
  transaction that creates `JOB#<id>`. The list queries that partition newest
  first and reads the current status of up to 100 jobs with `BatchGetItem`. A
  job that predates this gets an index item from a one-time backfill.
- **Model and storage:** the index item is the only addition. Scenario logs and
  blobs are untouched (SP §20).
- **Upload flow:** the page calls `POST /admin/imports`, PUTs the file to the
  presigned URL (browser progress), then polls the job every 2 s while it is
  `pending` or `running`. The report is the job's `report` (at most 200 issues).
- **Report file:** a job keeps its first 200 issues in the job item. The full list is written as a CSV object next to the uploaded file, and its key is stored on the job. `GET /admin/imports/:id/report.csv` returns it. The page shows 200 and says so.
- **Retention:** jobs and their `JOBINDEX` items are kept for ever (question 14).
- **Cancel and undo (#299):** `POST /admin/imports/:id:cancel` stops the job at the next safe point: the scenario being merged finishes or does not start, and no later one starts. For each scenario already landed, the undo writes one compensating entry (commit id `undo:<jobId>:<scenario>`) that restores the replaced values only in cells that still hold the imported value. A cell edited since keeps its value and is listed in the report. The undo may write to closed weeks, as the import did (D13). Job states add `cancelling`, `cancelled` and `partly_undone`. `POST /admin/imports/:id:rerun` creates a new job from the same file for a failed or cancelled job.
- **Performance:** one query and one batch read per page view. Negligible.
- **Security:** admin only (D12). `JOBINDEX` joins the `api` role's leading keys
  (§14). The presigned URL rules are unchanged (15 minutes, 500 MB).
- **Cost:** none to speak of.

### 18.4 Idempotency keys (D34)

- **Model:** none.
- **API:** `PATCH /cells` and `POST /holds` read `Idempotency-Key` (8–64 characters of
  `A-Za-z0-9_-`, a UUID per batch) and `If-Scenario-Version` (the last version
  the client saw). The commit id is `idem:<hash(user, key)>`: hashing with the user
  stops one user from replaying another's reply.
- **Lookup:** before planning (step 2 of §6.4), the server looks for the commit id
  in the replica's index of recent commit ids. If it is not there, it queries
  the log entries after `If-Scenario-Version`, up to 1,000 entries (10 pages),
  comparing `commitId`. Found: return the stored reply with
  `Idempotent-Replayed: true`. Not found: plan as a new request. This reads one
  partition by key range, so no index and no transaction are needed.
- **Reply:** the delta carries the reply it produced (`applied`, `rejected`,
  versions) and a hash of the request, which is how `422 idempotency_key_reused`
  is decided. It adds about 60 bytes per edit. Batches that wrote nothing have no
  entry and are recomputed, which gives the same answer.
- **Protocol effect (SP §20):** the delta's new optional fields need the
  reader-first rollout used for entry format 2: readers accept them first, and
  writers start to write them one release later. #285 ships the readers and a switch that is off; #298 turns the writers on.
- **Window:** a key works while its entry is in the log and within the bound
  (entries are kept at least 3 days after compaction, SP §7.1). After that a
  retry is a new request and applies again: the same absolute value, with a second history row.
- **Performance:** no cost on the first attempt. A retry reads at most 10 pages.
- **Security:** hashing with the user, no cross-user replay. Keys are not logged
  with values.
- **Cost:** none.

### 18.5 Collapsible measure rows (D35): withdrawn

The product owner does not want measure rows to collapse (2027-01-01). D5 stands:
measure rows are always visible. Nothing is built. The section number is kept
so references stay valid.

### 18.6 Conditional formatting (D36)

**Moved to release 3 (2027-01-01). More specification is required.** The product owner wants a rule to be a **formula** that switches a style on or off (so it can compare with a baseline, another measure or a percentage change), each rule to choose its level (leaf cells, totals or both), and the styles to stay a fixed named set. This waits for formulas (§18.9). The design below is the earlier release 2 proposal and is replaced when the feature is designed again.

- **Model:** the measure gets an optional `formatRules` (at most 5):
  `{ op: 'lt' | 'lte' | 'gt' | 'gte' | 'eq' | 'between' | 'empty', value?, valueTo?,
  style: 'positive' | 'warning' | 'negative' | 'info' | 'muted', label }`.
  Validators refuse more than 5, `between` with `value > valueTo`, and an unknown
  style. Old documents stay valid. Changing rules is a model change (§4.5) and
  D16 does not block it.
- **Evaluation:** on the client, on the displayed value (after rounding to the
  measure's precision) of every cell, first match wins. Null matches only
  `empty`. Styles map to theme tokens `--cf-*` (UI spec §12.3) that switch with
  dark mode. Each rule's label goes to the cell's accessible name, so colour is
  never the only cue.
- **API:** the measure routes carry `formatRules`. **Storage:** model document
  only (SP §20: no effect on the log).
- **Performance:** up to 5 comparisons per painted cell: no long task over 50 ms
  (§12). **Security and cost:** none.

### 18.7 Measures without time (D37)

**Moved to a later release (2027-01-01). More specification is required.** The product owner wants the general feature: a user defines a measure over **any combination of attributes** (its domain) and defines how it **aggregates over the attributes outside its domain**. A measure without time is one case. A value with no period is not locked by closed periods (question 20). The design below is the earlier narrow proposal and is replaced when the general feature is specified.

- **Model (§4.2):** a measure's dimension list may omit the time dimension. An
  override and its baseline must agree (D21). D16 blocks changing it while values
  exist.
- **Storage:** the cube keeps a flat value column (one slot per intersection)
  for each timeless measure, instead of `intersections × weeks`. In a delta, a
  change to one has `week = null`. In a base snapshot, a timeless measure has its
  own section. The snapshot format number goes up, readers first (SP §18.5).
  Model rebasing (§6.4) keys these values by intersection only.
- **Aggregation and spread (§6, §7):** aggregation over the other dimensions uses
  the measure's rules. Time is never aggregated. An edit spreads to intersections
  (D1 on the other dimensions) and never across weeks. Closed periods (D13) do
  not lock it (open question 20), and holds work on intersections.
- **API:** `periodId` may be `null` for such a measure in `POST /cells/query` and
  `PATCH /cells`; a value is returned once per path. History returns entries with
  `periodId: null`.
- **UI:** the value appears in every period cell, muted, with a "not by time"
  indicator (UI spec §12.4), as D15 does for a missing row dimension. Period
  total columns repeat it.
- **Import:** a values file omits the week column for these measures (§5).
- **Performance:** smaller than a timed measure (no weeks). **Security and cost:**
  none.

### 18.8 Charts (D38)

- **Model, storage, API:** none new. The panel reads the cell cache and calls
  `cells/query` for selected cells that are not cached.
- **UI:** UI spec §12.5. A selection becomes series (one per selected row and
  measure) × points (one per selected period). Limit 8 × 106. Line and column only.
  Two units use two y-axes (left and right); three or more units are refused with
  a message. Columns of different time levels: only the most detailed level is
  plotted, with a note of what was left out. Saving and sharing charts move to a
  later release (more specification is required).
- **Library:** shadcn Chart (Recharts), lazy-loaded so the worksheet's initial
  bundle grows by no more than 5 KB gzipped. Colours come from `--chart-1`–`--chart-5`
  (D19), then dash patterns. A table view gives the same data, and the chart has
  a text summary for assistive technology.
- **Performance:** ≤ 200 ms to draw (§12). **Security:** the chart shows only
  values the user can already see. **Cost:** none.

### 18.9 Formulas (D39)

- **Model:** a measure may have `formula: { expr: string, mode: 'leaf' | 'aggregate' }`
  in the model document, instead of storage. `expr` is parsed at load into an
  AST: numbers, `+ - * /`, parentheses, `[Measure code]` references, and the
  functions `ABS`, `MIN`, `MAX`, `IF(cond, a, b)` (open question 24). Caps: 1,000
  characters, depth 20. References must be to measures of the same cube; the graph
  must have no cycle. A referenced measure cannot be deleted (a D16 guard).
- **Evaluation:** in the cube, at query time, column-wise over the leaf vectors in
  scope. `leaf` mode evaluates per leaf cell, then aggregates with the
  measure's own rule (Revenue = Units × Price, summed). `aggregate` mode
  aggregates the inputs first, then evaluates (margin % = profit ÷ revenue). A
  null input gives null, and a division by zero gives null (open question 24).
  Inputs that are override measures use their effective values (D21).
- **Editing:** calculated measures are read-only: not editable, not spreadable, not
  holdable. Cell formulas are not designed (open question 22).
- **Storage protocol:** no stored values and no log entries: the formula is part of
  the model document, and changing it is a model change (freeze, prepare, switch).
- **API:** the measure routes carry `formula`; `cells/query` answers as for any
  measure. **UI:** UI spec §12.6.
- **Performance:** `leaf` mode touches every leaf in scope. At "All × Year" on the
  50k fixture that is about 2.6 million leaf evaluations per input, which must
  fit the cold budget (150 ms); the build issue measures it and adds a leaf
  vector cache if it does not. **Security:** the parser is the only entry point;
  no `eval`. **Cost:** CPU only.

### 18.10 Statistical forecasting (D40)

- **Model:** the baseline measure is unchanged (read-only, D21). A run is described
  by a job `JOB#<id>` with `type: 'forecast'`, the history measure, the target
  baseline measure, the method and its parameters, the horizon and the scenarios.
- **Methods:** a registry in `packages/forecast` (`(history, params) => forecast`),
  like aggregators (§6.2). Candidate methods are in open question 25. Each is
  deterministic for fixed input.
- **Run:** a `forecast` Lambda, started like the import Lambda (§5, lease and
  resume). It reads the scenario's state, forecasts each intersection, and writes
  **one `base` entry per scenario** with the commit id `forecast:<jobId>:<scenario>`
  and the user, exactly as an import does (D13, SP §15.3). Only open future
  weeks are written. Overrides and holds are untouched, so effective values change
  only under leaves with no override (D21). A series with too little history is
  skipped and listed in the report.
- **Protocol effect (SP §20):** the same as a values import: one `base` entry per
  scenario, atomic per scenario, resumable. If an edit lands during the merge, the
  run re-reads, as imports do.
- **API:** `POST /admin/forecasts`, `GET /admin/forecasts[/:id]`. **UI:** UI spec §12.7.
- **Performance:** a method at a few hundred microseconds a series gives 50k series
  in well under the 15 minute limit (budget ≤ 10 min, §12). **Security:** admin
  only, methods from the registry. **Cost:** under USD 0.05 a run (§15.6).

### 18.11 Drag-and-drop pivot (D41)

- **Model:** none on the server. The view state (D8) holds a layout: an ordered
  list of 1 to 10 row attributes, plus slicers `{ attributeId, valueId }`. The
  worksheet's `rows` (D28) stay the default and "Reset view" restores them.
- **Server:** scopes are already sets of attribute steps (§6.3), so any row layout
  resolves without a server change. A slicer adds a fixed step to every path of
  the view, so totals cover only that value's main items (proposed, open question
  27). Edits and holds in a sliced view spread within the slice, and history
  scopes carry the step.
- **Columns:** stay time. Moving other attributes to columns would need a new
  column projection (§9.4) and is not proposed (open question 28).
- **UI:** UI spec §12.8. The `Fields` panel uses drag and drop with a keyboard
  equivalent (move up, move down, move to slicers).
- **Protocol:** none. **Performance:** row projection budgets (§12) hold for any
  10 attributes. **Security and cost:** none. Attributes offered are limited to
  those of the worksheet cubes' dimensions.

### 18.12 Split-week allocation (D42)

- **Model:** the time configuration gets `weekToMonth: 'whole' | 'days'`. With
  `days`, the generator (§4.4) gives each week a list of
  `(monthId, fraction)`: for a week that straddles a month boundary, the fraction
  is the share of its days in each month. A week keeps its leaf cell and value.
  Time stops being a strict tree: a boundary week has two parent months, and a
  quarter or year may split it as well.
- **Aggregation (§6):** roll-ups from weeks to month, quarter and year use
  **weighted week ranges**: a `sum` measure adds `fraction × value`. Other rules
  are an open question (31). Fiscal 4-4-5 calendars never split, so nothing
  changes for them.
- **Editing:** the inverse needs a rule. A boundary week is shared, so an edit on
  a month spreads over the weeks that lie wholly in the month; the boundary
  weeks' contribution is held fixed. If there is no such week, the edit is
  rejected (open question 32). A displayed month total can differ from the typed
  value by rounding, because boundary shares are fractional.
- **Storage protocol:** values are still stored by week, so the log and bases do
  not change. Changing the policy is a model change (D16 allows it, with
  a confirmation). Audit rows keep their periods and the change summary is
  computed on leaves, so history is unaffected.
- **UI:** UI spec §12.9. **API:** the time configuration gains the field.
- **Performance:** weighted ranges add a multiply per boundary week. A benchmark
  gates the build. **Security and cost:** none.

### 18.13 Separate AWS accounts (D43)

- **Design:** an AWS Organization with the current account as **prod** and a new
  **dev** account. Only dev moves: new dev stacks are deployed in the dev account
  and the old dev stacks are destroyed. Prod data never moves, and no prod
  resource is recreated. Stacks are already parameterised by environment (§15.8),
  so the region and names do not change.
- **Pipeline (§15.9):** two deploy roles, one per account, each assumed through
  GitHub OIDC by its own GitHub Environment. The trust policies no longer need
  environment conditions on resource ARNs to separate dev and prod. CDK is
  bootstrapped in the new account.
- **DNS and sign-in:** the `rpillai.dev` zone stays where it is. Records for
  `dev.demandpro.rpillai.dev` are written by a cross-account role, or the dev
  subdomain is delegated to a zone in the dev account. ACM validation uses the
  same role. The Google sign-in redirect URIs do not change (§15.13).
- **Budgets and tags:** one Budget per account replaces the tag filters (§15.6).
- **Storage protocol:** no effect. Each environment keeps its own table and
  buckets. The DR bundle stays in the prod account's us-east-1.
- **Security:** a dev credential cannot reach prod data (the one-account risk row in §17 is
  addressed). **Cost:** no idle cost of its own (§15.6).
- **Open question 34:** which account is prod, who owns the organization.

### 18.14 Reattribution (D44)

- **Model (§4.2, D27):** a main item's value for an attribute becomes a timeline:
  a list of `(fromWeek, valueId)`, the first at the start of the horizon. Today's
  single value is a timeline of one entry. The model document keeps the timeline
  per main item and attribute. Recording a reattribution adds an entry; the
  admin route validates that the value is in the attribute's list and that the
  week is a valid week of the horizon.
- **Storage:** stored values do not move. Leaves are still `(main item, week)`,
  so a reattribution is a **model change** (freeze, prepare, switch, §4.5) and
  rebases cubes without remapping values. This is why the protocol is not
  affected (SP §20).
- **Grouping and aggregation (§6.3, §9):** a row path now matches a leaf cell by
  the item's value **in that week**. Value postings (§6.3) gain week segments for
  items with a timeline; items without one keep a single segment, so models
  without reattribution cost nothing extra. Row projection (§9.1) sorts tuples
  per segment. The overlap test that rules two scopes apart is conservative: two
  paths that differ on an attribute no longer prove they are disjoint unless
  their periods also do not meet or neither path's items have a timeline.
- **Editing:** a spread over a scope with a timeline applies to the leaves that
  match the scope in their own week. Holds, closed periods (D13) and rounding
  are unchanged.
- **History (D30):** an audit row's change summary lists changed cells, so a row's
  history uses each cell's value **in its week** instead of today's value
  (open question 37). Rows written before this use `legacyScopes` as today.
- **Closed periods:** a changeover that would move values in closed weeks needs
  confirmation (open question 35).
- **API:** `POST/PATCH/DELETE /admin/reattributions` and a timeline in
  `GET /dimensions/:id/members`. **UI:** UI spec §12.10.
- **Performance:** row projection budget 100 ms with 2% of main items
  reattributed once (§12). **Security:** admin only, audited in `MODELLOG`.
  **Cost:** none.
