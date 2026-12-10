# Task-independent Nugs documents

Private initial implementation, owner `task-62a.15`. No CLI release, operational
store migration, new viewer pin interpretation or task-engine writes.

## Contract

`DocumentService` owns stable UUID document identities, immutable full Markdown
snapshots, versioned path/optional tracker-neutral task metadata, conditional
publication and durable actor-bound operation identity. Paths are display names,
not unique keys or an alternative head. Every write creates a new opaque revision,
even when content is unchanged. Content SHA-256 is separate from revision identity.

```ts
const result = await service.write({
  documentId, operationId: 'draft-edit-1', expectedRevision: priorRevisionId,
  path: 'projects/example/spec.md', text: '# Example\r\n', tasks: [],
});
// expectedRevision: null is create-only; missing expected revision is invalid.
const original = await service.read(documentId, exactRevisionId);
const receipt = await service.reconcile(documentId, 'draft-edit-1');
```

Results distinguish `published`, `conflict`, and `pending`. Retain the same
operation ID AND exact input after an uncertain result. Changed input or actor
with that operation ID fails. Never retry under a new ID merely because a reply
was lost. A stale write never silently rebases. Reconciliation is read-only and
walks a bounded complete immutable history; an old successful write remains
discoverable after newer edits. An unreadable record is not treated as absent.

Rename with unchanged content, a new operation ID and the current revision as
expectedRevision. Historical revisions retain their original path, content and
task references. Reads/export return clean Markdown, not a storage envelope.
History pages return revision metadata only; callers read selected content through
`document_read`, rather than ingesting repeated Markdown bodies into agent context.
UTF-8 byte distinctions (including BOM, CRLF and normalization) are preserved;
unpaired JS surrogates are rejected. No pruning/deletion exists in this slice.

## Storage and authority

The trusted host injects workspace/actor/read/write authorization and a
workspace-scoped `DocumentStorage`. It supplies atomic conditional records and
immutable independently verified cells. The service has no S3 SDK or AgentDB
source imports. `bindDocumentStorage` structurally reuses the prior qualified
`ConditionalRecordStore`/`RevisionCells` seams; it is not a new raw-S3 protocol.
GET+PUT is explicitly not an implementation of CAS. Conditional record tokens
must prevent equal-value ABA, as the existing generation-bound capability does.

Operation intent is durably admitted before staging. Multiple interrupted or
concurrent staging attempts may leave unreferenced immutable cells. Only one
prepared pin wins the operation CAS; only the original head predicate may publish
it. Those orphan cells are not logical revisions. This slice has no garbage
collector and does not claim exactly one physical object write. Head and operation
receipt are separate: missing receipt acknowledgement does not undo a head whose
immutable history proves publication.

Current defaults are explicit qualification bounds: 256,000 content bytes,
128 revisions/document, 16 task references, 16 entries/history page. Reads and
reconciliation can traverse at most 128 snapshots. Exceeding a limit fails rather
than silently dropping history. Storage must cap serialized cell bytes (up to
2,000,000) and conditional records (8,192 for qualification), and provide finite
provider deadlines. The structural binding checks cancellation before/after cell
I/O but cannot cancel in-flight calls in the older qualification modules; the
qualification transport supplies overall abort and HTTP deadlines. Cancellation
or a rejected request does not prove that a head PUT was not applied or cannot
still apply. Retain the operation ID and exact input, then reconcile with a fresh
signal; `pending` is not a definitive failure.

## Shared Devframe operations

`documentDefinitions` exposes `document_write`, `document_read`,
`document_history`, and `document_reconcile` through real Devframe definitions.
Adapters register these definitions with a fresh trusted `DocumentInvocation`.
`invokeDocument` executes the same schemas/handler with the actual collector.
No payload can supply credentials, storage prefixes, workspace or actor context.
Production CLI/MCP/browser registration is not activated by adding this package.

## Checks

From this package, using Node 22 and the committed exact dependency lock:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
npm run bundle
```

Fourteen focused tests exercise independent writers, idempotency/changed intent,
rename/history, restart, lost head/receipt acknowledgements, staging orphans,
a delayed losing operation-pin CAS, cancellation with a still-in-flight host PUT,
conflict reconciliation, byte/history limits, corrupt published receipts and
snapshots, and actual Devframe invocation. The combined exact-byte boundary and
128-revision regression has a finite 60-second timeout to allow for shared-runner
variability; its assertions and coverage are unchanged. These are meaningful
deterministic domain tests, not a live provider or performance qualification.
The portable bundle includes the service and definitions and enforces zero
external imports. Its unused devframe 1.4.0 Node cache-hash import is tree-shaken
using the existing workflow-tools treatment, not a working crypto polyfill.

The explicit additional `npm run qualify` gate requires
`NUGS_DOCUMENTS_QUALIFICATION_ROOT` pointing to the existing private
`qualification/agentdb-documents` checkout at
`0406a88b27d7c153c892a78ff000b5aa786dfd97`, with the unchanged conditional primitive
at `94aa3e95716e986a2a5bce98afc562b803973fff`. These two storage seams are
source-qualified/unreleased, not released storage distributions. The gate checks
source identity and exercises
actual released AgentDB 2.3.0/opslog revision cells with the existing deterministic
S3 transport and conditional records. It is skipped when that root is absent;
skip is not success. No AgentDB fork is an operational prerequisite.

`npm run qualify:live` additionally requires
`NUGS_DOCUMENTS_LIVE_QUALIFICATION=1` and approved Varlock-injected provider
configuration. It uses only a unique disposable prefix under
`workspaces/<VD-workspace>/documents/qualification/task-62a.15/<run>/`, finite HTTP
and whole-run budgets, at most two concurrent document writers, and independently
budgeted scoped cleanup. Never run against production documents. Operational
commands use published nugs 0.1.8, not these source qualification modules.

## Current evidence and remaining work

Current-source typecheck, all 14 focused tests (zero failures, cancellations or
skips), and the zero-external browser/workerd bundle pass locally under Node
22.23.5/npm 10.9.9. The deterministic AgentDB/conditional binding gate also passes
its source-pin checks and assertions (one pass, zero skips), reporting 230
requests, 81,262 GET bytes and 56 mutations on the deterministic transport.
An earlier run failed because the qualification checkout lacked dependencies;
its owner restored the locked dependencies without changing tracked sources
before this successful rerun. Independent review also observed a cancellation
at the earlier 15-second full-history test timeout; the rerun uses the finite
60-second timeout described above, not reduced coverage or a performance claim.
The current source adds a published-receipt corruption check and deterministic
race/cancellation coverage; it has not been live-qualified. Prior-source live R2 run
`d5ef0950-abde-4beb-9278-f62f80d45a27` passed two-client create/update races, rename,
exact historical reads and actual successful head PUT with injected lost reply,
followed by newer revision and retry recovery. It made 322 SDK calls, submitted
50,138 PUT-body bytes and declared 108,891 GET bytes; cleanup deleted 31 synthetic
objects and read back zero remaining. These counters exclude wire retries and
are not a corpus performance benchmark or production acceptance.

The first live attempt passed functional assertions but failed its cleanup gate
because the cleanup timer incorrectly started at test start. The timer was fixed
to start at cleanup; the original exact prefix was separately cleaned/read back,
and the subsequent run passed its complete gate. Preserve that failure honestly.

Still required before activation: owned released storage distribution, independent
source review, actual consumer/authorization integration, migration with historical
Git/native pin preservation, and representative scale/retention decisions. No
general index, path lookup, search, patch chains, task creation or production
cutover is implemented or inferred.
