import assert from 'node:assert/strict';
import {test} from 'node:test';
import {S3Backend} from '@backloghq/opslog-s3';
import {ConditionalRecordStore} from '../../../agentdb-conditional-publication/src/conditional-records.ts';
import {ConditionalS3Records} from './conditional-s3.mts';
import {DocumentPublication, PublicationConflict, PublicationUncertain} from './publication.mts';
import {RevisionCells} from './revision-cells.mts';
import {ObjectService} from './object-service.mts';

const conditional = (key: string) => key.includes('/conditional/');
const cursorKey = Buffer.alloc(32, 7); // Fixture only; host must inject a retained secret key.
function stores(s: ObjectService, workspace = 'workspace-a') {
  const heads = new ConditionalRecordStore(new ConditionalS3Records(s, 'fixture', 'agentdb'), {
    namespace: workspace, collection: 'document-heads', readOnly: false,
  });
  const cells = new RevisionCells(workspace, prefix => new S3Backend({bucket: 'fixture', prefix, client: s as any}), 8192);
  return {heads, model: new DocumentPublication(heads, cells, cursorKey)};
}
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {resolve = r;});
  return {promise, resolve};
}
const options = {timeout: 5000};

test('atomic conditional primitive: create, stale version, ABA and fresh read-only scope', options, async () => {
  const s = new ObjectService(), {heads} = stores(s);
  const a = await heads.compareAndSwap('doc', {n: 1}, null); assert.ok(a);
  assert.equal(await heads.compareAndSwap('doc', {n: 9}, null), null);
  const b = await stores(s).heads.compareAndSwap('doc', {n: 2}, a.token); assert.ok(b);
  const c = await heads.compareAndSwap('doc', {n: 1}, b.token); assert.ok(c);
  assert.notEqual(a.token.version, c.token.version);
  assert.equal(await heads.compareAndSwap('doc', {n: 3}, a.token), null);
  s.events = [];
  await assert.rejects(stores(s, 'other').heads.compareAndSwap('doc', {}, c.token), /scope/);
  assert.equal(s.events.length, 0);
  const readonly = new ConditionalRecordStore(new ConditionalS3Records(s, 'fixture', 'agentdb'), {
    namespace: 'workspace-a', collection: 'document-heads',
  });
  assert.deepEqual((await readonly.get('doc'))?.value, {n: 1});
  await assert.rejects(readonly.compareAndSwap('doc', {}, c.token), /read-only/);
  assert.equal(s.summary().mutations, 0);
});

test('two independent concurrent creators and same-version updaters have exactly one winner', options, async () => {
  const s = new ObjectService();
  async function race(expected: Awaited<ReturnType<DocumentPublication['head']>>) {
    const left = stores(s).model, right = stores(s).model;
    const a = await left.prepare('doc', Buffer.from('a'), expected);
    const b = await right.prepare('doc', Buffer.from('b'), expected);
    const ready = barrier(); let arrivals = 0;
    s.beforePut = async key => {if (conditional(key)) {if (++arrivals === 2) ready.resolve(); await ready.promise;}};
    const results = await Promise.allSettled([left.publish(a), right.publish(b)]);
    s.beforePut = undefined;
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const rejected = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
    assert.ok(rejected.reason instanceof PublicationConflict);
    const winner = results.find(r => r.status === 'fulfilled') as PromiseFulfilledResult<any>;
    assert.deepEqual((await stores(s).model.head('doc'))?.value.pin, winner.value);
    return winner.value;
  }
  await race(null);
  await race(await stores(s).model.head('doc'));
  assert.equal(s.events.filter(e => conditional(e.key ?? '') && e.op === 'DeleteObjectCommand').length, 0);
});

test('staged revisions are invisible as current until the conditional commit', options, async () => {
  const s = new ObjectService(), m = stores(s).model;
  const plan = await m.prepare('doc', Buffer.from('staged'), null);
  const entered = barrier(), release = barrier();
  s.beforePut = async key => {if (conditional(key)) {entered.resolve(); await release.promise;}};
  const pending = m.publish(plan);
  await entered.promise;
  assert.equal(await stores(s).model.head('doc'), null);
  release.resolve(); await pending;
  s.beforePut = undefined;
  assert.equal((await stores(s).model.read((await m.head('doc'))!.value.pin)).toString(), 'staged');
});

test('failure before conditional persistence remains uncertain, then the SAME plan can safely commit', options, async () => {
  const s = new ObjectService(), m = stores(s).model;
  const plan = await m.prepare('doc', Buffer.from('value'), null);
  s.fault = {phase: 'before', matches: key => conditional(key)};
  await assert.rejects(m.publish(plan), error => error instanceof PublicationUncertain && error.recovery.status === 'not-observed');
  assert.equal(await m.head('doc'), null);
  assert.deepEqual(await stores(s).model.publish(structuredClone(plan)), plan.pin);
  assert.deepEqual(await stores(s).model.publish(plan), plan.pin);
});

test('lost acknowledgement after persistence reconciles as published', options, async () => {
  const s = new ObjectService(), m = stores(s).model;
  const plan = await m.prepare('doc', Buffer.from('value'), null);
  s.fault = {phase: 'after', matches: key => conditional(key)};
  assert.deepEqual(await m.publish(plan), plan.pin);
  assert.equal((await stores(s).model.reconcile(plan)).status, 'published');
});

test('SDK retry ending in 412 after a lost successful acknowledgement is not misreported as conflict', options, async () => {
  const s = new ObjectService();
  const client = {async send(command: any) {
    try {return await s.send(command);}
    catch (error) {
      if (error instanceof Error && error.name === 'InjectedLostAcknowledgement') return s.send(command);
      throw error;
    }
  }};
  const heads = new ConditionalRecordStore(new ConditionalS3Records(client, 'fixture', 'agentdb'), {
    namespace: 'workspace-a', collection: 'document-heads', readOnly: false,
  });
  const cells = new RevisionCells('workspace-a', prefix => new S3Backend({bucket: 'fixture', prefix, client: s as any}), 8192);
  const m = new DocumentPublication(heads, cells, cursorKey);
  const plan = await m.prepare('doc', Buffer.from('value'), null);
  s.fault = {phase: 'after', matches: key => conditional(key)};
  assert.deepEqual(await m.publish(plan), plan.pin);
  assert.deepEqual((await m.head('doc'))?.value.pin, plan.pin);
});

test('lost acknowledgement still reconciles after a different writer advances the head', options, async () => {
  const s = new ObjectService(), m = stores(s).model;
  const plan = await m.prepare('doc', Buffer.from('first'), null);
  s.fault = {phase: 'after', matches: key => conditional(key)};
  s.afterPut = async key => {
    if (!conditional(key)) return;
    s.afterPut = undefined;
    const other = stores(s).model;
    const next = await other.prepare('doc', Buffer.from('second'), await other.head('doc'));
    await other.publish(next);
  };
  assert.deepEqual(await m.publish(plan), plan.pin);
  assert.equal((await m.read((await m.head('doc'))!.value.pin)).toString(), 'second');
  assert.equal((await stores(s).model.reconcile(plan)).status, 'published');
});

test('paused stale writer cannot overwrite the winner or delete successor state', options, async () => {
  const s = new ObjectService(), m = stores(s).model;
  const initial = await m.prepare('doc', Buffer.from('base'), null); await m.publish(initial);
  const base = await m.head('doc');
  const stale = await m.prepare('doc', Buffer.from('stale'), base);
  const winner = await stores(s).model.prepare('doc', Buffer.from('winner'), base);
  const entered = barrier(), release = barrier();
  let paused = false;
  s.beforePut = async key => {
    if (conditional(key) && !paused) {paused = true; entered.resolve(); await release.promise;}
  };
  const waiting = m.publish(stale); const rejected = assert.rejects(waiting, PublicationConflict);
  await entered.promise;
  await stores(s).model.publish(winner);
  release.resolve(); await rejected; s.beforePut = undefined;
  assert.deepEqual((await stores(s).model.head('doc'))?.value.pin, winner.pin);
  assert.equal(s.events.filter(e => conditional(e.key ?? '') && e.op === 'DeleteObjectCommand').length, 0);
});

test('bounded retry ancestry returns continuation, and independent restore retains original receipt', options, async () => {
  const s = new ObjectService(), m = stores(s).model;
  const original = await m.prepare('doc', Buffer.from('original'), null); await m.publish(original);
  for (let i = 0; i < 5; i++) {
    const update = await m.prepare('doc', Buffer.from(`update-${i}`), await m.head('doc'));
    await m.publish(update);
  }
  const backup = new ObjectService(); backup.objects = s.backup();
  const restored = stores(backup).model;
  backup.events = [];
  const page = await restored.reconcile(original, undefined, 2);
  assert.equal(page.status, 'continue');
  assert.equal(backup.summary().mutations, 0);
  // One head GET + two selected commit-cell reads (4 requests each).
  assert.equal(backup.summary().requests, 9);
  assert.ok(backup.events.every(e => !e.key?.includes('.lock')));
  if (page.status !== 'continue') throw Error('Expected continuation');
  let cursor = page.cursor;
  for (let pages = 0; pages < 4; pages++) {
    const result = await restored.reconcile(original, cursor, 2);
    if (result.status === 'published') {assert.deepEqual(result.pin, original.pin); return;}
    if (result.status !== 'continue') throw Error('Lost accepted receipt');
    cursor = result.cursor;
  }
  throw Error('Recovery did not finish within tiny fixture history');
});

test('restore appends a new revision even for identical bytes; published reads survive object-map restore', options, async () => {
  const s = new ObjectService(), m = stores(s).model;
  const first = await m.prepare('doc', Buffer.from('same'), null); await m.publish(first);
  const second = await m.prepare('doc', await m.read(first.pin), await m.head('doc')); await m.publish(second);
  assert.notEqual(first.pin.cell, second.pin.cell);
  const backup = new ObjectService(); backup.objects = s.backup();
  assert.equal((await stores(backup).model.read(first.pin)).toString(), 'same');
  assert.equal((await stores(backup).model.read(second.pin)).toString(), 'same');
});

test('caller-forged continuation cannot turn a staged commit into a published receipt', options, async () => {
  const s = new ObjectService(), m = stores(s).model;
  const staged = await m.prepare('doc', Buffer.from('unpublished'), null);
  await assert.rejects(m.reconcile(staged, {next: staged.pin, proof: '0'.repeat(64)}), /Invalid recovery cursor/);
  const first = await m.prepare('doc', Buffer.from('first'), null); await m.publish(first);
  const second = await m.prepare('doc', Buffer.from('second'), await m.head('doc')); await m.publish(second);
  const page = await m.reconcile(first, undefined, 1);
  assert.equal(page.status, 'continue');
  if (page.status !== 'continue') throw Error('Expected continuation');
  await assert.rejects(m.reconcile(staged, page.cursor), /Invalid recovery cursor/);
  await assert.rejects(m.reconcile(first, {...page.cursor, next: staged.pin}), /Invalid recovery cursor/);
});

test('transport enforces streaming size limits, missing versions and storage failure distinction', options, async () => {
  const s = new ObjectService(), backend = new ConditionalS3Records(s, 'fixture', 'test');
  await backend.compareAndSwapBlob('x', Buffer.alloc(50), null);
  await assert.rejects(backend.readConditionalBlob('x', 10), /byte limit/);
  assert.equal(await backend.readConditionalBlob('missing', 10), null);
  s.fault = {phase: 'before', matches: () => true};
  await assert.rejects(backend.compareAndSwapBlob('x', Buffer.alloc(1), null), /Injected/);
  assert.equal(await backend.compareAndSwapBlob('x', Buffer.alloc(1), null), null);
  const noVersion = new ConditionalS3Records({async send() {return {}; }}, 'fixture', 'test');
  await assert.rejects(noVersion.compareAndSwapBlob('x', Buffer.alloc(1), null), /missing provider version/);
});

test('a valid predicate with a forged parent value cannot sever accepted history', options, async () => {
  const s = new ObjectService(), m = stores(s).model;
  const first = await m.prepare('doc', Buffer.from('first'), null); await m.publish(first);
  const second = await m.prepare('doc', Buffer.from('second'), await m.head('doc')); await m.publish(second);
  const actual = (await m.head('doc'))!;
  const forged = {...actual, value: {pin: first.pin}};
  const plan = await m.prepare('doc', Buffer.from('bad-parent'), forged);
  await assert.rejects(m.publish(plan), /Expected head value mismatch/);
  assert.deepEqual((await m.head('doc'))?.value.pin, second.pin);
  assert.equal((await m.reconcile(first)).status, 'published');
});
