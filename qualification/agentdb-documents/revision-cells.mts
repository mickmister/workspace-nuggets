import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AgentDB, defineSchema} from '@backloghq/agentdb';
import type {S3Backend} from '@backloghq/opslog-s3';

const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const format = 'agentdb-revision-cell-v1' as const;
const schema = defineSchema({name: 'revision', fields: {kind: {type: 'string'}, content_base64: {type: 'string'}}});
export type CellPin = Readonly<{format: typeof format; workspace: string; resource: string; revision: string; cell: string; bytes: number}>;
type Envelope = {kind: typeof format; workspace: string; resource: string; content_base64: string};
const identity = (value: string) => {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 4096) throw Error('Invalid revision identity');
};

/** Qualification only, using unmodified released packages. Each one-shot publication
 * attempt owns one S3 prefix and one one-record, memory-mode AgentDB collection.
 * The prefix is NEVER reopened for writes, including after uncertain failures.
 * This is immutable-byte staging, not a mutable-head commit or a query index.
 */
export class RevisionCells {
  private readonly workspace: string;
  private readonly maxBytes: number;
  private readonly backend: (prefix: string) => S3Backend;
  constructor(workspace: string, backend: (prefix: string) => S3Backend, maxBytes = 16 * 1024 * 1024) {
    identity(workspace);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw Error('Invalid byte limit');
    this.workspace = workspace; this.maxBytes = maxBytes; this.backend = backend;
  }
  private prefix(pin: CellPin) {
    if (pin.format !== format || pin.workspace !== this.workspace) throw Error('Wrong revision scope/format');
    identity(pin.resource);
    if (!/^[a-f0-9]{64}$/.test(pin.revision) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(pin.cell) ||
        !Number.isSafeInteger(pin.bytes) || pin.bytes < 0 || pin.bytes > this.maxBytes) throw Error('Invalid revision pin');
    return `revision-cells/v1/${hash(pin.workspace)}/${hash(pin.resource)}/${pin.revision}/${pin.cell}/`;
  }
  private async open(pin: CellPin, readOnly: boolean) {
    const backend = this.backend(this.prefix(pin));
    const dir = await mkdtemp(join(tmpdir(), 'agentdb-revision-cell-'));
    const db = new AgentDB(dir, {backend, readOnly, storageMode: 'memory', checkpointThreshold: Number.MAX_SAFE_INTEGER});
    try {
      const records = await db.collection(schema);
      return {db, records, dir, backend};
    } catch (error) {
      await backend.shutdown();
      await rm(dir, {recursive: true, force: true});
      throw error;
    }
  }
  /** Reserve a fresh write attempt. Pin is not publishable until persist succeeds.
   * On failure reconcile with read(pin), or reserve a NEW attempt, never resume this one.
   */
  prepare(resource: string, content: Uint8Array) {
    identity(resource);
    if (content.byteLength > this.maxBytes) throw Error('Revision exceeds byte limit');
    const envelope: Envelope = {kind: format, workspace: this.workspace, resource, content_base64: Buffer.from(content).toString('base64')};
    const pin: CellPin = Object.freeze({format, workspace: this.workspace, resource, revision: hash(JSON.stringify(envelope)), cell: randomUUID(), bytes: content.byteLength});
    let attempted = false;
    return {pin, persist: async (): Promise<CellPin> => {
      if (attempted) throw Error('Write-once cell attempt cannot be resumed');
      attempted = true;
      const x = await this.open(pin, false);
      try {
        await x.records.insert({_id: 'revision', ...envelope});
        // Wait for the real AgentDB/opslog close-time checkpoint, then verify from
        // a completely independent read-only instance before returning a publishable pin.
        await x.db.close();
        await this.read(pin);
        return pin;
      } catch (error) {
        // Never compact/replay the uncertain writer or transfer its prefix to a new writer.
        await x.backend.shutdown();
        throw error;
      } finally {await rm(x.dir, {recursive: true, force: true});}
    }};
  }
  async put(resource: string, content: Uint8Array) {return this.prepare(resource, content).persist();}
  async read(input: CellPin): Promise<Buffer> {
    const pin = {...input};
    const x = await this.open(pin, true);
    try {
      const r = await x.records.findOne('revision');
      if (!r || r.kind !== format || r.workspace !== pin.workspace || r.resource !== pin.resource || typeof r.content_base64 !== 'string') throw Error('Missing/corrupt exact revision');
      const envelope: Envelope = {kind: format, workspace: pin.workspace, resource: pin.resource, content_base64: r.content_base64};
      const bytes = Buffer.from(r.content_base64, 'base64');
      if (bytes.length !== pin.bytes || bytes.toString('base64') !== r.content_base64 || hash(JSON.stringify(envelope)) !== pin.revision) throw Error('Revision integrity mismatch');
      return bytes;
    } finally {
      try {await x.db.close();} finally {await rm(x.dir, {recursive: true, force: true});}
    }
  }
}
