import assert from 'node:assert/strict';
import {randomBytes, randomUUID, createHash} from 'node:crypto';
import {S3Client, GetObjectCommand, PutObjectCommand, ListObjectsV2Command, DeleteObjectCommand} from '@aws-sdk/client-s3';
import {S3Backend} from '@backloghq/opslog-s3';
import {ConditionalRecordStore} from '../../../agentdb-conditional-publication/src/conditional-records.ts';
import {ConditionalS3Records} from './conditional-s3.mts';
import {DocumentPublication, PublicationConflict, type PublicationPlan} from './publication.mts';
import {RevisionCells} from './revision-cells.mts';

// Run only through Varlock with the explicitly designated schema and --live.
// No env dumps, SDK error bodies, raw command inputs, tokens or endpoint logging.
if (!process.argv.includes('--live')) throw Error('Explicit --live is required');
const workspace = process.env.VK_WORKSPACE_ID;
if (!workspace || !/^[a-f0-9-]{36}$/.test(workspace)) throw Error('Expected VD workspace UUID');
const required = (name: string) => {const value = process.env[name]; if (!value) throw Error(`Missing ${name}`); return value;};
const bucket = required('S3_CACHE_BUCKET');
const endpoint = required('AWS_ENDPOINT_URL_S3');
const region = process.env.AWS_REGION ?? required('AWS_DEFAULT_REGION');
const credentials = {accessKeyId: required('AWS_ACCESS_KEY_ID'), secretAccessKey: required('AWS_SECRET_ACCESS_KEY')};
const runId = randomUUID();
const prefix = `workspaces/${workspace}/documents/qualification/task-62a.10/${runId}/`;
const original = prefix + 'source/';
const restored = prefix + 'restore/';
const cursorKey = randomBytes(32); // Ephemeral fixture only, never printed or persisted.
const summary = {runId, workspace, prefix, providerKind: new URL(endpoint).hostname.endsWith('.r2.cloudflarestorage.com') ? 'r2' : 's3-compatible',
  requests: 0, putBytes: 0, getBytes: 0, cleanupDeleted: 0, cleanupRemaining: -1, maxConcurrentPublicationCalls: 2};
const results: Array<{name: string; passed: boolean; milliseconds: number; evidence?: unknown; error?: {name: string; status?: number}}> = [];
const clients: S3Client[] = [];
const budget = AbortSignal.timeout(150_000);
function client() {
  const value = new S3Client({endpoint, region, credentials, maxAttempts: 2,
    forcePathStyle: /^(true|1)$/i.test(process.env.S3_CACHE_PATH_STYLE ?? ''),
    requestHandler: {connectionTimeout: 3000, requestTimeout: 12_000},
  });
  if (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET) {
    value.middlewareStack.add(next => async args => {
      const request = args.request as {headers: Record<string, string>};
      request.headers['CF-Access-Client-Id'] = process.env.CF_ACCESS_CLIENT_ID!;
      request.headers['CF-Access-Client-Secret'] = process.env.CF_ACCESS_CLIENT_SECRET!;
      return next(args);
    }, {step: 'build', name: 'qualificationCloudflareAccess'});
  }
  clients.push(value);
  return value;
}
function scoped(raw: S3Client, abort = budget) {
  return {async send(command: any): Promise<any> {
    const input = command.input;
    const key = input.Key ?? input.Prefix;
    if (typeof key !== 'string' || !key.startsWith(prefix) || input.Bucket !== bucket) throw Error('Request escaped qualification scope');
    summary.requests++;
    if (input.Body) summary.putBytes += Buffer.byteLength(input.Body);
    const result = await raw.send(command, {abortSignal: abort}) as any;
    // Count declared response object bytes, not HTTP/TLS/list metadata or retries.
    if (command instanceof GetObjectCommand) summary.getBytes += result.ContentLength ?? 0;
    return result;
  }};
}
const a = scoped(client()), b = scoped(client());
function model(transport: {send(command: any): Promise<any>}, root = original) {
  const heads = new ConditionalRecordStore(new ConditionalS3Records(transport, bucket, root), {
    namespace: workspace!, collection: 'document-heads', readOnly: false,
  });
  const cells = new RevisionCells(workspace!, cell => new S3Backend({bucket, prefix: root + cell, client: transport as any}), 8192);
  return new DocumentPublication(heads, cells, cursorKey);
}
async function check(name: string, work: () => Promise<unknown>) {
  const started = performance.now();
  try {
    const evidence = await work();
    results.push({name, passed: true, milliseconds: Math.round(performance.now() - started), evidence});
  } catch (error: any) {
    results.push({name, passed: false, milliseconds: Math.round(performance.now() - started),
      error: {name: error?.name ?? 'Error', status: error?.$metadata?.httpStatusCode}});
    throw error;
  }
}
async function keys(transport: typeof a, root: string) {
  const found: string[] = []; let token: string | undefined;
  do {
    const page = await transport.send(new ListObjectsV2Command({Bucket: bucket, Prefix: root, MaxKeys: 100, ContinuationToken: token}));
    for (const item of page.Contents ?? []) {
      if (!item.Key?.startsWith(root)) throw Error('List escaped qualification root');
      found.push(item.Key);
      if (found.length > 160) throw Error('Tiny fixture object budget exceeded');
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return found;
}
let first!: PublicationPlan, latest!: PublicationPlan;
try {
  await check('real provider exclusive-create, conditional-update, strong-read and byte-cap primitives', async () => {
    const path = original + 'transport-oracle.json';
    const put = (body: string, expected: string | null) => a.send(new PutObjectCommand({Bucket: bucket, Key: path, Body: body,
      ...(expected === null ? {IfNoneMatch: '*'} : {IfMatch: expected})}));
    const first = await put('first', null);
    assert.ok(first.ETag);
    await assert.rejects(put('duplicate', null), (error: any) => error?.$metadata?.httpStatusCode === 412);
    await assert.rejects(put('stale', '"not-current"'), (error: any) => error?.$metadata?.httpStatusCode === 412);
    await put('second', first.ETag);
    const response = await b.send(new GetObjectCommand({Bucket: bucket, Key: path}));
    assert.equal(await response.Body.transformToString(), 'second');
    const bounded = new ConditionalS3Records(b, bucket, original);
    await assert.rejects(bounded.readConditionalBlob('transport-oracle.json', 2), /byte limit/);
    return {exclusiveCreate: true, conditionalUpdate: true, freshIndependentClientRead: true};
  });
  await check('two independent document creators publish exactly one head', async () => {
    const left = model(a), right = model(b);
    const candidates = await Promise.all([left.prepare('fixture.md', Buffer.from('left'), null), right.prepare('fixture.md', Buffer.from('right'), null)]);
    const settled = await Promise.allSettled([left.publish(candidates[0]), right.publish(candidates[1])]);
    assert.equal(settled.filter(x => x.status === 'fulfilled').length, 1);
    const winner = settled.findIndex(x => x.status === 'fulfilled');
    assert.ok((settled[1 - winner] as PromiseRejectedResult).reason instanceof PublicationConflict);
    first = candidates[winner]; latest = first;
    assert.deepEqual((await model(b).head('fixture.md'))?.value.pin, first.pin);
    return {winnerCount: 1};
  });
  await check('same-version updaters have one winner and stale replay cannot overwrite it', async () => {
    const current = await model(a).head('fixture.md');
    const candidates = await Promise.all([model(a).prepare('fixture.md', Buffer.from('update-left'), current),
      model(b).prepare('fixture.md', Buffer.from('update-right'), current)]);
    const settled = await Promise.allSettled(candidates.map((plan, i) => model(i === 0 ? a : b).publish(plan)));
    assert.equal(settled.filter(x => x.status === 'fulfilled').length, 1);
    const winner = settled.findIndex(x => x.status === 'fulfilled'); latest = candidates[winner];
    assert.ok((settled[1 - winner] as PromiseRejectedResult).reason instanceof PublicationConflict);
    await assert.rejects(model(b).publish(candidates[1 - winner]), PublicationConflict);
    assert.deepEqual((await model(a).head('fixture.md'))?.value.pin, latest.pin);
    return {winnerCount: 1, staleReplayRejected: true};
  });
  await check('actual commit with an injected lost acknowledgement reconciles after another update', async () => {
    const plan = await model(a).prepare('fixture.md', Buffer.from('ack-lost'), await model(a).head('fixture.md'));
    // Retain the fixture plan remotely BEFORE publication; no credentials/key in it.
    await a.send(new PutObjectCommand({Bucket: bucket, Key: original + 'retained-plan.json', Body: JSON.stringify(plan), IfNoneMatch: '*'}));
    let injected = false;
    const loseAck = {async send(command: any) {
      const result = await a.send(command);
      if (!injected && command instanceof PutObjectCommand && command.input.Key?.includes('/conditional/')) {
        injected = true;
        const other = model(b);
        latest = await other.prepare('fixture.md', Buffer.from('after-ack-lost'), await other.head('fixture.md'));
        await other.publish(latest);
        throw Object.assign(new Error('Injected after real provider success'), {name: 'InjectedLostAcknowledgement'});
      }
      return result;
    }};
    assert.deepEqual(await model(loseAck).publish(plan), plan.pin);
    assert.equal((await model(b).read((await model(b).head('fixture.md'))!.value.pin)).toString(), 'after-ack-lost');
    const retained = await b.send(new GetObjectCommand({Bucket: bucket, Key: original + 'retained-plan.json'}));
    assert.equal((await model(b).reconcile(JSON.parse(await retained.Body.transformToString()))).status, 'published');
    return {fault: 'client-side loss AFTER actual successful PUT; not provider outage',laterUpdateRetained: true};
  });
  await check('quiesced provider object copy restores current and exact historical bytes with bounded recovery', async () => {
    // No writers run during enumeration/copy. This is not an online backup protocol.
    const sourceKeys = await keys(a, original); let bytes = 0;
    for (const key of sourceKeys) {
      if (/\/(\.lock|\.compact-lock)$/.test(key)) continue;
      const response = await a.send(new GetObjectCommand({Bucket: bucket, Key: key}));
      const content = Buffer.from(await response.Body.transformToByteArray());
      assert.ok(content.length <= 16384);
      bytes += content.length;
      assert.ok(bytes <= 256 * 1024);
      await b.send(new PutObjectCommand({Bucket: bucket, Key: restored + key.slice(original.length), Body: content, IfNoneMatch: '*'}));
    }
    const fresh = model(b, restored);
    assert.deepEqual((await fresh.head('fixture.md'))?.value.pin, latest.pin);
    const latestBytes = await fresh.read(latest.pin), oldBytes = await fresh.read(first.pin);
    assert.equal(latestBytes.toString(), 'after-ack-lost');
    assert.ok(['left', 'right'].includes(oldBytes.toString()));
    const page = await fresh.reconcile(first, undefined, 1);
    assert.equal(page.status, 'continue');
    assert.ok(page.status === 'continue');
    const next = await model(a, restored).reconcile(first, page.cursor, 4);
    assert.equal(next.status, 'published');
    return {copiedObjects: sourceKeys.length, copiedBytes: bytes, historicalSha256: createHash('sha256').update(oldBytes).digest('hex'),
      latestSha256: createHash('sha256').update(latestBytes).digest('hex'), quiescedCopy: true};
  });
} catch {
  process.exitCode = 2;
} finally {
  // Fresh short cleanup budget, even if the probe exhausted its I/O deadline.
  const cleanup = scoped(client(), AbortSignal.timeout(40_000));
  try {
    for (const key of await keys(cleanup, prefix)) {
      await cleanup.send(new DeleteObjectCommand({Bucket: bucket, Key: key}));
      summary.cleanupDeleted++;
    }
    summary.cleanupRemaining = (await keys(cleanup, prefix)).length;
    if (summary.cleanupRemaining) process.exitCode = 2;
  } catch (error: any) {
    process.exitCode = 2;
    results.push({name: 'scoped cleanup', passed: false, milliseconds: 0,
      error: {name: error?.name ?? 'Error', status: error?.$metadata?.httpStatusCode}});
  }
  for (const value of clients) value.destroy();
  console.log(JSON.stringify({summary, results, passed: results.filter(x => x.passed).length,
    failed: results.filter(x => !x.passed).length, sourceApi: 'unreleased AgentDB proposal', productionCutover: false}, null, 2));
}
