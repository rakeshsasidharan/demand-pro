# Storage consistency protocol: S3 blobs + DynamoDB

Status: **proposed**. All twelve research items of the Aurora replacement are done (issue #133);
this document covers items 2–8 and 10–12. Aurora stays the live backend until the migration is
approved.

Reference implementation: [`apps/api/src/event_log/`](../apps/api/src/event_log/). It is store-agnostic,
property-tested, and not wired into the app.

## 1. Goal

Replace PostgreSQL as the source of truth for planning values, holds and the audit trail, without
weakening any guarantee the tech spec gives today (§6.4, §15.2):

- Every committed edit is applied exactly once and is never lost.
- An edit's expected-value check and its spread are always computed on current data (no lost
  updates), across any number of Lambda instances.
- Every instance's cube converges to the same state.
- A model change never interleaves with edits: it validates against a fixed state and switches
  atomically.
- Point-in-time restore keeps working (RPO 5 min).

The latency spike (research item 1) showed the building blocks fit the §12 budgets from a Lambda
outside the VPC: a strongly consistent version check took 4–5 ms at p95, a leaf edit 28 ms and a
500k-cell spread 148 ms. A **conditional `PutItem` on the next log version** beat a
`TransactWriteItems` head update under contention: at about 11 edits/s it had a p95 of 48 ms
against 163 ms. This protocol is built around that commit.

## 2. Storage layout

### DynamoDB (one table, on demand, PITR on)

| Item                          | `pk`                         | `sk`                     | Attributes                                                                                                                       |
| ----------------------------- | ---------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Log entry                     | `SCN#<scenario>`             | `V#<version, 12 digits>` | `kind`, `epoch`, `commitId`, `attempt`, `payload` (≤ 64 KiB) or `blobKey`, `freezeUntil`, `at`, `user`, audit rows, `ttl`        |
| Base pointer                  | `SCN#<scenario>`             | `BASE`                   | `version`, `epoch`, `blobKey`                                                                                                    |
| Model head                    | `MODEL`                      | `HEAD`                   | `version`, model document key (research item 5), the change that produced it (`user`, `entity`, `entityId`, `action`, `summary`) |
| Model change log (projection) | `MODELLOG`                   | `<version, 12 digits>`   | one row per model change, as `model_change` today                                                                                |
| Audit projection              | `AUDIT#<scenario>#<measure>` | `<at>#<version>#<n>`     | one row per edit, as `edit_operation` today                                                                                      |
| Override reasons              | `CONFIG`                     | `REASONS`                | `reasons` (id, code, name, active, sortOrder), `nextId`, `rev`                                                                   |
| Import job                    | `JOB#<id>`                   | `JOB`                    | `type`, `s3Key`, `params`, `status`, `leaseUntil`, per-scenario progress, `report` (≤ 200 issues), `createdBy`, timestamps       |

No secondary index is needed: every access pattern is a key lookup or a query on one partition
(§12).

There is no `scenario_version` row and no lock item. **The newest log entry is the version**, and
the conditional put on `V#<next>` is the lock.

### S3 (immutable objects only)

| Key                                                | Content                                                                                                                         |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `deltas/<scenario>/<version>-<writeId>.bin`        | Payload of a delta over 64 KiB (large spreads, pastes, imports)                                                                 |
| `bases/<scenario>/<epoch>-<version>-<writeId>.bin` | Whole scenario state at a version: a manifest plus the existing per-cube snapshot format (`snapshot_format.ts`), holds included |
| `models/<writeId>.json.gz`                         | The model document of one model version (§13)                                                                                   |

No key is ever overwritten (`If-None-Match: *`) or reused: `writeId` is a fresh UUID for every
write. A version alone cannot name a blob, because after a point-in-time restore of the table
the same version is written again with different content, while S3 still holds the blob of the
discarded timeline (§7.3). Since keys are unique, a conditional put that finds its key taken
means an earlier try of the same write landed (an SDK retry), and is treated as success.

## 3. Log entries

| Kind      | Written by                                                           | Effect                                                                                                                    |
| --------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `genesis` | Model change that creates or copies a scenario                       | Version 1. Empty, or loads a base blob (a copy). Names its model document (`modelKey`).                                   |
| `delta`   | Edits, holds, small imports                                          | Applies changed cells and holds.                                                                                          |
| `base`    | Large imports                                                        | Replaces the whole state with a blob.                                                                                     |
| `freeze`  | Model change, step 1                                                 | No state change. Only a `thaw` may follow.                                                                                |
| `thaw`    | Model change, step 3; or a writer, after an abandoned freeze expires | Sets the scenario's epoch. A higher epoch names the new model document (`modelKey`) and rebases the cube onto it (§13.5). |

`epoch` is the model version an entry was computed against. Holds become ordinary versioned
changes inside deltas, so `holds_version` and the re-read of the whole hold set (catch_up.ts)
disappear.

## 4. Invariants (all property-tested)

1. **Contiguity.** A scenario's versions are 1..n with no gaps and no duplicates.
2. **At most once / exactly once.** A request's commit id appears at most once; an acknowledged
   request's appears exactly once, and the reply is the result of the attempt that landed.
3. **No lost updates.** Every delta was planned on the state at the version before it.
4. **Convergence.** Every replica that catches up to version n equals a sequential replay of 1..n,
   whether it started from genesis or from a base.
5. **Fence.** Only a `thaw` follows a `freeze`; only a thaw directly after a freeze raises the
   epoch; every value entry carries the current epoch.
6. **Model changes validate what they switch on.** The state a change prepared on is exactly the
   state at the freeze it thaws.
7. **Bases are exact.** The base pointer's blob equals the replay at its version.
8. **No dangling references.** Every blob an entry or pointer names exists.
9. **The tail carries the model version.** Every scenario's newest entry has `epoch` equal to
   `MODEL/HEAD.version`. The switch writes the head and a thaw in every scenario in one
   transaction, and nothing else changes the epoch, so one read of the tail answers both versions
   a request reports (§12).

## 5. Protocols

### 5.1 Read (`cells/query` and every other use of a cube)

1. Query the tail: `pk = SCN#s`, descending, `Limit 1`, **strongly consistent**. This is the
   version check that replaces `SELECT ... FROM scenario_version`.
2. If the replica is behind, read entries `(local, tail]` in pages of 100, fetch their blobs and
   model documents in parallel, then apply them in order. Fetch before apply, so a failed read leaves the replica
   whole at its previous version.
3. If the tail is _behind_ the replica (a restore), or the first needed entry has expired (§7),
   reload from the base pointer.
4. If any entry fails to apply, drop the replica. The next use reloads it, as `cube_registry.ts`
   does today.

Work on one replica is serialised inside an instance, as `CubeRegistry.serialised` does today.

### 5.2 Commit (edits, holds, paste)

```
loop
  sync to the tail                               (§5.1)
  if an earlier attempt of this request landed → return its result
  if the tail is a live freeze → wait, then ModelChangingError (409, retryable)
  if the tail is an expired freeze → append thaw(old epoch); continue
  if replica epoch ≠ request's model version → return model_changed
  plan on the current state (expected-value check, spread, rounding)
  if nothing changes → return unchanged
  if payload > 64 KiB → put the delta blob (If-None-Match)
  PutItem V#<version+1>, condition attribute_not_exists(pk)
    won     → apply locally, return
    lost    → it may be our own write (an SDK retry): remember the version; back off
    unknown → remember the version; back off
```

- **Expected-value semantics are unchanged.** A lost race replans on the state that now includes
  the winner. The planner then returns `conflict` for that edit exactly as today, because the
  aggregate the user saw is no longer current.
- **Ambiguous writes.** Each request has a commit id (the idempotency key). Every version an
  attempt may have landed on is checked by reading that version back before the commit retries
  or gives up. A late landing cannot cause a second copy: a retry only targets a version after
  one that is already taken.
- **Bounds.** Lost races, failed writes and thaw attempts each give up after `maxAttempts` (25):
  `ScenarioBusyError` (409, retryable), or the store's error, which acts like a lost
  acknowledgement in PostgreSQL. Full-jitter backoff, capped at 200 ms.
- **Cost.** One `PutItem` per commit (1 WCU per KB, half the cost of a transaction), plus about
  2 reads.

### 5.3 Model change (and scenario create or copy)

Today `runMutation` takes `model_version FOR UPDATE` and edits take it `FOR SHARE`. The
replacement has three steps:

1. **Freeze.** Append `freeze(epoch m, freezeUntil = now + 30 s)` to every scenario with the
   same conditional put. It wins or loses against edits like any writer. Writers wait while it
   holds; an edit planned before it loses its race and then sees the freeze.
2. **Prepare.** Run the D16 guards and build anything the change needs (the base blob of a copy)
   on the frozen states, which cannot move.
3. **Switch.** One `TransactWriteItems` does three things: updates `MODEL/HEAD` from m to m+1
   (conditional), puts `thaw(m+1)` at `freezeVersion+1` in every scenario, and puts
   `genesis(m+1)` for every new scenario (all conditional on not existing).

It is all or nothing. If any freeze expired and a writer thawed the scenario, its slot is taken
and the switch fails as a whole, so **clocks are never trusted for safety**. They only decide when
an abandoned freeze stops blocking writers.

- **Cancelled** (prepare throws, or the switch fails): thaw every scenario under m.
- **Unknown switch outcome:** thaw under m first, then read one thaw slot. Each slot is taken by
  the switch or by that thaw, never both, so the read settles it. Only if the store stays
  unreadable does the caller get `ModelChangeOutcomeUnknownError`. Every scenario is consistent
  either way.
- **Scenario copy** becomes cheap: the copy's base blob is written in prepare, and the copy
  starts from it. No 26M-row insert.
- **Limit:** one transaction holds 100 items, so a change can switch at most 99 scenarios (the
  head is the 100th). Scenarios are few. Past that, archived scenarios would need a different
  treatment.
- **Behaviour change:** edits are held for the whole change, not only its commit. `prepare` must
  stay short: validate and write blobs only. Cubes rebase lazily, when each replica applies the
  thaw.

### 5.4 Compaction (the snapshot Lambda)

1. Build the state at the tail from the latest base plus the entries after it.
2. Put `bases/<s>/<epoch>-<version>-<writeId>.bin` (If-None-Match, fresh `writeId`).
3. Advance the base pointer, forward only (conditional on `version < new`).
4. Set `ttl` on entries _below_ the base's version (§7.1). The tail entry always stays, because
   it may be a freeze that writers must see.

The existing triggers still apply: a catch-up past 100k cells, an import, or a model change drops a
request marker. A crash between steps leaves only unreferenced blobs or unexpired entries.

### 5.5 Imports

- A value import becomes one `base` commit per scenario, built one scenario at a time and merged
  one measure at a time, so it fits in 3 GB at the ceiling (§15.3).
- **Idempotency.** The commit id is `import:<jobId>:<scenario>`. When an S3 event is redelivered,
  the job looks for that id from the version it recorded at its start (`findCommit`) before
  writing again.
- **Behaviour change:** an import into several scenarios is atomic per scenario, not across all
  of them. The import report records each scenario's outcome.

### 5.6 Audit trail and history

Each delta carries its audit rows (method, scope, factor, reason, note). A DynamoDB Streams
consumer projects them into `AUDIT#…` items for the history endpoint, writing idempotently by
version and row index. History therefore lags commits by about a second. The log itself remains
the complete audit trail.

## 6. Why strongly consistent reads

An eventually consistent tail can be stale. A writer would then plan on an old state and race for
a version that is already taken. That is safe, because it simply loses, but it wastes attempts.
More importantly, a stale read could miss a freeze. Every protocol read is strongly consistent: 1
RCU per 4 KB, about 4 ms in the spike.

## 7. Retention, garbage collection, backup and restore (research item 3)

The targets stay those of tech spec §15.11: **RPO 5 minutes and RTO 2 hours** for a restore in
us-west-2, a **14-day** restore window in prod (1 day in dev), and a **daily copy in us-east-1**
for the loss of the region. What changes is that S3 now holds unique data: bases and large
deltas exist nowhere else, so "cube snapshots are never backed up" no longer holds.

DynamoDB PITR restores only the table. S3 is not restored. Every rule below exists so that a
table restored to any moment T inside the window finds every blob it references.

### 7.1 Log entries

- PITR on, `RecoveryPeriodInDays` 14 in prod and 1 in dev. The price does not depend on the
  window.
- Compaction sets `ttl = now + 3 days` on entries below the new base. A restored table holds the
  entries as they were at T whatever TTL deleted later, so the TTL does not need to cover the
  restore window. It only needs to outlast every reader of old versions:
  - an in-flight commit reading back its own versions (seconds; the 29 s request timeout);
  - a browser retry looking up its idempotency key (§11, decision 4);
  - a redelivered import looking up `import:<jobId>:<scenario>` (§5.5).

  A replica that falls further behind reloads from the base pointer (§5.1).

- The audit projection items (`AUDIT#…`) never expire.

### 7.2 Blob garbage collection

S3 lifecycle rules cannot express "delete N days after the object stopped being used":
expiration counts from the object's **creation**. A rule that deletes objects tagged `retired`
after 40 days would delete a base that is 100 days old on the first run after it was tagged,
and a restore to the day before would find it missing. Garbage collection is therefore a daily
Lambda that records when each blob stopped being referenced, and deletes only long after that:

1. **References.** Read the whole table (strongly consistent queries per scenario). The
   referenced set is every base pointer's blob, every blob named by an entry still in the
   table (expired-but-not-yet-deleted entries count), and every model document named by
   `MODEL/HEAD` or by an entry's `modelKey` (§13).
2. **Grace for writes in flight.** Ignore objects younger than 24 hours. A blob is written
   before the entry that names it, at most 15 minutes before for an import, so a young blob
   may simply not be referenced _yet_.
3. **Retire.** An unreferenced object without a `retired-at` tag gets `retired-at=<now>`.
4. **Un-retire.** A referenced object with a `retired-at` tag loses it. This happens after a
   restore, when old blobs are referenced again.
5. **Delete** an object that is unreferenced and whose `retired-at` is more than **16 days**
   ago (the 14-day window plus 2 days of margin).

**Why a restore always finds its blobs.** Take a restore to T, so T ≥ now − 14 days. Suppose a
blob is referenced at T. It can only be retired after it stopped being referenced, which was
after T, so its `retired-at` is after T. Deleting it needs `retired-at` < now − 16 days < T. Both
cannot hold, so the blob still exists. The argument needs no clock agreement between the stores
beyond the 2-day margin, and it holds even if an old deployment's garbage collector is still
running during a restore.

**Safety net.** The bucket has versioning on. A delete only adds a delete marker, and a
lifecycle rule removes noncurrent versions 7 days later. S3 counts those days from when the
version became noncurrent, which is the behaviour the 40-day rule wrongly assumed. A bug in the
garbage collector, or an operator's mistake, can then be undone for a week. The app's Lambdas
have no `s3:DeleteObject` permission; only the garbage collector does.

### 7.3 Restore in us-west-2 (RPO 5 minutes, RTO 2 hours)

1. Choose T, between the earliest restorable time and the latest (about 5 minutes ago).
2. `RestoreTableToPointInTime` into a new table, such as `<prefix>-demandpro-<yyyymmddhhmm>`. It
   takes at least 20 minutes whatever the size.
3. Re-apply what a restore does not carry over: TTL, the stream (for the audit projection), PITR
   with 14 days, deletion protection, tags, and alarms. A restore keeps only the indexes,
   capacity and encryption.
4. Run the read-only **reference check**: every base pointer and entry names a blob that exists.
   §7.2 guarantees it passes. It is there to catch a broken runbook, not a broken protocol.
5. Deploy with the new table's name (the `DataStack` context parameter of §15.11). Every Lambda
   instance starts cold, so no cube from the old timeline survives.
6. No S3 action is needed. The audit projection is in the same table, so it is restored to the
   same moment as the values. Edits after T are lost, together with their audit rows.
7. Keep the old table, which has deletion protection, until the restore is accepted. Deleting a
   table with PITR on leaves a system backup for 35 days at no cost.

**A restore reuses versions.** After a restore to T, new commits take versions the discarded
timeline had already used. Two consequences, both handled and tested:

- **Blob keys must be unique per write (§2).** The first draft named bases by version alone.
  After a restore, compaction found the discarded timeline's base at the same key, took it for
  its own, and served the old state with no error. Deltas with a deterministic commit id (an
  import, or a browser retry with an idempotency key) had the same flaw.
- **Warm cubes must not survive.** A replica that missed the moment the tail went backwards
  could take the new timeline's entries for its own. The restored table is a new table and the
  deploy starts every instance cold, so this cannot happen. Requests still running on the old
  deployment write only to the old table.

### 7.4 Loss of the region: a daily DR bundle in us-east-1

The spec copies a daily Aurora snapshot to us-east-1. The equivalent here must copy **the table
and the blobs it references, consistently**. Two independent backup jobs, one for the table and
one for the bucket, would each be taken at a different moment, with nothing checking that one
covers the other. So one job builds a self-checking bundle:

1. **Skip if idle.** If no scenario tail and no model head moved since the last bundle, stop.
2. `ExportTableToPointInTime` at time T, full export, into the DR bucket in us-east-1 under
   `exports/<T>/`. Export reads the PITR data, so it consumes no table capacity.
3. Wait for the export (Step Functions, about 5–15 minutes).
4. From the export, list every referenced blob (the same rule as §7.2). Copy each one not yet in
   the DR bucket. Keys are immutable and unique, so "already there" means "already copied", and
   the copy is incremental.
5. Write `bundles/<T>/manifest.json` **last**: T, the export ARN, the model head, and every
   referenced key. A bundle without a manifest is incomplete and is never restored.
6. Garbage-collect the DR bucket: keep the last 7 manifests, their exports, and the union of
   their keys, and delete everything else.

**Region-loss restore.** Pick the newest complete manifest. `ImportTable` from its export into a
new table in us-east-1 (minutes for this size). Deploy the stacks in us-east-1, pointing at that
table and the DR bucket, then run the reference check. RPO is up to 24 hours, as today. RTO is
bounded by deploying the whole app in a new region. That is the same as today, and it includes
the identity and secrets setup of §15.4, which this change does not touch.

A continuous alternative was considered and not chosen: a global-table replica plus S3
replication would bring the RPO down to minutes. But the two replicate independently, so after
a failover the table could name blobs that had not arrived yet. A failover would first need to
truncate scenario logs back to their last fully replicated version, and that is a second
recovery procedure to build and test. The spec asks for a daily copy, so the bundle is enough.

### 7.5 Cost (us-west-2 prices, December 2026)

The assumptions: the spec's usage (5 planners, about 1,000 edits a day), a table of about
0.2 GB, 3–5 scenarios with bases of about 100 MB each after gzip, and 1–3 compactions per active
scenario a day.

| Item                                                                                                  | Price                                                                              | Typical prod month     |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------- |
| PITR                                                                                                  | USD 0.20 per GB-month                                                              | ≈ USD 0.04             |
| Live bases (≈ 0.5 GB), retired blobs kept 16 days (≈ 13 GB), noncurrent versions kept 7 days (≈ 6 GB) | USD 0.023 per GB-month                                                             | ≈ USD 0.45             |
| GC tagging (PUT-priced) and listing                                                                   | USD 0.005 per 1,000                                                                | < USD 0.01             |
| DR export, one per active day                                                                         | USD 0.10 per GB                                                                    | ≈ USD 0.45             |
| DR blob copies (new bases only)                                                                       | USD 0.02 per GB transferred                                                        | ≈ USD 0.20             |
| DR bucket: 7 bundles of exports and bases (≈ 4 GB)                                                    | USD 0.023 per GB-month                                                             | ≈ USD 0.10             |
| **Total**                                                                                             |                                                                                    | **≈ USD 1.25 a month** |
| **Idle month**                                                                                        | PITR, live bases and the DR bucket; retired blobs age out and the bundle job skips | **≈ USD 0.10**         |

A restore costs USD 0.15 per GB, whether a PITR restore or an import: about 3 cents here.

## 8. Failure modes

| Failure                                                                        | Outcome                                                                                                                                 |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Lambda dies after the delta blob, before the entry                             | Orphan blob, collected by the sweep. Request failed; nothing applied.                                                                   |
| Put lands, reply lost (timeout)                                                | Commit id found at that version. Reported committed, applied once.                                                                      |
| SDK retry finds its own put (`ConditionalCheckFailed`)                         | Same as above.                                                                                                                          |
| Put lands after the retry was sent                                             | Retry loses on that version, finds its commit id. Applied once.                                                                         |
| Store keeps failing                                                            | Bounded retries, then the store error (a lost acknowledgement, as in PostgreSQL).                                                       |
| Two instances edit the same scenario                                           | One wins each version; the other replans on the new state (expected-value conflict as today).                                           |
| Admin Lambda dies while scenarios are frozen                                   | Writers blocked until the lease expires (30 s, §15.4), then the first writer thaws under the old model. A late switch fails as a whole. |
| Switch outcome unknown                                                         | Settled by thawing then reading a thaw slot; else `ModelChangeOutcomeUnknownError` with consistent scenarios.                           |
| Compaction dies between blob and pointer                                       | Orphan base blob. Pointer unchanged.                                                                                                    |
| A replica is so far behind that entries expired                                | Reloads from the base pointer.                                                                                                          |
| A blob read fails during catch-up                                              | The replica stays whole at its version; the request fails and is retried.                                                               |
| Corrupt log (gap, wrong epoch, missing blob)                                   | `CorruptLogError`, replica dropped, alarm. It never happened under fault injection.                                                     |
| Point-in-time restore                                                          | New table at T; redeploy, so every cube starts cold; no S3 action (§7.3).                                                               |
| Compaction after a restore reaches a version the discarded timeline compacted  | Fresh base key; the old timeline's base is never mistaken for the new one (§2).                                                         |
| A browser retry after a restore reuses its idempotency key at a reused version | Fresh delta key; the retry looks for its key from the version it saw, and applies at most once.                                         |
| Garbage collector bug or operator deletes a live blob                          | Versioning keeps it as a noncurrent version for 7 days; restore it by copying the version back.                                         |
| Loss of us-west-2                                                              | Import the newest complete DR bundle in us-east-1; RPO up to 24 hours (§7.4).                                                           |

## 9. Verification

The reference implementation has unit tests and two fast-check property tests (the protocol
below, and the value-count index in §14.4):

- **Unit (42 tests):** races staged at exact points, each kind of ambiguous write, a late landing,
  blob failures, gaps after expiry, restore (including compaction and a reused commit id on the
  new timeline), corruption, freeze wait and expiry, bounded retries, and model documents (the
  rebase receives the document its thaw names; a missing one is corruption that leaves nothing
  half-applied; another version's document is refused). Fence tests cover
  freeze, prepare and switch, cancellation, an expired lease, a `prepare` that ends too close to
  its lease (cancelled without a switch), copy, concurrent changes, and lost
  or unknown switch outcomes.
- **Property:** `fc.scheduler` chooses the order in which every store request arrives and every
  reply returns, across 2–3 instances running increments (inline and in blobs), reads,
  compactions, model changes and **point-in-time restores**. A restore starts a new table from
  an earlier mark and redeploys: new work uses the new table, requests in flight finish on the
  old one, and one bucket serves both. A failed increment is retried once the way the browser
  will (decision 4): same idempotency key, looked up from the version it saw, against whatever
  table is deployed now. Random faults (`fail_before`, `fail_after`, `lost_ack`) hit every store
  call. Invariants 1–9 are checked against a sequential replay of the table in service at the
  end. One run of 1,000 schedules covered:

  | Path                                              | Count |
  | ------------------------------------------------- | ----- |
  | Acknowledged commits                              | 1,748 |
  | Ambiguous writes                                  | 404   |
  | Replans after a lost race                         | 148   |
  | Blob deltas                                       | 886   |
  | Model changes                                     | 138   |
  | Cancelled freezes                                 | 231   |
  | Bases                                             | 328   |
  | Restores                                          | 590   |
  | Versions rewritten differently after a restore    | 221   |
  | Browser retries                                   | 972   |
  | Retries that found their first attempt had landed | 40    |

  The test asserts every one of these paths is reached, so a vacuous pass fails.

- **The test catches planted bugs:**
  - disabling commit-id resolution failed after 10 schedules (a double apply);
  - dropping the switch-outcome check failed after 125;
  - naming bases by version alone failed after 389, with a minimal counterexample: increment,
    compact, restore, compact on the new timeline;
  - a replica that drops the model document when it rebases failed on the first schedule;
  - a switch that leaves the model document off its thaws failed after 3.

  Naming _deltas_ by commit id alone needs a rarer sequence, and 5,000 schedules did not reach
  it. A restore must land in the middle of a request, the new timeline must reach the same
  version, and the payload must differ. A unit test covers that exact sequence instead; it
  failed before the fix.

- **Bugs found, now fixed with regression tests:**
  1. A commit retried forever when every write failed, because unknown outcomes were not
     bounded. Found by the property test.
  2. A model change that landed was reported as failed when the follow-up read also failed.
     Found by the property test.
  3. After a point-in-time restore, compaction reused the discarded timeline's base and served
     its state (§7.3). Deltas with a deterministic commit id had the same flaw. Found while
     designing restore, then reproduced by unit tests before the fix.
  4. The first draft's blob expiry (tag `retired`, delete after 40 days) would have deleted
     blobs a restore needs, because S3 counts lifecycle days from creation (§7.2). This was a
     design error with no code yet, so it is fixed in the design.

Not covered yet:

- the S3 adapter against real S3 (its `ifAbsent` contract is tested on the local disk store, and
  the DynamoDB adapter against DynamoDB Local; §17);
- the projection consumer;
- the garbage collector and the DR bundle job (§7.2, §7.4);
- a live restore drill to measure the RTO. AWS documents at least 20 minutes for a PITR
  restore, against a 2-hour target. The drill belongs with the runbook (tech spec item 41).

## 10. Mapping to today's code

| Today                                                          | Becomes                                                                                        |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `snapshot/catch_up.ts`                                         | `ScenarioReplica` catch-up (§5.1)                                                              |
| `snapshot/cube_registry.ts`                                    | Holds one `ScenarioReplica<ScenarioCubes>` per scenario; the LRU stays                         |
| `cells/cell_edit_service.ts` `commit()`                        | `replica.commit()`; the planner is today's `evaluate()`, the payload its `changes` and `audit` |
| `cells/hold_service.ts`                                        | Same, with hold changes in the payload; `holds_version` removed                                |
| `cells/edit_persistence.ts`                                    | Payload encoding: changed cells as packed arrays, plus audit rows                              |
| `model/transaction.ts` `runMutation`                           | `changeModel` around the model-document update (research item 5)                               |
| Schema constraints and `0001_integrity_triggers.sql`           | `validateDocument` and `validateTransition` in `prepare` (§14.1)                               |
| D16 value queries in `model/*.ts`                              | Value guards on `frozenCounts` (§14.3)                                                         |
| `model/errors.ts` `translateDatabaseError`                     | Removed; the validators return the same errors (§14.2)                                         |
| `model/scenarios.ts` `copyScenario`                            | `changeModel` with `newScenarios`; the base blob is written in prepare                         |
| `import/values_import.ts`                                      | One commit per scenario (§5.5)                                                                 |
| `snapshot/snapshot_service.ts`                                 | `compactScenario`; the snapshot format becomes the base format                                 |
| `override_service.ts` `history()`                              | Query on the audit projection                                                                  |
| S3 lifecycle on snapshots (7 days, tech spec §15.2)            | Garbage collection Lambda (§7.2); bucket versioning with 7 days of noncurrent versions         |
| AWS Backup daily cross-region snapshot copy (tech spec §15.11) | Daily DR bundle in us-east-1 (§7.4)                                                            |

## 11. Decisions (accepted 2026-12-19)

1. **Edits are held during a model change.** A hold of a few seconds, or up to the 30 s lease if
   an admin Lambda crashes, is accepted in place of today's brief lock. Validating after the fact
   was rejected because it weakens the D16 guards. Consequences:
   - A held edit gets `409 model_changing` (retryable) after `freezeWaitMs` (5 s).
   - The grid shows a "model is being updated" notice and retries by itself with backoff, keeping
     the user's pending edits.
   - The lease is 30 s, three times the worst `prepare` measured in research item 7 (§15.4).
2. **Imports into several scenarios are atomic per scenario.** Accepted, with resumable jobs:
   - Each scenario's commit id is `import:<jobId>:<scenario>` (§5.5), so a retried job skips the
     scenarios that already landed and finishes the rest.
   - The import report and the import screen show each scenario's status (done, pending, failed)
     until all are done.
3. **History lags commits by about a second.** Accepted. History is served from the stream
   projection only; the writer does not write audit items directly. The grid already shows a
   user's own edit at once, and the log stays the complete audit trail.
4. **`PATCH /cells` accepts client idempotency keys.** Accepted:
   - The web client sends an `Idempotency-Key` header (a UUID per batch, reused on every retry of
     that batch) and `If-Scenario-Version`, the newest scenario version it has received in any
     response (`versions.scenario`).
   - The server uses the key as the commit id. Before planning, it looks for that commit id from
     `If-Scenario-Version + 1` to the tail (`findCommit`). If found, it returns the original
     result instead of applying the batch again.
   - A request without the key gets a server-generated commit id, as today. It keeps today's
     behaviour: a blind browser retry can apply twice, though the expected-value check usually
     turns the second copy into a conflict.
   - Holds (`POST /holds`) use the same two headers.
   - **Limit:** the lookup cannot see an attempt that is still in flight. If the first request
     is still running when the retry arrives (the API Gateway timeout is 29 s, the same as the
     Lambda's), both can land. Every edit carries a required `expectedValue`, so the second
     then fails as a conflict and is never applied twice; the user sees a conflict where a
     completed lookup would have shown the original result. Holds carry no expected value,
     but setting or releasing a hold twice has the same effect as doing it once.

## 12. Access patterns (research item 4)

Every database access in `apps/api/src` outside tests, mapped onto the layout of §2: 18 tables,
about 30 modules. Model entities are assumed to live in one model document in S3 per model
version. Research item 5 checks that assumption: the spec budgets the members and intersections
payload at 2 MB compressed at the 50k scale target, which is far above DynamoDB's 400 KB item
limit but a small S3 object.

### 12.1 Where each table goes

| Table today                                                                                                                                  | Becomes                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `dimension`, `dimension_level`, `member`, `cube`, `cube_dimension`, `intersection`, `measure`, `worksheet`, `time_configuration`, `scenario` | The model document for each model version: immutable, under a fresh key, named by `MODEL/HEAD` (item 5) |
| `model_version`                                                                                                                              | `MODEL/HEAD.version`                                                                                    |
| `model_change`                                                                                                                               | The change attributes on `MODEL/HEAD`, projected to `MODELLOG` rows by the stream                       |
| `scenario_version` (`version`, `holds_version`)                                                                                              | The tail entry: its `version`, and its `epoch` for the model version (invariant 9)                      |
| `planning_value`                                                                                                                             | Bases and deltas (§2)                                                                                   |
| `cell_hold`                                                                                                                                  | Part of the scenario state, in the same bases and deltas                                                |
| `edit_operation`                                                                                                                             | Audit rows inside each delta, projected to `AUDIT#…` rows by the stream                                 |
| `override_reason`                                                                                                                            | `CONFIG/REASONS`, one item                                                                              |
| `import_job`                                                                                                                                 | `JOB#<id>`, one item per job                                                                            |

### 12.2 Requests

"Tail" is the strongly consistent `Query` of `SCN#<s>`, newest first, `Limit 1` (§5.1). "Model
document" means it is fetched from S3 only when its version is new to the instance, then served
from memory.

| Request                                                                                                                                               | Today                                                                                                                                                                                              | Becomes                                                                                                                                                                                                           | Calls on the warm path               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `GET /health`                                                                                                                                         | `SELECT 1`                                                                                                                                                                                         | `GetItem MODEL/HEAD`. There is no "resuming" state any more.                                                                                                                                                      | 1 read                               |
| `GET /model`, `/dimensions/:id/members`, `/cubes/:id/intersections`, `/worksheets[/:id]`                                                              | Several queries in a repeatable-read transaction on every request                                                                                                                                  | `GetItem MODEL/HEAD`, then the model document. ETag from the model version.                                                                                                                                       | 1 read                               |
| `GET /versions`                                                                                                                                       | Two `SELECT`s                                                                                                                                                                                      | Tail: `version` and `epoch`                                                                                                                                                                                       | 1 read                               |
| `POST /cells/query`                                                                                                                                   | Version `SELECT`, `planning_value` catch-up, query context per model version                                                                                                                       | Tail, catch-up `Query` on `SCN#<s>` when behind, model document                                                                                                                                                   | 1 read                               |
| `PATCH /cells`                                                                                                                                        | Version `SELECT`; reason `SELECT`; one transaction with the advisory lock, `FOR SHARE`, `FOR UPDATE`, `COPY`, `UPDATE`/`INSERT` of values, `INSERT` of `edit_operation`, `UPDATE scenario_version` | Tail; `GetItem CONFIG/REASONS` only if an edit carries a reason code; conditional `PutItem V#<next>`; S3 `PUT` first if the payload exceeds 64 KiB                                                                | 2–3 calls                            |
| `POST /holds`                                                                                                                                         | As `PATCH /cells`, plus `holds_version`                                                                                                                                                            | As `PATCH /cells`, without reasons                                                                                                                                                                                | 2 calls                              |
| `GET /cells/history`                                                                                                                                  | Versions; `edit_operation` pages joined to `override_reason`, filtered in code                                                                                                                     | Tail; `Query AUDIT#<s>#<m>` newest first, cursor = `ExclusiveStartKey`; names from `CONFIG/REASONS`; the same in-code overlap filter                                                                              | 3+ reads                             |
| `GET /override-reasons`, `POST`/`PATCH /admin/override-reasons`                                                                                       | Table with a unique code                                                                                                                                                                           | `GetItem`; `UpdateItem` conditional on `rev`. Uniqueness is checked in code under that condition; ids come from `nextId`.                                                                                         | 1 call                               |
| Admin model mutations (dimensions, levels, members, cubes and `intersections:generate`, measures, worksheets, time configuration, scenarios and copy) | `runMutation`: `model_version FOR UPDATE`, SQL changes, triggers                                                                                                                                   | `changeModel` (§5.3). `prepare` reads model document N, applies the change in memory, validates (D16 and the trigger rules, item 6), and writes document N+1 under a fresh key. The switch points the head at it. | Fence, plus 1 S3 read and 1 S3 write |
| `POST /admin/imports`, `GET /admin/imports/:id`                                                                                                       | `INSERT`/`SELECT import_job`                                                                                                                                                                       | `PutItem` (`attribute_not_exists`), `GetItem`                                                                                                                                                                     | 1 call                               |
| Import Lambda: claim, progress, finish                                                                                                                | `UPDATE … WHERE status = 'pending'`                                                                                                                                                                | `UpdateItem` with a lease: condition `status = pending OR (status = running AND leaseUntil < now)`; the lease is renewed while it runs; per-scenario progress and the report go on the job item                   | 1 call each                          |
| Import validation and merge                                                                                                                           | `COPY` into temp tables, window-function checks, set-based merges                                                                                                                                  | Validation in memory against the model document (item 8). Values: one commit per scenario (§5.5). Members and intersections: one model change.                                                                    | —                                    |
| Snapshot Lambda                                                                                                                                       | Writes snapshots                                                                                                                                                                                   | `compactScenario` (§5.4)                                                                                                                                                                                          | —                                    |
| Cold start of a cube                                                                                                                                  | Snapshot, then `planning_value` catch-up                                                                                                                                                           | Model document, base pointer, base, entries after it                                                                                                                                                              | —                                    |

### 12.3 Findings

1. **One read per request.** Invariant 9 lets the tail carry both versions, so reads and edits
   need no `MODEL/HEAD` read. It is checked by the property test, across restores and changes
   whose outcome was unknown. A request's version check is one strongly consistent read of about
   4–5 ms (the spike), where today it is one SQL round trip.
2. **No secondary index.** Every pattern is a key lookup or a single-partition query.
   `import_job_status_idx` has no reader today.
3. **Write-only columns are dropped.** Nothing reads `planning_value.updated_at`/`updated_by` or
   `cell_hold.held_by`/`held_at`; the audit trail records who changed what, and when.
4. **Value-count guards are the one pattern with no cheap equivalent.** Several D16 guards count
   values across all scenarios:
   - by measure, before a measure is deleted or a cube changes;
   - for any measure, before the calendar's structure changes;
   - by measure under a member's subtree, before the member is deleted.

   Counting on the frozen states would mean loading every scenario inside `prepare`. That is up
   to 212 MB each, roughly 5–10 s for five scenarios, with every edit held. It contradicts
   decision 1, under which `prepare` must stay short. The proposal is **a value-count index kept
   by the log**:
   - each base records the non-null count per measure and intersection;
   - each delta records its effect on those counts, which the planner knows exactly because it
     plans on the current state.

   The counts at the frozen version are then the base's counts plus the effects of the entries
   after it, with no cube loaded. A member's count sums the intersections that contain its
   subtree, taken from the model document. Designed and tested in §14.3.

5. **Scenario copy can share the source's base blob.** Blobs are immutable, so when the source's
   base is at the frozen version the copy's genesis names the same key, and garbage collection
   counts both references. Compacting the source just before the freeze makes that the usual
   case; otherwise `prepare` writes one base.
6. **Import jobs need a lease.** Today a job claimed by a Lambda that then dies stays `running`
   for ever, and the redelivered S3 event is ignored. Resumable imports (decision 2) need the
   lease above.
7. **The model change log costs no transaction slot.** The change rides on the `MODEL/HEAD`
   update that the switch already makes, and the stream projects it to `MODELLOG`, as for the
   audit trail. A change can still switch 99 scenarios.
8. **The audit projection reads large deltas from S3.** A batch of up to 5,000 edits writes up to
   5,000 audit rows, more than an item can hold. They travel in the delta's blob, and the stream
   consumer reads it and writes the rows with `BatchWriteItem`, idempotently by version and row
   index (§5.6).
9. **Ids.** `bigserial` ids become counters: `nextId` in the model document for model entities
   and scenarios (allocated in `prepare`, serialised by the fence), and `CONFIG/REASONS.nextId`
   for reasons. Import job ids stay UUIDs. The history cursor becomes the sort key. The
   migration keeps every existing id (research item 12).
10. **No resume state.** `503 resuming` and the Aurora wake-up handling go away with Aurora
    (research item 11).

## 13. The model as one document (research item 5)

### 13.1 Size and load time, measured

The model document was built at scale with the shape of §13.2 and measured on Node 22. Lambda's
ARM cores are roughly 2–3 times slower than the machine used, so scale the times accordingly.
The load time covers gunzip, `JSON.parse`, and building the member and intersection indexes.
"Varied names" uses random, incompressible names and attributes: a worst case for real master
data.

| Model                                       | Members | Intersections | Raw     | gzip    | Load    |
| ------------------------------------------- | ------- | ------------- | ------- | ------- | ------- |
| Scale target: 5,000 products × 10 locations | 5,410   | 50k           | 857 KB  | 68 KB   | ≈ 5 ms  |
| Scale target, varied names                  | 5,410   | 50k           | 1.05 MB | 339 KB  | ≈ 6 ms  |
| Memory ceiling: 30,000 × 10                 | 30,410  | 300k          | 5.6 MB  | 354 KB  | ≈ 27 ms |
| Memory ceiling, varied names                | 30,410  | 300k          | 6.8 MB  | 1.97 MB | ≈ 37 ms |
| 50,000 products × 1 location, varied names  | 50,401  | 50k           | 6.0 MB  | 3.3 MB  | ≈ 40 ms |

- **Members dominate the size.** Intersections stored as one member-id column per dimension
  compress to almost nothing.
- **Fetching is cheap too.** An S3 `GET` returned its first byte in about 25 ms in the spike, so
  even the 3.3 MB worst case arrives in well under 100 ms from a Lambda.
- **One document is enough.** The worst case measured is under 4 MB. Split it only if a model
  ever passes about 16 MB compressed: a manifest would then name content-addressed parts (one per
  dimension, one per cube), and a change would rewrite only the parts it touches.
- **A side finding about the API.** Tech spec §8.2 budgets the members and intersections payload
  at 2 MB compressed. That holds at the scale target even with varied names (about 340 KB). A
  model with 50,000 varied member names would exceed it, whatever the storage. The current
  payload test uses names that compress very well.

### 13.2 Contents and format

- **Key:** `models/<writeId>.json.gz`, immutable and gzip-compressed. It is written in `prepare`
  and named by `MODEL/HEAD.modelKey`, and by the `modelKey` of every genesis entry and of every
  thaw that raises the epoch.
- **Contents:**
  - `format`, `modelVersion`, `nextId`;
  - the time configuration;
  - dimensions, each with its levels and its members as columns: ids, codes, names, parent ids,
    level ids, sort orders, and one column per attribute (time members also have start and end
    dates and a status);
  - cubes, each with its dimension ids and its intersections as one member-id column per
    dimension;
  - measures;
  - worksheets;
  - scenarios (code, name, default flag, status).
- **Not in it:**
  - override reasons, which change without freezing edits (`CONFIG/REASONS`);
  - import jobs;
  - values, holds and the audit trail.
- **Derived structures are not stored.** Leaf positions, member indexes and the compact API
  payloads are computed on load (a few milliseconds) and cached per model version in each
  instance. Ids are kept exactly, so audit rows and bases written earlier still resolve.

### 13.3 Reading it

- A request learns the model version from the tail (invariant 9). An instance fetches each
  version's document once: from `MODEL/HEAD` for the current version, or from an entry's
  `modelKey` for an older version it passes while catching up.
- `GET /model`, `/dimensions/:id/members`, `/cubes/:id/intersections` and `/worksheets` are
  served from the cached document. Their compact payloads are built once per version, with the
  model version as the ETag.

### 13.4 Changing it

- **Steps.** `prepare` copies document N (already cached), applies the change, validates it
  (the integrity rules and D16 guards, research item 6), writes document N+1, and the switch
  names it.
- **Edits are held for about 0.2–0.3 s per typical admin change.** That covers the freeze
  appends (in parallel), validation, the S3 `PUT` (50–150 ms for up to 3.3 MB) and the
  transaction (about 30 ms). It is well within decision 1.
- **Concurrent admin changes.** Two admins changing the model at once: the second gets a
  conflict and retries on document N+1. Today it waits on `FOR UPDATE`.
- **Storage.** Every change writes one document. Superseded ones are collected under §7.2 after
  16 days. In the worst case (200 changes a day, 3.3 MB each) that is about 10 GB, or USD 0.25 a
  month. A model at the scale target (at most 340 KB) costs next to nothing.

### 13.5 Rebasing is now required

Today a snapshot is reused only under the model version it was written for. After any model
change, every cube reloads all its values from PostgreSQL (tech spec §15.2). Without PostgreSQL,
a scenario's values exist only in bases and deltas written under older epochs. Remapping them by
id onto the new model, the **rebase**, therefore becomes a correctness requirement, not an
optimisation.

- **A base describes its own layout.** The snapshot header already records `rowIds`, `weekIds`
  and `measureIds`.
- **Each epoch's layout is reachable.** A delta addresses cells by index in its epoch's layout.
  A replica learns each later layout from the model document its thaw names, fetched with the
  page's other blobs before anything is applied (§5.1).
- **Semantics.** Rows, weeks and measures are kept by id; new ones start empty. Dropped ones
  must hold no values: the D16 guards ensure this on the frozen state, and a violation fails as
  `CorruptLogError`.
- **Most changes need no remap.** Value arrays are indexed by intersection and week, so
  renames, attribute changes, member moves, worksheet changes and period status changes only
  rebuild the structure. Only adding or removing intersections, weeks or measures remaps the
  values.
- **The cost is small.** A remap took 33 ms at the scale target (50k rows × 106 weeks × 5
  measures, with 1% of the rows inserted) and 200 ms at the 300k ceiling, on the machine above.
  It needs two copies of one scenario's values while it runs. Today the same change costs a
  full reload of seconds.
- **In the reference implementation:**
  - entries carry `modelKey`;
  - the replica prefetches the document and passes it to `StateMachine.empty`, `decode` and
    `rebase`;
  - the property test checks that every rebase received its own epoch's document (304 rebases
    in one run).

### 13.6 Consequences for the other items

- **Item 6:** the foreign keys, unique constraints and triggers become a validator over the
  document. The D16 value counts follow §12, finding 4. Both are done in §14.
- **Item 7:** generating intersections at the 300k ceiling fits in memory; the document stays
  under 2 MB.
- **Item 12:** the migration exports the PostgreSQL model into one document for the current
  `model_version`, keeping every id.

## 14. Integrity rules and value guards without a database (research item 6)

Today PostgreSQL enforces the model's rules in three layers: about 90 key, check, unique and
foreign-key constraints (`0000_schema.sql` to `0005`), 20 trigger checks (`0001_integrity_triggers.sql`),
and the D16 guards in `model/*.ts`, which query values before a destructive change. A rule that
slips past the service's own checks surfaces as a 409 or 422 through `translateDatabaseError`.
Without the database, every rule becomes one of three checks, all run in `prepare` (§13.4):

1. **`validateDocument(next)`**: rules about a single model document: shapes, uniqueness,
   references and tree structure.
2. **`validateTransition(current, next)`**: rules that compare documents N and N+1, which the
   triggers enforced with `OLD`/`NEW`.
3. **Value guards**: rules that need the values, read from the **value-count index** (§14.3)
   at the frozen versions.

### 14.1 Where each rule goes

| Rule today                                                                                                                                                                                                                                                      | Kind                              | Becomes                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Non-empty codes and names; enums (`kind`, `status`, `spread_fallback`, calendar type, week start, scenario status); JSON objects (aggregation, number format, override, attributes); level depth 0–9; horizon 1900–2200; fiscal fields only on fiscal calendars | CHECK                             | `validateDocument`, from the same zod schemas the API already uses for requests                                                                                     |
| Unique codes and names (cube, measure, dimension, member per dimension, level depth and name per dimension, scenario, worksheet); one intersection per member tuple; cube dimension positions                                                                   | UNIQUE                            | `validateDocument`, one `Set` pass per collection                                                                                                                   |
| One time dimension; one root per dimension; one default scenario; the default is active                                                                                                                                                                         | Partial unique index, CHECK       | `validateDocument`                                                                                                                                                  |
| Measure and intersection belong to an existing cube; a level, a member's parent and its level are in the member's own dimension; worksheet horizon periods exist                                                                                                | Foreign key                       | `validateDocument`                                                                                                                                                  |
| Only the root `ALL` has no parent, and `ALL` is reserved for it; a root has no level; child depth = parent depth + 1 (no cycles); dates and status only on time members, which need both                                                                        | Trigger                           | `validateDocument`, one pass per dimension                                                                                                                          |
| `is_leaf` kept by a trigger                                                                                                                                                                                                                                     | Trigger                           | Derived on load, not stored (§13.2)                                                                                                                                 |
| A cube's dimensions are standard, distinct and fixed once it has intersections; an intersection has one leaf member per cube dimension, in cube order                                                                                                           | Trigger                           | `validateDocument` (shape), `validateTransition` (fixed once used)                                                                                                  |
| Worksheet dimensions and measures exist, with no duplicates; rows and slicers are disjoint; horizon periods are time members                                                                                                                                    | Trigger, CHECK                    | `validateDocument`                                                                                                                                                  |
| A member never moves to another dimension; a dimension's kind never changes; a level's depth and dimension never change while it has members; a member with children keeps its level; a member used by intersections gets no children                           | Trigger                           | `validateTransition`                                                                                                                                                |
| A member used by intersections cannot be deleted                                                                                                                                                                                                                | Trigger                           | Not a rule any more: `deleteMember` already removes the member's value-less intersections, and the value guard decides                                              |
| Weight measure, override baseline and editable levels refer to measures and levels that exist, with no weight cycle; delete and move checks against these references                                                                                            | Service                           | `validateDocument` and `validateTransition`; `checkMeasure` keeps its logic and reads the document                                                                  |
| The horizon only grows; the calendar structure changes only with no values and no worksheet horizons                                                                                                                                                            | Service                           | `validateTransition` and a value guard                                                                                                                              |
| Values exist for a measure (delete, move to another cube), for a cube's measures (dimension change), for any measure (calendar structure), or under a member's subtree (delete)                                                                                 | Service query on `planning_value` | Value guards on the count index (§14.3)                                                                                                                             |
| `planning_value` and `edit_operation` point at a scenario, measure, intersection and period that exist                                                                                                                                                          | Foreign key                       | The rebase (§13.5): rows, weeks and measures that disappear must hold no values, which the value guards ensure. A violation is `CorruptLogError`, never silent loss |
| `cell_hold` rows go when their measure, intersection or period goes (`ON DELETE CASCADE`)                                                                                                                                                                       | Foreign key                       | The rebase drops holds on rows, weeks and measures that disappear. Holds never block a change                                                                       |
| Override reason codes are unique and non-empty                                                                                                                                                                                                                  | UNIQUE, CHECK                     | Checked when `CONFIG/REASONS` is written (conditional on its version)                                                                                               |
| Import job type, status, report and params shapes                                                                                                                                                                                                               | CHECK                             | The schema of the `JOB#` item                                                                                                                                       |
| A scenario gets a `scenario_version` row on insert; `model_version` is seeded with one row                                                                                                                                                                      | Trigger, seed                     | The scenario's `genesis` entry in the switch; `MODEL/HEAD` is written when the stack is created (research item 12)                                                  |

The whole document is validated after every change, not only the parts the change touched. That
is simpler than checking each change incrementally, and it catches interactions between rules.
It is affordable:

| Model        | Members | Intersections | Full `validateDocument` pass |
| ------------ | ------- | ------------- | ---------------------------- |
| Scale target | 5,174   | 50,000        | 18 ms                        |
| Ceiling      | 30,174  | 300,000       | 130–180 ms                   |

(Node 24 on an Apple M-series laptop, a script that runs every rule in §14.1; Lambda on ARM64 is
expected to be within about 2×. Intersection checks dominate: one tuple key and two lookups per
row.)

### 14.2 Errors keep their shape

The validators return the same errors the API returns today, so the web client does not change:

- `ModelValidationError` (422 `model_invalid`) for shape, reference and structure rules, with the
  issue path;
- `DuplicateError` (409 `duplicate`) for uniqueness, naming the field;
- `ModelConstraintError` (409 `model_constraint`) for transitions and value guards, with the same
  `blocking` list (kind, id, code, count, description).

`translateDatabaseError` goes away, because no rule is left for a database to catch.

### 14.3 The value-count index

The index stores how many non-null cells each measure holds on each intersection, summed over the
weeks. It is keyed by id, so counts carry across model epochs without remapping.

- **Bases carry counts.** Every base blob (a compaction, an import, a copy) has a count section
  after its header: one `uint32` per measure and intersection, gzip level 1. It is computed from
  the values when the base is written, never summed from effects, so a wrong effect cannot
  outlive the next compaction. The base pointer records the section's byte range, so a reader
  fetches only the header and the counts with one ranged `GET`.
- **Deltas carry effects.** The planner already reads every cell's old value (the lost-update
  check), so it records, per measure and intersection, +1 for each cell that gains a value and
  −1 for each that loses one. Changes between two values cancel out, so a spread that rewrites
  thousands of filled cells records nothing. A paste that fills 5,000 empty cells records about
  11 KB.
- **Counts at a version.** `countsAt(scenario, v)` = the counts of the latest base at or below `v`,
  plus the effects of the entries after it. Freezes and thaws change nothing: a thaw only drops
  rows the guards found empty.
- **The guards read counts in `prepare`.** `frozenCounts(frozenAt)` reads every frozen scenario in
  parallel and adds them up. This includes archived scenarios, as today's queries do. The
  scenarios cannot move while frozen, so a guard that passes cannot be invalidated before the
  switch. Then:
  - measure delete or move: `totals().get(measure)`;
  - cube dimension change: the totals of the cube's measures;
  - calendar structure change: any total at all;
  - member delete: `totalsWhere(intersection contains a subtree member)`, with the intersections
    taken from the document's cube columns.
- **Only these four changes read counts.** Every other change skips the index.
- **Cost.** At the scale target, the count section is about 305 KB per scenario (measured, dense
  random counts, the worst case for compression), and the header, which holds the row ids, is
  estimated at 0.4 MB. At the ceiling they are 1.8 MB and about 2.4 MB. Fetching them for five scenarios in parallel takes tens of milliseconds,
  plus the entries since each base, which compaction keeps short. This adds to the hold of
  §13.4 only for the four guarded changes. At the ceiling it stays under 1 s (§15.4).
- **Drift alarm.** When compaction writes a base, it compares the recounted values with the
  previous base's counts plus the effects since then, and emits a metric if they differ. The
  property test shows they agree. The alarm catches a planner bug in production before a guard
  relies on wrong counts.

### 14.4 Verified in the reference implementation

- [`value_counts.ts`](../apps/api/src/event_log/value_counts.ts): `ValueCounts`, `countEffects`,
  `countsAt` and `frozenCounts`, over the same `LogStore` and `BlobStore` as the protocol. A
  `CountSource` says where a format keeps base counts and delta effects.
- A cell-level test machine ([`test_support.ts`](../apps/api/src/event_log/test_support.ts)) has
  values by measure, intersection and week, and a model that lists its intersections. Its
  planner records effects as the service's will. Its rebase throws `DroppedValuesError` if a
  model drops an intersection that still holds values: the guard was skipped.
- **Unit tests (14):** effect arithmetic, including zero as a value and `NaN` as empty. Counts are
  tested from deltas alone, from a compaction base plus later deltas, at a version below the
  base, from an import base and a copied genesis, from a missing blob, and from effects that go
  below zero (both are `CorruptLogError`). Guard tests cover two scenarios, a guard that blocks
  and cancels the change, and the same change passing once the values are cleared, with every
  replica rebasing cleanly.
- **Property test:** 300 runs of up to 6 batches. Edits from two replicas per scenario,
  compactions and one model change per batch run concurrently. The change adds or drops random
  intersections behind the guard. Inside every `prepare`, the counts read from the log must
  equal a recount of fresh replicas at the frozen versions; after every batch, so must each
  scenario's counts at its tail. One run covered 405 prepares (187 with values), 359 applied
  changes, 46 blocked by the guard, 504 compactions, and more than 50 replans after lost races.
  The test asserts each of these is reached.
- **Planted bug:** a planner that forgets the effect of a cleared cell failed after 5 runs.

### 14.5 Findings

1. **Every rule has a home.** None needs a database. The constraints and triggers become two pure
   functions over the document, and the value queries become an index the log already keeps
   consistent.
2. **A cleared cell no longer blocks a deletion (behaviour change).** Today clearing a cell
   leaves its `planning_value` row with a null value, and the guards count rows. So a measure
   whose cells were all cleared still cannot be deleted. The index counts non-null cells.
   Accepted (2026-12-20). It is what the error message ("has values") already claims.
3. **Audit history no longer blocks deleting a measure (behaviour change).** Today
   `edit_operation.measure_id` is a foreign key without cascade. Deleting a measure that was ever
   edited therefore fails with a generic 409 `reference` error that no guard names. The audit
   trail moves to the log and its projection, which keep the measure's id and code. Accepted
   (2026-12-20): the delete is allowed, and history keeps showing the code.
4. **Holds follow their cells.** As with today's cascade, a change that removes a row, week or
   measure removes its holds in the rebase. Holds never block a change.
5. **The hold estimate of §13.4 grows by the validation pass:** about 20 ms at the scale target
   and up to 180 ms at the ceiling. Only the four guarded changes also read the index. Both fit
   decision 1.
6. **A counts mismatch can only come from a planner bug.** Counts travel in the same conditional
   put as the values they describe, so concurrency cannot skew them (the property test). Bases
   recount from values, and the drift alarm reports any difference.

## 15. Large operations (research item 7)

This section sizes the operations that move the most data: a spread at the largest allowed scope,
a full value import, a scenario copy, and the compaction and `prepare` steps that follow them.
Each was run with the real code (`spreadEdit`, `encodeSnapshot`, `decodeSnapshot`, `readCsv`,
`parseCsvLine` and the import's decimal check) on random cubes built like the existing
benchmarks.

- **Scale target:** 49,691 intersections × 106 weeks × 5 measures.
- **Ceiling:** 268,763 intersections, same weeks and measures.
- **Machine:** Node 24 on an Apple M-series laptop.
- **Lambda estimates:** Lambda on ARM64 at 3,008 MB was first assumed to be up to 2× slower.
  Research item 8 then measured it on Lambda (§16): today's parser runs 2.9× slower than on
  the laptop, and S3 reads reach 63–81 MB/s. The import figures below use those measurements.

### 15.1 Measured

| Operation                                         | Scale target                                   | Ceiling                           |
| ------------------------------------------------- | ---------------------------------------------- | --------------------------------- |
| Spread over about 480k leaf cells (`spreadEdit`)  | 99 ms, 462k changed cells                      | 124 ms                            |
| Its delta: raw / gzip 1 / zstd 3                  | 5.5 / 1.0 / 0.9 MB                             | same                              |
| Pack and compress it (zstd)                       | 37 ms                                          | 40 ms                             |
| A replica applies it (decompress and write)       | 16 ms                                          | 19 ms                             |
| Spread over 1.83M leaf cells, near the 2M limit   | 405 ms; delta 3.3 MB (zstd); applied in 201 ms | scope too large past 2M, as today |
| Base: size / encode / decode                      | 40 MB / 323 ms / 484 ms                        | 211 MB / 1.19 s / 2.01 s          |
| Base count section (§14.3): size / compute        | 168 KB / 53 ms                                 | 908 KB / 310 ms                   |
| Value import of one whole scenario (matrix CSV)   | 124 MB, 248k lines, 25.8M cells                | 669 MB, 1.34M lines, 140M cells   |
| Read, split and parse the CSV                     | 2.66 s (93k lines/s, 9.7M cells/s)             | 14.4 s (the same rate)            |
| Merge into the current values, with count effects | 86 ms                                          | 759 ms                            |
| Encode the resulting base                         | 259 ms, 56 MB                                  | 1.64 s, 303 MB                    |

Parsing runs at a constant 93k lines a second, so time grows linearly with the file. The
values are random, which is the worst case for compression; real plans compress better.

### 15.2 Spreads fit the edit path unchanged

- **Round trip of a 500k-cell spread:** spread, pack and compress, a 1 MB S3 `PUT` and the
  conditional put come to about 0.4 s on Lambda. The budget is 2 s; today's path measures 1.6 s,
  most of it the PostgreSQL write.
- **At the 2M-cell limit:** about 1.2 s.
- **A lost race replans** at the cost of one more spread (0.1–0.4 s).
- **Replicas catch up in milliseconds:** 16 ms for a 500k delta, 0.2 s at 2M.
- **Encoding.** A delta's payload is, per measure, the changed cell indexes as gaps (`uint32`)
  and their values (`float64`), compressed with zstd level 3. zstd is built into Node 22.15 and later
  (`node:zlib`; §17.6). It is 10% smaller and faster than gzip here.
- **Count effects (§14.3)** are summed per measure in an `Int32Array` over rows, with no string
  keys. A spread rewrites filled cells, so its effects are usually empty.
- **Payloads over 64 KiB go to a blob.** Leaf edits and spreads up to a few thousand cells stay
  inline.
- **Compaction follows big deltas.** A catch-up past 100k cells requests a compaction (§5.4), so
  a 500k spread is folded into a base soon after it lands.

### 15.3 Imports: one scenario at a time, merged per measure

A file that fits the S3 single-`PUT` limit (5 GB) can be imported within 15 minutes and 3 GB:

1. **Pass 1, validate and locate.** Stream the file from S3 once and check every row against
   the cached model document, as `validateValues` does today. If any row is invalid, the job
   reports it and nothing is written, as today. Pass 1 also records the byte ranges where each
   scenario's lines lie. A file grouped by scenario has one range per scenario; `tools/datagen`
   writes one scenario per file, and exports sorted by scenario are grouped too. If the scenarios are interleaved (more than 64 ranges),
   pass 1 writes each scenario's lines to its own file in `/tmp` instead. Ephemeral storage is
   then raised to the file size (at most 10 GB); its cost is negligible, as it is billed only
   while the import runs.
2. **Pass 2, one scenario at a time.** Read the scenario's byte ranges from S3, or its `/tmp`
   file. Parse them into one dense `Float64Array` per measure, plus a bitmap of the cells the file sets. Empty cells in the file keep the current
   value, as today. Then, one measure at a time:
   - decode that measure's block from the latest base and apply the entries after it (a base
     stores measures as separate blocks);
   - copy the current value into every cell the file does not set;
   - compress the block.
     Finally, write the base with its recounted count section, and append it as a `base` entry,
     conditional on the next version.
3. **A lost race** (an edit landed meanwhile) re-reads only the entries after the version it
   merged from and applies them to the cells the file does not set. The file's cells stay as
   the import wrote them, as if the import had come after the edit.
4. **Resumable.** Each scenario's commit id is `import:<jobId>:<scenario>` (decision 2). If the
   Lambda times out or dies, the job lease expires and a retry skips the scenarios that landed.

Memory while merging one scenario:

|                                      | Scale target     | Ceiling          |
| ------------------------------------ | ---------------- | ---------------- |
| The file's values (5 measures)       | 212 MB           | 1.14 GB          |
| Bitmap of the file's cells           | 3 MB             | 18 MB            |
| One measure's current values         | 42 MB            | 228 MB           |
| Compressed blocks of the new base    | 56 MB            | 303 MB           |
| Node, the model document and buffers | about 200 MB     | about 200 MB     |
| **Total**                            | **about 0.5 GB** | **about 1.9 GB** |

A naive merge that holds the current values, the file's values and the result for every
measure needs about 3.4 GB at the ceiling, which does not fit. Working per measure is what
makes it fit. The benchmark's own peak (1.4 and 4.1 GB) includes the test fixture's extra copies
of the cube.

Time on Lambda, from the passes measured there with the tuned parser (§16.2). The merge,
encode and `PUT` are laptop figures × 2.9, with uploads at 74 MB/s:

| File                                      | Lines | Pass 1          | Pass 2      | Merge, encode, `PUT` | Total         |
| ----------------------------------------- | ----- | --------------- | ----------- | -------------------- | ------------- |
| One scenario at the scale target (148 MB) | 248k  | 2.4 s           | 4.9 s       | 2 s                  | about 9 s     |
| One scenario at the ceiling (803 MB)      | 1.34M | 13 s            | 26 s        | 12 s                 | about 50 s    |
| Five scenarios at the ceiling (4 GB)      | 6.7M  | 64 s            | 130 s       | 60 s                 | about 4.5 min |
| 10M lines, near the 5 GB limit (6 GB)     | 10M   | 95 s (measured) | about 195 s | about 90 s           | about 6.5 min |

**Pass.** The tech spec's rule stays: past about 10M lines, split the file. The import checks
the file size before it starts, as today, and a timeout is resumable rather than lost.

### 15.4 Scenario copy, compaction and `prepare`

- **Scenario copy.** The copy's genesis names the source's base blob when that base is at the
  frozen version (§12, finding 5). That case moves no data. The admin Lambda therefore compacts
  the source just before freezing, outside the hold. If an edit slips in between, `prepare`
  writes a fresh base, holding edits for:
  - about 1.5 s at the scale target (encode and a 40 MB `PUT`);
  - up to about 10 s at the ceiling (loading the source cold, then encoding and a 211 MB `PUT`).
- **Compaction after a model change** (the "model change to fresh snapshot" budget, 60 s,
  measured 9.1 s today). Per scenario, in parallel: decode the base, rebase (§13.5), encode and
  `PUT`. That takes about 1.5 s at the scale target and about 6 s at the ceiling. It no longer
  reads PostgreSQL.
- **Cold start.** A replica loads a 40 MB base in about 1.5 s on Lambda at the scale target (the
  5 s budget). At the ceiling it is about 6–7 s, as for today's snapshots. The format is the
  same, so this is not a new limit.
- **`prepare` worst cases**, which hold edits:

  | Change                                                                                                          | Hold                |
  | --------------------------------------------------------------------------------------------------------------- | ------------------- |
  | Typical admin change                                                                                            | about 0.3 s (§13.4) |
  | Guarded change (§14.3) at the ceiling: validation, plus the count sections and recent entries of every scenario | under 1 s           |
  | Copy whose source moved after its compaction, at the ceiling                                                    | about 10 s          |

- **The freeze lease drops from 60 s to 30 s.** That is three times the worst `prepare`. A crashed
  admin Lambda then holds edits for at most 30 s. `prepare` checks the time left on its lease
  before switching, and cancels rather than switch late. An expired lease is still detected
  safely without that check (§5.3); the check just avoids a wasted switch.

### 15.5 Findings

1. **Every large operation passes.** The import limit is set by the S3 upload size and the
   15-minute cap, not by the new storage.
2. **Imports must merge per measure at the ceiling.** It is the only design constraint item 7
   adds; §15.3 describes the pipeline.
3. **Imports gain resumability** from per-scenario commits. Today a timeout fails the whole job.
4. **Deltas use zstd.** Bases keep the current gzip-per-measure snapshot format, so its encoder,
   decoder and benchmarks carry over.
5. **The freeze lease is 30 s** (decision 1 had left it at 60 s pending this item).
6. **Measured on Lambda in research item 8 (§16):** the import passes and S3 throughput. The
   largest file takes about 6.5 minutes of the 15. The other Lambda figures in this section
   (spread, encode, compaction, `prepare`) remain laptop figures scaled by 2–3×.

## 16. DuckDB or plain Node for imports (research item 8)

**Question:** should the import Lambda parse and validate value files with DuckDB
(`@duckdb/node-api` 2.0.1) instead of the existing Node code (`readCsv` and `parseCsvLine`, with
a regex per cell)? The default was plain Node unless DuckDB is clearly better.

**Method.** Two temporary functions ran in us-west-2: Node.js 22, ARM64, 3,008 MB, 10 GB of
`/tmp`. One had no dependencies, the other bundled DuckDB. Both generated the same matrix CSVs
in `/tmp` and ran the two import passes of §15.3:

- **pass 1:** validate every line (codes and decimals) and count lines per scenario;
- **pass 2:** parse one scenario into dense `Float64Array`s.

Four variants were compared:

1. **Node today:** `parseCsvLine` plus the import's decimal regex.
2. **Node tuned:** one character scan per line that finds the key fields and checks each cell
   against the same rule. It calls `Number()` only on cells that pass, and lines with quotes
   take the old path. A fuzz test of 500,000 lines against variant 1 gave the same verdict on
   every line and bit-identical values (19M values compared).
3. **DuckDB with the regex:** `read_csv` with every column as text, the same regex per cell
   (`regexp_full_match`), and joins to the intersection and measure tables. Pass 2 streams the
   result chunks into the arrays.
4. **DuckDB with a cast:** `TRY_CAST(... AS DECIMAL(18,6))` instead of the regex. It is faster,
   but it also accepts forms the import rejects today, such as ` 1` and `1e3`.

DuckDB ran with 2 threads and a 1.5 GB memory limit, spilling to `/tmp`. The functions, their
role, logs and test bucket were deleted afterwards.

### 16.1 Results on Lambda

|                                           | Node today | Node tuned                         | DuckDB, regex                 | DuckDB, cast              |
| ----------------------------------------- | ---------- | ---------------------------------- | ----------------------------- | ------------------------- |
| Pass 1, scale target (248k lines, 148 MB) | 4.50 s     | **1.71 s**                         | 2.69 s                        | 1.77 s                    |
| Pass 2, scale target                      | 7.75 s     | 4.94 s                             | 5.65 s                        | **3.92 s**                |
| Peak memory, pass 2, scale target         | 0.60 GB    | 0.59 GB                            | 1.17 GB                       | 1.17 GB                   |
| Pass 2, ceiling (1.34M lines, 803 MB)     | —          | **26.3 s**                         | 53.2 s                        | 41.3 s                    |
| Peak memory, pass 2, ceiling              | —          | 2.35 GB                            | 3.0 GB (at the limit)         | 3.0 GB (at the limit)     |
| Pass 1 with the `/tmp` split, ceiling     | —          | **26.2 s**                         | out of memory                 | out of memory, also tuned |
| Pass 1, 10M lines (6 GB)                  | 204 s*     | **72 s**, or 95 s streamed from S3 | out of memory                 | out of memory, also tuned |
| Init duration (cold start)                | 111–147 ms | 111–147 ms                         | 370–522 ms                    | 370–522 ms                |
| Deployment package                        | 4 KB       | 4 KB                               | +98 MB unpacked, 26 MB zipped | same                      |

- \* Measured on an instance whose `/tmp` held about 8 GB of files. The tuned variant took 218 s
  there and 72 s on a clean rerun, so that run measured the disk, not the parser.
- **Out of memory:** DuckDB spilled 3.3–4 GB to `/tmp` and then failed on the 10M-line file and
  on the split. That held even with its own suggestions applied: insertion order off and one
  thread.
- **Other throughput on the same function:**
  - S3 reads: 81 MB/s on one stream, 75 MB/s with eight ranged `GET`s;
  - multipart upload: 74 MB/s;
  - raw `/tmp` reads: 146 MB/s.

### 16.2 Decision: plain Node, with the tuned scanner

- **DuckDB is not clearly better.**
  - Its best case beats tuned Node by 1.26× on pass 2 at the scale target, and only with the
    cast, which changes which values the import accepts.
  - At the ceiling it is 1.6–2× slower. Copying 140M values out of result chunks into
    JavaScript arrays costs more than parsing them in JavaScript.
  - It needs about twice the memory, reaching the 3 GB limit at the ceiling.
  - It could not stream the 10M-line file within 3 GB and 10 GB of `/tmp`.
- **Its costs are permanent.**
  - It adds 250–400 ms to every cold start of the import Lambda.
  - It adds 98 MB to the package; the unzipped limit is 250 MB.
  - It brings a native binary per platform, which affects local development and CI (research
    item 10).
  - It adds a second validation language: SQL next to the TypeScript rules of `validateValues`.
- **The tuned scanner is the real gain.** Against today's parser it makes pass 1 2.6× faster and
  pass 2 1.6× faster, with the same results. It replaces the split-and-regex inner loop of
  `values_import.ts`, keeps `parseCsvLine` for quoted lines, and needs no dependency.
- **The import has headroom.** At the measured speeds the largest file (10M lines) takes about
  6.5 minutes of the 15 (§15.3).

### 16.3 Findings for the design

1. **Pass 2 re-reads from S3, not from `/tmp`, when the file is grouped by scenario.** Pass 2 is
   CPU-bound at about 31 MB/s, below S3's 63–81 MB/s, so reading byte ranges from S3 costs no
   time. It also needs no ephemeral storage, and avoids the slowdown seen on a nearly full
   `/tmp`. Interleaved files fall back to the `/tmp` split (§15.3).
2. **The spec's limit stands.** A file over about 10M lines must be split; such a file also
   reaches the 5 GB limit of a single presigned `PUT`.
3. **Lambda runs this code 2.9× slower than the laptop**, more than the 2× assumed in §15. The
   §15 import figures now use the Lambda measurements.
4. **DuckDB stays out of the import path.** It remains a candidate for occasional analytical
   jobs (for example, querying exported bases with Athena or DuckDB), where its memory and cold
   start matter less. Nothing in this design needs it.

## 17. Local development and CI (research item 10)

**Pass criterion:** `pnpm test` runs fully offline. **Result: pass.**

### 17.1 What was built and run

- **The DynamoDB log store**
  ([`dynamo_log_store.ts`](../apps/api/src/event_log/dynamo_log_store.ts)), the production
  adapter for `LogStore`:
  - strongly consistent `Query` and `GetItem` reads;
  - `PutItem` with `attribute_not_exists(pk)` for appends;
  - a forward-only conditional put for the base pointer;
  - one `TransactWriteItems` for the model switch, where a missing `MODEL/HEAD` stands for the
    initial version;
  - `ttl` set on entries a base covers;
  - `createLogTable` for local use.

  It adds `@aws-sdk/client-dynamodb` to the API package.
- **A contract suite**
  ([`log_store.contract.test.ts`](../apps/api/src/event_log/log_store.contract.test.ts)) runs
  the same tests against the in-memory reference and against DynamoDB Local:
  - appends and tails;
  - exact round trips of every field;
  - ranges across DynamoDB's 1 MB pages;
  - the forward-only base pointer;
  - expiry that keeps entries readable;
  - an all-or-nothing switch, including a stale head;
  - the largest switch (99 entries plus the head);
  - the protocol end to end: concurrent replicas, blob deltas, a model change and two
    compactions, compared with a sequential replay.

  The blob side runs the same `BlobStore` contract against memory and the existing
  `LocalDiskSnapshotStore`, including eight concurrent writers of one key.
- **The suite found a fidelity gap.** The memory store accepted a switch of more than 99 entries,
  which DynamoDB refuses. It now refuses too, so the protocol's tests cannot rely on something
  DynamoDB would reject.
- **Finding DynamoDB Local** ([`test_dynamo.ts`](../apps/api/src/event_log/test_dynamo.ts)) works
  like `test_database.ts` does for PostgreSQL:
  - `DEMANDPRO_TEST_DYNAMODB_URL` wins (CI and Docker Compose);
  - otherwise Testcontainers starts `amazon/dynamodb-local:3.1.0`, once per test process (the
    files share it through unique table names);
  - with neither, the DynamoDB tests skip instead of failing. Nothing in the tests can reach
    AWS: the client uses fixed local credentials and an explicit endpoint.

### 17.2 Runs

| Setup | Result |
|---|---|
| Testcontainers (Docker Desktop) | 17 of 17 contract tests in 4.8 s |
| Docker Compose service (`DEMANDPRO_TEST_DYNAMODB_URL`) | 17 of 17 in 2.4 s |
| The image's default command (in memory, no `-sharedDb`), which is what a GitHub service container runs | 17 of 17 in 2.1 s |
| Docker stopped | 13 pass, 8 skipped (the DynamoDB ones) |
| Whole repo, `vitest run` with Compose PostgreSQL and DynamoDB Local, as CI runs it | 2,337 passed, 17 skipped, 161 s |

The whole repo also ran once with Testcontainers starting a PostgreSQL container per test file.
`demo_model.integration.test.ts` then timed out at vitest's 5 s default, and the rest of that file
failed as a result. Run alone it passes. The failure is load, from 15 PostgreSQL containers
starting at once: an existing local issue, not one this design introduces. CI is unaffected
because it uses one service database.

### 17.3 Changes to the developer setup

- **`docker-compose.yml`** gains a `dynamodb` service:
  - `amazon/dynamodb-local:3.1.0`, host port 8001;
  - data in a volume (`-dbPath`), so the local log survives restarts;
  - `pnpm db:up` starts it with PostgreSQL.
- **`ci.yml`** gains a `dynamodb` service container and `DEMANDPRO_TEST_DYNAMODB_URL`, beside
  PostgreSQL. Service containers cannot override the image's command; its default (in memory)
  works, as tested above.
- **Blobs need nothing new.** `createSnapshotStore` already picks the local disk store for
  development. The S3 side of the protocol only needs `ifAbsent`, which that store makes atomic
  with a hard link.
- **After the migration (research item 12), PostgreSQL leaves both files.**

### 17.4 Offline, and what Docker is still needed for

| | Today (PostgreSQL) | After the migration |
|---|---|---|
| Tests that need a container | 312 tests in 15 integration files (model service, imports, cells, holds, overrides, snapshots, schema, migrations, seed, routes) | The DynamoDB adapter's contract tests only (8 tests) |
| Without Docker | All 312 skip, silently | 8 skip; everything else runs on the memory stores and the model document |
| Offline with Docker | Runs, once the images are cached | Same; needs `amazon/dynamodb-local` and Testcontainers' reaper image cached |
| What replaces the PostgreSQL tests | — | The service logic runs on `MemoryLogStore` and `MemoryBlobStore`, which the contract suite ties to DynamoDB and S3. The schema and trigger tests become `validateDocument` and `validateTransition` tests (§14), which are pure functions |

Coverage without Docker therefore rises sharply. The rule that a service test must use the memory
stores, never DynamoDB Local, keeps it that way. Only adapter tests may need a container.

### 17.5 DynamoDB Local fidelity, and what it does not cover

- **Matches AWS for everything the protocol uses:** conditional writes, transactions of 100
  items, strongly consistent queries, and pagination.
- **Never deletes expired items.** That is harmless, since entries must stay readable anyway
  (§7.1). TTL's real deletion is only checked in AWS.
- **No point-in-time recovery, exports, IAM or throttling.** Restore and the DR bundle (§7.3,
  §7.4) are exercised by the restore drill in AWS. IAM conditions were tested in AWS (§18.3).
- **Streams exist in DynamoDB Local** and can host the projection consumer's tests (§5.6) when it
  is built.
- **The memory store stays the model in the property tests.** Its fault injection (`lost_ack`,
  `fail_after`) has no DynamoDB Local equivalent.

### 17.6 Findings

1. **Pass.** With Docker and cached images, `pnpm test` runs fully offline. Without Docker,
   the protocol, the services (after the migration) and the validators all still run; only 8
   adapter tests skip.
2. **The Node engine floor is too low.** `package.json` allows Node 22.13, but Testcontainers
   12.2 (already a dependency) needs 22.22. With `engine-strict=true`, `pnpm add` therefore
   fails on a 22.18 laptop, as it did here; the install used `--config.engine-strict=false`.
   Proposed: raise `engines.node` to `>=22.22.0 <23`.
3. **zstd needs Node 22.15 or later** (`zlib.zstdCompress`, still marked experimental in Node
   22). The Lambda runtime and the proposed floor both qualify. §15.2's mention of Node 24 is
   corrected.
4. **Local PostgreSQL containers overload a laptop when every test file starts one.** That issue
   ends with the migration.

## 18. Infrastructure without Aurora (research item 11)

**Questions:**

- Can every Lambda leave the VPC, so that NetworkStack, the IAM database pool and the migrate
  Lambda go?
- What does a cold start gain?
- Can IAM keep each environment, and each function, to its own items?

**Answers:** yes; about 22 s at a typical prod wake-up, almost all of it from Aurora rather than the
VPC; and yes, with one trap (`Scan`).

### 18.1 Nothing needs the VPC once Aurora goes

The VPC exists for one reason: Aurora has no public endpoint here (tech spec §15.1). Everything
the new design calls is a public AWS endpoint:

| Function                       | Calls after the migration                                   | Needs the VPC? |
| ------------------------------ | ----------------------------------------------------------- | -------------- |
| api                            | DynamoDB, S3 (blobs, presigned import uploads)              | No             |
| import                         | DynamoDB, S3                                                | No             |
| snapshot (compaction, §5.4)    | DynamoDB, S3                                                | No             |
| projection consumer (§5.6)     | DynamoDB Streams, DynamoDB, S3                              | No             |
| garbage collector (§7.2)       | DynamoDB, S3 (list, tag, delete)                            | No             |
| DR bundle job (§7.4)           | DynamoDB export, S3 in both regions                         | No             |
| auth                           | Google, SSM, Secrets Manager: already outside the VPC       | No             |
| migrate                        | Deleted (§18.4)                                             | —              |

Staying in the VPC would cost more work, not less. The VPC has only the S3 gateway endpoint, so
an in-VPC function cannot reach DynamoDB at all. A test function in the dev VPC timed out after
10 s on its first `PutItem`. Staying would need a DynamoDB gateway endpoint (free) per VPC, and
the projection consumer, the GC and the DR job would need the same placement for no benefit.

**Security: little is lost.** Today's isolated subnets look like an egress control, but the S3
gateway endpoint in both VPCs has the default policy (`"Action": "*", "Resource": "*"`). An
in-VPC function can therefore already write to any bucket in us-west-2, another account's
included. What actually limits a function today is its IAM role, and that stays. A function
outside the VPC can also reach the internet. That only matters if a dependency is compromised,
and it is the position the auth Lambda is already in. Decision 1 (§18.6) records this.

### 18.2 Cold starts, measured

**Lambda alone: the VPC adds nothing measurable.** Two copies of one function were deployed:
Node 22, ARM64, 2,048 MB, one in the dev VPC's isolated subnets with the dev Lambda security
group, one outside. Each was forced cold 15 times by changing an environment variable, then
invoked once cold and once warm.

| | Outside the VPC | In the VPC |
|---|---|---|
| Init duration, p50 / p90 | 104 / 137 ms | 112 / 133 ms |
| Cold minus warm, client side, p50 / p90 | 228 / 312 ms | 281 / 494 ms |
| Configuration update until active, p50 | 3.1 s | 3.2 s |

Lambda has attached VPC functions through shared network interfaces since 2019, so the old
10-second penalty is gone. The difference is tens of milliseconds, inside the noise of 15
samples. Leaving the VPC is worth doing for simplicity (§18.4), not for speed.

**Aurora: the real wait.** The prod and dev API logs of the last 30 days show what users wait
for:

| | dev | prod |
|---|---|---|
| api cold starts | 32 | 61 |
| Init duration, p50 / p95 | 500 / 641 ms | 575 / 618 ms |
| Wake-ups (runs of `resuming` health checks) | 5 | 16 |
| Time from the first `resuming` answer to the first `ok`, where both were logged | 0.4 and 4.8 s | 22 s typical (22.2, 22.4, 22.5, 23.4, 21.6), once 78 s; 1–6 s when Aurora had not fully paused |

The spec expected about 15 s (§15.3); prod takes about 22 s, and 78 s once. The health probe's
2 s timeout is why the API's p95 duration sits at 2,000 ms on warm instances too.

**After the migration** the first request after an idle period costs the Lambda init (about
0.6 s, as now), the model document (§13.1: a fetch of about 25 ms and a load of a few milliseconds), and one scenario's base
(about 1.5 s at the target, §15.4). That is **about 2 s instead of about 25 s**. Nothing pauses,
so there is nothing to resume. The web's wake-up gate stays, because a cube still loads on a
cold instance, but its "waking up" wait becomes a short "loading" one.

### 18.3 Access control per environment and per function

**One table per environment**, `demandpro-<env>-log`, never one shared table:

- An on-demand table costs nothing idle, so a second one is free.
- PITR, restore (§7.3) and the DR export (§7.4) all work per table. With a shared table, a dev
  restore would roll back prod.
- Every role names its environment's table by exact ARN (and the stream's ARN), passed in as a
  context parameter so a restored table (§7.3) can be swapped in. No wildcard covers two
  environments. The existing `iam_isolation.test.ts` checks this at synth time.

**Leading keys per function.** Within a table, the `dynamodb:LeadingKeys` condition restricts a
role to partition-key values. It was tested in AWS: one role allowed `SCN#*`, `MODEL`, `JOB#*`
and `CONFIG` on its own environment's table, running inside a Lambda.

| Call | Result |
|---|---|
| `PutItem` / `GetItem` / `Query` on `SCN#a`; `PutItem` on `MODEL/HEAD` | Allowed |
| `PutItem` / `GetItem` / `Query` on `AUDIT#a#m` | `AccessDenied` |
| `TransactWriteItems` of `SCN#a` and `MODEL` (the model switch's shape) | Allowed |
| `TransactWriteItems` of `SCN#b` and `AUDIT#a#m` | `AccessDenied`, for the whole transaction |
| `BatchGetItem` of `SCN#a` and `AUDIT#a#m` | `AccessDenied`, for the whole batch |
| `PutItem` on the other environment's table | `AccessDenied` |
| **`Scan`** | **Allowed**, though it reads every partition |

**The trap:** a `Scan` has no leading key, and `ForAllValues` over an empty set is true, so the
condition passes. No role may hold `dynamodb:Scan`. None needs it: the GC and the DR job find
scenarios through the model document, and a full read is the export's job. The synth test
asserts that no statement grants `Scan` (or `dynamodb:*`).

Leading keys cover partitions, not sort keys, so a writer of `SCN#…` can also write `SCN#…/BASE`.
The conditional writes of §5 protect those items (the base pointer only moves forward), so IAM
does not need to.

The roles after the migration (S3 prefixes as in §2; no app function has `s3:DeleteObject`, §7.2):

| Role | DynamoDB partitions, read | DynamoDB partitions, write | S3 |
|---|---|---|---|
| api | `SCN#*`, `MODEL`, `CONFIG`, `JOB#*`, `AUDIT#*`, `MODELLOG` | `SCN#*`, `MODEL`, `CONFIG`, `JOB#*` | get `bases/` `deltas/` `models/`; put `deltas/` `models/`; put and get `imports/`; put `snapshot-requests/` |
| import | `SCN#*`, `MODEL`, `JOB#*` | `SCN#*`, `MODEL`, `JOB#*` | get `imports/`, `bases/`, `deltas/`, `models/`; put `bases/`, `deltas/`, `models/` |
| snapshot | `SCN#*`, `MODEL` | `SCN#*` (base pointer, `ttl`) | get `bases/` `deltas/` `models/`; put `bases/` |
| projection consumer | stream | `AUDIT#*`, `MODELLOG` | get `deltas/` |
| garbage collector | `SCN#*`, `MODEL` | none | list, get, tag and delete on `bases/` `deltas/` `models/` |
| DR bundle job | export only | none | get the blob prefixes; write the DR bucket |
| auth | none | none | none (unchanged) |

Only the projection consumer can write the audit trail. The API cannot forge or erase it, which
is stronger than today, where `app_user` inserts `edit_operation` rows itself.

### 18.4 What goes away

| Today | After |
|---|---|
| `NetworkStack`: VPC, isolated subnets, S3 gateway endpoint, two security groups | Deleted |
| `AWSLambdaVPCAccessExecutionRole` on four roles (its `ec2:*NetworkInterface*` actions cannot be scoped) | Gone with the VPC |
| Aurora cluster, subnet group, RDS-managed master secret (USD 0.40 a month per environment) | DynamoDB table per environment (`DataStack`) |
| `iam_pool.ts`, `@aws-sdk/rds-signer`, `pg`, `pg-copy-streams`, Drizzle and its migrations, the bundled RDS CA certificates, `DB_*` variables, `rds-db:connect`, database users `app_user` and `migrator` | Deleted; `@aws-sdk/client-dynamodb` (already added, §17) |
| migrate Lambda, `invoke_migrate.sh`, pipeline step 2, `migrate` in `DEMANDPRO_FUNCTIONS` and the `liveVersions` examples | Deleted (format changes: §18.5) |
| `restoredClusters` context and its validation; `restored_cluster.test.ts` | A `restoredTables` context naming a table (§7.3) |
| `BackupStack` (AWS Backup of Aurora) and `BackupVaultStack` | PITR on the table plus the DR bundle job and its bucket in us-east-1 (§7.4) |
| Aurora dashboard widget and the max-ACU alarm | DynamoDB `ThrottledRequests` and `SystemErrors`, stream `IteratorAge` (projection lag), failures of the GC and the DR job |
| `503 resuming` waits for the database; the health probe's 2 s database timeout; the pipeline's three migrate attempts for a resuming cluster | `resuming` only while a cube loads |

What stays: the auth Lambda, CloudFront, the HTTP API, the origin-verify secret, the session key
handling of #99 (deploy-time resolution still works outside the VPC and saves an SSM call per
cold start), the three buckets, the `live` aliases and the alias shift.

**Idle cost:** the VPC itself was free (no NAT, no interface endpoints, no public IPv4), so leaving it saves
nothing. The saving of this item is the master secret, USD 0.80 a month for both environments.
Aurora's own storage and backup savings were counted in research item 9. The gain is in what no
longer has to be built, tested and kept running: one stack, two database users, a migration
runner, a pipeline gate and a wake-up path.

### 18.5 Format changes replace migrations

The migrate step exists because PostgreSQL has one schema that every running version shares, so
the pipeline must change it before any alias moves. The new stores have no shared schema: every
log entry, base manifest and model document is written whole by one version of the code. So the
gate is replaced by a rule in the code:

- **Every stored object carries a `format` number.** A reader accepts the current format and the
  one before it, and refuses anything else with a clear error.
- **A new format ships in two releases.** The first reads both formats and still writes the old
  one. The second, deployed only once the first is live everywhere, writes the new one. Rolling
  back the second release is then always safe, because the first reads what it wrote.
- **Old formats retire on their own.** Compaction rewrites bases, the next model change rewrites
  the model document, and entries below a base expire after 3 days (§7.1). A format can be
  dropped from the reader once no live base, document or unexpired entry uses it. The garbage
  collector's reference scan (§7.2) can report that.
- **Tests:** golden files of each accepted format, and a test that the reader of release N
  accepts every format release N−1 wrote.
- **Exceptional backfills** (a job that rewrites data) run as a one-off invocation of the import
  or snapshot Lambda, never as a pipeline step.

The pipeline becomes: `cdk deploy`, shift the aliases, upload the web, smoke test.

### 18.6 Findings

1. **Accepted (2026-12-20):** run every Lambda outside the VPC and delete NetworkStack. The cost is
   internet egress from the app functions. Today's VPC does not actually block egress through S3
   (§18.1), and IAM, which does the real limiting, stays least-privilege. Alternative: keep the
   VPC and add a DynamoDB gateway endpoint plus endpoint policies limited to the account's own
   resources. That is safer against a compromised dependency, but every new function (consumer,
   GC, DR job) needs VPC placement and the ENI policy. **Recommended: leave the VPC.**
2. **Cold start: about 25 s becomes about 2 s** at a wake-up. The gain is Aurora's resume (22 s
   typical in prod, 78 s worst), not the VPC (under 50 ms).
3. **One table per environment, exact ARNs, leading keys per function.** Tested in AWS. Never
   grant `dynamodb:Scan`, because it bypasses the leading-key condition. Enforced by a synth test.
4. **The audit trail becomes write-protected from the API** (§18.3).
5. **Format numbers and two-step releases replace the migrate Lambda** (§18.5).
6. **Today's S3 gateway endpoints allow any bucket.** That matters only if the VPC stays (finding 1).

The spike's two functions, its tables, role and log groups were deleted after the run.

## 19. Migration and rollout (research item 12)

### 19.1 What prod holds

Prod went live on 2026-12-11. Its API logs from then until 2026-12-20 hold:

| Request | Count |
|---|---|
| `PATCH /cells`, `POST /holds`, imports, snapshot requests | **0** |
| `POST /admin/cubes` | 1, succeeded (2026-12-17) |
| `POST /admin/dimensions` | 1, answered `503 resuming` (2026-12-12) |
| Reads (`/health`, `/me`, `/model`, `/worksheets`, members) | about 170 |
| Bots probing `/.env`, `/graphql` and similar | about 35, all refused |

The snapshots and imports buckets are empty. **Prod holds no planning values, no holds, no edit
history and no imports**, only a small test model that takes minutes to recreate. Dev holds test
data that the demo seed recreates.

**Decision (accepted 2026-12-20): start fresh, keep nothing.** The app is still in testing and
holds no real data. No exporter is built, no rollback window is kept, and the Aurora clusters
are deleted together with their automated backups, the AWS Backup recovery points and the
us-east-1 copies. No final snapshot is taken.

### 19.2 How the code lands

Each issue merges to `main` on its own branch, as now, and the app stays deployable at every
step:

1. **New modules land next to the PostgreSQL ones**, with no wiring: the DynamoDB and S3
   adapters, the model document and its validators, the replica-based services, the import
   pipeline, compaction, the projection consumer, the GC and the DR job. Each has tests on the
   memory stores and the contract tests of §17. Merging them changes nothing at runtime.
2. **One switch issue** wires the Lambdas to the new stores and makes these changes together:
   - the Lambdas move out of the VPC;
   - `DataStack` gains the table;
   - the pipeline's migrate step goes;
   - the demo seed writes a model document and bases;
   - Aurora's deletion protection is turned off and its deletion policy becomes `Delete`.

   It is the only release that changes behaviour.
3. **One decommission issue follows straight after**, once the switch works in prod. It deletes
   the PostgreSQL code and infrastructure (§19.3, phase D).

No dual-running and no feature flag: there is no data to keep in step, and a flag would double
the test surface for weeks.

### 19.3 Cutover order

| Phase | Steps | Gate to the next phase |
|---|---|---|
| A. Build | The issues of §19.2 step 1 | `pnpm test` green, contract tests green on DynamoDB Local |
| B. Dev | Deploy the switch release to dev. Seed dev. Run the smoke test and the manual test pass | Everything works on dev |
| C. Prod | Deploy the same release to prod. Recreate any test model by hand. Run a restore drill: PITR restore into a new table plus the reference check (§7.3) | Smoke test and restore drill pass |
| D. Decommission, right after C | Two deploys and a clean-up (below) | Both environments run with no VPC, no Aurora and no backup vaults |

**Phase D.** Two deploys are needed because CloudFormation refuses to delete an export while
another stack still imports it, and it applies a resource's old deletion policy when the
resource is removed:

1. **Deploy 1, the decommission release:**
   - remove the Aurora cluster, which deletes it with its automated backups, because the switch
     set its deletion policy to `Delete`;
   - remove the database users' permissions, `AWSLambdaVPCAccessExecutionRole`, the migrate
     Lambda and `BackupVaultStack` from the app;
   - keep `BackupStack` in the app with no resources: a stack that leaves the app is never
     updated, and its backup selection imports the cluster's ARN, so it must be emptied before
     the Data stack deletes the cluster;
   - keep NetworkStack in the app with no consumers;
   - state the order, since nothing in the app ties these stacks any more: App first on its own,
     then the emptied `BackupStack`, then Data, then Network (#194).
2. **Deploy 2 (#187):** remove NetworkStack and the emptied `BackupStack` from the app and delete both
   stacks with `cdk destroy`, and delete the `BackupVaultStack` stack, which holds only its
   retained vault.
3. **Clean-up of what the stacks retain:**
   - delete the AWS Backup recovery points, then the two vaults (us-west-2 and us-east-1); they
     have `RETAIN` and survive their stacks;
   - delete the RDS-managed master secret if RDS did not;
   - delete the retained Aurora log group `/aws/rds/cluster/demandpro-<env>-aurora/postgresql`.

   A script in the issue does this per environment and lists what is left.
4. **The DR bucket** in us-east-1 for the bundle job (§7.4) is new, created by the stack that
   replaces `BackupVaultStack`.

### 19.4 Rollback

**There is no rollback to Aurora.** The switch release can roll back to an earlier
*DynamoDB-based* release with `rollback.sh`, as today. Going back to the PostgreSQL release is
not supported once phase D runs, and nothing needs it: there is no data to lose, and phase B
proves the release on dev first. If phase C fails in prod, the fix is to roll forward. Until
phase D runs, the old aliases still work, because a published Lambda version keeps its VPC
configuration and the roles keep their database permissions until then.

**Keep PostgreSQL read-only for a period?** No. The clusters are deleted in phase D.

### 19.5 Ad-hoc support queries without SQL

Support questions today are SQL against Aurora, which sits in the VPC. Afterwards:

| Question | How |
|---|---|
| Audit trail, model changes, import jobs, log heads | **DuckDB over a DynamoDB export.** The DR job exports daily (§7.4); for current data, `ExportTableToPointInTime` takes minutes and costs USD 0.10 per GB, under a cent here. DuckDB reads the export's gzipped JSON lines directly |
| Planning values and holds | **A dump script**: load a scenario through the replica, as the API does, and write CSV in the import file format. Query it with DuckDB, or re-import it into another environment |
| One item | `aws dynamodb get-item` / `query`, or the console's item explorer |

**DuckDB, tested.** An export-format file of 20,500 items was generated: audit rows, log entries
with binary payloads, and jobs, each item type with its own attributes. DuckDB (Node API 2.0.1) answered each of these in 50–80 ms on a laptop, with no schema declared:

- edits and cells per user and method in a month;
- edits with a reason per scenario and measure;
- the log tail and epoch per scenario;
- failed import jobs.

Items with different attributes read as one table, and a missing attribute reads as `NULL`. A
query looks like this:

```sql
SELECT Item.user.S AS user_email, Item.method.S AS method, count(*) AS edits
FROM read_json('exports/<T>/AWSDynamoDB/*/data/*.json.gz', format = 'newline_delimited')
WHERE starts_with(Item.pk.S, 'AUDIT#') AND Item.sk.S >= '2026-12-01'
GROUP BY ALL;
```

DuckDB runs on a laptop for support, never in a Lambda, so the item 8 decision against bundling
it is unaffected.

The dump script also doubles as a readable backup: its CSV re-imports through the normal import
path. It is a new issue; the export itself needs nothing new beyond the DR job.

The guide with the export steps, the example queries (tested against a sample export) and the
dump script's usage is `design/support-queries.md`.

### 19.6 Findings

1. **Accepted: start fresh** (§19.1). No exporter, no rollback window, no final snapshots.
2. **One switch release; everything before it is additive.** No feature flag and no dual
   backend (§19.2).
3. **The decommission release follows straight after the switch**, in two deploys plus a
   clean-up script, because of cross-stack exports, deletion policies and retained vaults
   (§19.3).
4. **Support queries move to DuckDB over the export** for everything except values, plus a
   CSV dump script for values (§19.5).

## 20. Later releases: effect on the protocol (#217)

The features of tech spec §18 (decisions D32–D44, all proposed) touch the log and the blobs
only as follows. Nothing here changes the invariants of §4 (contiguity, at most once, no lost
updates, convergence, fence, exact bases). Each change that adds a field or format follows the
rule already used for entry format 2: **readers first, writers one release later**, and a
format number for anything that changes a snapshot.

| Feature | Log entries | Blobs | Invariants and formats |
| --- | --- | --- | --- |
| Live editing (D32) | None written. A `fanout` consumer **reads** the table's stream, as the projection Lambda does. Connection items live under `CONN#<scenario>`, never under `SCN#`. | None | None. A push carries no values; a lost or duplicated push costs latency only, because clients fetch values from the log through the normal read (§5.1). |
| Imports page (D33) | None. A `JOBINDEX` item is written with each `JOB#<id>` item, outside every scenario's log. | None | None |
| Import cancel and undo (D33, #299) | One compensating entry per scenario already landed, commit id `undo:<jobId>:<scenario>`, restoring the replaced values only in cells that still hold the imported value. | A base blob per scenario | As for imports: atomic per scenario, resumable, and a re-read if an edit lands during the merge. |
| Idempotency keys (D34) | The delta carries optional `reply` (applied and rejected lists, versions) and `reqHash`. The commit id becomes `idem:<hash(user, key)>`. | A delta over 64 KiB carries them in its blob | Invariant 2 already makes a commit id appear at most once. The lookup queries the entries after the client's version (at most 1,000) by key range, so it adds no index. New optional fields: readers first (#285), writers one release later (#298). |
| Conditional formatting, charts, pivot (D36, D38, D41) | None | None | None. View state, or model document fields only (D36). |
| Measures without time (D37; moved to a later release, more specification required) | A change to one has `week = null`. | The base snapshot has a flat section per timeless measure. | A new snapshot format number, readers first. Invariants 4 and 7 (convergence, exact bases) are extended to timeless measures and property-tested with mixed timed and timeless deltas. |
| Formulas (D39) | None. Calculated measures store no values. | None | None. The formula is in the model document. |
| Statistical forecasting (D40) | One `base` entry per scenario, commit id `forecast:<jobId>:<scenario>`, like an import (§5.5, §15.3). | A base blob per scenario | As for imports: atomic per scenario, resumable, and a re-read if an edit lands during the merge. |
| Split weeks (D42) | None | None | None. Values stay by week; only roll-ups change. |
| Separate accounts (D43) | None | None | None. Each environment keeps its own table and buckets. |
| Reattribution (D44) | None. It is a model change (§5.3): freeze, prepare, switch. | A new model document | Invariants 5, 6 and 9 hold unchanged. No values are remapped, because leaves stay `(main item, week)`. |

The two that matter most to the protocol are idempotency keys, which store a reply in the
delta, and measures without time, which add a snapshot section. Both get property tests in
their build issues (#298, and the later general measure-domain feature).
