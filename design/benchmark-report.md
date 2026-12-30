# Benchmark report

Generated 2026-12-18 by `pnpm --filter @demandpro/bench report` from the results of `pnpm test:bench` and the Playwright performance spec (`pnpm e2e:bench`). Budgets are tech spec section 12.

| Budget | Limit | Measured | Baseline | Result | Notes |
|---|---|---|---|---|---|
| Load to interactive (warm API) | 3000 ms | 384 ms | — | Met | large fake worksheet (about 4,000 rows × 16 quarters × 2 measures), median of 7 loads, local API |
| Metadata payload (members + intersections), compressed | 2.00 MiB | 65.4 KiB | — | Met | 50000 intersections, br/gzip |
| Row projection, fully expanded | 75 ms | 54 ms | — | Met | 330101 rows, best of 5 |
| Expand/collapse to repaint | 100 ms | 93 ms | — | Met | large fake worksheet (about 4,000 rows × 16 quarters × 2 measures), median of 14 toggles, click to second frame after the change |
| cells/query per viewport, server p95 (cached scopes) | 50 ms | 4.18 ms | — | Met | 40 rows × 26 weeks, 60 requests |
| cells/query per viewport, server p95 (cold) | 150 ms | 4.49 ms | — | Met | 40 aggregate rows × 26 weeks, 40 distinct viewports |
| Leaf edit round trip p95 | 300 ms | 5.61 ms | — | Met | 40 edits, 630630 leaf cells in the cube |
| Spread edit of up to 10k leaf cells, round trip p95 | 300 ms | 42 ms | — | Met | one batch of 10 spreads, about 8000 leaf cells, 8 batches |
| Spread edit of 500k leaf cells, round trip p95 | 2000 ms | 1612 ms | — | Met | 630630 leaf cells, 8 edits |
| Scrolling: longest task in a 10 s trace | 50 ms | 0.00 ms | — | Met | large fake worksheet (about 4,000 rows × 16 quarters × 2 measures), 0 long tasks in a 10 s trace |
| Lambda cold start, including snapshot load and catch-up, at scale target | 5000 ms | 547 ms | — | Met | snapshot download-side decode of 39 MB, 50k intersections × 106 weeks × 5 measures, median of 3 (catch-up and S3 transfer add to it) |
| First request after idle, including Aurora resume | 25000 ms | — | — | Not measurable in CI | The Aurora Serverless v2 resume from zero ACUs only exists in a deployed environment, and the scheduled run may not deploy. The waking-up screen that covers it is tested in #44. Measure it once after the first prod deploy. |
| Model change to fresh snapshot | 60000 ms | 9102 ms | — | Met | 50000 intersections × 105 weeks, load from PostgreSQL, encode and put |

## Status

Every measurable budget was measured and met.

## Exceptions awaiting approval

These budgets cannot be measured by the CI benchmarks. The product owner records the decision here before the budget counts as accepted.

- **First request after idle, including Aurora resume**: The Aurora Serverless v2 resume from zero ACUs only exists in a deployed environment, and the scheduled run may not deploy. The waking-up screen that covers it is tested in #44. Measure it once after the first prod deploy.

## Model document size and load time (attribute format)

Measured by `apps/api/src/model_document/model_document.benchmark.test.ts` (`pnpm test:bench`) on Node 22 with 50 values per attribute and varied main item names. The load time covers gunzip, JSON parse, schema check and decoding the value-index columns; Lambda's ARM cores are 2-3 times slower. The tree format of tech spec 4.3 stays readable until a model is converted.

| Main items | Attributes | gzip | Raw | Load |
|---|---|---|---|---|
| 5,000 | 10 | 79 KB | 629 KB | 8 ms |
| 30,000 | 10 | 427 KB | 3.7 MB | 49 ms |
| 50,000 | 10 | 703 KB | 6.1 MB | 80 ms |

## How the numbers are produced

- Server budgets run against PostgreSQL with a 50k-intersection, 2-year weekly cube (`apps/api/src/cells/server_budgets.benchmark.test.ts`, `cell_edit.benchmark.test.ts`, `snapshot.benchmark.test.ts`).
- Library budgets run in vitest (`packages/hierarchy/src/benchmark.test.ts`).
- Client budgets run in Chromium through Playwright against the production build and a 50k-intersection fake backend (`apps/web/e2e/performance.spec.ts`).
- The nightly workflow (`.github/workflows/nightly-benchmarks.yml`) runs all of them, fails when a budget is exceeded or a result is more than 25% worse than `tools/bench/baseline.json`, and uploads the report as an artifact.
