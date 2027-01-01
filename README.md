# DemandPro

Demand-planning worksheet with configurable dimensions and measures, aggregation across every
dimension of a measure, and edits at any level that spread proportionally down to leaf cells.

- Product spec: [design/demand-planning-worksheet-spec.md](design/demand-planning-worksheet-spec.md)
- Tech spec: [design/demand-planning-worksheet-tech-spec.md](design/demand-planning-worksheet-tech-spec.md)
- Work items: GitHub issues #1–#44 (numbering matches tech spec §16)

## Prerequisites

| Tool    | Version                                                |
| ------- | ------------------------------------------------------ |
| Node.js | 22 LTS, 22.22 or later (see `.nvmrc`)                  |
| pnpm    | 10.34.9, pinned through `packageManager`; use Corepack |
| Docker  | Any recent version with Compose v2                     |

Enable Corepack once, so `pnpm` resolves to the pinned version:

```sh
corepack enable
```

## Getting started

```sh
pnpm install
pnpm dev          # API on http://127.0.0.1:3000, web on http://localhost:5173
```

The web dev server proxies `/api` and `/auth` to the API. The API keeps its stores (the model
document, the scenario logs, the audit trail) in memory and seeds the demo model when it starts
(about 400,000 values from `tools/datagen/fixtures/small`, a few seconds), so there is nothing to
install and nothing to migrate. The data is gone when the server stops. `DEMANDPRO_SEED=off`
starts it empty, and `DEMANDPRO_SEED_DIR` seeds from another datagen fixture folder.

To keep the data across restarts, point the API at DynamoDB Local: start it with `pnpm db:up` and
run the API with `DEMANDPRO_DYNAMODB_URL=http://127.0.0.1:8001`. The log, audit trail, reasons and
import jobs then live in the table `DEMANDPRO_LOG_TABLE` (default `demandpro-local-log`, created
when missing) and the blobs on disk in `DEMANDPRO_BLOB_DIR` (default `apps/api/.local/blobs`). The
seed runs only while the table has no model.

`pnpm db:seed` seeds a deployed environment instead: set `LOG_TABLE_NAME`, `DATA_BUCKET` and
AWS credentials. `--dir <folder>` seeds another datagen fixture. It does nothing when the
environment already has a model, unless `--replace` is given: then the fixture becomes a new model
version, with ids that follow on from the old model's, and the old model document stays in the
bucket. Use `--replace` only while nobody is editing; it fails if the model changes during the run.

The seed writes the attribute format directly: the fixture's main items files go through the `items`
import, so it needs no conversion. `pnpm convert:attributes` (same environment variables as
`db:seed`) converts an environment that already has a tree model, once: it does nothing on an
empty environment or a converted one. It is a one-off that the owner runs by hand with their own
AWS credentials, dev first, then prod after checking dev (#275); the deploy never runs it, so the
deploy role has no access to the log table or the data bucket. Without pnpm, from the repository
root:

```sh
LOG_TABLE_NAME=demandpro-dev-log DATA_BUCKET=demandpro-dev-data-<account> AWS_REGION=us-west-2 \
  AWS_PROFILE=<profile> node_modules/.bin/tsx apps/api/src/convert_attributes_cli.ts
```

It prints what the conversion dropped (worksheet slicers, measure editable levels, row levels past
10). Once both environments are converted, the converter and the tree format reader are removed
(#295).

`pnpm db:up` starts DynamoDB Local on `127.0.0.1:8001` (override with `DEMANDPRO_DYNAMODB_PORT`)
for the log store contract tests and the acceptance suite; the contract tests start a container of
their own when it is not running.

## Importing data

The import service (`apps/api/src/import`) loads CSV files with `COPY` into staging tables, validates them (orphan
parents, cycles, level/depth consistency, non-leaf intersection members, unknown codes, bad numbers) and merges them in
one transaction. Any problem aborts the import, saves nothing and is reported with file row numbers. The CSV formats are
the ones `tools/datagen` writes. The `tools/importer` CLI wraps the service:

```sh
pnpm --filter @demandpro/importer import fixture tools/datagen/fixtures/small      # a whole fixture
pnpm --filter @demandpro/importer import items --dimension PRODUCT items_product.csv
pnpm --filter @demandpro/importer import intersections --cube DEMAND intersections_demand.csv
pnpm --filter @demandpro/importer import values --cube DEMAND values_demand.csv --user ann
```

Dimensions, scenarios, cubes and measures must exist first (model administration). Value imports may write closed
weeks (D13), stamp a new scenario version, and write an `edit_operation` with `source = 'import'`. Empty cells mean no
data and leave stored values alone.

### Imports on the scenario log and the model document

`apps/api/src/import_pipeline` is the implementation for the S3 and DynamoDB stores (design §5.5, §15.3, §16). It sits
next to the SQL based one, which stays until the switch (#152, #153), and takes the same files and gives the same reports,
plus one outcome per scenario:

- **Jobs** are `JOB#<id>` items in the log table. A runner claims a job with a lease (`pending`, or `running` with an
  expired lease) and renews it while it works, so a redelivered S3 event is skipped and a crashed run resumes.
- **Values**: pass 1 reads the file once with the tuned scanner (`csv_scanner.ts`), checks it against the model document
  and records each scenario's byte ranges (more than 64 ranges: the scenario is split to `/tmp`). Pass 2 re-reads one
  scenario's ranges and merges them per measure into one `base` entry with the commit id `import:<jobId>:<scenario>`. An
  import is atomic per scenario, not across scenarios.
- **Intersections** are validated against the document and applied as one model change.

### Main items file (attribute dimensions)

A model in the attribute format (see `pnpm convert:attributes`) loads each dimension from one
main items file. `code` and `name` are the main item's;
every other column is headed by an **attribute code** and holds **value codes**:

```csv
code,name,FAMILY,VENDOR,CPU
TURIN-1S-64C,Turin 1S 64-core,TURIN,ALTOS-COMPUTING,EPYC-9555
GENOA-2S-96C,Genoa 2S 96-core,GENOA,ALTOS-COMPUTING,
```

A header that names no attribute adds one; a value code the list does not have adds a value
(description = code); a blank cell is `-`. A row whose code exists updates its name and its values
for the columns in the file; nothing is ever deleted. Any problem aborts the import with the file
row numbers.

```sh
pnpm --filter @demandpro/importer import items --dimension SERVER server_items.csv
```

## Scripts

| Script                | What it does                                                                       |
| --------------------- | ---------------------------------------------------------------------------------- |
| `pnpm typecheck`      | Type-checks every project through TypeScript project references                    |
| `pnpm lint`           | ESLint across the repo; **any warning fails**                                      |
| `pnpm format`         | Formats the repo with Prettier                                                     |
| `pnpm format:check`   | Fails if any file is not formatted                                                 |
| `pnpm test`           | Runs every Vitest project once                                                     |
| `pnpm test:watch`     | Runs Vitest in watch mode                                                          |
| `pnpm test:bench`     | Runs the timing benchmarks (skipped by `pnpm test`)                                |
| `pnpm e2e:bench`      | Runs the browser performance budgets                                               |
| `pnpm e2e`            | Builds the web app and runs the Playwright browser tests                           |
| `pnpm e2e:acceptance` | Builds the web app and runs the end-to-end acceptance suite (needs DynamoDB Local) |
| `pnpm build`          | Type-checks, then runs each package's `build` script                               |
| `pnpm dev`            | Runs each package's `dev` script in parallel                                       |
| `pnpm db:up`          | Starts DynamoDB Local with Docker Compose                                          |
| `pnpm db:down`        | Stops DynamoDB Local; data is kept in a named volume                               |
| `pnpm db:seed`        | Seeds the demo model into the environment named by `LOG_TABLE_NAME`                |

## Performance benchmarks

Every budget of tech spec section 12 is measured by `tools/bench`. `pnpm test:bench` runs the server and library benchmarks one file at a time, so no benchmark shares the CPU or the
database with another (in parallel they missed budgets they meet alone), and `pnpm e2e:bench` the browser ones; both
append to
`bench-results/results.jsonl`. `pnpm --filter @demandpro/bench report` writes `design/benchmark-report.md` from them and
`pnpm --filter @demandpro/bench check` fails on a budget miss or a result more than 25% worse than
`tools/bench/baseline.json` (empty until the first nightly run; commit its numbers with
`pnpm --filter @demandpro/bench baseline`). The nightly workflow runs all of this.

## Browser tests

Playwright tests in `apps/web/e2e` check what jsdom cannot see: real CSS and layout, theming, focus
and the sidebar in its icon-rail, off-canvas and keyboard states. They run in Chromium against
`vite preview` of a **production build**, so the real Tailwind CSS is tested, and against a **fake
backend**: `/api/*` and `/auth/*` are intercepted with `page.route`, so there is no database and no
AWS (`e2e/support/fake_backend.ts`; the user fixtures are shared with the jsdom tests in
`src/test_fixtures.ts`). Pick who is signed in with `test.use({ scenario: { kind: 'planner' } })`
(`admin`, `planner`, `signed_out` or `backend_down`). Any endpoint the fake does not know answers
501, so a test that needs one fails loudly instead of passing on an empty page.

First time on a machine: `pnpm --filter @demandpro/web exec playwright install chromium`.

| Command                                                    | What it does                                                    |
| ---------------------------------------------------------- | --------------------------------------------------------------- |
| `pnpm e2e`                                                 | Builds the app, then runs the whole suite                       |
| `pnpm --filter @demandpro/web e2e:ui`                      | Builds, then opens Playwright's UI mode to run and step through |
| `pnpm --filter @demandpro/web exec playwright test --ui`   | UI mode without a rebuild (the build in `dist` must be current) |
| `pnpm --filter @demandpro/web exec playwright show-report` | Opens the HTML report of the last run                           |

The test server always serves `apps/web/dist`, so rebuild (`pnpm --filter @demandpro/web build`)
after a source change if you call `playwright test` directly; `pnpm e2e` does it for you.

**Debugging:** run `playwright test --ui` or `--debug`, or re-run a failing test with
`--trace on` and open `playwright show-trace test-results/<test>/trace.zip`. CI retries a failure
once and keeps the trace of the retry; the HTML report and traces are uploaded as the
`playwright-report` artifact when the `Browser tests` job fails.

**Screenshots:** `e2e/visual.spec.ts` compares the shell (expanded and collapsed, light and dark)
with baselines in `e2e/__screenshots__`. After an intended visual change run
`pnpm --filter @demandpro/web e2e:update` and review the changed PNGs. System fonts differ between
machines, so regenerate on the CI image: run the **Update visual baselines** workflow (Actions tab,
`workflow_dispatch`) on your branch, download the `visual-baselines` artifact and commit its files
over `apps/web/e2e/__screenshots__`. Comparisons allow 2 % of the pixels to differ to absorb
anti-aliasing; layout changes still fail.

## Acceptance tests

`apps/web/e2e/acceptance` proves the product works end to end (tech spec §13, #35): PS §13.3
Scenarios A–E, an aggregate edit with its spread and roll-up refresh, paste, a slicer change, the
filter banner, search reveal, a failed save with Retry, and an admin who builds a dimension, cube,
measure and worksheet that a planner then plans in. Nothing is faked: the **real API** runs on
DynamoDB Local and local-disk blobs, seeded with a datagen fixture into a fresh table per run, under
a production build of the app, and every test signs in through `/auth/login`.

```sh
pnpm db:up                 # DynamoDB Local on 127.0.0.1:8001
pnpm e2e:acceptance        # the 1k fixture, as every pull request runs it
```

| Variable                        | Default                 | What it does                                                        |
| ------------------------------- | ----------------------- | ------------------------------------------------------------------- |
| `DEMANDPRO_DYNAMODB_URL`        | `http://127.0.0.1:8001` | DynamoDB Local                                                      |
| `DEMANDPRO_ACCEPTANCE_FIXTURE`  | `1k`                    | `1k` (the committed fixture), `10k` or `50k`                        |
| `DEMANDPRO_ACCEPTANCE_SEED_DIR` |                         | The 10k or 50k fixture: `datagen generate --preset 10k --out <dir>` |

The **Nightly acceptance** workflow generates and runs the 10k and the 50k fixture; Scenario E
(scale) runs only on the 50k one. The suite runs one test at a time and **never retries**: a job that fails and
then passes when re-run on the same commit is a flake. Each CI run writes a summary of its failures
and measurements (`flake_report.ts summary`), and the nightly workflow writes the flake history of
the `Acceptance` job on main over 14 days (`flake_report.ts history`). Results, HTML report and
traces are uploaded as the `acceptance-1k`, `acceptance-10k` and `acceptance-50k` artifacts.

## Storage

The data lives in one DynamoDB table (the scenario logs, the model head, the audit trail, the import
jobs) and S3 (the model documents, bases and deltas, the imports). There are no migrations: every
stored object carries a format number, and a new format ships in two releases (design
`storage-consistency-protocol.md` §18.5). The tests run on in-memory stores, and the contract tests
of the stores also on DynamoDB Local (`DEMANDPRO_TEST_DYNAMODB_URL`, or a container when Docker is
available; they skip otherwise).

Synthetic test and benchmark data (deterministic, seeded; 1k, 10k and 50k intersections) comes from
`tools/datagen`, see [tools/datagen/README.md](tools/datagen/README.md).

CI (`.github/workflows/ci.yml`) runs typecheck, lint, format check and tests on every pull
request and on pushes to `main`. It also builds the Lambda bundles, runs `cdk synth`, lints the
workflows with actionlint and, on pull requests, shows a `cdk diff` against dev. Merging to `main`
deploys dev through `.github/workflows/deploy.yml`; prod follows automatically once dev succeeds. See
[infra/README.md](infra/README.md).

## Imports

Admins upload CSV files for the importer (`items`, `intersections`, `values`, `holds`) without sending
them through API Gateway:

1. `POST /api/admin/imports` with `{ type, fileName, sizeBytes }` (plus `cubeCode` for
   `intersections` and `values`) creates an `import_job` and returns `{ importId, uploadUrl }`.
   Files over 500 MiB are refused up front with guidance to split them.
2. The browser `PUT`s the file to `uploadUrl`. In AWS this is a presigned S3 URL (15 minutes);
   S3 then starts the `import` Lambda. Locally it is `PUT /api/admin/imports/:id/upload` on the
   API, which writes the file to `.local/imports` (`IMPORTS_DIR` overrides) and runs the same
   service in the background.
3. Poll `GET /api/admin/imports/:id` for `status` (`pending`, `running`, `succeeded`, `failed`)
   and the report with row-numbered problems.

## Repository layout

```
apps/
  web/          React app: worksheet, grid adapter, model admin
  api/          Fastify API: cube, spread engine, model and import services
  auth/         Auth Lambda: Google sign-in, session cookies, email allowlist
packages/
  domain/       Shared domain types and Zod contracts
  hierarchy/    Pure projection and expansion state
  aggregation/  Aggregator registry
  calendar/     Time dimension generation and validation
infra/          AWS CDK app: serverless stacks per environment (see infra/README.md)
test/           Repo-level tests (lint rule fixtures)
```

Later issues add these workspaces, which the pnpm workspace already includes:

| Path      | Contents                 | Issue        |
| --------- | ------------------------ | ------------ |
| `tools/*` | datagen, importer, bench | #9, #13, #36 |

## Conventions

- **File names** are `snake_case` (`row_projection.ts`, `worksheet_grid.tsx`). Middle extensions
  such as `.test` and `.config` are allowed. ESLint enforces this.
- **Classes, types and React components** use `PascalCase`. Functions and variables use
  `camelCase`.
- **Import boundaries** (ESLint-enforced):
  - `packages/*` must never import from `apps/*`.
  - Only `apps/web/src/grid/` may import the grid library.
- Workspace packages export their TypeScript source (`exports: ./src/index.ts`). Apps bundle it
  directly, so packages have no build step.
