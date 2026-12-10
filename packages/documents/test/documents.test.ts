import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DocumentService, DocumentError, bounds, type WriteResult, type DocumentView} from '../src/index.ts';
import {documentDefinitions, invokeDocument} from '../src/definitions.ts';
import {MemoryStorage} from './fixture.ts';

const context = {workspace: 'ws-test', actor: 'alice', canRead: true, canWrite: true};
const setup = () => {const store = new MemoryStorage(); return {store, service: new DocumentService(store, context)};};
const input = (documentId = randomUUID(), operationId = 'create') => ({documentId, operationId,
  expectedRevision: null as string | null, path: 'projects/design.md', text: '\ufeff# Design\r\né e\u0301 🙂\n\n', tasks: [] as {system: string; id: string}[]});
const published = (r: WriteResult): DocumentView => {assert.equal(r.status, 'published'); if (r.status !== 'published') throw Error('Not published'); return r.document;};
const code = (expected: DocumentError['code']) => (e: unknown) => e instanceof DocumentError && e.code === expected;

test('taskless Markdown, rename and exact pinned history preserve stable identity and byte distinctions', async () => {
  const {service, store} = setup(), a = input();
  const first = published(await service.write(a));
  assert.deepEqual(first.tasks, []);
  const renamed = published(await service.write({...a, operationId: 'rename', expectedRevision: first.revisionId,
    path: 'archive/moved.md', tasks: [{system: 'backloghq', id: 'task-1'}]}));
  assert.equal(renamed.documentId, first.documentId);
  assert.notEqual(renamed.revisionId, first.revisionId);
  assert.equal(renamed.contentDigest, first.contentDigest);
  assert.equal((await service.read(a.documentId, first.revisionId)).path, a.path);
  assert.equal((await service.read(a.documentId)).text, a.text);
  assert.equal((await service.history(a.documentId, undefined, 1)).nextRevision, first.revisionId);
  assert.equal('text' in (await service.history(a.documentId)).items[0], false);
  assert.equal((await service.history(a.documentId, first.revisionId, 1)).items[0].revisionId, first.revisionId);
  const original = await new DocumentService(store, context).read(a.documentId, first.revisionId);
  assert.deepEqual(Buffer.from(original.text), Buffer.from(a.text));
  assert(!original.text.includes('nugs-document-v1'));
});

test('two independent writers: one create and one same-base update win, stale and equal-content ABA reject', async () => {
  const {store, service} = setup(), second = new DocumentService(store, context), a = input();
  const creates = await Promise.all([service.write(a), second.write({...a, operationId: 'other-create', text: 'B'})]);
  assert.deepEqual(creates.map(r => r.status).sort(), ['conflict', 'published']);
  const first = await service.read(a.documentId);
  const changes = await Promise.all([
    service.write({...a, expectedRevision: first.revisionId, operationId: 'update-A', text: 'X'}),
    second.write({...a, expectedRevision: first.revisionId, operationId: 'update-B', text: 'Y'}),
  ]);
  assert.deepEqual(changes.map(r => r.status).sort(), ['conflict', 'published']);
  const now = await service.read(a.documentId);
  const back = published(await service.write({...a, operationId: 'return', expectedRevision: now.revisionId, text: first.text}));
  assert.equal(back.contentDigest, first.contentDigest);
  assert.notEqual(back.revisionId, first.revisionId);
  assert.equal((await service.write({...a, operationId: 'stale', expectedRevision: first.revisionId})).status, 'conflict');
});

test('duplicate operations share one published logical revision and changed inputs or actor fail', async () => {
  const {store, service} = setup(), a = input();
  const both = await Promise.all([service.write(a), new DocumentService(store, context).write(a)]);
  assert.equal(published(both[0]).revisionId, published(both[1]).revisionId);
  assert.equal((await service.history(a.documentId)).items.length, 1);
  const writes = store.writes;
  assert.equal(published(await new DocumentService(store, context).write(a)).revisionId, published(both[0]).revisionId);
  assert.equal(store.writes, writes);
  await assert.rejects(service.write({...a, text: 'changed'}), code('CONFLICT'));
  await assert.rejects(new DocumentService(store, {...context, actor: 'bob'}).write(a), code('CONFLICT'));
});

test('lost head acknowledgement after a later update is recovered through immutable history without head replay', async () => {
  const {store, service} = setup(), a = input();
  store.afterCas = async (key, value) => {
    if (key !== `documents/${a.documentId}`) return;
    store.afterCas = undefined;
    await new DocumentService(store, context).write({...a, operationId: 'later', expectedRevision: value.pointer.revisionId, text: 'later'});
    throw Error('Lost acknowledgement after publication and subsequent update');
  };
  const result = published(await service.write(a));
  assert.equal(result.text, a.text);
  assert.equal((await service.read(a.documentId)).text, 'later');
  const writes = store.writes;
  assert.equal(published(await new DocumentService(store, context).write(a)).revisionId, result.revisionId);
  assert.equal(store.writes, writes + 1); // only the still-pending operation receipt is repaired
  assert.equal((await service.history(a.documentId)).items.length, 2);
});

test('receipt loss, uncertain admission and orphaned staging survive restart with one logical publication', async () => {
  const {store, service} = setup(), a = input();
  store.afterCas = async (key, value) => {
    if (key.includes('document-writes/') && value.state === 'published') {store.afterCas = undefined; throw Error('Receipt acknowledgement lost');}
  };
  const first = published(await service.write(a));
  assert.equal(published(await new DocumentService(store, context).write(a)).revisionId, first.revisionId);
  const b = input(); store.stageFailure = true;
  await assert.rejects(service.write(b), /staging acknowledgement/);
  assert.equal((await service.reconcile(b.documentId, b.operationId)).status, 'pending');
  published(await new DocumentService(store, context).write(b));
  assert.equal((await service.history(b.documentId)).items.length, 1);
  const c = input();
  store.afterCas = async (key, value) => {
    if (key.includes(c.documentId) && value.state === 'prepared') {store.afterCas = undefined; throw Error('Admission acknowledgement lost');}
  };
  published(await service.write(c));
});

test('head failure before mutation remains pending; same operation retries only its original predicate', async () => {
  const {store, service} = setup(), a = input();
  store.beforeCas = async key => {
    if (key === `documents/${a.documentId}`) {store.beforeCas = undefined; throw Error('Before head PUT');}
  };
  assert.equal((await service.write(a)).status, 'pending');
  published(await new DocumentService(store, context).write(a));
  assert.equal((await service.history(a.documentId)).items.length, 1);
});

test('interrupted losing operation reconciles as conflict after another writer wins', async () => {
  const {store, service} = setup(), a = input();
  store.beforeCas = async key => {
    if (key === `documents/${a.documentId}`) {store.beforeCas = undefined; throw Error('Interrupted before publication');}
  };
  assert.equal((await service.write(a)).status, 'pending');
  published(await service.write({...a, operationId: 'winner', text: 'winner'}));
  const writes = store.writes;
  assert.equal((await new DocumentService(store, context).reconcile(a.documentId, a.operationId)).status, 'conflict');
  assert.equal(store.writes, writes);
  assert.equal((await service.write(a)).status, 'conflict');
  assert.equal((await service.read(a.documentId)).text, 'winner');
});

test('explicit byte and revision ceilings do not prune history or permit silent overflow', {timeout: 60000}, async () => {
  const {store, service} = setup(), a = input();
  let last = published(await service.write({...a, text: 'x'.repeat(bounds.contentBytes)}));
  for (let i = 2; i <= bounds.revisions; i++) last = published(await service.write({...a,
    operationId: `revision-${i}`, expectedRevision: last.revisionId, text: String(i)}));
  const writes = store.writes;
  await assert.rejects(service.write({...a, operationId: 'overflow', expectedRevision: last.revisionId}), code('LIMIT'));
  assert.equal(store.writes, writes);
  const original = await service.history(a.documentId, undefined, 16);
  assert.equal(original.items.length, 16);
  assert.equal((await service.read(a.documentId)).sequence, bounds.revisions);
  const first: any = [...store.records.values()].find((r: any) => r.value.operationId === 'create')!.value;
  assert.equal((await service.read(a.documentId, first.revisionId)).text.length, bounds.contentBytes);
});

test('authorization, scope, cancellation, invalid UTF8 and bounds fail without head effects; unavailability is not absence', async () => {
  const {store, service} = setup(), a = input();
  await assert.rejects(new DocumentService(store, {...context, canWrite: false}).write(a), code('DENIED'));
  await assert.rejects(service.write({...a, text: '\ud800'}));
  await assert.rejects(service.write({...a, text: 'x'.repeat(bounds.contentBytes + 1)}));
  await assert.rejects(service.write({...a, path: '../escape'}));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(service.write(a, controller.signal));
  assert.equal(store.records.size, 0);
  store.readFailure = true;
  await assert.rejects(service.write(a), /unavailable/);
  assert.equal(store.records.size, 0);
  store.readFailure = false; published(await service.write(a));
  await assert.rejects(new DocumentService(store, {...context, workspace: 'another'}).read(a.documentId), code('CORRUPT'));
  await assert.rejects(service.read(a.documentId, randomUUID()), code('NOT_FOUND'));
  await assert.rejects(service.history(a.documentId, undefined, 17), code('LIMIT'));
});

test('corrupt snapshot bytes and broken parent chains fail closed', async () => {
  const {store, service} = setup(), a = input(); published(await service.write(a));
  const head: any = store.records.get(`documents/${a.documentId}`)!.value;
  store.cells.set(head.pointer.cell.cell, new TextEncoder().encode('corrupt'));
  await assert.rejects(service.read(a.documentId), /Corrupt/);
  const b = input(); published(await service.write(b));
  (store.records.get(`documents/${b.documentId}`)!.value as any).sequence = 2;
  await assert.rejects(service.history(b.documentId), code('CORRUPT'));
  const c = input(); published(await service.write(c));
  store.records.delete(`documents/${c.documentId}`);
  await assert.rejects(service.reconcile(c.documentId, c.operationId), code('CORRUPT'));
});

test('a published receipt without its immutable pin is corruption, not a pending operation', async () => {
  const {store, service} = setup(), a = input();
  published(await service.write(a));
  const receipt: any = store.records.get(`document-writes/${a.documentId}/${a.operationId}`)!.value;
  delete receipt.pin;
  await assert.rejects(service.reconcile(a.documentId, a.operationId), code('CORRUPT'));
  await assert.rejects(service.write(a), code('CORRUPT'));
});

test('a delayed staging attempt loses its pin CAS and reuses the winning pin after publication', async () => {
  const {store, service} = setup(), a = input();
  let release!: () => void, staged!: () => void;
  const paused = new Promise<void>(resolve => {release = resolve;});
  const ready = new Promise<void>(resolve => {staged = resolve;});
  const stage = store.stage.bind(store);
  let first = true;
  store.stage = async (...args) => {
    const cell = await stage(...args);
    if (first) {first = false; staged(); await paused;}
    return cell;
  };
  const delayed = service.write(a);
  await ready;
  let winner: DocumentView;
  try {winner = published(await new DocumentService(store, context).write(a));}
  finally {release();}
  const result = published(await delayed);
  assert.deepEqual(result, winner!);
  assert.equal(store.cells.size, 2); // the delayed attempt's cell is an orphan
  const receipt: any = store.records.get(`document-writes/${a.documentId}/${a.operationId}`)!.value;
  const head: any = store.records.get(`documents/${a.documentId}`)!.value;
  assert.deepEqual(receipt.pin, head.pointer);
  assert.equal(receipt.state, 'published');
  assert.equal((await service.history(a.documentId)).items.length, 1);
});

test('cancellation cannot rule out a still-in-flight host head CAS; read-only reconciliation recovers it', async () => {
  const {store, service} = setup(), a = input(), controller = new AbortController();
  const cas = store.compareAndSwap.bind(store);
  let release!: () => void, started!: () => void;
  const paused = new Promise<void>(resolve => {release = resolve;});
  const ready = new Promise<void>(resolve => {started = resolve;});
  let completion: Promise<unknown> | undefined;
  store.compareAndSwap = async (key, value, version, signal) => {
    if (key !== `documents/${a.documentId}`) return cas(key, value, version, signal);
    signal.throwIfAborted(); started();
    // Model an older host that rejects on cancellation but cannot cancel its PUT.
    completion = paused.then(() => cas(key, value, version, new AbortController().signal));
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
    throw Error('unreachable');
  };
  const attempt = service.write(a, controller.signal);
  await ready; controller.abort();
  try {assert.equal((await attempt).status, 'pending');}
  finally {release();}
  // The scheduled host CAS is now applied, despite the already-aborted caller.
  await completion;
  const writes = store.writes;
  assert.equal((await new DocumentService(store, context).reconcile(a.documentId, a.operationId)).status, 'published');
  assert.equal(store.writes, writes);
  assert.equal((await service.history(a.documentId)).items.length, 1);
});

test('actual Devframe invocation uses one shared service and rejects unknown/schema-invalid input', async () => {
  const {service} = setup(), ctx = {service, signal: new AbortController().signal}, a = input();
  assert.equal(documentDefinitions.length, 4);
  const result: any = await invokeDocument(ctx, 'document_write', a);
  const revision = result.result.document.revisionId;
  const read: any = await invokeDocument(ctx, 'document_read', {documentId: a.documentId, revisionId: revision});
  assert.equal(read.document.text, a.text);
  const receipt: any = await invokeDocument(ctx, 'document_reconcile', {documentId: a.documentId, operationId: a.operationId});
  assert.equal(receipt.result.status, 'published');
  await assert.rejects(invokeDocument(ctx, 'document_write', {...a, credentials: 'not-allowed'}));
  await assert.rejects(invokeDocument(ctx, 'missing', {}));
});
