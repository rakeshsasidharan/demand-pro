# Benchmark report

Generated 2027-01-01 by `pnpm --filter @demandpro/bench report` from the results of `pnpm test:bench` and the Playwright performance spec (`pnpm e2e:bench`). Budgets are tech spec section 12.

| Budget | Limit | Measured | Baseline | Result | Notes |
|---|---|---|---|---|---|
| Load to interactive (warm API) | 3000 ms | 275 ms | — | Met | large fake worksheet (10 row attributes from 2 dimensions, 2,000 items at 4 sites, about 30,000 rows fully expanded × 16 quarters × 2 measures), median of 7 loads, local API |
| Metadata payload (members + intersections), compressed | 2.00 MiB | 645.5 KiB | — | Met | 50000 intersections as 50000 products × 1 locations, 10 attributes on Product, gzip 936 KiB, brotli 645 KiB |
| Row projection, fully expanded | 75 ms | 51 ms | — | Met | 209777 attribute rows, 10 row attributes, best of 5 |
| Expand/collapse to repaint | 100 ms | 63 ms | — | Met | large fake worksheet (10 row attributes from 2 dimensions, 2,000 items at 4 sites, about 30,000 rows fully expanded × 16 quarters × 2 measures), median of 14 toggles, click to second frame after the change |
| cells/query per viewport, server p95 (cached scopes) | 50 ms | 5.49 ms | — | Met | 40 rows of 10 steps x 2 measures x 26 weeks over HTTP |
| cells/query per viewport, server p95 (cold) | 150 ms | 5.19 ms | — | Met | 40 new rows of 10 steps per query over HTTP |
| Leaf edit round trip p95 | 300 ms | 1.95 ms | — | Met | 40 edits over HTTP on the memory stores |
| Spread edit of up to 10k leaf cells, round trip p95 | 300 ms | 6.90 ms | — | Met | 20 edits of about 6500 leaf cells over HTTP |
| Spread edit of 500k leaf cells, round trip p95 | 2000 ms | 1396 ms | — | Met | 5 edits over HTTP |
| Scrolling: longest task in a 10 s trace | 50 ms | 0.00 ms | — | Met | large fake worksheet (10 row attributes from 2 dimensions, 2,000 items at 4 sites, about 30,000 rows fully expanded × 16 quarters × 2 measures), 0 long tasks in a 10 s trace |
| Lambda cold start, including model document, base load and catch-up, at scale target | 5000 ms | 607 ms | — | Met | model document, 43 MiB base of 50000 intersections × 105 weeks × 5 measures and 100 entries of catch-up, median of 3, memory stores |
| First request after idle | 5000 ms | 621 ms | — | Met | cold instance to the first 40 × 2 × 26 viewport, median of 3, memory stores; Lambda init (about 0.6 s) and S3 and DynamoDB round trips come on top |
| Model change, edits held while it runs | 300 ms | 78 ms | — | Met | new worksheet of 10 row attributes (78 ms) and a one-row main items file (73 ms) on 50000 main items × 10 attributes, median of 7, memory stores |

## Status

Every measurable budget was measured and met.

## Model document size and load time (attribute format)

Measured by `apps/api/src/model_document/model_document.benchmark.test.ts` (`pnpm test:bench`) on Node 22 with 50 values per attribute and varied main item names. The load time covers gunzip, JSON parse, schema check and decoding the value-index columns; Lambda's ARM cores are 2-3 times slower. The tree format of tech spec 4.3 stays readable until a model is converted.

| Main items | Attributes | gzip | Raw | Load |
|---|---|---|---|---|
| 5,000 | 10 | 79 KB | 629 KB | 5 ms |
| 30,000 | 10 | 427 KB | 3.7 MB | 36 ms |
| 50,000 | 10 | 703 KB | 6.1 MB | 59 ms |

## How the numbers are produced

Every budget is measured on the attribute model at the scale target of tech spec section 12: 50,000 intersections (5,000 products × 10 locations), two years of weeks, 5 measures and a worksheet of 10 row attributes from 2 dimensions (Product has 10 attributes).

- Server budgets run through the HTTP routes on the in-memory stores, so the round trips of S3 and DynamoDB come on top: `apps/api/src/cells/attribute_cell_routes.benchmark.test.ts` (cells/query, leaf edit, both spreads), `apps/api/src/cells/replica_edit.benchmark.test.ts`, `apps/api/src/cells/attribute_cold_start.benchmark.test.ts` (cold start and first request after idle), `apps/api/src/model_document/attribute_model_change.benchmark.test.ts` (model change) and `apps/api/src/read/attribute_payload.benchmark.test.ts` (metadata payload).
- Library budgets run in vitest (`packages/hierarchy/src/benchmark.test.ts`).
- Client budgets run in Chromium through Playwright against the production build and a 50k-intersection fake backend (`apps/web/e2e/performance.spec.ts`).
- The nightly workflow (`.github/workflows/nightly-benchmarks.yml`) runs all of them, fails when a budget is exceeded or a result is more than 25% worse than `tools/bench/baseline.json`, and uploads the report as an artifact.
