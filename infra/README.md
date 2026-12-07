# DemandPro infrastructure

AWS CDK v2 app (TypeScript) that deploys **dev, staging and prod into one AWS account**, with
no compute charges while idle. Design: tech spec §15
([`design/demand-planning-worksheet-tech-spec.md`](../design/demand-planning-worksheet-tech-spec.md)).

## Stacks

Per environment (`<env>` is `dev`, `staging` or `prod`):

| Stack                           | Region    | Contents                                                                                                                            |
| ------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `DemandPro-<env>-Cert`          | us-east-1 | ACM certificate for the hostname, DNS-validated in the existing `rpillai.dev` zone. Holds the WAF web ACL when `enableWaf=true`.    |
| `DemandPro-<env>-Network`       | us-west-2 | VPC over two AZs, private isolated subnets only, S3 gateway endpoint, security groups. No NAT gateway, no interface endpoints.      |
| `DemandPro-<env>-Data`          | us-west-2 | Aurora Serverless v2 PostgreSQL 16 (min 0 ACU, auto-pause, IAM auth, RDS-managed secret); `web`, `imports` and `snapshots` buckets. |
| `DemandPro-<env>-App`           | us-west-2 | `api` and `migrate` Lambdas, HTTP API, CloudFront (OAC, origin-verify header), alias records, access parameters and secrets.        |
| `DemandPro-<env>-Observability` | us-west-2 | Alert topic. #41 adds the dashboard, alarms and budgets.                                                                            |

Shared: `DemandPro-DeployAccess` (us-west-2) creates the `demandpro-github-deploy` and
`demandpro-github-diff` roles that GitHub Actions assumes. It **imports** the account's existing
GitHub OIDC provider and never creates, changes or deletes it.

## Environment isolation

- Physical names start with `demandpro-<env>-`; SSM parameters live under `/demandpro/<env>/` and
  secrets under `demandpro/<env>/`.
- Every resource carries the tag `demandpro:environment=<env>` (`shared` for DeployAccess).
- IAM grants name the environment's own ARNs only. Nothing holding data is shared.
- Prod stacks have termination protection, prod Aurora has deletion protection, and prod
  buckets, parameters and secrets are retained on stack deletion.

## Configuration

Account and hosted zone are never hard-coded. Pass them as CDK context (`-c key=value`) or as
environment variables:

| Context key             | Environment variable          | Required | Default                                 |
| ----------------------- | ----------------------------- | -------- | --------------------------------------- |
| `account`               | `DEMANDPRO_ACCOUNT_ID`        | yes      |                                         |
| `hostedZoneId`          | `DEMANDPRO_HOSTED_ZONE_ID`    | yes      |                                         |
| `hostedZoneName`        | `DEMANDPRO_HOSTED_ZONE_NAME`  | no       | `rpillai.dev`                           |
| `appDomain`             | `DEMANDPRO_APP_DOMAIN`        | no       | `demandpro.rpillai.dev` (prod hostname) |
| `enableWaf`             | -                             | no       | `false`                                 |
| `lambdaBundleDir`       | `DEMANDPRO_LAMBDA_BUNDLE_DIR` | no       | `apps/api/dist/lambda`                  |
| `githubRepository`      | `DEMANDPRO_GITHUB_REPOSITORY` | no       | `rakeshsasidharan/demand-pro`           |
| `githubOidcProviderArn` | `DEMANDPRO_GITHUB_OIDC_ARN`   | no       | derived from the account                |
| `cdkQualifier`          | `DEMANDPRO_CDK_QUALIFIER`     | no       | `hnb659fds` (the existing bootstrap)    |
| `alertEmail`            | `DEMANDPRO_ALERT_EMAIL`       | no       | no subscription                         |

Sizes per environment (§15.5) are in `lib/config.ts`. The region is us-west-2; the certificate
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

Deploys go through the GitHub Actions pipeline (#38). The only manual deploy is the first one.

### First deploy: `DemandPro-DeployAccess` (repo owner, once)

The pipeline signs in with a role this stack creates, so the owner deploys it by hand from a
machine with the `dev` AWS profile:

```sh
pnpm --filter @demandpro/api build:lambda
pnpm --filter infra cdk deploy DemandPro-DeployAccess --profile dev --region us-west-2
```

### One-time database users (repo owner, after the first deploy of each environment)

The Lambdas connect to Aurora with IAM authentication, and in-VPC functions cannot call Secrets
Manager. The database users therefore have to exist once. Connect as `demandpro_admin` (its
password is in the RDS-managed secret named in the cluster's `MasterUserSecret`) from a session
inside the VPC or with the RDS Query Editor, and run:

```sql
CREATE ROLE migrator LOGIN;
GRANT rds_iam TO migrator;
GRANT CREATE, USAGE ON SCHEMA public TO migrator;
GRANT CREATE ON DATABASE demandpro TO migrator;

CREATE ROLE app_user LOGIN;
GRANT rds_iam TO app_user;
GRANT USAGE ON SCHEMA public TO app_user;
ALTER DEFAULT PRIVILEGES FOR ROLE migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;
ALTER DEFAULT PRIVILEGES FOR ROLE migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO app_user;
```

`migrator` is used by the `migrate` Lambda; `app_user` by the `api` Lambda (§15.8).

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

| Environment | Hostname                        |
| ----------- | ------------------------------- |
| prod        | `demandpro.rpillai.dev`         |
| staging     | `staging.demandpro.rpillai.dev` |
| dev         | `dev.demandpro.rpillai.dev`     |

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
valid certificate, `GET /api/health` through CloudFront (retrying up to a minute while Aurora
resumes), and, when the raw API Gateway endpoint and bucket URL are given, that both answer 403.
The #38 pipeline runs it as its smoke test.

## Lambdas

`lib/constructs/demandpro_function.ts` (`DemandProFunction`) is the single way to add a Lambda. It
sets Node.js 22 on ARM64, the `demandpro-<env>-<name>` name, a dedicated execution role, a log
group with the environment's retention, reserved concurrency and a `live` alias. Pass only
statements for this environment's own resources in `policyStatements`.

This issue defines `api` and `migrate`. Later issues add their own, in `AppStack`:

- **#39** `auth` (done) and the CloudFront `/auth/*` behaviour (outside the VPC).
- **#40** `import` and its S3 notification on `imports/`.
- **#43** `snapshot` and its S3 notification on `snapshot-requests/`.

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
  `ImportFailures`. In-VPC functions never call CloudWatch. `infra/lib/metrics.ts` holds the same names and a test
  checks they match. Responses served while the database resumes must set the `x-demandpro-resuming` header so
  they are excluded from the warm latency alarm.
- **Dashboard** `demandpro-<env>-overview` in every environment: requests, latency, cold starts (including
  `InitDuration` from the Lambda report lines), snapshot load, catch-up rows, Aurora ACU (0 means paused) and spread
  durations.
- **Prod alarms**, all sent to the `demandpro-prod-alerts` SNS topic: Lambda error rate above 1% over 5 minutes,
  API Gateway 5xx, warm p95 above 1 s (resume requests excluded), any Lambda throttle, import failures and Aurora at
  max ACU for 15 minutes. The budget alert covers the seventh condition in §15.10.
- **Budgets.** `demandpro-<env>-monthly` (USD 30 prod, 10 staging, 10 dev) filtered by the cost allocation tag
  `demandpro:environment`, and `demandpro-account-monthly` (USD 50, `DemandPro-AccountBudget`). Each alerts at 100% of
  actual and forecasted spend. Budgets need a subscriber, so they are only created when `alertEmail` is set.
  **One-time step (owner):** in the Billing console, open Cost allocation tags and activate the user-defined tag
  `demandpro:environment`. Until then the per-environment budgets report zero. Activation can take up to 24 hours.
  Confirm the email subscription to the SNS topic in your inbox after the first deploy.
- **Backups.** `DemandPro-prod-Backup` runs a daily AWS Backup of the prod Aurora cluster (05:00 UTC, 14 days)
  and copies each backup to `demandpro-prod-vault-dr` in us-east-1 (`DemandPro-prod-BackupVault`, deploy it
  first; the dependency is set in CDK). us-east-1 is already bootstrapped for the certificates and covered by the
  deploy role, so DR needs no extra region setup. The app only ever deploys to us-west-2 and us-east-1; a test
  fails if a stack is added in any other region. Disaster recovery steps are in `design/dr-runbook.md`.
- **Disaster recovery context.** `-c restoredClusters='{"prod":{...}}'` points an environment at a hand-restored
  cluster (see the runbook). It is empty in normal operation.

## Operational notes

- Origin verification: CloudFront adds `X-Origin-Verify` with the value of
  `demandpro/<env>/origin-verify`. The `api` Lambda rejects requests without it. In-VPC functions
  cannot call Secrets Manager, so the value is resolved by CloudFormation at deploy time and
  passed as an environment variable.
- The web bucket's policy is owned by `AppStack` (it refers to the distribution). Empty the
  dev and staging web buckets before destroying their stacks.
- Aurora's master user is `demandpro_admin`; applications never connect as it.
