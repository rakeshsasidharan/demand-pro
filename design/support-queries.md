# Support queries without SQL

PostgreSQL is gone, so support questions are answered from two places:

| Question | Tool |
|---|---|
| Audit trail, model changes, import jobs, log heads | DuckDB over a DynamoDB export (this guide) |
| Planning values and holds of a scenario | The dump script (below) |
| One item | `aws dynamodb get-item` or `query`, or the console's item explorer |

Design background: `design/storage-consistency-protocol.md` §19.5. DuckDB runs on a laptop for
support. It is never part of a Lambda.

## 1. Get an export

The daily DR bundle (§7.4) already exports the table to the DR bucket in us-east-1. For current
data, start an on-demand export. It reads the table's point-in-time-recovery data, so it does
not use read capacity and does not slow the app down. It takes a few minutes and costs about
USD 0.10 per GB, under a cent for this table.

```sh
# Pick the environment's table and a bucket you can write to (not the data bucket).
TABLE_ARN=$(aws dynamodb describe-table --table-name demandpro-dev-log \
  --query Table.TableArn --output text)
aws dynamodb export-table-to-point-in-time \
  --table-arn "$TABLE_ARN" \
  --s3-bucket <your-support-bucket> --s3-prefix exports/dev \
  --export-format DYNAMODB_JSON \
  --query ExportDescription.ExportArn --output text

# Wait for COMPLETED, then download it.
aws dynamodb describe-export --export-arn <arn from above> \
  --query ExportDescription.ExportStatus --output text
aws s3 sync s3://<your-support-bucket>/exports/dev ./exports/dev
```

The files are `exports/dev/AWSDynamoDB/<id>/data/*.json.gz`: gzipped JSON lines, one
`{"Item": {…}}` per item, with DynamoDB type tags (`{"S": "text"}`, `{"N": "12"}`).

## 2. Query it with DuckDB

Install DuckDB (`brew install duckdb`, or the CLI from duckdb.org) and open a shell in the
folder that holds `exports/`. DuckDB reads the gzipped lines directly and needs no schema:
items of different kinds read as one table, and an attribute an item does not have is `NULL`.
Replace `<EXPORT>` below with the export folder, for example `exports/dev`.

Item kinds (the partition key `pk` tells them apart):

| `pk` | Item |
|---|---|
| `AUDIT#<scenario id>#<measure id>` | One edit, clear or hold of a measure, projected from the log (§5.6). The details are in the JSON text `Item.row.S` |
| `MODELLOG` | One model change (who changed which object) |
| `SCN#<scenario id>` with `sk` `V#…` | A log entry of the scenario: `genesis`, `delta`, `base`, `freeze`, `thaw` |
| `MODEL` with `sk` `HEAD` | The model head: the current model version and the change that made it |
| `JOB#<id>` | An import job: status, report, lease and progress |

Edits and holds per user and method in a month (change the date):

```sql
-- check: edits_per_user
SELECT Item.user.S AS user_email,
       json_extract_string(Item.row.S, '$.method') AS method,
       count(*) AS edits
FROM read_json('<EXPORT>/AWSDynamoDB/*/data/*.json.gz', format = 'newline_delimited')
WHERE starts_with(Item.pk.S, 'AUDIT#')
  AND CAST(Item."at".N AS BIGINT) >= epoch_ms(TIMESTAMP '2026-12-01')
GROUP BY ALL
ORDER BY user_email, method;
```

Edits that carry a reason, per scenario and measure:

```sql
-- check: edits_with_reason
SELECT Item.scenarioId.S AS scenario_id,
       Item.measureId.S AS measure_id,
       json_extract_string(Item.row.S, '$.reasonCode') AS reason,
       count(*) AS edits
FROM read_json('<EXPORT>/AWSDynamoDB/*/data/*.json.gz', format = 'newline_delimited')
WHERE starts_with(Item.pk.S, 'AUDIT#')
  AND json_extract_string(Item.row.S, '$.reasonCode') IS NOT NULL
GROUP BY ALL
ORDER BY scenario_id, measure_id, reason;
```

The tail of each scenario's log and its model epoch:

```sql
-- check: log_tail
SELECT Item.scenarioId.S AS scenario_id,
       max(CAST(Item.version.N AS BIGINT)) AS tail_version,
       arg_max(CAST(Item.epoch.N AS BIGINT), CAST(Item.version.N AS BIGINT)) AS epoch
FROM read_json('<EXPORT>/AWSDynamoDB/*/data/*.json.gz', format = 'newline_delimited')
WHERE starts_with(Item.pk.S, 'SCN#') AND starts_with(Item.sk.S, 'V#')
GROUP BY ALL
ORDER BY scenario_id;
```

Failed import jobs, with the first problem the report names:

```sql
-- check: failed_imports
SELECT Item.id.S AS job_id,
       Item.type.S AS type,
       Item.createdBy.S AS created_by,
       json_extract_string(Item.report.S, '$.issues[0].reason') AS first_issue
FROM read_json('<EXPORT>/AWSDynamoDB/*/data/*.json.gz', format = 'newline_delimited')
WHERE starts_with(Item.pk.S, 'JOB#') AND Item.status.S = 'failed'
ORDER BY job_id;
```

Model changes, newest first:

```sql
-- check: model_changes
SELECT CAST(Item.version.N AS BIGINT) AS model_version,
       json_extract_string(Item.change.S, '$.user') AS user_email,
       json_extract_string(Item.change.S, '$.entity') AS entity,
       json_extract_string(Item.change.S, '$.action') AS action
FROM read_json('<EXPORT>/AWSDynamoDB/*/data/*.json.gz', format = 'newline_delimited')
WHERE Item.pk.S = 'MODELLOG'
ORDER BY model_version DESC;
```

The current model version and who made the last change:

```sql
-- check: model_head
SELECT CAST(Item.version.N AS BIGINT) AS model_version, Item.changeUser.S AS changed_by
FROM read_json('<EXPORT>/AWSDynamoDB/*/data/*.json.gz', format = 'newline_delimited')
WHERE Item.pk.S = 'MODEL' AND Item.sk.S = 'HEAD';
```

Log entries expire three days after they are written (§7.1), so the export holds the recent
tail of each scenario, not its whole history. The audit trail is not expired.

## 3. Dump a scenario's values and holds

An export holds the log, not the values. To see or move planning values, load the scenario
through the replica, as the API does, and write CSV in the import file format:

```sh
# Needs AWS credentials for the environment and Node 22; run from the repository root.
LOG_TABLE_NAME=demandpro-dev-log DATA_BUCKET=<data bucket of the environment> \
  pnpm --filter @demandpro/api support:dump --scenario BASE --cube DEMAND --out ./dump
```

This writes two files in `./dump`:

- `BASE_DEMAND_values.csv`: `scenario_code, measure_code`, one column per dimension of the cube
  (by code), then one column per week. One line per measure and intersection that has a value;
  an empty cell has no value. For an override measure the cells are its overrides. It imports
  through the normal values import (admin Import page, or the importer CLI), so it can be
  loaded into another environment, and it is a readable backup.
- `BASE_DEMAND_holds.csv`: the same layout with `1` in each held week. It imports through the
  holds import (the cube page of the admin, or `importer holds --cube <code> <file>`): `1` holds
  the cell, an empty cell leaves its hold as it is, and a cell in a closed period or one that
  does not exist is refused with its row number. Load the values first, then the holds.

Query a dump with DuckDB:

```sql
-- Values per measure and product.
SELECT measure_code, count(*) AS lines FROM read_csv('dump/BASE_DEMAND_values.csv') GROUP BY ALL;
```

The dump reads a scenario on either model (tech spec §4.6), so it works before and after an
environment is converted, and the layout of the files is the same. On the tree model a line
names an intersection by the codes of its leaf members; on the attribute model by the codes of
its main items, which the conversion carried over from those leaves. A line lists the same
cells as `POST /cells/query` on the intersection's main item path (one main item step per cube
dimension): for an override measure the dump has the overrides only, where the API shows the
baseline on a leaf without one.

The dump reads the scenario at one log version, so every line is from the same moment, even
while users edit. It needs a replica's worth of memory (the scenario's cubes), so run it on a
laptop, not in a Lambda.
