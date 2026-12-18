# Private AgentDB mapping qualification

Owner: task-0wr.15.13. Bounded qualification only; **not a product mapping service,
production auth, capacity approval, or deployment**. No operational nugs changes.
Reviewed plan: task-0wr.15.12, blob `d1a756b2f405b182f1d5fc009655e0621a26445d`.

## Runtime and artifact contract

Node >=22 (tested 22.23.5); machine pnpm 12.29.0/shared store. No additional package
manager pin existed in this repository. This private package has an independent,
complete pnpm lock (125 installed packages). Only two direct published dependencies:

- `@backloghq/agentdb@2.3.0`, integrity
  `sha512-OGtMKLX2i0PyjoSFTKJmhZUYp1lsCV6HUDY6NDPAY6BlJq0DFI7XxwwlHGNyuKWkCdrBW0Loq+crIWTjcLt6Ug==`
- `@backloghq/opslog-s3@0.4.1`, integrity
  `sha512-+ej9vaD/0AHPVr5uJwfUk9LVthiFaOObSRZS4HQvoAaWJ7zV2R0hL3cY1v0bqPez8P6bBhx0Gl1wUHYNg2nMuw==`

`verify.mjs` checks registry metadata, hashes downloaded tarballs and byte-compares
all packaged files with installed files (189 + 9). It records closure package
versions/package.json hashes and lock digest. `pnpm store status` independently
reported untouched content-addressed dependencies. No private fork/source checkout
is used as consumer proof. The SDK is resolved from the pinned backend's locked
closure, not downloaded independently.

## Reproduce

From this directory (not another worktree's node_modules):

```sh
echo 'Goal: install and verify published consumer artifacts'
pnpm install --frozen-lockfile
pnpm check
pnpm verify
pnpm store status

echo 'Goal: bounded local query and disk diagnostics'
pnpm test
pnpm test:classification
pnpm disk

echo 'Goal: bounded live qualification under one new owned UUID prefix'
varlock run -p /var/lib/vd/vault/gh-agentic-workflows/.env.schema \
  --inject vars \
  --filter 'AWS_ACCESS_KEY_ID,AWS_SECRET_ACCESS_KEY,AWS_DEFAULT_REGION,AWS_ENDPOINT_URL_S3,S3_CACHE_BUCKET,S3_CACHE_PATH_STYLE' \
  -- pnpm live
```

Scripts use `vd-disposable run` for local DBs/tar extraction. Evidence is saved to
ignored `output/` outside those directories before cleanup. `live.json` contains
sanitized commands, exact created keys, ownership marker identity, gate matrix,
latencies and counts; UUID-named copies preserve subsequent runs. No credentials,
endpoint account identifier, request headers or signed URLs are captured.

Live run uses the configured endpoint/bucket only, never creates buckets or changes
policies. Prefix is fixed to
`agentic/build-cache/v1/qualifications/task-0wr.15.13/<fresh UUID>`.
All S3 commands have a scope guard. Every PUT key is recorded, workers exit before
cleanup, and only exact run-owned keys are deleted. Remaining objects are listed
and asserted empty. Per-client budget: 1,200 commands, no retries, 15s request
and 25s worker-command deadline; workers have 192 MiB V8 heap, parent 256 MiB.
Counts cover command attempts, transport requests and successful responses.
PUT body and GET ContentLength bytes exclude headers, LIST XML, errors and wire
framing; they are **not total network bytes**. HEAD ContentLength is not counted as
a downloaded body. This is a tiny diagnostic, not a load test or SLO.

## Actual qualification matrix

| Requirement | Result | Evidence / limitation |
|---|---|---|
| Installed exact published artifacts / closure | PASS | Registry/tar byte comparison, full lock, store status |
| Portable canonical identities | PASS fixture | Versioned JSON tuples + SHA-256; two random attachment registries agree; authority/repository/namespace changes differ |
| 50 forward keys, duplicate/raw/byte/missing/corrupt/refresh errors | PASS fixture | 84 records; 50 point gets; zero warm scan/candidate calls |
| Reverse one / multiple any/all, late overlap | PASS fixture | Effective find cap 7, request limit 50; exhaust to empty page before set operations; oracle equality |
| Detached snapshot pages / scope and lifetime rejection | PASS fixture | Actor, store, grant revision/revocation, query, schema, observation, generation, expiry, eviction; local lifecycle barrier excludes mutation |
| Preallocation admission | **UNQUALIFIED** | Stock open/refresh and posting-list copies allocate before application output limits; no production capacity claim |
| Compacted disk membership after refresh | **FAILED** | 12 records: first indexed page 7 before refresh, 0 after; point read succeeds; second refresh remains 0 |
| Fresh live process / fresh local directory readback | PASS live | Fixed schema supplied on each host; no copied catalog/schema/index metadata |
| Independent deterministic creation | **FAILED live** | Both report inserted; final links only B, not A+B |
| Same-issue disjoint additions | **FAILED live** | Both same-version expectedVersion writes report updated; final only B |
| Opposing link/unlink | **FAILED live** | Both same-version writes acknowledged instead of one conflict |
| Stale retry / ABA | **FAILED live** | Stale expectedVersion accepted; observed final empty in run (acceptance itself violates precondition) |
| Lost acknowledgement then opposing unlink | **FAILED live + ack-loss fixture** | Application suppresses successful storage acknowledgement; later stale retry accepted and resurrects X; not a network fault injection |
| SIGKILL / restart with fresh process and directory | PASS live | Immediate write survives without close/copied metadata |
| Cleanup | PASS live | Exact owned keys removed; empty UUID prefix verified |
| Other S3 providers / production transport auth | **UNQUALIFIED** | Selected Cloudflare R2 only; no server deployment or transport auth implementation |
| Real network uncertain outcomes / quarantine | **UNQUALIFIED** | Application acknowledgement suppression is not a network fault or quarantine proof |
| Nonwriting read-only lifecycle / stale view cancellation | **UNQUALIFIED** | Not exercised by this consumer |
| Cross-writer disk correctness | **UNQUALIFIED** | Local compaction/refresh diagnostic only; other-provider disk cases also unqualified |

The local snapshot helper is deliberately finite (2,000 IDs, 8 MiB result, four
snapshots, 2-minute expiry), not an arbitrary-size index streamer. These output
checks **do not** qualify global preallocation, WAL growth or concurrent memory
admission. Membership cap is checked after library candidate materialization;
this known gap keeps admission gate unqualified. Identity inputs are already
verified opaque site IDs/storage authority IDs: no URL/provider discovery is
implemented. Strings are exact, nonempty and trim-checked; no case-folding, Unicode
normalization, URL aliasing, SSH/HTTPS equivalence, branch/source membership or
local `ws-*` reference enters workspace identity.

## Mechanism and measured costs

`domain.mjs` uses public AgentDB APIs. Instrumentation explicitly wraps installed
JS runtime `col.store.get/entries/filter` and `col.indexedCandidates`: these are
TS-private runtime diagnostic seams, not supported public API contracts. No installed
file is patched. Counters count seam invocations/candidate cardinalities, not CPU
instructions or unique records. Installed `dist/collection.js::checkVersion`
reads only `this.store.get(id)`; backend docs describe Lamport last-writer-wins,
not cross-process record CAS. This matches the observed failures.

Representative live samples on **Cloudflare R2** (five persisted mappings, 50 requested identities):
lookup-only warm **5.4–6.6 ms**, 50 gets, zero scans, **0 S3 requests**; full request
including refresh **357–459 ms**, one entries/rebuild seam, **5 S3 requests / 480 GET
body bytes**. Cold fresh-directory collection open on second/third processes:
**1.11–1.64 seconds**. The live corpus is intentionally smaller than the 84-row
local query fixture, so these are not equivalent benchmarks. Local 50-present
lookup ~3–6 ms; refresh ~4–5 ms; local reopen ~12 ms. Reverse's four oracle queries
use 53 candidate calls / 2,820 candidate-record gets and no scan seams: repeated
pages re-copy/revisit the whole posting list. Page size does not bound allocation.

Representative complete live run: 200 transport requests: 29 PUT, 81 GET
(80 success; expected missing-manifest read included), 23 HEAD, 42 LIST, 25 DELETE;
14,779 PUT body bytes and 27,347 successful GET body bytes. Includes setup, probes,
close and cleanup. These numbers are evidence samples, not promised capacity.

Concurrency uses independent forked Node processes, unique agent IDs and fresh
local directories. Parent waits for both read acknowledgements and asserts equal
observed record/version before releasing both writes. No per-device queue, custom
JSON authority, retry rebase or AgentDB patch conceals failures. Exit zero means
the diagnostic finished; it **does not** mean all qualification gates passed:
read the matrix. Disk diagnostic likewise records a failed gate without pretending
the reproduced bug is an acceptance pass.

## Correction: error classification and evidence semantics

`verdicts.mjs` recognizes only the exact installed AgentDB 2.3.0
`checkVersion` Error message for the controlled mapping hash and supplied expected
version, with a different valid integer current version. Worker IPC emits only
`VERSION_CONFLICT` or `UNEXPECTED_ERROR`, never raw messages/names/storage codes.
Authorization, storage, internal, malformed and unrecognized errors **cannot pass**.
A version conflict is not sufficient by itself: race qualification also requires
one acknowledged winner and preservation of its exact proposed link set. A stale
retry requires rejection **and** the entire later logical record/revision unchanged.
Acknowledged stale writes fail even when their eventual link state happens to agree.
These checks demonstrate an observation, not distributed CAS guarantees.

`pnpm test:classification` runs 12 deterministic offline checks, including a real
installed-artifact local version conflict, unexpected errors, acknowledged lost
links, opposing writes, ABA and accepted stale retries. If ignored `output/live.json`
is available, it creates **new derived** `live-derived-classification.json`, with
a hash/prefix of its source, explicitly labeled not new live execution. Existing
archived live observations are never rewritten; their all-acknowledged negative
writer verdict remains FAILED. No live run was repeated for this correction.

The local full-refresh assertion compares complete IDs, statuses and workspace
link sets to the fixture oracle, not only response length. Grant/revocation checks
are **local binding fixtures**, not production authentication. Disk aggregate
status now derives FAILED from its failed membership checks. Machine-readable
local/disk/classifier/derived-live summaries enumerate omitted production auth,
network uncertainty/quarantine, nonwriting read-only lifecycle, stale view
cancellation, other-provider, cross-writer disk and preallocation gates as
UNQUALIFIED. Partial live failures cannot be hidden by an unqualified aggregate.

## Recommended next decision

**Stop independent-device mapping writes and disk-mode qualification here.**
Memory query mechanics are demonstrated only within fixed controlled fixtures;
preallocation still blocks a production read-capacity claim. Ask the owner whether
to pursue an authenticated shared Node writer with exclusive prefix credentials,
serialization/fencing and uncertain-outcome quarantine, or an owned upstream fix
and newly published artifact qualification. Neither is implemented or authorized
by this consumer. Current nugs, BHQ, Pi Web, Documents packages and shared servers
remain unchanged. Parent owns reviewed integration and any canonical plan update;
this maintained source README records evidence, not a new rollout decision.
