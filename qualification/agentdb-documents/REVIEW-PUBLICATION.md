# Review publication qualification — task-62a.11

The maintained portable operation is `../../packages/reviews`. This directory
contains qualification-only bindings, not a released storage/task service.

## Reproduction prerequisites

Use the exact dependencies in this directory's lock and the reviews package lock.
Install each with `npm ci` when provisioning a clean qualification environment;
do not run broad installs or stress tests on the constrained session VM.

Existing storage checks require a sibling `agentdb-conditional-publication`
checkout at `94aa3e95716e986a2a5bce98afc562b803973fff` (the proposed primitive in
`mickmister/agentdb-qualification`). The form/Pi contract checks use the existing
`github-ultimate` checkout and its installed Pi 1.5.2 type declarations. Consult
`README.md` for inherited storage qualification prerequisites.

Provide a sibling `backlog-review-binding` checkout of `backloghq/backlog` at
`b449d9fa975e5773b815f8730aeb17cdf029cfc8`. `build-backlog.mjs` verifies HEAD and
tracked source cleanliness, then bundles the unchanged engine exports into an
ignored local `.generated/` module with external dependencies. This is a narrow
test extraction: npm `agent-teams-task-mcp@2.4.3` was unavailable, and no source-built
fork substitutes for an operational CLI.

## Checks and evidence

Run sequentially:

```sh
npm run typecheck
npm run qualify:reviews
```

Eleven small tests cover default taskless publication with two documents and a
real parsed form; concurrent same-ID publication with one actual Backlog task;
lost task acknowledgement and engine reopen; uncertain admission with no blind
create; manifest/task receipt reconciliation; changed-input/actor conflicts;
reviewer/member/form authorization; actual Backlog source-task, dependency and
assignment semantics; execution of the portable bundle under Node Web APIs;
permission/pre-abort denial; and initial admission uncertainty without a false
conflict. Tests are sequential and use tiny disposable fixtures.
The qualification command rebuilds the browser bundle before testing it so a
stale ignored build artifact cannot satisfy the portable-operation check.

The Backlog binding uses actual `addTask` and `exportTasks`, with an exact
correlation tag, project/title/reviewer verification and durable Nugs receipts.
The local temporary filesystem test uses one initialized engine owner. Upstream
module-global state, whole-store queries, recurrence effects during queries,
shared/multiwriter storage and bounded serverless claims remain unqualified.
Do not describe this as live R2 task-store acceptance or production task adoption.

The optional live witness is explicitly taskless:

```sh
npm exec --yes --package=varlock@1.25.0 -- varlock run \
  --path /var/lib/vd/vault/gh-agentic-workflows/.env.schema \
  --inject vars --filter 'AWS_*,S3_CACHE_*,CF_ACCESS_CLIENT_*' \
  --redact-stdout -- npm run qualify:reviews:live
```

It uses the configured direct R2 endpoint and a unique guarded prefix beneath
`workspaces/46e5772c-a538-498f-b3ae-4d7073dddc39/documents/qualification/task-62a.11/`.
It stages two documents and an original parsed form, invokes the direct Pi-shaped
tool, reopens through a fresh service, retries the same ID and verifies exact
member bytes. I/O and cleanup have separate deadlines; inventory is capped at
80 objects and heap at 256 MiB. No corpus-scale run is needed.

Run `0d418256-2d74-4783-ab36-dd280f9607eb` passed: 108 SDK requests; all 17 synthetic
objects deleted; zero remaining. This ran in Node against the actual provider,
not an actual browser/model or deployed tool. No Backlog task was created on R2
and no production cutover occurred. The later initial-admission error-class fix
passed its local regression; it does not require another live run.

## Remaining integration

Native-v3 viewer/protocol/authorized transport, browser tool registration,
maintained storage distribution/build, production task binding/ownership,
bounded discovery and retention, response/amendment races, historical pin
migration and import/cutover are independent gates. Review publication/task
status never grants methodology approval or source-effect authority.
