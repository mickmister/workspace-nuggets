import {createHmac, timingSafeEqual} from 'node:crypto';
import {ConditionalRecordStore, type ConditionalRecord} from '../../../agentdb-conditional-publication/src/conditional-records.ts';
import {RevisionCells, type CellPin} from './revision-cells.mts';

type HeadValue = {pin: CellPin};
export type Head = ConditionalRecord<HeadValue>;
type Commit = {format: 'document-commit-v1'; resource: string; body: CellPin; parent: CellPin | null};
export type PublicationPlan = {resource: string; pin: CellPin; expected: Head | null};
export type RecoveryCursor = {next: CellPin; proof: string};
export type Recovery = {status: 'published'; pin: CellPin} | {status: 'not-observed'} |
  {status: 'continue'; cursor: RecoveryCursor};
export class PublicationConflict extends Error {}
export class PublicationUncertain extends Error {
  readonly recovery: Recovery;
  constructor(recovery: Recovery) {super('Publication outcome uncertain; retain plan and reconcile'); this.recovery = recovery;}
}
const same = (a: CellPin, b: CellPin) => a.format === b.format && a.workspace === b.workspace &&
  a.resource === b.resource && a.revision === b.revision && a.cell === b.cell && a.bytes === b.bytes;

/** Domain composition over AgentDB-owned proposed CAS records and released
 * revision cells. No direct S3 head access. Public revision identity is the
 * unique commit cell, not content hash. Append-only parent references retain
 * retry evidence after later updates. Retention/GC is deliberately not supplied.
 */
export class DocumentPublication {
  private readonly heads: ConditionalRecordStore;
  private readonly cells: RevisionCells;
  private readonly cursorKey: Buffer;
  constructor(heads: ConditionalRecordStore, cells: RevisionCells, cursorKey: Uint8Array) {
    if (cursorKey.byteLength < 32) throw Error('Recovery cursor key must contain at least 32 bytes');
    this.heads = heads; this.cells = cells; this.cursorKey = Buffer.from(cursorKey);
  }
  private proof(plan: PublicationPlan, next: CellPin) {
    return createHmac('sha256', this.cursorKey).update(JSON.stringify([
      'recovery-cursor-v1', plan.resource, plan.pin, next,
    ])).digest('hex');
  }
  async head(resource: string): Promise<Head | null> {
    const head = await this.heads.get<HeadValue>(resource);
    if (head && (!head.value.pin || head.value.pin.resource !== resource)) throw Error('Invalid head reference');
    return head;
  }
  private async commit(pin: CellPin): Promise<Commit> {
    const value = JSON.parse((await this.cells.read(pin)).toString()) as Commit;
    if (value.format !== 'document-commit-v1' || value.resource !== pin.resource ||
        value.body?.resource !== value.resource || value.body.workspace !== pin.workspace ||
        !(value.parent === null || (value.parent?.resource === pin.resource && value.parent.workspace === pin.workspace))) {
      throw Error('Invalid commit scope/format');
    }
    return value;
  }
  async prepare(resource: string, bytes: Uint8Array, expected: Head | null): Promise<PublicationPlan> {
    const prior = structuredClone(expected);
    if (prior && prior.value.pin.resource !== resource) throw Error('Expected head scope mismatch');
    const body = await this.cells.put(resource, bytes);
    const commit: Commit = {format: 'document-commit-v1', resource, body, parent: prior?.value.pin ?? null};
    const pin = await this.cells.put(resource, Buffer.from(JSON.stringify(commit)));
    // The returned retry identity must be retained by callers before publish.
    return {resource, pin, expected: prior};
  }
  async read(pin: CellPin) {return this.cells.read((await this.commit(pin)).body);}
  /** Bounded reconciliation. A continuation is NOT a conflict or absence proof.
   * not-observed is only a point-in-time observation: an in-flight write may
   * still commit. A saved immutable cursor remains valid after newer appends.
   */
  async reconcile(input: PublicationPlan, inputCursor?: RecoveryCursor, limit = 4): Promise<Recovery> {
    const plan = structuredClone(input), cursor = structuredClone(inputCursor);
    if (!Number.isInteger(limit) || limit < 1 || limit > 16) throw Error('Invalid recovery page size');
    if (cursor) {
      const proof = this.proof(plan, cursor.next);
      if (typeof cursor.proof !== 'string' || !/^[a-f0-9]{64}$/.test(cursor.proof) ||
          !timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(cursor.proof, 'hex'))) throw Error('Invalid recovery cursor');
    }
    let pin = cursor?.next ?? (await this.head(plan.resource))?.value.pin;
    for (let n = 0; pin && n < limit; n++) {
      if (pin.resource !== plan.resource || pin.workspace !== plan.pin.workspace) throw Error('Recovery scope mismatch');
      const record = await this.commit(pin);
      if (same(pin, plan.pin)) return {status: 'published', pin};
      pin = record.parent ?? undefined;
    }
    return pin ? {status: 'continue', cursor: {next: pin, proof: this.proof(plan, pin)}} : {status: 'not-observed'};
  }
  async publish(input: PublicationPlan): Promise<CellPin> {
    const plan = structuredClone(input);
    if (plan.pin.resource !== plan.resource) throw Error('Publication scope mismatch');
    const candidate = await this.commit(plan.pin);
    const parent = plan.expected?.value.pin ?? null;
    if (!(candidate.parent === null && parent === null) &&
        !(candidate.parent && parent && same(candidate.parent, parent))) throw Error('Publication parent mismatch');
    // A caller-provided token/value pair is not an authenticated snapshot.
    // If its predicate can still win, bind the parent to the actual stored value.
    // A concurrent advance after this read is still excluded by the atomic CAS.
    const current = await this.head(plan.resource);
    if (plan.expected && current?.token.version === plan.expected.token.version &&
        !same(current.value.pin, plan.expected.value.pin)) throw Error('Expected head value mismatch');
    try {
      const committed = await this.heads.compareAndSwap(plan.resource, {pin: plan.pin}, plan.expected?.token ?? null);
      if (committed) return plan.pin;
    } catch (error) {
      // This covers timeout, lost acknowledgement, and an SDK retry ending in
      // conflict. Never close/compact a shared WAL or blindly advance again.
      const result = await this.reconcile(plan);
      if (result.status === 'published') return result.pin;
      throw new PublicationUncertain(result);
    }
    const result = await this.reconcile(plan);
    if (result.status === 'published') return result.pin;
    if (result.status === 'continue') throw new PublicationUncertain(result);
    throw new PublicationConflict('Expected document revision conflict');
  }
}
