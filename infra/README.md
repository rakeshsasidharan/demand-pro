# DemandPro infrastructure

AWS CDK v2 app (TypeScript) that deploys **dev and prod into one AWS account**, with
no compute charges while idle. Design: tech spec §15
([`design/demand-planning-worksheet-tech-spec.md`](../design/demand-planning-worksheet-tech-spec.md)).

## Stacks

Per environment (`<env>` is `dev` or `prod`). There is no staging environment (#83):

| Stack                           | Region    | Contents                                                                                                                                                                                       |
| ------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DemandPro-<env>-Cert`          | us-east-1 | ACM certificate for the hostname, DNS-validated in the existing `rpillai.dev` zone. Holds the WAF web ACL when `enableWaf=true`.                                                               |
| `DemandPro-<env>-Data`          | us-west-2 | The DynamoDB log table, the `data` bucket, and the `web`, `imports` and `snapshots` buckets.                                                                                                   |
| `DemandPro-<env>-App`           | us-west-2 | `api`, `auth`, `import`, `snapshot`, `compaction`, `projection`, `gc` and `dr-bundle` Lambdas, HTTP API, CloudFront (OAC, origin-verify header), alias records, access parameters and secrets. |
| `DemandPro-<env>-Observability` | us-west-2 | Alert topic. #41 adds the dashboard, alarms and budgets.                                                                                                                                       |

Shared: `DemandPro-DeployAccess` (us-west-2) creates the `demandpro-github-deploy` and
`demandpro-github-diff` roles that GitHub Actions assumes. It **imports** the account's existing
GitHub OIDC provider and never creates, changes or deletes it.

## Environment isolation

- Physical names start with `demandpro-<env>-`; SSM parameters live under `/demandpro/<env>/` and
  secrets under `demandpro/<env>/`.
- Every resource carries the tag `demandpro:environment=<env>` (`shared` for DeployAccess).
- IAM grants name the environment's own ARNs only. Nothing holding data is shared.
- Prod stacks have termination protection and prod buckets, the log table, parameters and secrets
  are retained on stack deletion.

## Configuration

Account and hosted zone are never hard-coded. Pass them as CDK context (`-c key=value`) or as
environment variables:

| Context key             | Environment variable              | Required | Default                                                                                    |
| ----------------------- | --------------------------------- | -------- | ------------------------------------------------------------------------------------------ |
| `account`               | `DEMANDPRO_ACCOUNT_ID`            | yes      |                                                                                            |
| `hostedZoneId`          | `DEMANDPRO_HOSTED_ZONE_ID`        | yes      |                                                                                            |
| `hostedZoneName`        | `DEMANDPRO_HOSTED_ZONE_NAME`      | no       | `rpillai.dev`                                                                              |
| `appDomain`             | `DEMANDPRO_APP_DOMAIN`            | no       | `demandpro.rpillai.dev` (prod hostname)                                                    |
| `enableWaf`             | -                                 | no       | `false`                                                                                    |
| `lambdaBundleDir`       | `DEMANDPRO_LAMBDA_BUNDLE_DIR`     | no       | `apps/api/dist/lambda`                                                                     |
| `githubRepository`      | `DEMANDPRO_GITHUB_REPOSITORY`     | no       | `rakeshsasidharan/demand-pro`                                                              |
| `githubSubjectPrefix`   | `DEMANDPRO_GITHUB_SUBJECT_PREFIX` | no       | `repo:rakeshsasidharan@16108001/demand-pro@1474105195` (immutable OIDC subject; see below) |
| `githubOidcProviderArn` | `DEMANDPRO_GITHUB_OIDC_ARN`       | no       | derived from the account                                                                   |
| `cdkQualifier`          | `DEMANDPRO_CDK_QUALIFIER`         | no       | `hnb659fds` (the existing bootstrap)                                                       |
| `alertEmail`            | `DEMANDPRO_ALERT_EMAIL`           | no       | no subscription                                                                            |

Sizes per environment (§15.5) are in `lib/config.ts`. This AWS account accepts Lambda memory up to
**3008 MB** (`LAMBDA_MAX_MEMORY_MB`, #84), not Lambda's documented 10,240 MB, and CloudFormation
only rejects a larger size at deploy time. `DemandProFunction` therefore fails synth above 3008 MB,
and a test checks every function in every stack. Raise the constant only after AWS Support lifts
the account limit. The region is us-west-2; the certificate
is in us-east-1. The existing `CDKToolkit` bootstrap is reused in both regions. **Do not
re-bootstrap.**

## Build, test and synth

```sh
pnpm install
pnpm --filter @demandpro/api build:lambda   # esbuild ARM64 bundles into apps/api/dist/lambda
pnpm --filter infra test         # CDK assertion tests
export DEMANDPRO_ACCOUNT_ID=<12-digit account>
export DEMANDPRO_HOSTED_ZONE_ID=<rpillai.dev zone ID>
pnpm --filter infra synth        # no AWS credentials needed
```

`cdk synth` and the tests also run in CI on every pull request.

## Deploying

Deploys go through the GitHub Actions pipeline (#38, below). The only manual deploys are the
first `DemandPro-DeployAccess` and the one-time database users.

### First deploy: `DemandPro-DeployAccess` (repo owner, once)

The pipeline signs in with a role this stack creates, so the owner deploys it by hand from a
machine with the `dev` AWS profile:

```sh
pnpm --filter @demandpro/api build:lambda
pnpm --filter infra cdk deploy DemandPro-DeployAccess --profile dev --region us-west-2
```

### One-time GitHub setup (repo owner)

With an authenticated `gh` that can administer the repository (the token that pushes the
pipeline's workflow files also needs the `workflow` scope):

```sh
infra/scripts/setup_github.sh <aws account id> <hosted zone id>
```

It sets the repository variables `AWS_ACCOUNT_ID`, `AWS_DEPLOY_ROLE_ARN`, `AWS_DIFF_ROLE_ARN`,
`AWS_REGION` (us-west-2) and `HOSTED_ZONE_ID`, and creates the GitHub Environment `prod`,
limited to the `main` branch and without a required reviewer (rerunning it also clears a reviewer
set up earlier). The role ARNs are derived
from the account ID; nothing account-specific is in the repository. `ALERT_EMAIL` is set by hand
and is never touched by the script. The workflows pass it as `DEMANDPRO_ALERT_EMAIL` to every
`cdk deploy` and `cdk diff`, and `deploy_environment.sh` refuses to run without it, so the alarm
topic always has its subscriber and the budgets are always created. CI fails if `cdk synth` shows
`budget-skipped` while `ALERT_EMAIL` is set.

## Deployment pipeline

| Workflow                       | Trigger             | What it does                                                                                       |
| ------------------------------ | ------------------- | -------------------------------------------------------------------------------------------------- |
| `cdk-diff.yml`                 | pull request        | `cdk diff` of `DemandPro-dev-*` and `DemandPro-DeployAccess` with the read-only diff role          |
| `ci.yml` job `actionlint`      | pull request / main | Lints every workflow                                                                               |
| `deploy.yml` job `build`       | push to `main`      | Builds the Lambda bundles (esbuild, ARM64) and the web app (Vite) once, stored as artefacts by SHA |
| `deploy.yml` job `deploy-dev`  | after `build`       | Deploys dev. No GitHub Environment, so the OIDC subject is `ref:refs/heads/main`                   |
| `deploy.yml` job `deploy-prod` | after `deploy-dev`  | Deploys **the same artefacts** to prod as soon as dev succeeds; no approval step                   |
| `rollback.yml`                 | manual              | Restores the previous (or a named) release of one environment                                      |

Each environment deploy is `infra/scripts/deploy_environment.sh <env> <sha>`:

1. `live_versions.sh` reads the version each `live` alias points at.
2. `cdk deploy 'DemandPro-<env>-*' -c liveVersions=...` updates the code but **pins every alias to
   its current version** (`DemandProFunction.pinnedLiveVersion`), so traffic does not move yet.
   A function with no alias yet (first deploy, or a Lambda added by a later issue) gets the version
   CDK publishes. It also passes `-c sessionKeyVersions={"<env>":N}`, the current version of
   `/demandpro/<env>/session-public-key`. The api Lambda's dynamic reference is pinned to that
   version, because CloudFormation resolves an unversioned reference only when the function
   changes for another reason; a newly stored key would otherwise never reach it (#99).
3. There is no migration step. Every stored object carries a `format` number, a reader accepts the
   current and the previous format, and a new format ships in two releases: the first reads both and
   still writes the old one, the second writes the new one (design §18.5).
4. `release_lambdas.sh` publishes a version of every function and shifts `live` to it. The alias
   update is atomic; old instances drain on their own.
5. `upload_web.sh` stores the build under `releases/<sha>/` in the web bucket, makes it live and
   records it in `releases/current.json` (`sha` and `previousSha`). Hashed files under `assets/` are
   `public,max-age=31536000,immutable`, `index.html` is `no-cache`, anything else caches for an
   hour. Old hashed files are never deleted, so a browser holding the previous `index.html` keeps
   working during the switch. `invalidate_cache.sh` then invalidates `/index.html`.
6. `smoke_check.sh` requests `GET /api/health` through CloudFront.
7. `prune_versions.sh` deletes old Lambda versions (#189). Each function keeps the version `live`
   points at, the 3 before it, any newer ones (left by a rollback) and any version another alias
   uses. It runs last, so a failed deploy keeps every rollback target. The version CDK publishes
   for a new function has a `Retain` policy, so CloudFormation never tries to delete a version
   `live` still uses (that delete fails and CloudFormation retries it for 30 minutes). The deploy
   role's version permissions come from `DemandPro-DeployAccess`; until the owner redeploys that
   stack, this step warns and deletes nothing.

`releases/<sha>/manifest.json` holds the Lambda version numbers of that release. The whole
`releases/` prefix is reachable through CloudFront like any other web file; it contains only SHAs
and version numbers.

Every function with a `live` alias must be listed in `DEMANDPRO_FUNCTIONS` in
`scripts/pipeline_common.sh` (currently `api`, `auth`, `import`, `snapshot`, `compaction`, `projection`, `gc`
and `dr-bundle`). A test
fails when the list and the CDK app disagree, so a new Lambda must be added to that list.

### Rolling back

Run the **Rollback** workflow from `main`, choosing the environment and, optionally, a full SHA
(empty restores the previous release). It shifts the aliases back to the versions recorded for that
release, copies that release's web build back to the bucket root and invalidates `/index.html`; this
takes seconds. Database migrations are **never** rolled back. To roll forward again, run it with
the later release's SHA. Only the last 3 releases before the current one can be restored: a release
whose Lambda versions were pruned is refused before any alias moves. Rollbacks, like deploys, run without an approval step.

### Access control

- This repository uses GitHub's **immutable OIDC subject** format, so tokens name the repository
  as `repo:rakeshsasidharan@16108001/demand-pro@1474105195` (`<prefix>` below), not
  `repo:rakeshsasidharan/demand-pro`. The roles trust only that form; trusting the legacy form
  makes every sign-in fail with `Not authorized to perform sts:AssumeRoleWithWebIdentity`. Check
  the format with `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`, and set
  `githubSubjectPrefix` if it ever changes.
- The deploy role trusts only `<prefix>:ref:refs/heads/main` and the `prod` GitHub Environment,
  so a run from any other branch, or from an environment that does not exist
  in the trust policy, cannot assume it. `DeployAccessStack` tests cover both roles' trust
  conditions.
- The deploy role converts each environment's model to attribute dimensions after the smoke test
  (`infra/scripts/convert_attributes.sh`, #275). For that it may read and write the log table's
  `MODEL` and `SCN#*` partitions (`dynamodb:LeadingKeys`; no `Scan`, no `dynamodb:*`) and
  `GetObject`/`PutObject` on the `models/` prefix of `demandpro-*-data-<account>`. The pipeline
  cannot update its own role: the owner redeploys `DemandPro-DeployAccess` **before** merging a
  change to these statements. An `AccessDenied` fails the deploy step.
- The diff role trusts only `<prefix>:pull_request` and can read, not change, `DemandPro-*`
  stacks. `cdk diff` runs with `--method=template`, which uses only the lookup role. Pull requests
  from forks get no OIDC token and skip the job.
- Prod has no manual approval (#90). What guards it: a prod deploy runs only after the dev deploy
  of the same SHA succeeded, including its migration and smoke check; the `prod` GitHub
  Environment accepts only `main`; and a bad release is undone with the Rollback workflow.
- In `cdk diff` output the Lambda version and alias resources always differ: deployed stacks pin
  the alias to the version the pipeline last released, while a pull request synthesises the
  unpinned form.
- Deploys per environment are serialised (`concurrency`) and never cancelled mid-run. A run still
  queued when a newer one arrives is cancelled, so prod always moves forward to the latest `main`.
  Re-running an old run's prod job would deploy the older build; use the Rollback workflow
  instead.

### Values the owner supplies

CDK creates these empty or with a placeholder, retains them, and never overwrites them:

| Item                                           | What to set                                                                |
| ---------------------------------------------- | -------------------------------------------------------------------------- |
| `demandpro/<env>/google-oauth` (secret)        | JSON `{client_id, client_secret}` of the Google OAuth client (#39, §15.13) |
| `demandpro/<env>/session-signing-key` (secret) | ES256 private key, PKCS#8 PEM (#39)                                        |
| `/demandpro/<env>/session-public-key`          | The matching public key PEM. Holds `UNSET` until set; deploy afterwards.   |
| `/demandpro/<env>/access/allowed-emails`       | Comma-separated planner emails. Holds `UNSET` until edited (fails closed). |
| `/demandpro/<env>/access/admin-emails`         | Comma-separated admin emails. Holds `UNSET` until edited.                  |

Step-by-step commands: [design/google-sign-in-runbook.md](../design/google-sign-in-runbook.md).

## DNS and TLS

All environments use the **existing** public `rpillai.dev` zone, in the same account (§15.14).
No hosted zones are created and no NS delegation is needed.

| Environment | Hostname                    |
| ----------- | --------------------------- |
| prod        | `demandpro.rpillai.dev`     |
| dev         | `dev.demandpro.rpillai.dev` |

- The zone is referenced by ID (`hostedZoneId`) and never owned. Each environment's stacks create
  and delete only their own records: the A and AAAA aliases to CloudFront (`AppStack`) and the
  certificate's validation records (`CertStack`, validated in us-east-1).
- `appDomain` must be a subdomain of `hostedZoneName`; synth fails otherwise, so a typo cannot
  create records outside `demandpro.rpillai.dev`.
- The deploy role may change records only in that zone and only for names under
  `demandpro.rpillai.dev`, through the `route53:ChangeResourceRecordSetsNormalizedRecordNames`
  condition.
- Direct access is blocked: the web bucket is private behind CloudFront OAC, and the `api` Lambda
  rejects requests without the `X-Origin-Verify` header CloudFront adds.

After a deploy, check an environment from outside with
`infra/scripts/smoke_check.sh <hostname> [api-endpoint] [web-bucket-url]`. It verifies HTTPS with a
valid certificate, `GET /api/health` through CloudFront (retrying up to a minute while a cube
loads), and, when the raw API Gateway endpoint and bucket URL are given, that both answer 403.
The #38 pipeline runs it as its smoke test.

## Lambdas

`lib/constructs/demandpro_function.ts` (`DemandProFunction`) is the single way to add a Lambda. It
sets Node.js 22 on ARM64, the `demandpro-<env>-<name>` name, a dedicated execution role, a log
group with the environment's retention, reserved concurrency and a `live` alias. Pass only
statements for this environment's own resources in `policyStatements`.

`AppStack` defines `api`, `auth`, `import`, `snapshot`, `compaction`, `projection`, `gc` and `dr-bundle`, all
outside a VPC. The issues that added them:

- **#39** `auth` (done) and the CloudFront `/auth/*` behaviour.
- **#40** `import` (done) and its S3 notification on `imports/`.
- **#43** `snapshot` (done) and its S3 notification on `snapshot-requests/`; since #152 it compacts the
  scenario a marker names.

The `import` Lambda (#40) runs the import pipeline over the log table and the data bucket, one at a
time, for up to 15 minutes. It may only read `imports/*`. S3 starts it for ObjectCreated under the `imports/` prefix.

Buckets live in `DataStack`. To subscribe a Lambda in `AppStack` to bucket events without
creating a cyclic dependency, import the bucket by name first
(`Bucket.fromBucketName`) and call `addEventNotification` on that reference.

The `live` alias points at the version published for the current code. The pipeline (#38) decides
when traffic moves; if it needs the alias to stay put during `cdk deploy`, change
`DemandProFunction` rather than adding a second alias.

## Observability, budgets and backups

- **Metrics.** The Lambdas write custom metrics as Embedded Metric Format log lines
  (`apps/api/src/telemetry/emf_metrics.ts`, namespace `DemandPro`, dimension `Environment`): `ColdStart`,
  `SnapshotLoadDuration`, `CatchUpRows`, `SpreadDuration`, `RequestDuration` (dimension `Resuming`) and
  `ImportFailures`. `infra/lib/metrics.ts` holds the same names and a test
  checks they match. Responses served while a cube loads must set the `x-demandpro-resuming` header so
  they are excluded from the warm latency alarm.
- **Dashboard** `demandpro-<env>-overview` in every environment: requests, latency, cold starts (including
  `InitDuration` from the Lambda report lines), snapshot load, catch-up rows, spread
  durations and the log table's throttled requests.
- **Prod alarms**, all sent to the `demandpro-prod-alerts` SNS topic: Lambda error rate above 1% over 5 minutes,
  API Gateway 5xx, warm p95 above 1 s (resume requests excluded), any Lambda throttle, import failures, the log table's
  throttled requests and system errors, and the projection lag. The budget alert covers the last condition in §15.10.
- **Budgets.** `demandpro-<env>-monthly` (USD 30 prod, 10 dev) filtered by the cost allocation tag
  `demandpro:environment`, and `demandpro-account-monthly` (USD 50, `DemandPro-AccountBudget`). Each alerts at 100% of
  actual and forecasted spend. Budgets need a subscriber, so they are only created when `alertEmail` is set.
  **One-time step (owner):** in the Billing console, open Cost allocation tags and activate the user-defined tag
  `demandpro:environment`. Until then the per-environment budgets report zero. Activation can take up to 24 hours.
  Confirm the email subscription to the SNS topic in your inbox after the first deploy.
- **Backups.** The log table has 14 days of point-in-time recovery, and the DR bundle below is the off-region copy
  (design §7). AWS Backup and the Aurora vaults are gone (#153). The app only ever deploys to us-west-2 and
  us-east-1; a test fails if a stack is added in any other region. Disaster recovery steps are in `design/dr-runbook.md`.
- **DR bundle (#151).** Every environment has `DemandPro-<env>-DrBucket` (us-east-1, `demandpro-<env>-dr-<account>`) and,
  in `DemandPro-<env>-App`, the state machine `demandpro-<env>-dr-bundle` (daily 10:23 UTC): skip an idle day, export the log
  table into the DR bucket, copy every blob the export references, write `bundles/<T>/manifest.json` last, keep the last 7.
  Restore and the reference check are in `design/dr-runbook.md`.
- **Log table and data bucket (#141).** `DataStack` also creates `demandpro-<env>-log` (DynamoDB, on demand, TTL on
  `ttl`, a `NEW_IMAGE` stream, 14 days of point-in-time recovery, deletion protection in prod) and the versioned
  `demandpro-<env>-data-<account>` bucket for `deltas/`, `bases/` and `models/` (noncurrent versions expire after 7 days).
  The api, import and snapshot roles hold their statements from
  `lib/log_access.ts` (leading-key conditions, no `Scan`, no `s3:DeleteObject`). `-c restoredTables='{"prod":"demandpro-prod-log-<suffix>"}'`
  swaps in a table restored from a point in time (design §7.3). It is empty in normal operation.

## Operational notes

- Origin verification: CloudFront adds `X-Origin-Verify` with the value of
  `demandpro/<env>/origin-verify`. The `api` Lambda rejects requests without it. the value is resolved by CloudFormation at deploy time and
  passed as an environment variable (this saves a Secrets Manager call on every cold start).
- The web bucket's policy is owned by `AppStack` (it refers to the distribution). Empty the
  dev web bucket before destroying its stacks.

## Decommissioning the old backend (#153)

The release that removed Aurora is deployed in two steps, because CloudFormation refuses to delete a
stack output while another stack still imports it:

1. **Deploy 1** (this release): the pipeline first deploys the App stack alone (`cdk deploy
--exclusively`) when the environment's Data stack still has its `ClusterEndpoint` output, so the
   App stack stops importing the cluster. Then everything is deployed: Aurora (deleted with its
   automated backups, because #152 set its deletion policy to `Delete`), the `migrate` Lambda, the
   `AWSLambdaVPCAccessExecutionRole`, the backup plan and `BackupVaultStack` go away. Nothing in the
   app ties the old stacks any more, so the app states their order (#194): in prod the
   `DemandPro-prod-Backup` stack stays with nothing in it and is updated before Data, which drops
   its import of the cluster; Network is updated after Data, once Data no longer imports its
   subnets and security group. The Network stack stays with no consumer until deploy 2.
2. **Clean-up**, per environment, by hand, with credentials that may delete these resources:
   `infra/scripts/decommission_cleanup.sh <dev|prod>` deletes the AWS Backup recovery points and both
   vaults (us-west-2 and us-east-1), the RDS-managed master secret if RDS left it, and the retained
   Aurora log group, then lists anything of the old backend that is left and exits 1 if there is any.
3. **Deploy 2** (#187, this release): `NetworkStack` and the emptied prod Backup stack are no longer
   in the app. The pipeline deploys as usual; it never touches a stack that left the app, so destroy
   the old stacks by hand afterwards, per environment, with credentials that may delete them:
   `cdk destroy DemandPro-<env>-Network` (both environments) and, in prod only,
   `DemandPro-prod-Backup` (us-west-2) and `DemandPro-prod-BackupVault` (us-east-1, which left the
   app in deploy 1 and holds only its retained vault). Then run `decommission_cleanup.sh <dev|prod>`
   again: it also lists these stacks, and must report nothing and exit 0.
