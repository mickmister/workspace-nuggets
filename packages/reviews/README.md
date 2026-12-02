# Shared review publication

Private, unreleased TypeScript package for task-62a.11. `ReviewService` owns
publication semantics; the host supplies storage, authenticated context, form
validation and optional BacklogHQ operations. `reviewPiTool` exposes that same
operation directly as a Pi-shaped tool, without an MCP or Kody hop.

## Contract

- A native schema-v3 request pins up to eight document/form members, including
  optional exact document baselines and original form IDs. Native
  `agentdb-revision-cell-v1` pins are separate from historical `git-blob` pins.
- Retain `requestId` across retries. Workspace, actor and parsed inputs define its
  digest; reuse with changed inputs conflicts. An uncertain initial admission is
  `ReviewPending`, not proof of a conflicting request.
- The host validates exact member bytes and forms before admission. It stages the
  immutable manifest before publishing its reference through conditional state.
  Unpublished staging cells may remain after concurrent or uncertain attempts;
  production retention/GC is a separate requirement.
- Omitting `reviewTask` means no task. Explicit
  `reviewTask: {create: true, reviewer: "..."}` requires an injected task binding
  and host authorization. `sourceTask` refers to the originating implementation
  task and is independently validated; it is not the reviewer action task.
- A durable `attempted` state precedes at most one non-idempotent task-create
  invocation per admitted request. Uncertain attempts only reconcile by marker;
  an empty lookup never permits blind recreation. This deliberately sacrifices
  automatic retry/liveness when a crash precedes the actual external create.
- Publication can succeed while task status is `unknown`. Callers must present
  that distinction and retain identity rather than claim a task was created.

## Host responsibilities

Inject trusted actor/workspace and read/publish permissions; never derive authority
from model tool arguments. `authorizeReviewer` enforces assignment policy and
`validateForm` checks the original form identity with the supported parser.
Storage must verify native scope/digest/byte counts, retain pinned revisions, and
provide linearizable conditional state with opaque scope-bound versions.
Task bindings must return verified persisted receipts and reject ambiguous
correlation matches. Bind I/O deadlines at the host: receipt reconciliation uses
fresh signals after caller cancellation so completed effects can be recorded.

The package implements create/publication and exact opening, not amendments,
response submission, reviewer queues or workflow continuation. It returns exact
references, not a URL for a viewer that does not yet support native-v3. Existing
Git readers/forms/answers remain historical contracts. Browser authentication,
native viewer/transport integration, storage distribution and cutover remain
separate acceptance work. Do not embed S3 credentials in browser code.

## Bounded verification

From this package, `npm ci`, `npm run build`, and `npm run bundle`. The scripts use
192-MiB V8 heap caps. The browser bundle gate rejects external imports; the
qualification executes it under Node Web APIs, not a browser page/model.

See `../../qualification/agentdb-documents/REVIEW-PUBLICATION.md` for the real
Backlog binding, source pins, bounded tests and optional scoped live R2 witness.
This private package is not an operational replacement for published nugs.
