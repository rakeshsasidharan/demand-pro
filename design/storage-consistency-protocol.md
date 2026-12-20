# Storage consistency protocol: S3 value blobs and a DynamoDB log

Status: design with a verified reference implementation (issue #133, research item 2). The protocol
is implemented store-agnostically in `apps/api/src/event_log/` against the `LogStore` and
`BlobStore` interfaces, with in-memory fakes of DynamoDB and S3. It is **not wired into the app**:
Aurora stays the live backend. The DynamoDB and S3 adapters, wiring into the services and
cross-region disaster recovery are separate work (research item 3 and the migration issues).

The latency spike (research item 1) favoured one design choice that shapes everything below:
**the log item is the lock.** A commit is one conditional `PutItem` of `LOG#<next>`, not a
`TransactWriteItems` that also updates a head item.

## 1. Goals and non-goals

Goals, in the terms of tech spec §6.4:

- Edits to one scenario are a serial history. No lost updates, with `expectedValue` honoured.
- Any Lambda instance reaches the same state by reading the base and the log tail.
- A crash, a retry or an ambiguous answer never loses, duplicates or corrupts an acknowledged edit.
- A model change is never interleaved with an edit planned against the old model.

Non-goals: the adapters, the spread engine (a plan is a callback here), cross-region DR.

## 2. Storage layout

One DynamoDB table (`pk`, `sk`, on-demand, point-in-time recovery on) and one S3 bucket
(versioning on, SSE-S3, private).

| Item | Key | Content |
|---|---|---|
| Log entry | `pk=S#<scenario>`, `sk=LOG#<version, zero padded to 12>` | `commitId`, `kind`, `modelVersion`, `deltaKey`, `at` (a few hundred bytes) |
| Scenario meta | `pk=S#<scenario>`, `sk=META` | `epoch`, `baseVersion`, `baseKey`, `baseModelVersion` |
| Fence | `pk=MODEL`, `sk=FENCE` | `state`, `revision`, `modelVersion`, `freezeId`, `target`, `expiresAt` |
| Scenario registry | `pk=SCENARIOS`, `sk=S#<scenario>` | none (lists scenarios; a small Query) |

| Blob | Key | Content |
|---|---|---|
| Delta | `deltas/<scenario>/<commitId>` | `{ cells: [key, value|null][], holds: [key, bool][], parts? }` |
| Import part | `imports/<scenario>/<importId>/<n>` | a delta, referenced from a delta's `parts` |
| Base | `bases/<scenario>/<version>-<hash>` | the full state at `version` |
| Model | `model/<modelVersion>/…` | the model at that version (not collected by §9) |

Rules that every other section relies on:

1. **Blobs are immutable.** A key is written once; rewriting identical bytes is allowed, different
   bytes are an error. Keys of deltas include the attempt's `commitId`, bases are named by version
   and content hash, so a retry can never overwrite something a reader has seen.
2. **Large data is in S3, never in DynamoDB.** A log item stays far below the 400 KB item limit.
3. **A log entry exists only after its blobs exist.** The blob upload comes first.
4. **Log items are written once.** They are deleted only by truncation (§8), and never above the
   base version.

## 3. The edit commit

A scenario's state at version *n* is the base blob folded with entries `LOG#baseVersion+1 … n`.

```
loop:
  1. catch up to the head                      (§4)
  2. read the fence; frozen and not expired -> wait (ModelFrozen)
  3. if the replica's model is older than the fence's published model: append a barrier (§6)
  4. plan against the replica at version n     (read-modify-write: check expectedValue, spread,
                                                held and locked leaves; may reject)
  5. PutObject  deltas/<scenario>/<commitId>   (idempotent)
  6. PutItem    LOG#n+1  condition attribute_not_exists(pk)
       success                -> committed; apply the delta locally; acknowledge
       ConditionalCheckFailed -> someone owns n+1: back to 1 and re-plan from the new head
```

**Why there are no lost updates.** An entry is only ever put at the version after the state it was
planned against, and a put succeeds only if that version is free. So when an entry lands at
*n+1*, the state it was planned against is exactly the state at *n*: every earlier edit, hold and
barrier is in it. Two edits to one cell cannot both succeed against the same `expectedValue`:
the loser's put fails and its re-plan sees the winner's value, so it is rejected as `conflict`.
Contention costs a re-plan, as the advisory lock does today (§6.4).

**Contiguity.** Versions are claimed one at a time. A put at *n+1* can only follow a read that
found *n* (items are not deleted above the base), so there is never a gap.

**Ambiguous writes.** A throttle, timeout or 5xx on the put may or may not have been applied.
Before doing anything else the committer settles it by reading `LOG#n+1` with `ConsistentRead`:

| Slot holds | Meaning | Action |
|---|---|---|
| our `commitId` | the write landed | committed |
| another `commitId` | we lost the race | re-plan from step 1 |
| nothing | the write did not land | put again (same item) |

The same rule covers an SDK retry that finds its own earlier write: the retry fails the condition,
the returned item (`ReturnValuesOnConditionCheckFailure=ALL_OLD`) carries our `commitId`, and that
is a success. A new attempt, with a new `commitId` and delta, is never started before the previous
one is settled, so one request cannot be applied twice. If the budget runs out the caller gets
`CommitGaveUpError` with the last `commitId`, and `findCommit` answers whether it landed.

**Crashes.** Dying after step 5 leaves an unreferenced delta blob (§9 removes it) and no entry:
nothing happened. Dying after step 6 leaves a committed entry the client was not told about; the
client retries with its `expectedValue`, which no longer matches, and is told `conflict`.

## 4. Catch-up and replicas

A replica is a state, `version`, `modelVersion`, `epoch` and the `commitId` of its tip entry.

- **Normal path:** `Query LOG# > version` (consistent) and apply the entries in order. Each entry's
  delta is one S3 `GetObject` (plus parts for an import).
- **Checks while folding.** Version must be exactly `version+1`; an entry must have been planned
  against the replica's model version; a barrier must raise it. A failure is a
  `ProtocolViolationError`: the replica stops rather than guess.
- **New instance:** read `META`, load the base blob, then catch up.
- **Reload from the base instead of catching up** when the replica's `epoch` differs from `META`
  (restore), when `baseVersion` is past the replica's version (the entries in between may be
  truncated), or when the log no longer holds the replica's tip entry or holds a different one at
  that version (the log was restored to an earlier time and has diverged).

One `META` read and one tip read per request replaces the `scenario_version` read of §6.4.

## 5. Holds

A hold or release is a log entry of kind `hold` whose delta lists the leaf keys and `held`. It goes
through the same commit, so an edit planned after a hold sees it (`held_in_scope`), and an edit
planned before it is re-planned if the hold landed first. Holds are part of the base blob.

## 6. Model-change fence

A model change (members, levels, measures, time) installs a new model version into every
scenario. Safety rests on the log, not on the fence.

**Barrier.** A `barrier` entry installs a model version into a scenario's log. It is put with the
same conditional put, with a fixed `commitId` (`barrier-<model>-<scenario>`) so repeating it is
harmless. Because an entry is only appended after the state it was planned against, and a barrier
is part of that state, **an entry planned against the old model can never follow a barrier**. A
committer that had planned before the barrier lost the put at that version and re-plans. Folding
checks it: an entry after a barrier with an older model is a protocol violation.

**The change** (`changeModel`):

1. **Freeze.** Compare-and-set the fence (`revision`) to `frozen` with a `freezeId`, the `target`
   model version and `expiresAt`. A live freeze held by someone else is refused.
2. **Publish** the new model's blobs (`model/<target>/…`), idempotently. This finishes before any
   barrier, so every barrier points at blobs that exist.
3. **Barrier every scenario.** List the scenarios and append the barrier to each, repeating the
   listing until a pass finds none left, so a scenario created meanwhile is covered.
4. **Open.** Compare-and-set the fence to `open` at the new model version, only if this freeze
   still owns it (`freezeId`).

**What the fence does.** While frozen and unexpired, `commit` and `copyScenario` wait
(`ModelFrozenError`). That stops edits being planned and then thrown away, and keeps two changes
from interleaving. It is a courtesy and a serializer, not the safety mechanism.

**Abandoned freeze.** `expiresAt` is a lease. After it passes, edits proceed on the old model, and
the next `changeModel` takes the fence over and **rolls forward the same target**: it republishes
the blobs, skips the barriers that exist (their `commitId` is fixed) and finishes the rest. Rolling
back is impossible once any barrier exists, so a freeze is only ever completed. If the original
owner wakes up after being replaced, its own barrier appends are no-ops and its final compare-and-set
fails with `FenceLostError`.

**Healing.** A scenario that missed a change (created from a copy that slipped past the freeze)
is detected by the next commit: its replica's model is older than the fence's published model, so
the committer appends the barrier before planning.

## 7. Scenario copy

The copy's base is the source's state at one exact version, written as an immutable base blob
`bases/<target>/0-<hash>`. Then one conditional put creates `META` of the target (`baseVersion 0`)
with the source's model version. The target's log starts at version 1 and is independent. The source
is read, not locked, so a copy never blocks edits. A crash before the `META` put leaves an
unreferenced blob. A repeat of the same copy is idempotent (same blob, same `META`); a different
state under the same target is `ScenarioExistsError`. Copies wait for a live freeze (§6).

## 8. Compaction

A compactor loads a replica (base + tail), writes `bases/<scenario>/<head>-<hash>`, and moves
`META.baseVersion` with `UpdateItem … baseVersion = :old`. The pointer only moves forward, and two
compactors cannot both move it. A crash between the blob and the pointer leaves an unreferenced
blob and the old base in force: the log was never touched. Truncation is a separate step that
deletes entries at or below `baseVersion - keep`; the store refuses anything above the base, so a
replica can always start from the base and read the entries that remain. Replicas older than the
base reload from it (§4).

## 9. Imports

A value import is split into parts (`imports/<scenario>/<importId>/<n>`, uploaded first, idempotent)
and committed as **one** `import` entry whose delta lists the parts. It is atomic: readers see all of
it or none. It is last-writer-wins (no per-cell `expectedValue`). An import that changes the model
(members, intersections) is a model change (§6) followed by the value import. Parts of an import
that never committed are unreferenced and collected.

## 10. Garbage collection and restore safety

**Collection** is mark and sweep over `deltas/`, `bases/` and `imports/`. Roots: every `META.baseKey`
and every blob named by a surviving log entry, including import parts. A blob is deleted only if
unreferenced **and** older than `graceMs`. The grace period must exceed the longest gap between a
blob upload and its log put (the Lambda timeout), clock skew, and the time a replica needs between
reading the base pointer and loading the blob; one hour is a safe start. Model blobs are small and
kept by their own retention.

**Restore.** The restore runbook (extends `dr-runbook.md`) restores DynamoDB to a point in time and
S3 to the same time, then raises `epoch` of every scenario. Because bucket versioning keeps deleted
blobs as noncurrent versions, **noncurrent versions must be retained at least as long as the
DynamoDB PITR window** (35 days); otherwise a restored log could name a blob that collection has
deleted. After a restore:

- replicas holding the old `epoch` reload from the base;
- a replica ahead of the restored log, or with a different entry at its version, reloads (§4);
- new entries are appended at the restored head with new `commitId`s.

## 11. Failure modes

| Failure | Effect | Handling |
|---|---|---|
| Two edits race for one version | one put fails the condition | loser re-plans from the new head; may be rejected `conflict` |
| Put applied, answer lost | caller sees an error | read the slot back; our `commitId` means success |
| SDK retries the put | second put fails the condition | the returned item has our `commitId`: success |
| Put not applied, answer lost | caller sees an error | read the slot back: empty, so put again |
| Slot read keeps failing | cannot settle | `CommitGaveUpError` with `commitId`; `findCommit` later |
| Crash after delta upload | orphan blob, no entry | nothing to undo; collected after the grace period |
| Crash after the log put | committed, client unaware | client retries; `expectedValue` mismatch reports `conflict` |
| Crash between base write and pointer | orphan base, old base in force | none needed; collected |
| Two compactors | one pointer update fails | loser leaves an orphan; pointer monotonic |
| Truncation while a replica lags | entries gone | replica sees `baseVersion` ahead and reloads |
| Edit planned before a model change | put loses to the barrier or sees it | re-plan against the new model |
| Admin dies mid model change | fence stays frozen | lease expires; edits resume; next change rolls the target forward |
| Slow admin replaced after expiry | two owners | fixed barrier ids make appends idempotent; stale owner gets `FenceLostError` |
| Scenario created during a model change | misses the barrier | listing loop; else healed by the next commit |
| Log restored to an earlier time | replicas ahead or diverged | tip check and `epoch` force a reload |
| Blob missing for a log entry | cannot fold | `BlobNotFoundError`; restore the blob from a noncurrent version |
| Hot partition on one scenario | throttles on `LOG#` puts | contention is per scenario by design; throttles are transient and retried |
| DynamoDB eventual read by mistake | stale head | all reads that decide use `ConsistentRead` |

## 12. Invariants and where they are verified

Tests live in `apps/api/src/event_log/` (`commit.test.ts`, `protocol.test.ts`) and use fast-check
with `fc.scheduler()`: every store operation, before and after it is applied, is a point where the
scheduler may switch to another caller, and faults (fail before, fail after) are injected in the
same places.

| # | Invariant | Verified by |
|---|---|---|
| 1 | Versions are contiguous; every acknowledged commit appears exactly once | `commit.test.ts` properties 1 and 2, 4 |
| 2 | No lost updates with an expected value | stale-expected-value property; counter property |
| 3 | A replica at version *n* equals the sequential fold of 1..*n* | fold-oracle property (oracle reads entries and blobs with plain code) |
| 4 | Ambiguous writes resolve through the commit id | fault-plan property; applied-then-failed and SDK-retry unit tests |
| 5 | A crash after the delta upload or between base write and pointer loses and corrupts nothing | crash at every operation (property), and the two named cases |
| 6 | No entry planned against an old model follows a barrier; an abandoned freeze expires | interleaving property over commits and model changes; expiry, takeover and heal tests |
| 7 | A replica loaded from base + tail equals a full replay | compaction tests, including interleaved commits, compaction and truncation |

## 13. What the adapters must provide

- `putLogItem`: `PutItem` with `ConditionExpression: attribute_not_exists(pk)` and
  `ReturnValuesOnConditionCheckFailure: ALL_OLD`.
- Every read that decides anything uses `ConsistentRead: true`.
- `advanceBase`, `putFence`: `UpdateItem` / `PutItem` with the conditions of the interface comments.
- `deleteLogItems` must read `baseVersion` first and refuse a `throughVersion` above it.
- S3: `PutObject` of a key that exists with other content is a bug; use `If-None-Match: *` where
  available. `ListObjectsV2` for collection is paginated.
- A throttle, timeout or 5xx surfaces as `TransientStoreError`; anything else propagates.

## 14. Open points for the migration

- Replica memory: a replica holds a scenario's sparse cell map; bases are loaded whole. Base size
  and load time at production scale belong to the migration benchmark.
- Catch-up cost when many instances are behind: the tail is read per instance; fan-out through a
  change stream is an optimisation, not needed for correctness.
- `LOG#` retention: truncation keeps `keep` entries behind the base; choose it from the instance
  lifetime so a warm instance rarely has to reload.
