import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {AgentDB, defineSchema} from '@backloghq/agentdb';
import {S3Backend} from '@backloghq/opslog-s3';
import {ObjectService} from './object-service.mts';
import {DocumentModel, digest} from './model.mts';

const dirs: string[] = [];
const results: {name: string; passed: boolean; evidence?: unknown; error?: string}[] = [];
const schema = () => defineSchema({name: 'resources', fields: {kind: {type: 'string'}, workspace: {type: 'string'}}, indexes: ['kind']});
async function open(objects: ObjectService, mode: 'memory' | 'disk' = 'memory', readOnly = false) {
  const dir = await mkdtemp(join(tmpdir(), 'nugs-doc-qualification-')); dirs.push(dir);
  const db = new AgentDB(dir, {backend: new S3Backend({bucket: 'disposable-fixture', prefix: 'qualification', client: objects as any}), storageMode: mode, readOnly, checkpointThreshold: Number.MAX_SAFE_INTEGER});
  const records = await db.collection(schema());
  return {db, records, model: new DocumentModel(records, 'synthetic-workspace')};
}
async function check(name: string, fn: () => Promise<unknown>) {
  try {const evidence = await fn(); results.push({name, passed: true, evidence});}
  catch (error) {results.push({name, passed: false, error: error instanceof Error ? error.message : String(error)});}
}
const clone = (objects: ObjectService) => {const copy = new ObjectService(); copy.objects = objects.backup(); return copy;};

try {
  await check('S3 fixture conditional writes and pagination oracle', async () => {
    const s = new ObjectService();
    const command = (name: string, input: any) => ({constructor: {name}, input});
    await s.send(command('PutObjectCommand', {Key: 'a', Body: 'one', IfNoneMatch: '*'}));
    await assert.rejects(s.send(command('PutObjectCommand', {Key: 'a', Body: 'two', IfNoneMatch: '*'})), /PreconditionFailed/);
    await assert.rejects(s.send(command('PutObjectCommand', {Key: 'a', Body: 'two', IfMatch: 'wrong'})), /PreconditionFailed/);
    await s.send(command('PutObjectCommand', {Key: 'a', Body: 'two', IfMatch: s.etag('a')}));
    for (let i = 0; i < 1002; i++) s.objects.set(`page/${String(i).padStart(4, '0')}`, Buffer.from('x'));
    const first = await s.send(command('ListObjectsV2Command', {Prefix: 'page/'}));
    const second = await s.send(command('ListObjectsV2Command', {Prefix: 'page/', ContinuationToken: first.NextContinuationToken}));
    assert.equal(first.Contents.length, 1000); assert.equal(second.Contents.length, 2);
    assert.equal(s.objects.get('a')!.toString(), 'two');
  });
  await check('Published insert is create-only (required primitive)', async () => {
    const s = new ObjectService(), x = await open(s);
    try {
      await x.records.insert({_id: 'immutable-response', body: 'original'});
      const attempt = await Promise.allSettled([x.records.insert({_id: 'immutable-response', body: 'replacement'})]);
      assert.equal(attempt[0].status, 'rejected', 'Duplicate insert accepted: a nugs create-only guard is required');
    } finally {await x.db.close();}
  });
  await check('Concurrent expectedVersion updates reject one stale mutation', async () => {
    const s = new ObjectService(), x = await open(s);
    try {
      await x.records.insert({_id: 'head', title: 'v1'});
      const updates = await Promise.allSettled(['A', 'B'].map(title => x.records.update({_id: 'head'}, {$set: {title}}, {expectedVersion: 1})));
      assert.equal(updates.filter(r => r.status === 'fulfilled').length, 1, 'Both callers passed expectedVersion=1 on one collection before queued writes');
    } finally {await x.db.close();}
  });
  await check('Single-owner serialized document mutations, conflicts, history and independent restore', async () => {
    const s = new ObjectService(), x = await open(s);
    await x.model.put('documents/design.md', 'v1', 'original');
    const attempts = await Promise.allSettled([x.model.put('documents/design.md', 'v2', 'changed', 'v1'), x.model.put('documents/design.md', 'v3', 'other', 'v1')]);
    assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
    const head = (await x.model.head('documents/design.md'))!;
    await assert.rejects(x.model.put('documents/design.md', 'create-again', 'bad'), /conflict/);
    await x.model.restore('documents/design.md', 'v1', 'restored', head.revision);
    assert.deepEqual((await x.model.history('documents/design.md')).revisions.map(r => r.content), ['original', 'changed', 'original']);
    assert.equal((await x.model.history('documents/design.md', 1)).nextRevision, head.revision);
    await assert.rejects(x.model.read('documents/design.md', 'missing'), /Missing/);
    await assert.rejects(new DocumentModel(x.records, 'other-workspace').read('documents/design.md', 'v1'), /Missing/);
    // Explicit immutable revision records must survive compaction; opslog undo/history alone is not used.
    await x.records.getStore().compact();
    await x.db.close();
    const restored = await open(clone(s), 'memory', true);
    assert.equal((await restored.model.read('documents/design.md', 'v1')).content, 'original');
    assert.equal((await restored.model.head('documents/design.md'))!.revision, 'restored');
    assert.equal((await restored.model.history('documents/design.md')).revisions.length, 3);
    await restored.db.close();
    return {scope: 'One domain queue and one live owner only; no distributed fencing claim'};
  });
  for (const phase of ['before', 'after'] as const) {
    await check(`Uncertain head WAL write (${phase} persistence): fresh read reconciles, owner refuses replay`, async () => {
      const s = new ObjectService(), x = await open(s);
      await x.model.put('documents/failure.md', 'old', 'old bytes');
      // Head data is in the real opslog WAL object; no library implementation is replaced.
      s.fault = {phase, matches: (key, b) => key.includes('/batch-') && b.toString().includes('"revision":"new"') && b.toString().includes('"kind":"head"')};
      await assert.rejects(x.model.put('documents/failure.md', 'new', 'new bytes', 'old'), /Injected/);
      await assert.rejects(x.model.put('documents/failure.md', 'another', 'blind retry', 'old'), /Owner retired/);
      await assert.rejects(x.model.head('documents/failure.md'), /Owner retired/);
      const fresh = await open(s, 'memory', true);
      const head = (await fresh.model.head('documents/failure.md'))!.revision;
      assert.equal(head, phase === 'after' ? 'new' : 'old');
      const history = (await fresh.model.history('documents/failure.md')).revisions;
      assert.equal(history.length, phase === 'after' ? 2 : 1, 'Unpublished staged revision must not enter published history');
      await fresh.db.close();
      // Deliberately do NOT close/compact the uncertain writer. Its disposable lock is isolated.
      return {freshHead: head, retiredOwnerNotCompacted: true};
    });
  }
  await check('Independent writer is excluded while lock remains valid', async () => {
    const s = new ObjectService(), x = await open(s);
    try {await assert.rejects(open(s), /locked/);} finally {await x.db.close();}
  });
  await check('Raw concurrent reads do not expose an unacknowledged WAL mutation', async () => {
    const s = new ObjectService(), x = await open(s);
    await x.records.insert({_id: 'r', title: 'durable'});
    let release!: () => void, entered!: () => void;
    const blocked = new Promise<void>(resolve => {release = resolve;});
    const started = new Promise<void>(resolve => {entered = resolve;});
    s.beforePut = async (key, b) => {
      if (key.includes('/batch-') && b.toString().includes('"title":"pending"')) {entered(); await blocked;}
    };
    const writing = x.records.upsert('r', {title: 'pending'});
    try {
      await started;
      const fresh = await open(s, 'memory', true);
      const durable = await fresh.records.findOne('r'), local = await x.records.findOne('r');
      await fresh.db.close();
      assert.equal(local?.title, durable?.title, 'Owner cache exposed pending mutation before WAL persistence; publication/read admission needs an explicit boundary');
    } finally {release(); await writing; await x.db.close();}
  });
  await check('Lease expiry and stale release cannot remove the successor lock', async () => {
    const s = new ObjectService();
    const backend = () => new S3Backend({bucket: 'disposable-fixture', prefix: 'leases', client: s as any, lockTtlMs: 1000});
    const a = backend(), b = backend(), c = backend();
    const old = await a.acquireLock();
    const key = 'leases/.lock', expired = JSON.parse(s.objects.get(key)!.toString());
    expired.timestamp = Date.now() - 2000; s.objects.set(key, Buffer.from(JSON.stringify(expired)));
    await b.acquireLock();
    await a.releaseLock(old);
    const attempt = await Promise.allSettled([c.acquireLock()]);
    assert.equal(attempt[0].status, 'rejected', 'Old holder deleted successor lock; ownership token/fencing and takeover recovery remain unqualified');
  });
  for (const mode of ['memory', 'disk'] as const) {
    await check(`${mode}: read-only close does not mutate durable objects`, async () => {
      const s = new ObjectService(), w = await open(s, mode);
      await w.records.insert({_id: 'r', kind: 'revision', content: 'retain'}); await w.db.close();
      const r = await open(s, mode, true); await r.records.findOne('r');
      s.events = []; await r.db.close();
      assert.equal(s.summary().mutations, 0, JSON.stringify(s.summary()));
    });
  }
  await check('Review request/form/draft/immutable response survives compaction and restore; production parser validation', async () => {
    const root = process.env.GITHUB_ULTIMATE_ROOT, expected = process.env.GITHUB_ULTIMATE_COMMIT;
    if (!root || !expected) throw Error('Provide explicit GITHUB_ULTIMATE_ROOT and exact GITHUB_ULTIMATE_COMMIT for production parser qualification');
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim(), expected);
    const {parseReviewRequest, parseReviewArtifact, validateReviewArtifact} = await import(pathToFileURL(join(root, 'src/review-protocol.ts')).href);
    const {parseRecord} = await import(pathToFileURL(join(root, 'src/protocol.ts')).href);
    const s = new ObjectService(), x = await open(s);
    const snapshot = 'a'.repeat(40); // Synthetic legacy snapshot; never a user-facing URL.
    const pin = async (resource: string, revision: string, content: string, parent?: string) => {
      await x.model.put(resource, revision, content, parent);
      const version = createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex');
      await x.model.createImmutable(`legacy-alias/${resource}/${version}/${snapshot}`, 'alias', JSON.stringify({resource, revision, version}));
      return {resource, version_kind: 'git-blob', version, snapshot};
    };
    const baseline = await pin('documents/design.md', 'doc-1', 'Original exact bytes');
    const target = await pin('documents/design.md', 'doc-2', 'Revised exact bytes', 'doc-1');
    const form = {format: 'standard', id: 'qualification_form', task_id: 'task-62a.1', title: 'Qualification fixture', goal: 'Preserve the original note against exact document revisions.', questions: [{type: 'textarea', id: 'additional_notes', title: 'Notes'}]};
    parseRecord(JSON.stringify(form));
    const dsl = await pin('review-requests/qualification/forms/qualification_form.json', 'form-1', JSON.stringify(form));
    const request = {kind: 'review-request', schema_version: 1, request_id: 'qualification', revision_id: 'request-1', workspace: 'synthetic-workspace', bead_id: 'task-62a.1', thread: 'threads/task-62a.1', title: 'Synthetic request', purpose: 'Exercise exact storage/validation.', question: 'Record a note against the pinned form.', status: 'published', change_kind: 'proposal', members: [{kind: 'document', id: 'design', label: 'Design', target, baseline}, {kind: 'form', id: 'decisions', label: 'Notes', bead_id: 'task-62a.1', form_id: form.id, dsl}]};
    parseReviewRequest(JSON.stringify(request));
    const requestPin = await pin('review-requests/qualification/request.json', 'request-1', JSON.stringify(request));
    const response = {kind: 'review-response', schema_version: 1, transport: 'workspace-resources', id: 'synthetic-response', request: {id: request.request_id, version: requestPin.version, snapshot}, reviewer: 'github:1', intent: 'feedback', forms: [{member_id: 'decisions', bead_id: 'task-62a.1', form_id: form.id, dsl, answers: {additional_notes: 'Original human note — retain exactly'}, intent: 'discussion'}], comments: [], progress: []};
    const draftResource = 'review-requests/qualification/drafts/1/request-1.json';
    await x.model.put(draftResource, 'draft-1', JSON.stringify({...response, kind: 'review-draft'}));
    const responseResource = 'review-requests/qualification/responses/synthetic-response.json';
    await x.model.createImmutable(responseResource, 'response-1', JSON.stringify(response));
    await x.model.createImmutable(responseResource, 'response-1', JSON.stringify(response));
    await assert.rejects(x.model.createImmutable(responseResource, 'response-1', '{}'), /identity conflict/);
    await x.model.put(draftResource, 'draft-2', '{"note":"later draft"}', 'draft-1');
    await x.records.getStore().compact(); await x.db.close();
    const r = await open(clone(s), 'memory', true);
    const resolve = async (p: any) => {
      const alias = JSON.parse((await r.model.read(`legacy-alias/${p.resource}/${p.version}/${p.snapshot}`, 'alias')).content);
      const content = (await r.model.read(alias.resource, alias.revision)).content;
      assert.equal(createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex'), p.version);
      return content;
    };
    const savedRequest = parseReviewRequest(await resolve(requestPin));
    const savedResponse = parseReviewArtifact((await r.model.read(responseResource, 'response-1')).content);
    await validateReviewArtifact(savedRequest, savedResponse, resolve);
    assert.equal(savedResponse.forms[0].answers.additional_notes, response.forms[0].answers.additional_notes);
    assert.equal(await resolve(baseline), 'Original exact bytes');
    assert.equal(await resolve(target), 'Revised exact bytes');
    await assert.rejects(resolve({...target, version: 'b'.repeat(40)}), /Missing/);
    await r.db.close();
    return {productionParserCommit: expected, legacyPinAliasesStoredInAgentDB: true, scope: 'Single owner, memory mode, synthetic reviewer and pins; not authentication/UI/dispatch acceptance'};
  });
  for (const mode of ['memory', 'disk'] as const) {
    const metrics: any[] = [];
    for (const count of [100, 1000, 10000]) {
      const s = new ObjectService(), w = await open(s, mode);
      await w.records.insertMany(Array.from({length: count}, (_, i) => ({_id: `revision-${i}`, kind: 'revision', content: 'x'.repeat(1024), sha256: digest('x'.repeat(1024))})));
      await w.db.close(); s.events = [];
      const start = performance.now(), r = await open(s, mode, true);
      const record = await r.records.findOne(`revision-${count - 1}`);
      assert.equal(record?.content, 'x'.repeat(1024));
      const cold = {...s.summary(), localElapsedMs: +(performance.now() - start).toFixed(2)};
      s.events = []; await r.records.findOne(`revision-${count - 1}`); const warm = s.summary();
      await r.db.close(); metrics.push({count, cold, warm});
    }
    await check(`${mode}: cold exact-read transfer is bounded independently of document count`, async () => {
      // Generous diagnostic constant-size bound; not a claimed product latency/bytes SLO.
      const ratio = metrics[2].cold.getBytes / metrics[0].cold.getBytes;
      assert.ok(ratio <= 2, `100→10000 documents GET-byte ratio=${ratio.toFixed(2)}; measurements=${JSON.stringify(metrics)}`);
      return metrics;
    });
    console.log(JSON.stringify({measurement: 'cold-and-warm-document-reads', mode, metrics}));
  }
} finally {await Promise.all(dirs.map(dir => rm(dir, {recursive: true, force: true})));}

console.log(JSON.stringify({scope: 'Pinned published AgentDB/opslog/S3 backend; deterministic S3 command service; fresh local directories; no live S3/R2, browser, authentication or workflow dispatch acceptance.', liveProviderConfigured: Boolean(process.env.QUALIFICATION_S3_BUCKET && process.env.QUALIFICATION_S3_PREFIX), results}, null, 2));
process.exitCode = results.every(r => r.passed) ? 0 : 2;
