/** One task-owned blob. These operations deliberately promise neither CAS nor absence. */
import { createHash, randomUUID } from 'node:crypto';

export interface TaskDocuments {
  readDoc(task: string): Promise<string | null>;
  writeDoc(task: string, document: string): Promise<unknown>;
}
export type Format = 'snapshots' | 'reverse-patches';
export interface Reference { kind: 'form' | 'review'; id: string; version: string; snapshot: string }
interface Revision { id: string; digest: string; references: Reference[]; snapshot?: string; patch?: Patch }
interface Patch { prefix: number; remove: number; insert: string }
interface RecordV1 { format: 'backlog-document'; version: 1; strategy: Format; revisionCount: number; revisions: Revision[] }
export interface View { content: string; revisions: ReadonlyArray<{ id: string; digest: string; references: Reference[] }> }
export class DocumentError extends Error {
  constructor(public readonly code: 'INVALID' | 'MISSING_HISTORY' | 'CORRUPT' | 'LIMIT' | 'UNAVAILABLE' | 'UNCERTAIN' | 'STALE', message: string) { super(message); }
}
const marker = '\n\n<!-- backlog-document-history-v1\n';
const end = '\n-->\n';
const fail = (code: DocumentError['code'], message: string): never => { throw new DocumentError(code, message); };
const bytes = (s: string) => Buffer.from(s, 'utf8');
export const digest = (s: string) => createHash('sha256').update(bytes(s)).digest('hex');
function validText(s: string) { if (bytes(s).toString('utf8') !== s) fail('INVALID', 'Not lossless UTF-8 text'); }
function b64(b: Buffer) { return b.toString('base64'); }
function unbase(s: unknown): Buffer {
  if (typeof s !== 'string') return fail('CORRUPT', 'Missing bytes');
  const b = Buffer.from(s, 'base64');
  if (b64(b) !== s) fail('CORRUPT', 'Noncanonical base64');
  return b;
}
// A bounded single byte-splice reverse patch; never normalizes lines or Unicode.
function reverse(newer: string, older: string): Patch {
  const a = bytes(newer), b = bytes(older);
  let prefix = 0, suffix = 0;
  while (prefix < Math.min(a.length, b.length) && a[prefix] === b[prefix]) prefix++;
  while (suffix < Math.min(a.length, b.length) - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return { prefix, remove: a.length - prefix - suffix, insert: b64(b.subarray(prefix, b.length - suffix)) };
}
function apply(newer: string, p: Patch): string {
  const a = bytes(newer);
  if (!p || !Number.isSafeInteger(p.prefix) || !Number.isSafeInteger(p.remove) || p.prefix < 0 || p.remove < 0 || p.prefix + p.remove > a.length) return fail('CORRUPT', 'Invalid patch bounds');
  const b = Buffer.concat([a.subarray(0, p.prefix), unbase(p.insert), a.subarray(p.prefix + p.remove)]);
  const s = b.toString('utf8');
  if (!b.equals(bytes(s))) fail('CORRUPT', 'Invalid UTF-8 patch result');
  return s;
}
export interface Limits { maxBytes: number; maxRevisions: number }
export const defaultLimits: Limits = { maxBytes: 65536, maxRevisions: 16 };
function limitsOk(l: Limits) { if (!Number.isSafeInteger(l.maxBytes) || l.maxBytes < 1 || !Number.isSafeInteger(l.maxRevisions) || l.maxRevisions < 1) fail('INVALID', 'Invalid limits'); }
function referencesOk(refs: unknown): refs is Reference[] {
  return Array.isArray(refs) && refs.every(r => r && ['form', 'review'].includes(r.kind) && ['id', 'version', 'snapshot'].every(k => typeof r[k] === 'string' && r[k].length > 0));
}
function decode(raw: string, limits: Limits): { record: RecordV1; contents: string[] } {
  limitsOk(limits); validText(raw);
  if (bytes(raw).length > limits.maxBytes) fail('LIMIT', 'Envelope byte limit');
  const at = raw.lastIndexOf(marker);
  if (at < 0 || !raw.endsWith(end)) return fail('MISSING_HISTORY', 'No complete envelope history');
  let r: RecordV1;
  try {
    const metadata = unbase(raw.slice(at + marker.length, -end.length));
    const text = metadata.toString('utf8');
    if (!metadata.equals(bytes(text))) fail('CORRUPT', 'Invalid UTF-8 history metadata');
    r = JSON.parse(text);
  }
  catch (e) { if (e instanceof DocumentError) throw e; return fail('CORRUPT', 'Invalid history encoding'); }
  if (!r || r.format !== 'backlog-document' || r.version !== 1 || !['snapshots', 'reverse-patches'].includes(r.strategy)) return fail('INVALID', 'Unsupported record format/version');
  if (!Array.isArray(r.revisions) || !r.revisions.length) return fail('MISSING_HISTORY', 'Empty revision chain');
  if (r.revisionCount !== r.revisions.length) fail('MISSING_HISTORY', 'Incomplete revision chain');
  if (r.revisions.length > limits.maxRevisions) fail('LIMIT', 'Revision count limit');
  const contents: string[] = [], ids = new Set<string>();
  let content = raw.slice(0, at);
  for (let i = 0; i < r.revisions.length; i++) {
    const rev = r.revisions[i];
    if (!rev || typeof rev.id !== 'string' || !rev.id || ids.has(rev.id) || !referencesOk(rev.references)) return fail('CORRUPT', 'Invalid revision identity/references');
    ids.add(rev.id);
    if (r.strategy === 'snapshots') {
      if (rev.patch !== undefined) fail('CORRUPT', 'Unexpected patch');
      const b = unbase(rev.snapshot); const s = b.toString('utf8');
      if (!b.equals(bytes(s)) || (i === 0 && content !== s)) fail('CORRUPT', 'Snapshot mismatch');
      content = s;
    } else if (i > 0) {
      if (rev.snapshot !== undefined) fail('CORRUPT', 'Unexpected snapshot');
      content = apply(content, rev.patch!);
    } else if (rev.patch !== undefined || rev.snapshot !== undefined) fail('CORRUPT', 'Head must use visible bytes');
    if (digest(content) !== rev.digest) fail('CORRUPT', 'Revision digest mismatch');
    contents.push(content);
  }
  return { record: r, contents };
}
function encode(content: string, record: RecordV1, limits: Limits): string {
  const raw = content + marker + b64(bytes(JSON.stringify(record))) + end;
  decode(raw, limits); // same validation on write and reopen; no silent pruning
  return raw;
}
export function view(raw: string, revision?: string, limits = defaultLimits): View {
  const { record, contents } = decode(raw, limits);
  const i = revision === undefined ? 0 : record.revisions.findIndex(r => r.id === revision);
  if (i < 0) return fail('MISSING_HISTORY', 'Revision is not retained');
  return { content: contents[i], revisions: record.revisions.map(({ id, digest, references }) => ({ id, digest, references: structuredClone(references) })) };
}
export function prepare(content: string, references: Reference[], strategy: Format, previous?: string, limits = defaultLimits, id: string = randomUUID()): string {
  validText(content);
  if (!referencesOk(references) || !id) fail('INVALID', 'Invalid revision');
  const old = previous === undefined ? undefined : decode(previous, limits);
  if (old && old.record.strategy !== strategy) fail('INVALID', 'Cannot change history strategy');
  // Exact byte and reference equality is a no-op; reference changes are meaningful revisions.
  if (old && old.contents[0] === content && JSON.stringify(old.record.revisions[0].references) === JSON.stringify(references)) return previous!;
  const revisions: Revision[] = [{ id, digest: digest(content), references: structuredClone(references), ...(strategy === 'snapshots' ? { snapshot: b64(bytes(content)) } : {}) }, ...(old?.record.revisions ?? [])];
  if (old && strategy === 'reverse-patches') revisions[1] = { ...revisions[1], patch: reverse(content, old.contents[0]) };
  return encode(content, { format: 'backlog-document', version: 1, strategy, revisionCount: revisions.length, revisions }, limits);
}
// Only a no-op or one append is supported, never replacement/adoption/pruning.
function validateAppend(prepared: string, observed: string | null, limits: Limits) {
  const next = decode(prepared, limits);
  if (observed === null) {
    if (next.record.revisions.length !== 1) fail('INVALID', 'Initialization requires one revision');
    return;
  }
  const old = decode(observed, limits);
  if (prepared === observed) return;
  if (next.record.strategy !== old.record.strategy || next.record.revisions.length !== old.record.revisions.length + 1) fail('INVALID', 'Expected one history-preserving append');
  for (let i = 0; i < old.record.revisions.length; i++) {
    const a = old.record.revisions[i], b = next.record.revisions[i + 1];
    if (a.id !== b.id || a.digest !== b.digest || old.contents[i] !== next.contents[i + 1] || JSON.stringify(a.references) !== JSON.stringify(b.references)) fail('INVALID', 'Append must preserve all original revisions and references');
  }
}
/** Caller must serialize ALL writers externally, including native Backlog users.
 * observed is a diagnostic stale-read guard, NOT compare-and-swap.
 * null is never interpreted as safe absence; initialize requires external proof.
 */
export class TaskDocumentBoundary {
  constructor(private ops: TaskDocuments, private limits = defaultLimits) {}
  async read(task: string): Promise<View> {
    const raw = await this.ops.readDoc(task);
    if (raw === null) return fail('UNAVAILABLE', 'Absent or unreadable: Backlog cannot distinguish');
    return view(raw, undefined, this.limits);
  }
  async writePrepared(task: string, prepared: string, observed: string | null, exclusiveInitialization = false): Promise<void> {
    validateAppend(prepared, observed, this.limits);
    const current = await this.ops.readDoc(task);
    if (current === prepared) fail('UNCERTAIN', 'Prepared blob is present; task metadata completion is not established. Do not replay');
    if (current === null && !(exclusiveInitialization && observed === null)) fail('UNAVAILABLE', 'Initialization needs exclusive external proof of absence');
    if (current !== observed) fail('STALE', 'Observed document changed before write (not CAS)');
    try { await this.ops.writeDoc(task, prepared); }
    catch { return fail('UNCERTAIN', 'Write may have persisted; inspect exact prepared envelope before any retry'); }
  }
}
