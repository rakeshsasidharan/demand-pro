# Progress: #152 Switch the app to the S3 + DynamoDB backend

## 2026-12-25 (automated run) - BLOCKED, not ready for a PR

Done on this branch:
- Based on `151-dr-bundle-runbook` (PR #177, itself on `150-blob-gc-lambda`, PR #176), merged `149-imports-new-stores` (PR #178) and merged current `main` (#147 projection and #148 compaction Lambdas).
- Resolved the infra conflicts between the #150/#151 and #147/#148 changes: both sets of Lambdas now exist together (`compaction`, `projection`, `gc`, `dr-bundle`). `pnpm typecheck` and `pnpm vitest run infra` pass (360 tests).

Blocking the switch itself:
- There is no production `CountSource` for `ModelChangeService`. Design section 14.3 says every base blob carries a count section (computed when a compaction, import or copy writes the base) and every delta payload carries its planner effects, so the D16 value guards can read frozen counts. `ScenarioCubesMachine` has neither; only test support (`cellCountSource`, `noCounts`) implements it. Wiring `lambda.ts` with `noCounts` would let an admin delete a member, measure or level that still holds values.
- There is also no production `ScenarioCopier` for `copyScenario` (only the `replicaCopier` helper with a test measure function).
- Filed as a separate issue (see the comment on #152); #152 should depend on it.

Next steps once that issue is merged:
1. Wire `lambda.ts`, `import_lambda.ts`, `snapshot_lambda.ts` to `DynamoLogStore`, `S3BlobStore`, `ModelChangeService`, `DocumentReadService`, the replica cell services, `DocumentOverrideService`, and `ImportJobRunner` (the import routes only need `create` and `get` of the job store).
2. Take the api, import and snapshot functions out of the VPC; drop the migrate step from `deploy_environment.sh`; Aurora deletion protection off and removal policy `Delete`.
3. Demo seed writes a model document and bases; web wake-up gate says Loading and waits less.
4. Rollout (owner): deploy dev, seed, smoke test; deploy prod, restore drill.
