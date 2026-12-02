import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {S3Backend} from '@backloghq/opslog-s3';
import {ConditionalRecordStore} from '../../../agentdb-conditional-publication/src/conditional-records.ts';
import {ReviewService, ReviewConflict, ReviewPending, reviewPiTool, type ReviewTaskBinding, type ReviewContext, type ReviewStore} from '../../packages/reviews/src/index.ts';
import {ObjectService} from './object-service.mts';
import {ConditionalS3Records} from './conditional-s3.mts';
import {RevisionCells} from './revision-cells.mts';
import {reviewStore} from './review-store.mts';
import {backlogReviewTasks} from './backlog-review-binding.mts';

const enginePath = './.generated/backlog-engine.mjs';
const engine = await import(enginePath);
const parserPath = '../../../../github-ultimate/src/protocol.ts';
const {parseRecord} = await import(parserPath);
const options = {timeout: 5000};
const context: ReviewContext = {workspace: 'workspace-a', actor: 'github:6913320', canPublish: true, canRead: true,
  authorizeReviewer: value => value === 'github:6913320',
  validateForm(text, id) {const form = parseRecord(text); assert.equal(form.format, 'standard'); assert.equal(form.id, id); assert.ok(!form.invalidatedAt);},
};
async function fixture() {
  const objects = new ObjectService();
  const cells = new RevisionCells(context.workspace, prefix => new S3Backend({bucket: 'fixture', prefix, client: objects as any}), 64000);
  const records = new ConditionalRecordStore(new ConditionalS3Records(objects, 'fixture', 'reviews'), {
    namespace: context.workspace, collection: 'review-publications', readOnly: false,
  });
  const store = reviewStore(cells, records);
  const a = await cells.put('threads/fixture/a.md', Buffer.from('First document'));
  const b = await cells.put('threads/fixture/b.md', Buffer.from('Second document'));
  const form = await cells.put('threads/fixture/form.json', Buffer.from(JSON.stringify({format: 'standard', id: 'review_form', title: 'Review',
    questions: [{type: 'textarea', id: 'additional_notes', title: 'Notes'}]})));
  const input = {requestId: 'review-fixture', title: 'Review the proposal', purpose: 'Exact immutable review', question: 'What should change?',
    members: [{id: 'a', label: 'First', kind: 'document' as const, target: a},
      {id: 'b', label: 'Second', kind: 'document' as const, target: b, baseline: a},
      {id: 'form', label: 'Questions', kind: 'form' as const, form_id: 'review_form', dsl: form}]};
  return {objects, cells, records, store, input};
}
async function withBacklog(work: (binding: ReviewTaskBinding, config: any) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'review-backlog-'));
  const config = {dataDir: dir};
  try {await engine.ensureSetup(config); await work(backlogReviewTasks(engine, config), config);}
  finally {await engine.shutdown(); await rm(dir, {recursive: true, force: true});}
}

test('taskless default: direct Pi publishes two documents and real parsed form, fresh service opens same exact request', options, async () => {
  const f = await fixture(); let taskCalls = 0;
  const never: ReviewTaskBinding = {async create() {taskCalls++; throw Error('Should not create');}, async recover() {taskCalls++; return undefined;}};
  const service = new ReviewService(f.store, context, never);
  const tool = reviewPiTool((input, signal) => service.publish(input, signal));
  const result = await tool.execute('call-1', f.input);
  assert.equal(result.structuredContent.task.status, 'not-requested');
  const fresh = new ReviewService(f.store, context, never);
  const opened = await fresh.open(result.structuredContent.request);
  assert.equal(opened.schema_version, 3);
  assert.equal(opened.members.length, 3);
  assert.equal(opened.members[2].kind, 'form');
  assert.deepEqual(await fresh.publish(f.input), result.structuredContent);
  assert.equal(taskCalls, 0);
});

test('two concurrent same-identity calls create one real Backlog task only after explicit opt-in', options, async () => {
  await withBacklog(async (binding, config) => {
    const f = await fixture(); let creates = 0;
    const counted = {...binding, async create(...args: Parameters<ReviewTaskBinding['create']>) {creates++; return binding.create(...args);}};
    const input = {...f.input, reviewTask: {create: true as const, reviewer: context.actor}};
    const results = await Promise.all([new ReviewService(f.store, context, counted).publish(input), new ReviewService(f.store, context, counted).publish(input)]);
    assert.deepEqual(results[0].request, results[1].request);
    const replay = await new ReviewService(f.store, context, counted).publish(input);
    assert.equal(replay.task.status, 'created'); assert.equal(creates, 1);
    const tasks = await engine.exportTasks(config, '+review');
    assert.equal(tasks.length, 1); assert.equal(tasks[0].agent, context.actor);
    assert.equal(tasks[0].project, 'nugs-reviews');
  });
});

test('real Backlog creation with lost acknowledgement recovers the same task after engine reopen', options, async () => {
  await withBacklog(async (binding, config) => {
    const f = await fixture(); let creates = 0;
    const lost: ReviewTaskBinding = {...binding, async create(...args) {
      creates++; await binding.create(...args); await engine.shutdown(); await engine.ensureSetup(config);
      throw Error('Lost create acknowledgement');
    }};
    const input = {...f.input, reviewTask: {create: true as const, reviewer: context.actor}};
    const first = await new ReviewService(f.store, context, lost).publish(input);
    assert.equal(first.task.status, 'created');
    assert.deepEqual(await new ReviewService(f.store, context, lost).publish(input), first);
    assert.equal(creates, 1); assert.equal((await engine.exportTasks(config, '+review')).length, 1);
  });
});

test('ambiguous task admission never invokes or automatically replays a non-idempotent create', options, async () => {
  const f = await fixture(); let creates = 0;
  const tasks: ReviewTaskBinding = {async create() {creates++; throw Error('Should not create');}, async recover() {return undefined;}};
  f.objects.fault = {phase: 'after', matches: (key, bytes) => key.includes('/conditional/') && JSON.parse(bytes.toString()).value?.task?.status === 'attempted'};
  const input = {...f.input, reviewTask: {create: true as const, reviewer: context.actor}};
  const first = await new ReviewService(f.store, context, tasks).publish(input);
  assert.equal(first.task.status, 'unknown');
  assert.equal((await new ReviewService(f.store, context, tasks).publish(input)).task.status, 'unknown');
  assert.equal(creates, 0);
  assert.equal((await new ReviewService(f.store, context).open(first.request)).members.length, 3);
});

test('lost manifest and task receipt acknowledgements reconcile without duplicate publication/task', options, async () => {
  await withBacklog(async (binding, config) => {
    const f = await fixture(); let manifestLoss = false, receiptLoss = false;
    const faulty: ReviewStore = {...f.store, async compareAndSwap(id, value, version, signal) {
      const result = await f.store.compareAndSwap(id, value, version, signal);
      if (!manifestLoss && value.manifest && value.task.status === 'pending') {manifestLoss = true; throw Error('Lost manifest ack');}
      if (!receiptLoss && value.task.status === 'created') {receiptLoss = true; throw Error('Lost receipt ack');}
      return result;
    }};
    const input = {...f.input, reviewTask: {create: true as const, reviewer: context.actor}};
    const first = await new ReviewService(faulty, context, binding).publish(input);
    assert.equal(first.task.status, 'created');
    assert.deepEqual(await new ReviewService(f.store, context, binding).publish(input), first);
    assert.equal((await engine.exportTasks(config, '+review')).length, 1);
  });
});

test('reusing request ID with different title, actor or opt-in policy is a conflict', options, async () => {
  const f = await fixture(), service = new ReviewService(f.store, context);
  await service.publish(f.input);
  await assert.rejects(service.publish({...f.input, title: 'Changed'}), ReviewConflict);
  await assert.rejects(new ReviewService(f.store, {...context, actor: 'github:2'}).publish(f.input), ReviewConflict);
  await assert.rejects(service.publish({...f.input, reviewTask: {create: false}}));
});

test('unauthorized reviewer, foreign member and wrong original form ID cannot publish', options, async () => {
  const f = await fixture(); let writes = 0;
  const store = {...f.store, async compareAndSwap(...args: Parameters<ReviewStore['compareAndSwap']>) {writes++; return f.store.compareAndSwap(...args);}};
  const tasks: ReviewTaskBinding = {async create() {throw Error('No');}, async recover() {return undefined;}};
  const service = new ReviewService(store, context, tasks);
  await assert.rejects(service.publish({...f.input, reviewTask: {create: true, reviewer: 'github:other'}}), /denied/);
  await assert.rejects(service.publish({...f.input, members: [{...f.input.members[0], target: {...f.input.members[0].target, workspace: 'foreign'}}]}), /workspace/);
  await assert.rejects(service.publish({...f.input, members: [{...f.input.members[2], form_id: 'wrong'}]}));
  assert.equal(writes, 0);
});

test('upstream Backlog source-task validation and dependency/assignment operations retain actual semantics', options, async () => {
  await withBacklog(async (binding, config) => {
    const f = await fixture();
    const message = await engine.addTask(config, 'Implementation', {}, []);
    const sourceId = /^Created task ([a-f0-9-]{36})\.$/.exec(message)![1];
    const ctx = {...context, async validateSourceTask(id: string) {
      const found = await engine.exportTasks(config, id); if (found.length !== 1 || found[0].uuid !== id) throw Error('Source task unavailable');
    }};
    const result = await new ReviewService(f.store, ctx, binding).publish({...f.input, sourceTask: {system: 'backloghq', id: sourceId},
      reviewTask: {create: true, reviewer: context.actor}});
    assert.equal(result.task.status, 'created');
    if (result.task.status !== 'created') throw Error('Missing task');
    const reviewId = result.task.receipt.id;
    await engine.modifyTask(config, reviewId, {depends: sourceId, priority: 'H'}, []);
    assert.ok((await engine.exportTasks(config, '+BLOCKED')).some((task: any) => task.uuid === reviewId));
    await engine.taskCommand(config, sourceId, 'done');
    assert.ok((await engine.exportTasks(config, '+READY')).some((task: any) => task.uuid === reviewId));
    await assert.rejects(new ReviewService(f.store, context, binding).publish({...f.input, sourceTask: {system: 'backloghq', id: sourceId}}), /validation unavailable/);
  });
});

test('the portable browser bundle publishes through the same injected operation without Node imports', options, async () => {
  const f = await fixture();
  const bundlePath = '../../packages/reviews/dist/browser.mjs';
  const {ReviewService: Portable, reviewPiTool: tool} = await import(bundlePath);
  const service = new Portable(f.store, context);
  const result = await tool((input: unknown, signal?: AbortSignal) => service.publish(input, signal)).execute('bundle-call', f.input);
  assert.equal(result.structuredContent.task.status, 'not-requested');
  assert.equal((await service.open(result.structuredContent.request)).members.length, 3);
});

test('read/publish permissions and pre-cancellation are enforced before host I/O', options, async () => {
  const f = await fixture(); f.objects.events = [];
  const denied = new ReviewService(f.store, {...context, canRead: false});
  await assert.rejects(denied.open(f.input.members[0].target!), /denied/);
  await assert.rejects(denied.publish(f.input), /denied/);
  await assert.rejects(new ReviewService(f.store, context).publish(f.input, AbortSignal.abort()));
  assert.equal(f.objects.events.length, 0);
});

test('unacknowledged initial admission with no observed state is pending, not a false conflict', options, async () => {
  const f = await fixture(), service = new ReviewService(f.store, context);
  f.objects.fault = {phase: 'before', matches: key => key.includes('/conditional/')};
  await assert.rejects(service.publish(f.input), ReviewPending);
  const result = await new ReviewService(f.store, context).publish(f.input);
  assert.equal(result.task.status, 'not-requested');
  assert.equal((await service.open(result.request)).request_id, f.input.requestId);
});
