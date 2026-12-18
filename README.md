# Workspace nuggets (`nugs`)

A standalone Go CLI and MCP server for workspace-scoped agent context.

This is the current integrated implementation. The planned TypeScript migration
is tracked in [issue #2](https://github.com/mickmister/workspace-nuggets/issues/2):
qualify document revisions through BacklogHQ with S3-backed AgentDB, then migrate
retained documents/reviews and later tasks. Local experiments and live-provider
checks do not constitute a production cutover or released replacement. Preserve
Git revision links, original review answers and Beads/Dolt access until the
corresponding migration is verified. The target exposes operations directly to Pi
and Actions, with Kody as a source-owned, CI-published ChatGPT adapter. Devframe workflow capability
convergence has its own integration/release owner (`task-16a.12.7`).

## Current storage support

Implemented storage includes Git-backed **Beads and documents** and S3-backed
**messages and media**.
The CLI and stdio MCP server now share Go operations for workspace document
browsing, reading and version-checked upserts. Workspace-owned Beads native remote
configuration and inspection are also available. Existing `bd` operations own task
editing; nugs provides native checkpoint, sync and recovery operations. Messages
include read-only native OpenCode capture and explicit reader ACK/replay. Native
session resume remains planned work.

| Kind | Storage | Status and purpose |
| --- | --- | --- |
| Beads | `refs/dolt/<workspace>` | Implemented: native task graph through Dolt Git transport |
| Documents | `refs/documents/<workspace>` | Implemented: authored forms, plans, decisions and reports as Git blobs/commits |
| Messages | S3, workspace-first/type-second | Authored text/attachments, compressed content sharing, bounded catalogs and explicit reader ACK |
| Media | S3, workspace-first/type-second | Exact binary files including screenshots, bounded metadata catalogs and pinned reads |
| Sessions | Execution-owned private S3 | Native resume storage is separate; nugs session resume remains planned |
| OTel | Backend/namespace undecided | Required separate type; capture, content policy and retention remain design work |

Messages and sessions are separate first-class kinds, not document subdirectories.
Message CLI/MCP APIs use S3 rather than the earlier proposed conversation refs.
Current CI workflows have saved native session
exports through the document API. Those are legacy records to preserve until an
explicit migration verifies bytes, provenance and links; setup does not move them.

Built web assets such as Storybook bundles are outside nugs storage/hosting scope.
Use external hosting such as GitHub Pages; a document may record its URL, source
commit and build provenance. CI dependency/compiler caching is a separate proposal,
not a nug type or a reason to store web bundles in these refs.

Example workspace ref suffix: `feature-123`. Validate suffixes and carry stable
workspace/repository provenance; a bare branch name does not identify an entire
multi-repo workspace. Custom refs need explicit fetch refspecs; ordinary clone
does not fetch them. Support for a ref namespace must be tested on the chosen
Git host, not assumed from this local transport experiment.

Automatic sync reconciles clean native merges only, returns real conflicts,
and uses private Git access controls for v1.
See [Concurrent writes and publication recovery](CONCURRENCY.md) for the native
shared-collection baseline, partial receipts, test commands and remaining limits.

## Use the document CLI

Install the published CLI with Node.js 20+ and npm:

```sh
npm install --global @mickmister/nugs
nugs --version
# Or run without a global installation:
npx @mickmister/nugs --help
```

The `@mickmister/nugs` npm package installs the executable named `nugs` and includes
prebuilt executables for Linux, macOS and Windows
on x64 and ARM64, plus the Go source, tests, `go.mod` and `go.sum`. Installation
needs no Go compiler, install scripts, or separate binary downloads. A small Node
launcher runs the bundled native executable with inherited cwd, environment and
stdio. Git 2.39+ (including `merge-tree --write-tree`) is required for storage
operations; native Beads/Dolt operations additionally need compatible `bd`/`dolt`.

To build from source instead, use Go 1.25+:

```sh
go install ./cmd/nugs

# Configure onboarding policy, then explicitly bind this workspace once.
nugs config set --engagement my-engagement --remote https://example.com/private/storage.git
nugs workspace init --root /path/to/workspace --workspace feature-123
# Run ordinary commands from that root or any member repository.
nugs workspace inspect

# A planning/research workspace does not need source repositories or branches.
nugs workspace provision --purpose "Explore requirements before selecting repositories"
nugs documents list

# Create only; reads exact bytes from a file, or stdin when --file is omitted.
nugs documents upsert --name threads/my-task/design.md --file ./design.md

nugs documents read --name threads/my-task/design.md

# Update using the version returned by read/list/upsert.
nugs documents upsert --name threads/my-task/design.md --expected "$VERSION" --file ./design.md
```

All commands return JSON. Read results contain `content_base64` for exact bytes,
and `text` when the document is valid UTF-8. Resource versions are Git blob OIDs;
receipts also identify the published commit, SHA-256, byte length and inferred
media type. An unchanged upsert with the current version creates no new commit.
Omitting `--expected` means **create only**, not unconditional overwrite.

### Unbound remote workspace intake

A fresh runner can discover workspaces before attaching a directory. Operators
configure authorized Git storage repositories; nugs never enumerates arbitrary
GitHub repositories or accepts an agent-supplied discovery remote:

```sh
nugs config workspace-store --target team --engagement my-engagement --remote https://example.com/private/storage.git
nugs workspace discover --target team --limit 20
nugs workspace discover --target team --token "$NEXT_TOKEN"
# Optional structural narrowing, not semantic routing:
nugs workspace discover --target team --prefix feature-
# When the agent decides no existing workspace fits:
nugs workspace create --target team --workspace new-topic --purpose "Investigate a new topic"
# Attach an existing runner directory to the selected namespace:
nugs workspace select --target team --workspace new-topic --root /path/to/workspace
```

`config set --engagement ... --remote ...` also supplies a store named `default`
unless an explicit store of that name exists. Named stores are persisted in
`workspace_stores` in the selected config file, with `remote` and `engagement`.
Relative configured repository paths resolve against that config file. Existing
attachments are never retargeted by these settings.

Discovery returns `discovery.workspaces` with the configured target, handle,
engagement, observed document commit, exact manifest version and purpose/source
membership manifest. It reads only configured stores' `refs/documents/*`, not
source branches, Dolt history, messages or telemetry. Missing/invalid manifests
remain visible as per-entry errors; transport failure fails the operation instead
of pretending no workspace exists. Assess these errors before deciding to create.
Discovery does not install a binding or restore a native session.

Results default to 20 entries (maximum 100). Continue with
`discovery.next_token`, repeating the same target/prefix. Tokens are bound to the
configuration and filters. Pages observe current refs, not one cross-store
snapshot: new handles sorting before an already returned cursor require a new
first page. Each returned manifest is read at its recorded commit. Git ref
enumeration itself is not paginated by the Git protocol; manifest reads and output
are bounded to the requested page.

The agent owns semantic selection and automatic creation. Creation uses the one
configured store, or requires `--target` when several exist. It publishes a
create-only purpose/membership manifest with verified normal document receipts;
an existing different manifest conflicts. It does not create a storage repository,
initialize Beads, attach a directory or invent ownership/configuration. Selection
verifies the manifest and reuses native registry attachment/conflict rules.
`workspace_ref` remains a machine registry identity, not a newly introduced global
remote identity; selected-Bead native restore still uses its existing handoff.

`nugs mcp` starts without an attachment and exposes `workspaces_discover`,
`workspace_create` and `workspace_select` with the same configuration and service
operations. Ordinary tools still require their normal attachment. Existing
trusted explicit `mcp --remote ... --workspace ...` transport adapters remain
supported. Known workspace/thread routes continue to resolve their compact native
binding directly; discovery is a fallback, independent of QRSPI+/ACP or a scheduler.

### Bounded document discovery

`nugs documents list` returns **20 metadata resources by default**, indented as one
JSON object. It never includes document bodies. Narrow discovery to the thread or
project you need instead of enumerating the entire workspace:

```sh
nugs documents --help
nugs documents list --help
nugs documents list --prefix threads/my-task/ --limit 10
# Use the returned page.next_token verbatim; prefix and snapshot are retained.
nugs documents list --token "$NEXT_TOKEN"
nugs documents read --name threads/my-task/findings.md
# Explicit compatibility path for scripts that require the full inventory:
nugs documents list --all
```

The response's `page.total` counts matching resources. A nonempty `page.next_token`
means more results exist. Continuation is pinned to `page.snapshot`, so concurrent
publishing cannot skip or duplicate entries while you walk a listing. A new first
page sees the latest snapshot. Tokens are scoped to the selected storage/workspace;
changing the prefix or snapshot while continuing fails explicitly. Page sizes are
1–100. `documents_list` in MCP exposes the same prefix, limit, token, snapshot and
explicit `all` inputs. Internal `Store.List` remains a full inventory API.

**Migration:** CLI/MCP consumers that previously assumed an exhaustive default
listing must follow `page.next_token` or explicitly request `--all` (`all: true`
for MCP). Existing resource metadata fields and versions are unchanged.

Subcommand help works without configuration, a workspace attachment or storage
access. The npm tag-triggered release workflow transfers its tested package through
private S3 with digest verification across Linux/macOS/Windows smoke jobs and
publication; it does not create GitHub Actions workflow artifacts.

## Intermediate agent artifacts

Session-specific form JSON, decision drafts, research captures and generated
reports belong in workspace nugget storage, not the source-code branch. Today
these use the document backend, which preserves arbitrary exact bytes under
`refs/documents/<workspace>`. A separate `refs/artifacts` backend is not required
to keep them out of source refs.

```sh
nugs documents upsert --name threads/my-task/workspace-composition.json --file /tmp/opencode/form.json
nugs documents read --name threads/my-task/workspace-composition.json
```

Use authored namespaces `projects/`, `threads/`, `review-requests/` or `archive/`.
Record the returned resource URI/version in the owning Bead and provide full
revision-pinned viewer links. Preserve real form IDs and original answers; review
workflow acceptance has its own owner. Use the observed version for updates. Repository
`AGENTS.md`, CLI help and MCP initialization instructions communicate this workflow.
Maintained project documentation, schemas and reusable test fixtures remain
source-controlled; purpose, rather than a `.json` extension, determines placement.

## Persistent binding and workspace selection

Config defaults to `nugs/config.json` under the machine's user config directory:
`$XDG_CONFIG_HOME/nugs/config.json`, normally `~/.config/nugs/config.json` on Linux.
It is not discovered from repository files. `nugs config show` prints its location
and values; `nugs config set --engagement NAME --remote URL` updates onboarding
policy atomically. Ordinary commands use a persisted attachment, not this policy.

```json
{
  "engagement": "my-engagement",
  "remote": "https://example.com/private/storage.git"
}
```

`nugs workspace init` inherits a complete configured engagement policy. With no
policy, it explicitly creates a private local bare data repository, bootstraps
its ordinary native-Dolt prerequisite branch, and persists the binding. A partial
policy is an error. Local initialization does not contact a hosted provider or
create a Beads collection. Setup can infer a readable branch slug once; outside
a checkout use `--workspace HANDLE` (or explicit `--repo` memberships sharing a
branch). Full current source branch refs remain separately observable in manifests.

```sh
# No configured policy: entirely local onboarding.
nugs workspace init --root /path/to/workspace --workspace feature-123

# Preserve an existing hosted namespace and native collection, without migration.
nugs workspace attach --root /path/to/workspace --engagement my-engagement \
  --remote https://example.com/private/storage.git --workspace existing-namespace

nugs workspace context
nugs workspace list
nugs documents list --workspace-ref ws-0123456789abcdef0123456789abcdef

# Attach an additional local root to an already registered identity.
nugs workspace attach --root /path/to/fresh-root --workspace-ref "$WORKSPACE_REF"
```

Setup returns an opaque `workspace_ref`. The machine-private `nugs/registry.json`
stores immutable bindings and canonical directory attachments independently of
`--config FILE`. Ordinary CLI/MCP calls default to that directory context;
source branch renames, member-repository cwd, and later config/profile edits do
not retarget it. Repeated setup is idempotent; conflicting rebinds fail. An
existing native Beads origin/ref and collection ID remain authoritative. Attach
does not fetch, publish, relocate data, or rewrite source refs/Beads records.

Discovery, explicit selection and resource reads stay inside the attached
engagement. `--workspace-ref` selects a returned identity; `--workspace HANDLE`
only selects an unambiguous registered handle in that engagement. Missing or
ambiguous attachments/handles and unavailable stores fail without fallback or
replacement creation. Overlapping conflicting directory attachments are refused.
Caches and retained failed transactions are pinned per engagement and identity.
Cross-engagement transfers and migrations require a separate explicit operation;
ordinary tools do not provide such traversal. Physical credentials grant no
additional discovery scope.

Existing storage namespaces remain `refs/documents/<workspace>` and
`refs/dolt/<workspace>`; adopting a stable reference does not rename refs or
resource versions. Returned contextual resource URIs use `workspace_ref` to
avoid slug ambiguity. The explicit `--remote URL --workspace NAMESPACE` transport
adapter remains available in **unattached directories** for pinned trusted CI
handoffs. It never uses global defaults or branch inference and cannot override
a persistent attachment. New ordinary integrations should attach context first.

## Provision a workspace manifest

```sh
nugs workspace provision --root /path/to/workspace \
  --repo application --repo shared-library
nugs workspace inspect
```

The manifest is required for workspace inspection. Repository membership data is
optional; when there are no repositories, a nonblank `purpose` must explain why
the workspace exists. Purpose may also be supplied for a repository-backed
workspace. Existing schema-v1 repository manifests remain valid.

Select any repository memberships explicitly with repeated `--repo` flags.
Repository paths are relative to `--root`; absolute paths within that root also
work. Provisioning observes the selected local repositories and writes the
reserved `workspace/manifest.json` resource in the existing document ref:
`refs/documents/<workspace>` contains the Git path
`documents/workspace/manifest.json`. It is shared workspace metadata, not a file
in each source repository. It
requires a committed HEAD in each selected repository. To refresh it, pass
`--expected` with the `manifest_version` from inspection.

The versioned manifest contains:

- Workspace identity, schema version and observation timestamp.
- Optional `purpose`; required when the repository list is omitted or empty.
- All selected repository membership paths relative to the workspace root.
- Each full branch ref, without a previously observed commit or detached mode.
  Every repository member must select a branch.
- Working-tree dirty state and configured fetch remotes, with URL auth fields
  removed from observed HTTP URLs and passwords removed from SSH URLs.
- `publication: "unverified"` or `"no_remote"`; observing a local branch does not
  prove that the branch exists on another machine.

Branch consumers resolve the configured remote branch at execution start and
retain those exact resolved commits in execution evidence, not in this membership
manifest. Older schema-v1 manifests with observed branch commits remain readable;
those observations must not override the branch for new current-source work.
Provisioning a detached repository fails with an instruction to select a branch.

Inspection returns `manifest_required` for a namespace without the manifest.
Low-level document list/read/upsert remain available to bootstrap or repair such
a namespace; merely having document or Dolt refs does not constitute a valid
provisioned workspace. No purpose is inferred and existing remote data is not
rewritten automatically. Directory attachment/setup and native storage recovery
remain separate from provisioning shared workspace metadata.

Inspection returns the parsed manifest and version from the same fetched commit
as its document list. The manifest is schema-validated before publication,
including after automatic reconciliation. Source observations are sequential,
not an atomic multi-repository snapshot; HEAD/branch changes detected during an
individual repository observation cause a retryable failure.

Repository entries are **branch-pointer observations**. The manifest itself also
supports standalone workspaces; it is not a workspace restore or source-code
backup. Provisioning does not create/push source branches, upload Git bundles,
copy uncommitted changes, configure source remotes, or initialize Beads. Base/PR
relationships and verification that source commits are remotely fetchable remain
future identity/materialization work. Ordinary document refs work with an empty
storage repository; no default source branch needs to be created.

## Use from an MCP client

Launch `nugs mcp` from an attached root or member directory. Requests omit
workspace selectors by default, or pass a returned `workspace_ref` for an
explicit same-engagement selection. Tools and resource reads share the same
resolver; neither can bypass engagement boundaries. Available tools include:

- `workspace_context`: `{}` — current stable identity without contacting storage.
- `workspaces_list`: `{}` — registered identities in the attached engagement only.

- `workspace_inspect`: `{ "workspace": "feature-123" }` — required manifest,
  version and current document view; unprovisioned namespaces return an error.
- `workspace_provision`: optional `workspace`, `root`, `repositories`, `purpose`,
  and `expected_version` (empty for create only). Supply a nonblank `purpose` if
  `repositories` is omitted/empty; `root` is needed only to observe repositories.
- `beads_inspect` / `beads_configure`: optional `workspace` and local workspace
  `root`; omitted root discovers the outer workspace redirect from server cwd.
- `documents_list`: same input; returns resource URIs and versions.
- `document_read`: add `"name": "threads/my-task/design.md"`.
- `document_upsert`: add `"name"`, `"expected_version"` (empty for create only),
  and exactly one of `"text"` or `"content_base64"`.

The server also advertises a `nugs://workspace/{workspace}/documents/{name}`
resource template. Use the URI returned by listing rather than manually escaping
names. Tool errors set MCP `isError` and retain structured error/conflict data.
Protocol stdout contains only MCP messages.

## Workspace-owned Beads

For a new, explicitly selected **data repository**, run `nugs storage bootstrap`
before its first native Beads push. The shared CLI/MCP operation creates an empty,
deterministic root commit at `refs/heads/nugs-storage` only when no ordinary branch
exists. Existing branches and custom document/Dolt refs are preserved. Repeated
or raced bootstrap requests converge without a force push. MCP exposes the same
operation as `storage_bootstrap`. This initializes storage only; it does not
initialize a Beads database, push tasks, change source branches, or publish a
workspace snapshot. Use it only with the selected workspace data repository.

After configuring the workspace's native remote, `nugs beads publish` (MCP
`beads_publish`) checkpoints pending changes through `bd dolt commit`, pushes
without force, and independently clones the workspace's custom ref to verify the
captured Dolt checkpoint in the published history. Its receipt contains the
collection ID, branch, observed Git tip, immutable Dolt checkpoint and verification
result, with no storage URL or credentials. Local edits may continue after the
checkpoint: a handoff does not require local HEAD to remain stationary. A remote
advance during verification is retried up to three times to bind the Git receipt
to one observed tip. The Git tip may include descendants of the Dolt checkpoint.
A rejected push retains the local checkpoint and leaves remote reconciliation for
an explicit next step. Publication does not pull or resolve conflicts, initialize
a collection, enable auto-push, or bootstrap the storage repo implicitly.

### Browser current-state serving packs

After native publication is independently recovered and verified, `beads publish`
and `beads sync` also publish a derived native NBS pack under
`refs/beads/<workspace>`. The publication receipt includes `serving.ref`,
`serving.git_commit`, `serving.encoded_bytes` and `serving.files`. Canonical Dolt
history under `refs/dolt/<workspace>` is unchanged. The derived ref is not a Dolt
remote and must never be used for native restoration or pushed over canonical data.

The `serving.json` schema (`schemaVersion: 1`, `format: beads-current-head-v1`)
records the exact source Git commit, workspace/collection identity, original native
manifest, storage root, selected main Dolt commit/current root and SHA-256/size of
each file. Generation reads an immutable published Git snapshot in a disposable
directory, verifies decoded chunk hashes, walks current-root references, and skips
commit-parent traversal. No live embedded DB is opened by a second engine. No issue
JSON export, SQL rewrite, history pruning or public payload CDN is involved.

Identical publication reuses the existing serving commit; updates use normal
non-force Git pushes. Source advances and conflicting serving writers fail rather
than deliberately replacing a newer pack with stale data. Native publication may
already have succeeded when serving publication fails: retry synchronization.
Publication and serving refs are separate, so readers must match the descriptor's
source commit against their selected canonical snapshot, never silently display an
old pack. Older publishers do not regenerate packs; use a pack-capable published
npm release for all workspace synchronization writers.

Pack admission matches current browser limits (64 MiB encoded, 256 MiB decoded,
100,000 chunks; individual pack files at most 16 MiB). These are not general Dolt
capacity guarantees. Publisher-side source decoding has a separate 2 GiB / one
million chunk bound. The portable codec follows the verified browser decoder;
Go source builds/tests use `-tags=gms_pure_go` and Go 1.26.2. Bundled npm binaries
need no Go compiler or C compression library.

For ordinary peer synchronization, use `nugs beads sync` (MCP `beads_sync`).
It checkpoints and publishes, then fetches and clean-merges the verified peer
checkpoint if the push is rejected, with at most three publication attempts.
Disjoint local/remote edits survive; real row/schema/constraint conflicts stop
without choosing a winner. The synchronization receipt includes each merge's
local/remote/result checkpoint and the final verified publication. Bound sync
also emits the same trusted handoff as publish. Fetch/identity errors stop;
exhausted retries retain the local state for a later sync. Native driver locking
still governs simultaneous commands against one live collection; a transient
busy/unclean-working-set error can require retrying an operation, not pausing
everyone for the duration of a CI run.

To attach an exact published native snapshot to a fresh workspace:

```sh
nugs beads restore --workspace WORKSPACE --root /path/to/fresh-workspace \
  --data-dir /path/to/new-persistent-collection \
  --collection-id COLLECTION_ID --dolt-commit DOLT_COMMIT
```

Use the collection ID and Dolt commit from the verified publication receipt.
The workspace root and the persistent directory's parent must exist; the root's
`.beads` marker and the persistent directory must be absent. Restoration clones
the selected custom ref into staging, checks the native `_project_id` and exact
checkpoint, verifies adoption through Beads, then installs a persistent collection
and workspace-root redirect. Existing or symlinked destinations are rejected.
If the remote has advanced, restoration verifies ancestry and collection identity
and materializes the requested historical checkpoint, not the newer tip. The
newer tip is retained on a separate branch in the fresh clone. Failed
identity/revision checks leave the destination unattached. If installation succeeds
but attachment fails, the verified persistent directory is retained for recovery.
MCP exposes the same operation as `beads_restore`. Restoration preserves native
history and records; it creates only local routing/configuration, with auto-push
and source Git operations disabled. It does not initialize a new task database.

### Trusted fresh-runner context handoff

For a fresh machine that must retain the original opaque workspace identity,
publish from an already bound source workspace. Successful `nugs beads sync` or
`nugs beads publish`
returns an endpoint-free `handoff` object containing schema version, stable
`workspace_ref`, engagement, existing storage namespace, native collection ID and
exact verified Dolt checkpoint. The trusted coordinator passes that object to the
runner independently of untrusted source/request/agent text.

```sh
# Trusted coordinator: retain .handoff from a verified bound publication.
nugs beads sync > /tmp/opencode/publication.json
jq -e '.handoff' /tmp/opencode/publication.json > /tmp/opencode/handoff.json

# Trusted runner setup: existing empty root and persistent directory parent.
# Storage URL/credentials come from setup secrets, not the handoff or agent.
nugs workspace restore --root /path/to/fresh-workspace \
  --data-dir /path/to/new-persistent-collection \
  --file /path/to/handoff.json --remote "$NUGS_STORAGE_URL"

# Ordinary calls now use the restored attachment, with no routing arguments.
# Launch the MCP server from this directory to inherit the same context.
cd /path/to/fresh-workspace
nugs workspace context
nugs beads inspect
nugs documents list
```

`workspace restore` is a trusted CLI setup operation, not an agent-facing storage
selector. It rejects incomplete/unknown handoff fields and conflicting existing
identities, endpoints, namespaces or collections. It verifies native recovery
**before** publishing the machine registry attachment. An unavailable/unpublished
checkpoint fails without installing a replacement binding. Remote descendants
do not invalidate the pinned handoff. Reusing an
existing native marker/root is refused. A verified clone may be retained for
recovery if final installation or registry publication fails; no live data is
deleted to roll it back. Independent verification/peer roots use the same trusted
operation and identity, with the exact checkpoint from a new verified publication.

The descriptor is not a signed token and does not authorize itself: authenticating
the dispatch and selecting its allowed workspace/store remain the coordinator's
responsibility. No URL, credential, cache path or source-local filesystem path is
carried in the handoff. No cross-engagement transfer or namespace migration is
performed by importing it.

For an already attached workspace, use `nugs beads catch-up
--dolt-commit HASH` (MCP `beads_catch_up`) with the remote publication's exact Dolt
commit. Catch-up checkpoints local changes, independently validates the remote
collection/revision, fetches through Beads' federation status interface, and
invokes bare `bd vc merge` against the pinned hash. It never uses Beads' pull
auto-resolver or a winner-selection strategy. Newer committed local edits are
included by the native merge; a branch switch or unclean fetch stops the
operation. The requested remote checkpoint may be an ancestor of the current
remote tip. Success means its history was incorporated, not that local HEAD must
equal it. Merge failures return local/remote checkpoint
IDs for inspection; catch-up does not publish the result. Native row/schema/
constraint errors are surfaced rather than repaired or resolved automatically.

One Beads collection belongs to the **workspace**, including all its repositories.
Run native `bd` commands from the workspace root. `nugs` discovers the outer
workspace `.beads/redirect`, resolves it using `bd where`, and inspects the existing
collection rather than selecting a repository's `.beads` database. An explicit
`--root` must contain that redirect. It never initializes databases in source repos.

```sh
# From any directory inside an attached workspace.
nugs beads inspect
nugs beads configure

# Source branches do not determine the persisted storage namespace.
nugs beads configure --root /path/to/workspace --workspace feature-workspace
```

Setup is idempotent. It reports the collection's stable Beads project ID, resolved
storage paths, native mode/database, remote URL and `refs/dolt/<workspace-slug>`.
It configures native `origin`, declares `sync.remote` through `bd config`, and
clears `no-push` so explicit native pushes work. It does not enable auto-push,
alter `no-git-ops`, commit task changes, pull, or push. An existing origin URL/ref
or declaration pointing elsewhere is returned as a conflict, preserving the
collection binding instead of repointing it after a branch change.

The tested Beads 1.2.2 embedded backend stores this collection under
`<resolved-beads-dir>/embeddeddolt/<database>`. Its `bd dolt remote add` lacks a
custom-ref flag and embedded `bd sql` is unavailable, so setup uses the supported
`dolt remote add --ref ...` in that verified directory, then confirms Beads sees
the result. The ref is stored in native remote `params.git_ref`, **not** a URL
query parameter. No engine files are manually rewritten. The Beads init lock
serializes initialization and nugs setup; normal database concurrency remains
owned by the embedded driver, not that init lock. Server/proxied backends are
rejected by this initial setup path rather than opened as embedded databases.

Native `bd list`, `bd show`, `bd dolt commit`, `bd dolt pull` and `bd dolt push`
remain the task APIs. Remote configuration is not itself publication. The tested
Dolt Git transport requires an ordinary initial branch/commit in the storage
repository before its first push; custom document refs alone do not satisfy that
prerequisite. Setup does not bootstrap a storage branch or publish live task data.

For the current VD workspace, the root marker points to the persisted collection
under `/var/lib/vd/beads/workspaces/<workspace-id>/.beads`, not either source repo.
Native remote configuration follows that collection and retains its project ID.

## Reconciliation and recovery

Each operation uses an isolated bare repository; it never checks out or modifies
your source branch. Documents live as regular blobs under `documents/<name>` in
`refs/documents/<workspace>`. Remote publication uses normal Git pushes, with at
most three attempts and native clean three-way merges between raced attempts.
Same-document ambiguous edits, concurrent conflicting creation and binary
conflicts stop publication. Stale expected versions are rejected before pushing.

Upserts retain their input as a candidate commit before the first network request.
On a stale version, conflict, failed fetch or failed push, the JSON error includes
`local_repository`, local/base/
remote commits and expected/actual versions. `base_commit` is the fetched snapshot
used to construct the candidate; on a stale request it is not the caller's older
observed snapshot. Failed transactions remain in the attachment's private
engagement/identity cache. The explicit unattached transport adapter uses
`nugs/transactions` or the directory supplied with `--cache`.

Inspect the retained evidence using the paths from the error:

```sh
git --git-dir "$LOCAL_REPOSITORY" show refs/nugs/intent:documents/reviews/design.md
git --git-dir "$LOCAL_REPOSITORY" show refs/nugs/remote:documents/reviews/design.md
```

The remote evidence ref is present when a remote document commit was available.
Resolution/publication is explicit; `nugs` does not invoke a model to choose a
winner. CLI exit codes: `0` success, `1` operation failure, `2` usage error,
`3` version/content conflict. Retained failed transactions are not auto-deleted.

## Verify the implementation

```sh
go test ./...
go test -race ./...
go vet ./...
npm ci --ignore-scripts
npm test
npm run build
npm run test:package
NUGS_TEST_DOLT=1 go test -v -run TestNativeDoltGitRefs ./...
NUGS_TEST_BEADS=1 go test -v -run TestWorkspaceBeads ./...
```

Document integration tests use an ephemeral loopback smart-HTTP Git server with
Git's actual `git-http-backend`, temporary repositories and automatic teardown.
They exercise real operations, the built CLI and a real stdio MCP session:
cross-client exact bytes, workspace isolation, idempotency, stale versions,
concurrent creation, independent and same-file clean merges, real conflicts,
retry exhaustion, rejected publication and retained recovery evidence. The server
has no authentication because it contains only isolated synthetic test data.
Manifest tests cover multi-repository branch/commit pointers, detached HEAD,
dirty and missing-remote states, credential stripping, version-checked updates,
invalid manifests and CLI/MCP provisioning parity.
Registry/config tests exercise explicit local-only setup, policy-derived
attachment, omitted CLI/MCP routing arguments, two stores with the same handle,
branch rename/member cwd/profile stability, isolated discovery/cache/resources,
same-engagement opaque selection, ambiguity, missing stores and conflicting
rebinds. Branch inference is tested separately as a setup-only helper.
The opt-in Beads test creates an actual isolated workspace collection outside its
repositories, configures it, checks issue/history preservation and idempotency,
rejects repointing, then pushes only synthetic data with `bd` over local HTTP and
recovers the issue from the workspace custom ref. Ambient/nested repo routing is
ignored. It requires compatible `bd` and `dolt` binaries.

The optional Dolt experiment uses synthetic tables and disposable local remotes.
It verifies native custom-ref transport, independent merges and same-row conflicts,
not complete Beads table/history/working-set fidelity or external host support.
These tests never open a live Beads DB, push an external remote, start Docker or
modify global Git/Dolt settings. Native Dolt requires an initial ordinary Git
branch/commit; the document backend does not bootstrap an unrelated source branch.

## Publish npm releases

The release repository is `mickmister/workspace-nuggets`. Pushing a SemVer tag
such as `v1.2.3` runs `.github/workflows/publish-npm.yml` and publishes **`@mickmister/nugs`**
at **`1.2.3`**. The workflow removes the single `v` prefix, validates the exact
version, updates npm metadata/lockfile in the runner only, and embeds that same
version in every native binary (`nugs --version`) and the MCP server identity.
There is no release version commit or extra tag created by CI.

Following springboard's release convention, stable versions use the npm `latest`
dist-tag, `-rc` prereleases use `rc`, and other prereleases use `dev`. Malformed
tags fail before building or publishing. The workflow tests Go and release logic,
cross-compiles all six executables, checks the actual npm tarball and rebuilds
its included Go source, then smoke-tests installation on Linux/macOS/Windows.
Only after those jobs pass does it publish that same tested tarball.

One-time npm setup:

1. Ensure your npm account can publish the scoped `@mickmister/nugs` package. A new package needs
   its initial publication/ownership established before its trusted publisher can
   be configured; the workflow does not substitute a long-lived npm token.
2. In **@mickmister/nugs → Settings → Trusted publishing**, add a GitHub Actions publisher:
   owner **`mickmister`**, repository **`workspace-nuggets`**, workflow filename
   **`publish-npm.yml`** (filename only), with no environment name. Allow direct
   **`npm publish`**, as required by this workflow.
3. Push a release tag after the workflow/source are available in that repository:

   ```sh
   git tag v1.2.3
   git push origin v1.2.3
   ```

Publishing uses a GitHub-hosted runner, Node 24, npm 11 with trusted-publishing
support, and job-scoped `id-token: write`; no `NPM_TOKEN`/`NODE_AUTH_TOKEN` secret
is required. npm generates provenance automatically when its public-repository
requirements are met. For an initial manual publication, use an unused bootstrap
version **different from the first CI release**, for example:

```sh
npm login
node scripts/prepare-release.mjs v0.0.0
npm publish --access public --tag bootstrap
```

`prepack` builds all binaries. Configure the trusted publisher after that initial
publication, then push a different release tag such as `v0.1.0` for OIDC publishing.
Do not push `v0.0.0` in this example: npm will reject that already-published version.
Restore local version metadata after the manual bootstrap if needed.

## OpenCode adapter boundary

The message adapter uses version-gated read-only native OpenCode SQLite capture,
starting with 1.19.4. It matches explicit workspace/member directories, preserves
nonempty user/assistant text and origin labels, and excludes tool/result/reasoning
bodies and empty execution envelopes. It does not retain raw native exports or
claim that a message capture is a resumable native session.

See [S3_NUGS.md](S3_NUGS.md) for messages and the `media` nug type: workspace-first
S3 paths, explicit bindings, JSONL block budgets, content sharing, native capture,
reader ACK/replay, media commands, limitations and local MinIO acceptance.

## Decisions and outstanding questions

See [DESIGN.md](DESIGN.md). Implementation tracking lives in the enclosing
workspace's Beads DB, not a newly initialized repository-local DB.
