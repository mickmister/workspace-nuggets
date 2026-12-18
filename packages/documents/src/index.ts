import {z} from 'zod';

export const bounds = {contentBytes: 256000, revisions: 128, tasks: 16, page: 16} as const;
const utf8 = (s: string) => new TextDecoder('utf-8', {ignoreBOM: true}).decode(new TextEncoder().encode(s)) === s;
const id = z.uuid();
const name = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const path = z.string().min(1).max(512).refine(s => utf8(s) && !/[\\\x00-\x1f%]/.test(s) &&
  s.split('/').every(p => p && p !== '.' && p !== '..' && p.toLowerCase() !== '.git'));
const text = z.string().refine(s => utf8(s) && new TextEncoder().encode(s).length <= bounds.contentBytes);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const workspace = z.string().min(1).max(256);
const task = z.strictObject({system: name, id: z.string().min(1).max(256)});
export const writeSchema = z.strictObject({
  documentId: id, operationId: name, expectedRevision: id.nullable(), path, text,
  tasks: z.array(task).max(bounds.tasks).default([]),
});
export type Write = z.infer<typeof writeSchema>;
export const cellSchema = z.strictObject({
  format: z.literal('agentdb-revision-cell-v1'), workspace, resource: z.string().min(1).max(512),
  revision: hash, cell: id, bytes: z.number().int().min(0).max(2000000),
});
export type Cell = z.infer<typeof cellSchema>;
const pointerSchema = z.strictObject({revisionId: id, cell: cellSchema});
type Pointer = z.infer<typeof pointerSchema>;
const snapshotSchema = z.strictObject({
  format: z.literal('nugs-document-v1'), workspace, documentId: id, revisionId: id,
  operationId: name, requestDigest: hash, contentDigest: hash,
  parent: pointerSchema.nullable(), sequence: z.number().int().min(1).max(bounds.revisions),
  actor: z.string().min(1).max(256), createdAt: z.string().datetime(), path, text,
  tasks: z.array(task).max(bounds.tasks),
});
type Snapshot = z.infer<typeof snapshotSchema>;
export const documentSchema = snapshotSchema.omit({format: true, parent: true, requestDigest: true})
  .extend({parentRevision: id.nullable()});
export const documentSummarySchema = documentSchema.omit({text: true});
export const resultSchema = z.discriminatedUnion('status', [
  z.strictObject({status: z.literal('published'), document: documentSchema}),
  z.strictObject({status: z.literal('conflict'), operationId: name}),
  z.strictObject({status: z.literal('pending'), operationId: name}),
]);
const operationSchema = z.strictObject({
  workspace, documentId: id, operationId: name, digest: hash, revisionId: id,
  parent: pointerSchema.nullable(), headVersion: z.unknown().refine(v => v !== undefined),
  sequence: z.number().int().min(1).max(bounds.revisions),
  actor: z.string().min(1).max(256), createdAt: z.string().datetime(),
  state: z.enum(['prepared', 'published', 'conflict']), pin: pointerSchema.optional(),
});
type Operation = z.infer<typeof operationSchema>;
const headSchema = z.strictObject({pointer: pointerSchema, sequence: z.number().int().min(1).max(bounds.revisions)});
type Head = z.infer<typeof headSchema>;
export type RecordValue<T> = {value: T; version: unknown};

/** Trusted storage capabilities, not an invitation to implement CAS with GET+PUT.
 * readRecord returns null ONLY for confirmed absence. Unknown writes throw.
 * stage returns an independently verified immutable cell; it never mutates a cell.
 * Storage must enforce byte/deadline bounds before buffering network responses.
 */
export interface DocumentStorage {
  readRecord(key: string, signal: AbortSignal): Promise<RecordValue<unknown> | null>;
  compareAndSwap(key: string, value: unknown, version: unknown | null, signal: AbortSignal): Promise<RecordValue<unknown> | null>;
  stage(resource: string, bytes: Uint8Array, signal: AbortSignal): Promise<Cell>;
  readCell(pin: Cell, signal: AbortSignal): Promise<Uint8Array>;
}
export interface DocumentContext {workspace: string; actor: string; canRead: boolean; canWrite: boolean}
export type DocumentView = Omit<Snapshot, 'format' | 'parent' | 'requestDigest'> & {parentRevision: string | null};
export type DocumentSummary = Omit<DocumentView, 'text'>;
export type WriteResult = {status: 'published'; document: DocumentView} |
  {status: 'conflict'; operationId: string} | {status: 'pending'; operationId: string};
export class DocumentError extends Error {
  readonly code: 'DENIED' | 'CONFLICT' | 'NOT_FOUND' | 'CORRUPT' | 'LIMIT';
  constructor(code: DocumentError['code'], message: string) {super(message); this.code = code;}
}
const digest = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
  new TextEncoder().encode(value))), b => b.toString(16).padStart(2, '0')).join('');
const resource = (documentId: string, revisionId: string) => `documents/${documentId}/revisions/${revisionId}`;
const view = (s: Snapshot): DocumentView => {
  const {format: _f, parent, requestDigest: _d, ...rest} = s;
  return {...rest, parentRevision: parent?.revisionId ?? null};
};

/** One task-independent document authority. A path is revision metadata, not identity.
 * The injected store is already workspace-scoped by a trusted installation host.
 */
export class DocumentService {
  private readonly store: DocumentStorage;
  private readonly ctx: Readonly<DocumentContext>;
  constructor(store: DocumentStorage, context: DocumentContext) {
    workspace.parse(context.workspace);
    if (!context.actor || context.actor.length > 256) throw new DocumentError('DENIED', 'Authenticated actor required');
    this.store = store; this.ctx = Object.freeze({...context});
  }
  private guard(write: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.ctx.canRead || write && !this.ctx.canWrite) throw new DocumentError('DENIED', 'Document operation denied');
  }
  private scoped(pointer: Pointer, documentId: string) {
    pointerSchema.parse(pointer);
    if (pointer.cell.workspace !== this.ctx.workspace || pointer.cell.resource !== resource(documentId, pointer.revisionId))
      throw new DocumentError('CORRUPT', 'Revision scope mismatch');
  }
  private async snapshot(pointer: Pointer, documentId: string, signal: AbortSignal): Promise<Snapshot> {
    this.scoped(pointer, documentId);
    const bytes = await this.store.readCell(pointer.cell, signal);
    signal.throwIfAborted();
    if (bytes.byteLength > 2000000) throw new DocumentError('LIMIT', 'Snapshot exceeds byte bound');
    const s = snapshotSchema.parse(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)));
    if (s.workspace !== this.ctx.workspace || s.documentId !== documentId || s.revisionId !== pointer.revisionId ||
        await digest(s.text) !== s.contentDigest || (s.sequence === 1) !== (s.parent === null))
      throw new DocumentError('CORRUPT', 'Snapshot integrity mismatch');
    if (s.parent) this.scoped(s.parent, documentId);
    return s;
  }
  private async head(documentId: string, signal: AbortSignal) {
    const r = await this.store.readRecord(`documents/${documentId}`, signal);
    if (!r) return null;
    const value = headSchema.parse(r.value); this.scoped(value.pointer, documentId);
    return {value, version: r.version};
  }
  private async operation(documentId: string, operationId: string, signal: AbortSignal) {
    const r = await this.store.readRecord(`document-writes/${documentId}/${operationId}`, signal);
    if (!r) return null;
    const value = operationSchema.parse(r.value);
    if (value.workspace !== this.ctx.workspace || value.documentId !== documentId || value.operationId !== operationId ||
        value.actor !== this.ctx.actor) throw new DocumentError('CONFLICT', 'Operation identity belongs to another scope or actor');
    if (value.state === 'published' && !value.pin)
      throw new DocumentError('CORRUPT', 'Published receipt is missing its immutable pin');
    if (value.pin) {
      this.scoped(value.pin, documentId);
      if (value.pin.revisionId !== value.revisionId) throw new DocumentError('CORRUPT', 'Operation revision mismatch');
    }
    if (value.parent) this.scoped(value.parent, documentId);
    return {value, version: r.version};
  }
  private async chain(documentId: string, signal: AbortSignal): Promise<Snapshot[]> {
    const head = await this.head(documentId, signal);
    let pointer = head?.value.pointer;
    const result: Snapshot[] = []; let sequence = head?.value.sequence;
    while (pointer) {
      if (result.length >= bounds.revisions) throw new DocumentError('LIMIT', 'History exceeds qualification bound');
      const s = await this.snapshot(pointer, documentId, signal);
      if (s.sequence !== sequence) throw new DocumentError('CORRUPT', 'Broken revision chain');
      result.push(s); pointer = s.parent ?? undefined; sequence = s.sequence - 1;
    }
    return result;
  }
  async read(documentId: string, revisionId?: string, signal = new AbortController().signal): Promise<DocumentView> {
    this.guard(false, signal); id.parse(documentId); if (revisionId) id.parse(revisionId);
    const h = await this.head(documentId, signal);
    if (!h) throw new DocumentError('NOT_FOUND', 'Document not found');
    if (!revisionId || revisionId === h.value.pointer.revisionId) {
      const s = await this.snapshot(h.value.pointer, documentId, signal);
      if (s.sequence !== h.value.sequence) throw new DocumentError('CORRUPT', 'Head sequence mismatch');
      return view(s);
    }
    const found = (await this.chain(documentId, signal)).find(s => s.revisionId === revisionId);
    if (!found) throw new DocumentError('NOT_FOUND', 'Revision not found');
    return view(found);
  }
  async history(documentId: string, fromRevision?: string, limit = bounds.page as number,
    signal = new AbortController().signal): Promise<{items: DocumentSummary[]; nextRevision: string | null}> {
    this.guard(false, signal); id.parse(documentId); if (fromRevision) id.parse(fromRevision);
    if (!Number.isInteger(limit) || limit < 1 || limit > bounds.page) throw new DocumentError('LIMIT', 'Invalid history page bound');
    const chain = await this.chain(documentId, signal);
    if (!chain.length) throw new DocumentError('NOT_FOUND', 'Document not found');
    const start = fromRevision ? chain.findIndex(s => s.revisionId === fromRevision) : 0;
    if (start < 0) throw new DocumentError('NOT_FOUND', 'History position not found');
    return {items: chain.slice(start, start + limit).map(s => {
      const {text: _text, ...summary} = view(s); return summary;
    }), nextRevision: chain[start + limit]?.revisionId ?? null};
  }
  async reconcile(documentId: string, operationId: string, signal = new AbortController().signal): Promise<WriteResult> {
    this.guard(true, signal); id.parse(documentId); name.parse(operationId);
    const op = await this.operation(documentId, operationId, signal);
    if (!op) throw new DocumentError('NOT_FOUND', 'Operation not found');
    if (op.value.state === 'conflict') return {status: 'conflict', operationId};
    if (!op.value.pin) return {status: 'pending', operationId};
    const chain = await this.chain(documentId, signal);
    const found = chain.find(s => s.revisionId === op.value.revisionId);
    if (found) {
      if (found.operationId !== operationId || found.requestDigest !== op.value.digest || found.actor !== op.value.actor)
        throw new DocumentError('CORRUPT', 'Published operation mismatch');
      return {status: 'published', document: view(found)};
    }
    if (op.value.state === 'published') throw new DocumentError('CORRUPT', 'Published receipt is missing from retained history');
    // No pruning or history rewrite is permitted. Once another revision has
    // advanced the original parent, this operation's old CAS cannot win later.
    if ((chain[0]?.revisionId ?? null) !== (op.value.parent?.revisionId ?? null))
      return {status: 'conflict', operationId};
    return {status: 'pending', operationId};
  }
  async write(raw: unknown, signal = new AbortController().signal): Promise<WriteResult> {
    this.guard(true, signal);
    const input = writeSchema.parse(raw), ctx = this.ctx;
    const d = await digest(JSON.stringify([ctx.workspace, ctx.actor, input]));
    const key = `document-writes/${input.documentId}/${input.operationId}`;
    let op = await this.operation(input.documentId, input.operationId, signal);
    if (!op) {
      const head = await this.head(input.documentId, signal);
      const stale = (head?.value.pointer.revisionId ?? null) !== input.expectedRevision;
      if (!stale && (head?.value.sequence ?? 0) >= bounds.revisions) throw new DocumentError('LIMIT', 'Revision bound reached');
      const initial: Operation = {
        workspace: ctx.workspace, documentId: input.documentId, operationId: input.operationId, digest: d,
        revisionId: crypto.randomUUID(), parent: head?.value.pointer ?? null, headVersion: head?.version ?? null,
        sequence: Math.min((head?.value.sequence ?? 0) + 1, bounds.revisions), actor: ctx.actor,
        createdAt: new Date().toISOString(), state: stale ? 'conflict' : 'prepared',
      };
      try {await this.store.compareAndSwap(key, initial, null, signal);} catch { /* Re-read uncertain admission. */ }
      op = await this.operation(input.documentId, input.operationId, signal);
      if (!op) return {status: 'pending', operationId: input.operationId};
    }
    if (op.value.digest !== d) throw new DocumentError('CONFLICT', 'Operation ID reused with different input');
    if (op.value.state === 'conflict') return {status: 'conflict', operationId: input.operationId};
    if (op.value.state === 'published') return this.reconcile(input.documentId, input.operationId, signal);
    if (!op.value.pin) {
      const snapshot: Snapshot = {
        format: 'nugs-document-v1', workspace: ctx.workspace, documentId: input.documentId,
        revisionId: op.value.revisionId, operationId: input.operationId, requestDigest: d,
        contentDigest: await digest(input.text), parent: op.value.parent, sequence: op.value.sequence,
        actor: op.value.actor, createdAt: op.value.createdAt, path: input.path, text: input.text, tasks: input.tasks,
      };
      const cell = cellSchema.parse(await this.store.stage(resource(input.documentId, op.value.revisionId),
        new TextEncoder().encode(JSON.stringify(snapshot)), signal));
      const pointer = {revisionId: op.value.revisionId, cell};
      const stored = await this.snapshot(pointer, input.documentId, signal);
      if (JSON.stringify(stored) !== JSON.stringify(snapshot)) throw new DocumentError('CORRUPT', 'Staged snapshot differs');
      try {await this.store.compareAndSwap(key, {...op.value, pin: pointer}, op.version, signal);} catch { /* Re-read exact prepared pin. */ }
      op = await this.operation(input.documentId, input.operationId, signal);
      if (!op?.value.pin) return {status: 'pending', operationId: input.operationId};
      if (op.value.digest !== d) throw new DocumentError('CONFLICT', 'Operation changed during preparation');
    }
    this.guard(true, signal);
    // The operation's original provider predicate is immutable. Never rebase it.
    let committed: RecordValue<unknown> | null;
    try {
      committed = await this.store.compareAndSwap(`documents/${input.documentId}`,
        {pointer: op.value.pin, sequence: op.value.sequence} satisfies Head, op.value.headVersion, signal);
    } catch {
      return this.reconcile(input.documentId, input.operationId, new AbortController().signal);
    }
    const result = await this.reconcile(input.documentId, input.operationId, new AbortController().signal);
    if (result.status === 'published') {
      try {await this.store.compareAndSwap(key, {...op.value, state: 'published'}, op.version, new AbortController().signal);} catch { /* Head already proves publication. */ }
      return result;
    }
    if (committed === null) {
      // Definitive CAS conflict plus bounded complete history proves this candidate
      // did not win. Other calls for this operation have the same old predicate.
      try {await this.store.compareAndSwap(key, {...op.value, state: 'conflict'}, op.version, signal);} catch { /* Reconciliation remains possible. */ }
      return {status: 'conflict', operationId: input.operationId};
    }
    return result;
  }
}

/** Structural adapter for the already-qualified storage seams. No source-fork
 * imports, SDK calls, credentials, task database, or alternative head protocol.
 */
export function bindDocumentStorage(
  records: {get<T>(id: string): Promise<{value: T; token: unknown} | null>;
    compareAndSwap<T>(id: string, value: T, expected: any): Promise<{value: T; token: unknown} | null>},
  cells: {put(resource: string, bytes: Uint8Array): Promise<Cell>; read(pin: Cell): Promise<Uint8Array>},
): DocumentStorage {
  return {
    async readRecord(key, signal) {signal.throwIfAborted(); const r = await records.get(key); signal.throwIfAborted(); return r ? {value: r.value, version: r.token} : null;},
    async compareAndSwap(key, value, version, signal) {signal.throwIfAborted(); const r = await records.compareAndSwap(key, value, version); return r ? {value: r.value, version: r.token} : null;},
    async stage(resource, bytes, signal) {signal.throwIfAborted(); const pin = await cells.put(resource, bytes); signal.throwIfAborted(); return pin;},
    async readCell(pin, signal) {signal.throwIfAborted(); const bytes = await cells.read(pin); signal.throwIfAborted(); return bytes;},
  };
}
