import {z} from 'zod';

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/);
const resource = z.string().min(1).max(512).refine(value => !/[\\\x00-\x1f%]/.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'));
export const nativePinSchema = z.strictObject({
  format: z.literal('agentdb-revision-cell-v1'), workspace: z.string().min(1).max(256), resource,
  revision: z.string().regex(/^[a-f0-9]{64}$/), cell: z.uuid(), bytes: z.number().int().min(0).max(256000),
});
export type NativePin = z.infer<typeof nativePinSchema>;
const memberBase = {id: key, label: z.string().min(1).max(200)};
const member = z.discriminatedUnion('kind', [
  z.strictObject({...memberBase, kind: z.literal('document'), target: nativePinSchema, baseline: nativePinSchema.optional()}),
  z.strictObject({...memberBase, kind: z.literal('form'), form_id: key, dsl: nativePinSchema}),
]);
export const publishReviewSchema = z.strictObject({
  requestId: key, title: z.string().min(1).max(200), purpose: z.string().min(1).max(4000),
  question: z.string().min(1).max(4000), members: z.array(member).min(1).max(8),
  sourceTask: z.strictObject({system: z.literal('backloghq'), id: z.uuid()}).optional(),
  // Deliberately no default: omitted means no task. Unknown fields are rejected.
  reviewTask: z.strictObject({create: z.literal(true), reviewer: z.string().min(1).max(200)}).optional(),
}).superRefine((value, ctx) => {
  if (new Set(value.members.map(m => m.id)).size !== value.members.length) ctx.addIssue({code: 'custom', message: 'Duplicate member ID'});
});
export type PublishReview = z.infer<typeof publishReviewSchema>;
export const nativeReviewSchema = z.strictObject({
  kind: z.literal('review-request'), schema_version: z.literal(3), request_id: key, revision_id: z.uuid(),
  workspace: z.string().min(1).max(256), author: z.string().min(1).max(200),
  status: z.literal('published'), title: publishReviewSchema.shape.title, purpose: publishReviewSchema.shape.purpose, question: publishReviewSchema.shape.question,
  members: z.array(member).min(1).max(8), sourceTask: publishReviewSchema.shape.sourceTask,
});
export type NativeReview = z.infer<typeof nativeReviewSchema>;
export type TaskReceipt = {system: 'backloghq'; id: string; reviewer: string};
export interface ReviewTaskBinding {
  /** Read/reconcile by the exact correlation marker. Undefined is not safe-to-retry proof. */
  recover(marker: string, reviewer: string, title: string, signal: AbortSignal): Promise<TaskReceipt | undefined>;
  /** Called at most once per durably admitted request. This operation need not be idempotent. */
  create(marker: string, reviewer: string, title: string, signal: AbortSignal): Promise<TaskReceipt>;
}
export type TaskState = {status: 'not-requested'} | {status: 'pending'; reviewer: string} |
  {status: 'attempted'; reviewer: string} | {status: 'created'; receipt: TaskReceipt};
export interface PublicationState {digest: string; manifest?: NativePin; task: TaskState}
export interface StateRecord {value: PublicationState; version: unknown}
export interface ReviewStore {
  read(pin: NativePin, signal: AbortSignal): Promise<Uint8Array>;
  stage(resource: string, bytes: Uint8Array, signal: AbortSignal): Promise<NativePin>;
  state(requestId: string, signal: AbortSignal): Promise<StateRecord | undefined>;
  compareAndSwap(requestId: string, value: PublicationState, version: unknown | null, signal: AbortSignal): Promise<StateRecord | undefined>;
}
export interface ReviewContext {
  workspace: string; actor: string; canPublish: boolean; canRead: boolean;
  /** Host authorizes reviewer assignment before any write or external task creation. */
  authorizeReviewer(reviewer: string): boolean;
  validateForm(text: string, formId: string): void;
  validateSourceTask?(id: string, signal: AbortSignal): Promise<void>;
}
export type ReviewResult = {
  request: NativePin; task: {status: 'not-requested'} | {status: 'unknown'; marker: string} |
    {status: 'created'; receipt: TaskReceipt};
};
export class ReviewConflict extends Error {}
export class ReviewPending extends Error {}
const hash = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
  byte => byte.toString(16).padStart(2, '0')).join('');
const samePin = (a: NativePin, b: NativePin) => a.format === b.format && a.workspace === b.workspace && a.resource === b.resource &&
  a.revision === b.revision && a.cell === b.cell && a.bytes === b.bytes;

/** Shared runtime-neutral operation. Storage and task engines remain host bindings.
 * This initial native-v3 contract is NOT silently accepted as the Git-v1/v2 wire schema.
 * It returns exact references, never a fabricated URL for an unimplemented viewer.
 */
export class ReviewService {
  private readonly store: ReviewStore;
  private readonly context: ReviewContext;
  private readonly tasks?: ReviewTaskBinding;
  constructor(store: ReviewStore, context: ReviewContext, tasks?: ReviewTaskBinding) {
    this.store = store; this.context = {...context}; this.tasks = tasks;
  }
  async open(input: NativePin, signal = new AbortController().signal): Promise<NativeReview> {
    signal.throwIfAborted();
    if (!this.context.canRead || !this.context.actor) throw Error('Review read denied');
    const pin = nativePinSchema.parse(input);
    if (pin.workspace !== this.context.workspace) throw Error('Review workspace mismatch');
    const review = nativeReviewSchema.parse(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(await this.store.read(pin, signal))));
    if (review.workspace !== pin.workspace || pin.resource !== `review-requests/${review.request_id}/request.json`) throw Error('Review identity mismatch');
    if (new Set(review.members.map(m => m.id)).size !== review.members.length ||
        review.members.some(m => (m.kind === 'form' ? [m.dsl] : [m.target, ...(m.baseline ? [m.baseline] : [])]).some(p => p.workspace !== pin.workspace))) throw Error('Invalid review member identity/scope');
    return review;
  }
  async publish(raw: unknown, signal = new AbortController().signal): Promise<ReviewResult> {
    const input = publishReviewSchema.parse(raw), ctx = this.context;
    signal.throwIfAborted();
    if (!ctx.canPublish || !ctx.canRead || !ctx.actor || !ctx.workspace) throw Error('Review publication denied');
    if (input.reviewTask && (!this.tasks || !ctx.authorizeReviewer(input.reviewTask.reviewer))) throw Error('Reviewer assignment unavailable or denied');
    if (input.sourceTask) {
      if (!ctx.validateSourceTask) throw Error('Source task validation unavailable');
      await ctx.validateSourceTask(input.sourceTask.id, signal);
    }
    const digest = await hash(JSON.stringify([ctx.workspace, ctx.actor, input]));
    const marker = `nugs-review-${digest}`;
    let record = await this.store.state(input.requestId, signal);
    if (record && record.value.digest !== digest) throw new ReviewConflict('Request identity already has different inputs or actor');
    if (!record?.value.manifest) {
      const pins = input.members.flatMap(m => m.kind === 'form' ? [m.dsl] : [m.target, ...(m.baseline ? [m.baseline] : [])]);
      const bodies = new Map<string, Uint8Array>();
      // Small, deterministic validation with dedupe and no unrelated payload reads.
      for (const pin of pins) {
        if (pin.workspace !== ctx.workspace) throw Error('Member workspace mismatch');
        const id = JSON.stringify(pin);
        if (!bodies.has(id)) bodies.set(id, await this.store.read(pin, signal));
      }
      for (const m of input.members) if (m.kind === 'form')
        ctx.validateForm(new TextDecoder('utf-8', {fatal: true}).decode(bodies.get(JSON.stringify(m.dsl))!), m.form_id);
      if (!record) {
        const initial: PublicationState = {digest, task: input.reviewTask ? {status: 'pending', reviewer: input.reviewTask.reviewer} : {status: 'not-requested'}};
        try {record = await this.store.compareAndSwap(input.requestId, initial, null, signal);}
        catch {record = await this.store.state(input.requestId, signal);}
        record ??= await this.store.state(input.requestId, signal);
      }
      if (!record) throw new ReviewPending('Request admission uncertain; retain request identity');
      if (record.value.digest !== digest) throw new ReviewConflict('Request admission conflict');
      if (!record.value.manifest) {
        const review: NativeReview = {kind: 'review-request', schema_version: 3, request_id: input.requestId, revision_id: crypto.randomUUID(),
          workspace: ctx.workspace, author: ctx.actor, status: 'published', title: input.title, purpose: input.purpose, question: input.question,
          members: input.members, ...(input.sourceTask ? {sourceTask: input.sourceTask} : {})};
        const pin = await this.store.stage(`review-requests/${input.requestId}/request.json`, new TextEncoder().encode(JSON.stringify(review)), signal);
        nativePinSchema.parse(pin);
        if (pin.workspace !== ctx.workspace || pin.resource !== `review-requests/${input.requestId}/request.json`) throw Error('Staged manifest scope mismatch');
        try {await this.store.compareAndSwap(input.requestId, {...record.value, manifest: pin}, record.version, signal);}
        catch { /* Reconcile unknown publication; never allocate a new request ID. */ }
        record = await this.store.state(input.requestId, signal);
      }
    }
    if (!record?.value.manifest || record.value.digest !== digest) throw new ReviewPending('Retain request identity and reconcile publication');
    const published = record.value.manifest;
    await this.open(published, signal);
    if (record.value.task.status === 'not-requested') return {request: published, task: {status: 'not-requested'}};
    if (record.value.task.status === 'created') return {request: published, task: record.value.task};
    const reviewer = record.value.task.reviewer;
    if (record.value.task.status === 'pending') {
      let claimed: StateRecord | undefined;
      try {claimed = await this.store.compareAndSwap(input.requestId, {...record.value, task: {status: 'attempted', reviewer}}, record.version, signal);}
      catch { /* Unknown admission may NOT invoke a non-idempotent external operation. */ }
      if (claimed) {
        // Do not pass a cancelled invocation through to an external effect. An
        // attempted intent remains recoverable/unknown rather than auto-replayed.
        signal.throwIfAborted();
        try {
          const receipt = await this.tasks!.create(marker, reviewer, input.title, signal);
          // Persist a completed external receipt even if caller cancellation arrived.
          const receiptSignal = new AbortController().signal;
          await this.saveTask(input.requestId, digest, published, receipt, receiptSignal);
        } catch { /* Return publication plus explicit unknown task status. */ }
      }
    }
    record = await this.store.state(input.requestId, new AbortController().signal);
    if (record?.value.task.status === 'created') return {request: published, task: record.value.task};
    if (!signal.aborted) {
      try {
        const receipt = await this.tasks!.recover(marker, reviewer, input.title, signal);
        if (receipt) await this.saveTask(input.requestId, digest, published, receipt, new AbortController().signal);
      } catch { /* A failed or empty lookup is NOT permission to create again. */ }
    }
    record = await this.store.state(input.requestId, new AbortController().signal);
    return {request: published, task: record?.value.task.status === 'created' ? record.value.task : {status: 'unknown', marker}};
  }
  private async saveTask(id: string, digest: string, manifest: NativePin, receipt: TaskReceipt, signal: AbortSignal) {
    if (receipt.system !== 'backloghq' || !z.uuid().safeParse(receipt.id).success) throw Error('Invalid Backlog task receipt');
    for (let n = 0; n < 3; n++) {
      const state = await this.store.state(id, signal);
      if (!state || state.value.digest !== digest || !state.value.manifest || !samePin(state.value.manifest, manifest)) throw Error('Publication state mismatch');
      const task = state.value.task;
      if (task.status === 'created') {
        if (task.receipt.id !== receipt.id || task.receipt.reviewer !== receipt.reviewer) throw Error('Conflicting Backlog receipt');
        return;
      }
      if (task.status !== 'attempted' || task.reviewer !== receipt.reviewer) throw Error('Task assignment mismatch');
      try {if (await this.store.compareAndSwap(id, {...state.value, task: {status: 'created', receipt}}, state.version, signal)) return;}
      catch { /* Bounded re-read reconciles a lost receipt acknowledgement. */ }
    }
    throw new ReviewPending('Task receipt persistence uncertain');
  }
}

/** Pi-shaped direct tool: caller injects the authorized shared operation/client. */
export function reviewPiTool(publish: (input: unknown, signal?: AbortSignal) => Promise<ReviewResult>) {
  return {name: 'publish_review_request', label: 'Publish review request',
    description: 'Publish exact pinned documents/forms for review. Creating a reviewer-assigned BacklogHQ task is opt-in. Reuse requestId after interruptions.',
    parameters: z.toJSONSchema(publishReviewSchema), replay: 'never' as const, executionMode: 'sequential' as const,
    async execute(_callId: string, input: unknown, signal?: AbortSignal) {
      const result = await publish(publishReviewSchema.parse(input), signal);
      return {content: [{type: 'text' as const, text: JSON.stringify(result)}], structuredContent: result, details: {}};
    }};
}
