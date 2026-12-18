# Private Backlog task document proof — task-62a.13, lane A

Maintained historical task-attached qualification and reusable boundary,
**not operational integration or the future sole document authority**.
The separate `packages/documents` first-class domain is the future integration
direction: stable task-independent UUID document identities, optional task
references, and renameable nonunique paths as metadata rather than identity.
This proof remains evidence about Backlog task attachments and their limitations;
it neither activates that separate domain nor migrates existing attachments.
Original base inspected: `ad95cbdd284e43b401463e0d6f75375406c54108`.
This repair deliberately restores only `packages/backlog-documents` from retained
rejected candidate `6eed202360a311e205f9340bf9a69768e512a398` onto advanced
base `ad9d45a2dd22ec785e4f547d4bf2dff267c7cdf0`, then repairs tests and
qualification configuration. No other old-range changes are applied. Historical
rejects remain unchanged; this is not delivery or independent acceptance.

## Reproduce required qualification

From repository root, explicitly enter the bounded setup on every invocation:

```sh
nix develop path:"$PWD/packages/backlog-documents/env" --no-update-lock-file --command \
  bash packages/backlog-documents/qualification/check.sh ad9d45a2dd22ec785e4f547d4bf2dff267c7cdf0
```

The script checks the full intended base/candidate diff using a disposable index
(including new files, without modifying the real index), clean locked npm install,
typecheck, sequential tests and mandatory network source/LICENSE identity. On any
later destination, pass its actual comparison base and rerun on the exact integrated
source; this local run cannot qualify a future merged SHA. The scoped flake path
contains only the two environment declaration files, not workspace/private/generated
data. Nix pins Node 22.16.0/npm 10.9.2. Typecheck/test V8 heap bounds are 192/256 MiB
respectively (not total process RSS limits), with 60-second command deadlines;
installation has a 120-second deadline. npm outputs are not Nix-cached. No root
package wiring or existing npm release workflow is changed.

`qualification/upstream/*.ts` are byte-for-byte unchanged `src/engine` files from
`https://github.com/backloghq/backlog` commit
`b449d9fa975e5773b815f8730aeb17cdf029cfc8`, MIT license retained. SHA256SUMS
is checked permanently; the required script independently compares source/LICENSE
against network-fetched Git. The package-local `.gitattributes` exempts only
`qualification/upstream/task-schema.ts` from `blank-at-eof`: its exact upstream
bytes end with a blank line. The other default whitespace checks (`blank-at-eol`,
`space-before-tab`) remain enabled there; all owned source retains normal checks.
No upstream byte, extraction procedure or global Git configuration is altered.

This minimal engine-module closure runs only in tests through tsx, with released
`@backloghq/agentdb@2.3.0` and its locked dependencies. It is not a source-built
operational CLI substitute, maintained fork, or newly published Backlog package.
Prior qualification reported E404 for `@backloghq/backlog` and
`agent-teams-task-mcp@2.4.3`; distribution availability is not requalified here.
Operational published nugs 0.1.8/Git/history remains unchanged. For this historical
task-attached proof, the exercised path is Nugs → Backlog → AgentDB → S3;
these local filesystem tests do not qualify S3 or operational integration.
That proof path does not establish Backlog attachments as the future authority
for all documents; the separate task-independent domain requires its own
consumer and authorization integration.

## Contract and envelope

`src/index.ts` imports no Backlog/AgentDB source. Inject task-bound read/write
operations, e.g. closures over actual Backlog `readDoc(config,id)` and
`writeDoc(config,id,raw)`. Tasks are real pre-existing task owners; the package
never creates revision tasks, changes lifecycle, or writes AgentDB directly.
Each actual-operation fixture creates exactly one disposable task using actual `addTask`, inspect actual
queries, and exercise `deleteDoc`. No second head database exists.

The current Markdown bytes are first, followed by a terminal HTML comment with
base64 JSON metadata. `view` returns only visible content and separately typed
revision/reference metadata; callers must use this view, not display raw blob
source as a clean document. Ordinary Backlog raw reads still expose the comment.
Empty text, BOM, CRLF, trailing whitespace, Unicode normalization distinctions and
multibyte patch boundaries are byte-preserved for valid UTF-8 text. Unpaired JS
surrogates are rejected rather than silently replaced. Arbitrary non-UTF-8 binary
is outside the upstream string API and this contract.

Record format `backlog-document`, version 1, explicit strategy and revision count
are validated on every open/write. Opaque random UUID identities are distinct
from SHA-256 content digests. Supplied references retain original IDs, versions
and snapshots; they confer no review approval. Exact unchanged bytes AND references
are a no-op. Changed references or returning to older content makes a new identity,
with equal content digest where appropriate. The form reference fixture preserves
response949f5910/version40b6c1eeb51f536367db3c7b2f94610a2f766eae/
snapshot08f889406fa3464c9e498fcb3266c3122b35e05e. The review fixture is explicitly
synthetic, not an invented approval. Later code authority does not rewrite the
original form answer.

Both strategies remain explicit; no production/default format has been chosen:

* `snapshots`: each revision stores full base64 UTF-8 bytes, including the head.
* `reverse-patches`: head uses visible bytes; each older revision carries a single
  reverse byte splice (common prefix/suffix, removed count, base64 replacement).
  This bounded algorithm favors localized edits, not multiple distant edits.

Invalid UTF-8 in base64 history metadata is rejected before JSON parsing; it
cannot silently replace original reference bytes with U+FFFD.
Digest mismatch, malformed patch/base64, duplicate IDs, invalid references and
unsupported versions fail closed. Missing envelope/unknown revision/empty or
incomplete chain report missing history. No silent migration, pruning or adoption
of plain Markdown. The write boundary validates the prepared/observed relationship
before any write: only an exact no-op or one same-strategy append preserving every
old revision ID, digest, reconstructed byte sequence and reference is permitted.
New initialization requires exactly one revision. Reset, rollback/pruning, changed
retained references/bytes and matching-observation plain-Markdown adoption are
permanently tested against actual operations, with no write and unchanged storage.
Revision count catches accidental tail removal; digests are
integrity checks, **not authenticated tamper evidence**: a malicious complete
rewrite or deletion with corrected metadata cannot be detected without an external
trusted receipt. No independent archival guarantee is asserted.

Policy limits: 65,536 UTF-8 envelope bytes and 16 revisions. These are boundary
limits, not measured Backlog/backend capacity. Exact byte threshold and one-byte
overflow, oversized input, and revision-count overflow are tested before writes.

## Measured bounded comparison

Five sequential test cases pass, including pinned-source checksum verification.
Three nearby edits have content sizes **538 / 546 / 546 bytes**:

| Strategy | Final envelope bytes | Actual writeDoc calls | Submitted bytes across writes | readDoc calls including reopen/history checks |
|---|---:|---:|---:|---:|
| snapshots | 5,146 | 3 | 11,002 | 7 |
| reverse-patches | 3,274 | 3 | 6,262 | 7 |

IDs are fixed in the measured fixture; variable ID/reference lengths change sizes.
For three one-byte wholesale replacements `a → b → c`, snapshots take **673 bytes**
and reverse patches **737 bytes**. Patches save 1,872 bytes on the nearby-edit
fixture but cost 64 bytes on tiny replacements. No latency/corpus/stress claim.
Submitted bytes count encoded strings passed to public writeDoc, not underlying
AgentDB ops/index/metadata traffic. Both formats are reconstructed byte-for-byte
after actual engine shutdown/reopen, not just in-memory decoding.

## Demonstrated negative boundary / smallest supported ownership contract

Backlog `writeDoc` unconditionally replaces a blob, then separately updates task
metadata (`has_doc`, modified, doc tag). There is no expected-version input.
`writePrepared` performs a diagnostic stale-read check, **not CAS**. A deterministic
two-caller barrier lets both observe the same base before actual concurrent public
writeDoc calls: both succeed, one sibling revision is absent from the winner's
history. This is an accepted negative result, not hidden behind atomic naming.
Task count remains one. Cross-process/remote-backend races are not qualified.

For each format, independently reset task state is used outside the measured
three-edit loop. A wrapper injects acknowledgement loss only AFTER a real writeDoc completes.
The boundary reports UNCERTAIN; shutdown/reopen proves exact prepared bytes
persisted. Reconciliation reads those exact bytes and does not replay the known
write, but still reports UNCERTAIN: matching blob bytes cannot prove completion of
the separate task metadata update. Even an exact prepared/observed no-op cannot
establish historical metadata completion through these two injected operations.
A normal acknowledged writeDoc return is the only completion signal this boundary
accepts. There is no automatic metadata repair or retry.

A second actual-operation regression, also run for both formats, injects failure at FsBackend.writeBlob after
it has persisted the document, before unchanged writeDoc can update task metadata.
After shutdown/reopen, the exact blob exists while has_doc and the doc tag remain
absent. Reconciliation stays UNCERTAIN and makes zero additional writeDoc calls
(one actual writeDoc attempt per format). Thus even exclusive ownership is insufficient
for automatic recovery. An owner must stop and obtain authoritative upstream
blob/metadata completion or reconciliation; public readDoc alone cannot resolve it.
The tests do not claim atomic blob/metadata persistence or exercise every possible
metadata-update failure point.

This is not exactly-once/no-duplicate delivery: after a later overwrite,
there is no receipt proving whether the ambiguous write once existed. Never
blindly regenerate IDs or retry effects after ambiguous output.

An actual FsBackend doc-read failure is injected below unchanged public readDoc;
it returns `null`, exactly as genuine absent blob does. The boundary reports
UNAVAILABLE and refuses ordinary null-based initialization. The explicit
`exclusiveInitialization` escape hatch is only for a caller with independent
proof of absence and exclusive ownership, as in the new disposable test task;
it is not a guarantee derived from null. Metadata is not proof of blob absence.

Smallest usable present-day contract: one external serialized owner for the task's
entire doc, including native Backlog writers, with independently established
initial absence, retaining the exact prepared envelope across uncertain writes and halting when
completion is uncertain (including when only matching blob bytes can be read).
This package does not implement a distributed lock or enforce that ownership.
If that contract cannot be enforced, updates/initialization are unsupported.
Smallest upstream extension for safe competing updates: a task-doc conditional
write accepting expected opaque version (including explicit absent token), returning
new version, with distinguishable not-found vs read-error results and authoritative
blob/metadata reconciliation. Durable operation-ID receipts would additionally be
needed for no-duplicate retry guarantees across intervening writes. Merely adding
a GET before PUT, or comparing task modified timestamps, does not supply any of
these guarantees. This task-attached proof proposes no direct AgentDB bypass or
parallel document database; it does not constrain the separate first-class
`packages/documents` integration direction described above.

This historical proof implements no taskless-document requirement; that separate
direction belongs to `packages/documents`. No production cutover, browser credentials, package
publication/Nugs2.0 release, historical-pin replacement, or reviewer action-task
policy change is made. Independent review/tester, remote candidate retention and
latest-destination integration qualification are host/parent work, not claimed by
these local tests. This lane neither dispatches nor approves those roles.
