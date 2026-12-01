# S3-backed AgentDB Documents qualification

Owners: `task-62a.1`, `.4`, `.9`. This is a private TypeScript qualification package, **not an operational nugs CLI, production adapter, released package, or migration tool**. The root Go/npm release remains untouched.

## Reproduce

Node 22.19+ is required. Install the exact dependency graph with `npm ci --ignore-scripts --no-audit --no-fund`. Current small checks:

```sh
NODE_OPTIONS=--max-old-space-size=256 npm run typecheck
npm run qualify:publication
npm run qualify:revision-cells
```

Run sequentially, with a 30-second outer timeout and at most two overlapping
publication/cell operations. The heap cap is not a process-tree RSS limit.
Publication tests import an explicitly unreleased AgentDB source proposal from
the sibling `worktrees/agentdb-conditional-publication/src/conditional-records.ts`.
Materialize https://github.com/mickmister/agentdb-qualification at commit
`94aa3e95716e986a2a5bce98afc562b803973fff` at that sibling path to reproduce.
No operational CLI uses the source module. AWS SDK 3.1181.0 is directly pinned.

The original negative global-collection probe below is historical reproduction,
**not a shared-VM default**. It contains larger corpus points; do not rerun it or
full stress/coverage merely to reestablish its known failures:

```sh
npm run typecheck
GITHUB_ULTIMATE_ROOT=/absolute/path/to/trusted/github-ultimate \
GITHUB_ULTIMATE_COMMIT=233bbaa92c3511a1edf0c76f15abe92852144826 \
  npm run qualify
```

The trusted parser checkout needs its dependencies installed and unmodified source at the selected full commit. The probe verifies HEAD. For the recorded run, `git diff --exit-code HEAD -- src` also passed before accepting parser evidence. Production form/request/response parsers validate a synthetic stored request and response. No operational command runs from that checkout.

`npm run qualify` exits **2 when any required guarantee fails**. This is intentional qualification failure, not an all-green regression suite. It prints compact results and measurements to stdout, never an Actions artifact. Do not change failed requirements to expected successes merely to obtain exit 0. `typecheck` is a separate check and passes in the recorded run.

## Storage and model boundaries

- Published `@backloghq/agentdb` 2.3.0, `@backloghq/opslog` 0.8.1 and `@backloghq/opslog-s3` 0.4.1 are exact direct dependencies; the private lockfile pins the transitive graph/integrities.
- `ObjectService` implements the AWS-command transport boundary with object/range reads, paginated lists, conditional creates/updates, real ETags, failure injection and a suspended-write barrier. It does not replace AgentDB query/WAL code. Its fixture invariants are checked before using its measurements. It is **not a live S3/R2 test or latency benchmark**.
- Every database has a fresh temporary local directory; persistent application bytes are in S3 command objects. Independent restore copies the disposable object map, excluding lease objects, into a separate service. This is not an operational backup/lease-takeover algorithm.
- `DocumentModel` adds small nugs-like revision/head and immutable-resource semantics using AgentDB APIs, with serialized mutations under **one live owner only**. The queue is not distributed coordination. It retires the owner on uncertain persistence, refuses reads/writes afterward, and never closes/compacts that uncertain writer. Fresh read-only instances reconcile injected before/after-write failures.
- There is no direct S3 document-head protocol, Redis, DO, upstream fork or new task engine. The mutation queue does not make concurrent reads publication-safe. The raw read-isolation probe exposes that gap; this adapter is not suitable for serving production requests.
- Exact revisions are retained application records, not opslog undo history. Retry ancestry lookup is prototype-only and not a proven bounded production operation. Authentication, review lifecycle amendment/submission races, server admission, UI, deployed Pi/Actions/Kody access and automatic continuation are not implemented here.
- Review fixture pins are synthetic legacy Git-shaped pins, resolved through aliases stored in AgentDB. This tests exact-byte retention/production validation, not a new native public pin protocol. A later draft cannot rewrite the submitted response; duplicate same-byte response retries are idempotent and conflicting payloads are rejected under the single-owner adapter.

## Recorded result (2026-11-30)

**14 checks: 7 passed, 7 failed. Adoption as-is is not qualified.**

Passing: fixture conditional/pagination oracle; serialized document conflict/history/restore; before-write and lost-acknowledgement reconciliation; basic valid-lease writer exclusion; memory read-only close; pinned request/form/draft/response after compaction and independent restore using production parsers.

Failing: raw insert is not create-only; concurrent `expectedVersion: 1` updates both succeed; owner-cache reads expose an unacknowledged mutation; stale lease release deletes a successor lease; disk read-only close makes two durable writes; cold exact-read bytes grow with record count in both memory and disk modes.

Cold direct revision lookup (one 1-KiB-body revision record per synthetic document):

| Documents | Memory GET bytes / requests | Disk GET bytes / requests |
|---:|---:|---:|
| 100 | 119,756 / 4 | 136,535 / 10 |
| 1,000 | 1,196,157 / 4 | 1,352,438 / 10 |
| 10,000 | 11,978,158 / 4 | 13,555,331 / 10 |

Warm repeat lookup fetched zero more bytes. Counts include database/collection open plus one raw revision lookup, not a full document-head/history round trip. GET bodies exclude wire/HTTP/list serialization and retries. Local elapsed times are not provider performance evidence. The diagnostic size-independence check permits up to 2× byte growth for 100× record growth; observed growth is about 100× in both modes.

No designated live disposable provider bucket/prefix was configured. Environment presence alone would not make this deterministic harness a live-provider test. Provider signing, contention and pricing remain unqualified.

## Next work

Coordinate with `task-0wr.8.7`. Separate narrow nugs owner-level admission (create-only and read/write publication boundaries) from upstream optimistic-lock placement, S3 lease identity/fencing and read-only disk fixes. Cold collection-wide startup is a larger supported read-path/index question, not solved by the local queue or caching. Do not migrate live Documents/reviews until those guarantees and actual provider behavior are verified. Remote compact findings belong at `threads/task-62a.1/qualification-findings.md`; runtime logs and source archives do not belong in Documents.

## Released-package revision-cell workaround (task-62a.4)

Run `npm run qualify:revision-cells` for a small targeted regression of
`revision-cells.mts`: corpus sizes 1/5/10, at most two concurrent cell operations,
and a 256-MiB V8 old-space limit (not a total process RSS cap). The former
10,000-cell run is historical evidence and is no longer the default workload.
Do not repeat stress/full coverage runs on the shared VM. This probe does not
change the seven original qualification failures.

Each immutable revision is a one-record, memory-mode AgentDB database at a fresh
unique S3 prefix. A write attempt is never resumed/reopened for writes. Reads
open that one cell using an explicit schema and a disposable local directory,
validate workspace/resource/content digest, then close read-only. Mutable-head
publication is outside this primitive. Scope/attempt pin fields still need native
wire-protocol evolution before integration.

Recorded: **7 checks passed** on unmodified AgentDB 2.3.0 / opslog 0.8.1 /
opslog-s3 0.4.1. Exact manifest followed by six target/baseline/form reads uses
**28 requests and 13,797 GET body bytes** at 100, 1,000 and 10,000 unrelated
1-KiB cells, with zero durable writes and zero unrelated prefixes. Each exact
read has two GETs, a cell-scoped WAL listing and a HEAD; listing/HTTP metadata
bytes are not counted in body bytes. Local directories/catalog files are
disposable, not durable authority. This is S3-command-service evidence, not a
live provider or browser benchmark.

This removes a required upstream change from immutable cold reads at a cost:
more objects/requests and base64/snapshot/WAL overhead. A separate 1-KiB
publication sample made 13 requests including fresh verification, 6 PUTs and
1 DELETE, retaining 4 objects/3,526 bytes. Timestamp-dependent snapshot/WAL key
reuse means exact object counts can vary. Failed attempts are orphaned for later
retention handling, not retried under an unsafe shared lease. Do not confuse the
new primitive with mutable CAS/fencing, bounded discovery or full review serving.

User direction: no upstream outreach; contributions are optional only when
obvious/aligned. Prefer released-package composition when correctness/cost allow;
a narrow maintained fork is acceptable when necessary. Do not build another
database protocol merely to avoid a fork. The prior proposed AgentDB API remains
a measured fork option, not a mandatory upstream release dependency.

## Conditional publication candidate (task-62a.9)

`publication.mts` composes released revision cells with the proposed AgentDB-owned
`ConditionalRecordStore`. Payload and commit cells are retained first; a scoped
conditional record publishes only the commit reference. The API is **not in
published AgentDB** and does not fix normal Collection/WAL semantics. The small
`conditional-s3.mts` transport supplies atomic IfMatch/IfNoneMatch and bounded
stream reads, without a separate nugs head-object protocol or custom WAL.

Callers must durably retain the prepared plan before publish. Recovery traverses
bounded pages of immutable parent commits and reconciles the exact candidate even
after later updates. Continuations are HMAC-bound to the resource, plan and next
cell; the host must supply a retained secret key of at least 32 bytes. Key rotation
can safely restart recovery from current. Never accept an untrusted raw cell pin
as proof that a staged candidate was published. A page budget is not absence.

Thirteen publication tests pass (~2 seconds): independent creators/updaters, staged
visibility, stale writers, unknown outcomes, SDK retry ending in 412, later-update
reconciliation, authenticated recovery pages, restore/new revision identity,
forged-parent rejection and transport limits. The prior revision-cell small
regression remains 7/7. The S3
command fixture now captures a successful PUT's own ETag before a later injected
writer can advance the object; it is not a provider test.

The primitive's four source tests and modified-file lint pass; focused coverage
97.5% lines/96% branches/100% functions. Full AgentDB build exceeded a 256-MiB
heap cap and was not retried with more memory. Provider signing/conditional
semantics/retries/restore, a successful package build/owned release, durable
request-id admission, discovery, GC/retention, native pins and actual client/
review integration remain open. No live import/cutover or provider target used.

Compact remotely persisted findings: `threads/task-62a.9/publication-findings.md`.
Source commits/pushes preserve this qualification; no release or operational CLI
substitution is implied.

## First live provider check (task-62a.10)

The user designated Varlock with
`/var/lib/vd/vault/gh-agentic-workflows/.env.schema` and object root
`workspaces/<VD-workspace-UUID>/documents/`. The actual session workspace ID is
`46e5772c-a538-498f-b3ae-4d7073dddc39`; it is not the readable Git storage handle
or nugs stable ref. The runner rejects a missing/invalid `VK_WORKSPACE_ID`.

From this directory:

```sh
npm exec --yes --package=varlock@1.25.0 -- varlock run \
  --path /var/lib/vd/vault/gh-agentic-workflows/.env.schema \
  --inject vars --filter 'AWS_*,S3_CACHE_*,CF_ACCESS_CLIENT_*' \
  --redact-stdout -- npm run qualify:publication:live
```

`live-publication.mts` reads only the injected storage configuration, never dumps
credentials/endpoint/bucket/headers/SDK error bodies, and uses the specified root
plus `qualification/task-62a.10/<random-UUID>/`. Every request is scope-checked.
The run writes tiny synthetic fixtures, verifies/copies them inside that run and
deletes only that run's objects. It requires explicit `--live`, caps overlap at
two, inventory at 160 objects, copy payload at 256 KiB, V8 heap at 256 MiB, and I/O
at 150 seconds plus a separate 40-second cleanup budget. These are not RSS or
provider-cost guarantees.

Recorded first live R2 run: **5/5 pass**, 503 SDK calls including cleanup,
46,747 PUT body bytes / 68,875 declared GET body bytes, independent quiesced
copy of 51 objects / 19,467 bytes. Cleanup deleted 102 synthetic objects and
verified zero remaining. Conflicting creates/updates and stale replay reject;
an injected client-side acknowledgement loss after real provider success
reconciles after a later update. No provider outage/process crash was induced.

This resolves missing provider access for the candidate path, not package-release
or production adoption. The source-imported proposed AgentDB primitive remains
unreleased; package build/distribution, durable admission/key retention, native
pins/discovery/retention and client/review/import acceptance remain. Git remains
current document authority. Compact evidence:
`threads/task-62a.10/live-provider-findings.md`.
