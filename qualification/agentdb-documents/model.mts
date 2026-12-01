import {createHash} from 'node:crypto';
import type {Collection} from '@backloghq/agentdb';

const id = (...parts: string[]) => JSON.stringify(parts);
export const digest = (s: string) => createHash('sha256').update(s).digest('hex');
type Head = {revision: string; serial: number};
export type Revision = {revision: string; parent: string | null; content: string; sha256: string; resource: string; workspace: string};

/** Qualification adapter, valid ONLY behind one live, non-overlapping owner.
 * This queue is deliberately local: it does NOT solve distributed fencing/leases.
 * No direct S3 heads, alternate database, or upstream implementation patches.
 */
export class DocumentModel {
  private tail: Promise<unknown> = Promise.resolve();
  private poisoned = false;
  readonly records: Collection;
  readonly workspace: string;
  constructor(records: Collection, workspace: string) {this.records = records; this.workspace = workspace;}
  private ensureActive() {if (this.poisoned) throw Error('Owner retired: reconcile uncertain storage state with a fresh read-only instance');}
  private async exclusive<T>(fn: () => Promise<T>) {
    const work = this.tail.then(async () => {
      this.ensureActive();
      return fn();
    });
    this.tail = work.catch(() => {});
    return work;
  }
  async head(resource: string): Promise<Head | undefined> {this.ensureActive(); return await this.records.findOne(id('head', this.workspace, resource)) as Head | undefined;}
  async read(resource: string, revision: string): Promise<Revision> {
    this.ensureActive();
    const r = await this.records.findOne(id('revision', this.workspace, resource, revision)) as Revision | undefined;
    if (!r || r.workspace !== this.workspace || r.resource !== resource || r.revision !== revision || digest(r.content) !== r.sha256) throw Error('Missing or corrupt exact revision');
    return r;
  }
  async history(resource: string, limit = 100) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('Invalid history limit');
    const revisions: Revision[] = [], visited = new Set<string>();
    let current = (await this.head(resource))?.revision ?? null;
    while (current && revisions.length < limit) {
      if (visited.has(current)) throw Error('Revision cycle');
      visited.add(current);
      const r = await this.read(resource, current);
      revisions.push(r); current = r.parent;
    }
    return {revisions, nextRevision: current};
  }
  async put(resource: string, revision: string, content: string, expected?: string) {
    return this.exclusive(async () => {
      const head = await this.head(resource);
      const existing = await this.records.findOne(id('revision', this.workspace, resource, revision));
      // Retry identity must match payload AND original expected-parent intent.
      if (existing && (existing.content !== content || existing.parent !== (expected ?? null))) throw Error('Revision identity conflict');
      if (existing) {
        let cursor = head?.revision;
        while (cursor) {if (cursor === revision) return this.read(resource, revision); cursor = (await this.read(resource, cursor)).parent ?? undefined;}
      }
      if (head?.revision !== expected) throw Error('Expected revision conflict');
      const record = {kind: 'revision', workspace: this.workspace, resource, revision, parent: expected ?? null, content, sha256: digest(content)};
      try {
        // A staged immutable revision is not published until the head references it.
        if (!existing) await this.records.insert({_id: id('revision', this.workspace, resource, revision), ...record});
        await this.records.upsert(id('head', this.workspace, resource), {kind: 'head', workspace: this.workspace, resource, revision, serial: (head?.serial ?? 0) + 1}, head ? {expectedVersion: head.serial} : undefined);
      } catch (error) {
        // A failed WAL acknowledgement can leave memory/durable state divergent.
        // Do not close/compact this owner or blindly replay a mutation.
        this.poisoned = true;
        throw error;
      }
      return record;
    });
  }
  async restore(resource: string, from: string, revision: string, expected: string) {return this.put(resource, revision, (await this.read(resource, from)).content, expected);}
  async createImmutable(resource: string, revision: string, content: string) {return this.put(resource, revision, content);}
}
