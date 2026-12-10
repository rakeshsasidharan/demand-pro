# DemandPro

Demand-planning worksheet with configurable dimensions and measures, aggregation across every
dimension of a measure, and edits at any level that spread proportionally down to leaf cells.

- Product spec: [design/demand-planning-worksheet-spec.md](design/demand-planning-worksheet-spec.md)
- Tech spec: [design/demand-planning-worksheet-tech-spec.md](design/demand-planning-worksheet-tech-spec.md)
- Work items: GitHub issues #1–#44 (numbering matches tech spec §16)

## Prerequisites

| Tool    | Version                                                |
| ------- | ------------------------------------------------------ |
| Node.js | 22 LTS, 22.13 or later (see `.nvmrc`)                  |
| pnpm    | 10.34.9, pinned through `packageManager`; use Corepack |
| Docker  | Any recent version with Compose v2                     |

Enable Corepack once, so `pnpm` resolves to the pinned version:

```sh
corepack enable
```

## Getting started

```sh
pnpm install
pnpm db:up        # start PostgreSQL 16 on 127.0.0.1:5433 and wait until it is healthy
pnpm dev          # API on http://127.0.0.1:3000, web on http://localhost:5173
```

The web dev server proxies `/api` and `/auth` to the API.

Local database connection, for local use only:

```
postgres://demandpro:demandpro_local@127.0.0.1:5433/demandpro
```

The host port defaults to `5433` so it doesn't clash with other local Postgres instances. Override
it with `DEMANDPRO_DB_PORT`, for example `DEMANDPRO_DB_PORT=5440 pnpm db:up`.

## Scripts

| Script              | What it does                                                    |
| ------------------- | --------------------------------------------------------------- |
| `pnpm typecheck`    | Type-checks every project through TypeScript project references |
| `pnpm lint`         | ESLint across the repo; **any warning fails**                   |
| `pnpm format`       | Formats the repo with Prettier                                  |
| `pnpm format:check` | Fails if any file is not formatted                              |
| `pnpm test`         | Runs every Vitest project once                                  |
| `pnpm test:watch`   | Runs Vitest in watch mode                                       |
| `pnpm test:bench`   | Runs the timing benchmarks (skipped by `pnpm test`)             |
| `pnpm build`        | Type-checks, then runs each package's `build` script            |
| `pnpm dev`          | Runs each package's `dev` script in parallel                    |
| `pnpm db:up`        | Starts local PostgreSQL with Docker Compose                     |
| `pnpm db:down`      | Stops local PostgreSQL; data is kept in a named volume          |

Synthetic test and benchmark data (deterministic, seeded; 1k, 10k and 50k intersections) comes from
`tools/datagen`, see [tools/datagen/README.md](tools/datagen/README.md).

CI (`.github/workflows/ci.yml`) runs typecheck, lint, format check and tests on every pull
request and on pushes to `main`. It also builds the Lambda bundles, runs `cdk synth`, lints the
workflows with actionlint and, on pull requests, shows a `cdk diff` against dev. Merging to `main`
deploys dev through `.github/workflows/deploy.yml`; prod follows after approval. See
[infra/README.md](infra/README.md).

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
| `e2e`     | Playwright suite         | #35          |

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
