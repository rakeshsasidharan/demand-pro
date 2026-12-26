# Progress: #35 End-to-end acceptance suite

## 2026-12-26 (automated run)

Nothing implemented. The issue was started and stopped at the environment check.

What blocks it:
- The suite must run the real API on DynamoDB Local and local-disk blobs (`pnpm db:up`), with the web app on top. The run environment has the docker CLI but no docker daemon (`failed to connect to the docker API at unix:///var/run/docker.sock`), and there is no DynamoDB Local jar on the machine, so the real stack cannot be started or exercised. A suite written without ever being run against it would not meet the acceptance criterion that all scenarios pass in CI.
- Part of the acceptance (flake rate tracked, no retries needed on main for 2 weeks) can only be shown on CI over time.

Existing pieces to build on: `apps/web/e2e/support/` (fake backend harness from #114), `apps/api/src/server.ts` (`pnpm dev` entry), `tools/datagen` fixtures (1k and 50k), `docker-compose.yml` (DynamoDB Local).

Next steps:
1. Run on a machine with docker (or a CI job with a DynamoDB Local service) so the API can start with `LOG_TABLE_NAME` pointing at it and a local-disk blob store.
2. Add a Playwright project `acceptance` next to `chromium` that starts the API and the preview server, seeds the datagen 1k fixture through `tools/importer`, and runs the PS scenarios A-E, aggregate edit with spread, paste, slicer, filter banner, search reveal and error/retry by route interception.
3. Add the admin flow (create dimension, cube, measure and worksheet, then plan in it).
4. Add the 50k nightly run to the nightly workflow and the flake-rate report.
