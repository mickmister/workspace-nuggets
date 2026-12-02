import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {S3Client, ListObjectsV2Command, DeleteObjectCommand} from '@aws-sdk/client-s3';
import {S3Backend} from '@backloghq/opslog-s3';
import {ConditionalRecordStore} from '../../../agentdb-conditional-publication/src/conditional-records.ts';
import {ReviewService, reviewPiTool, type ReviewContext} from '../../packages/reviews/src/index.ts';
import {ConditionalS3Records} from './conditional-s3.mts';
import {RevisionCells} from './revision-cells.mts';
import {reviewStore} from './review-store.mts';

if (!process.argv.includes('--live')) throw Error('Explicit --live required');
const required = (key: string) => {const value = process.env[key]; if (!value) throw Error(`Missing ${key}`); return value;};
const workspace = required('VK_WORKSPACE_ID');
if (!/^[a-f0-9-]{36}$/.test(workspace)) throw Error('Expected workspace UUID');
const bucket = required('S3_CACHE_BUCKET'), endpoint = required('AWS_ENDPOINT_URL_S3');
const runId = randomUUID(), prefix = `workspaces/${workspace}/documents/qualification/task-62a.11/${runId}/`;
const client = new S3Client({endpoint, region: process.env.AWS_REGION ?? required('AWS_DEFAULT_REGION'), maxAttempts: 2,
  credentials: {accessKeyId: required('AWS_ACCESS_KEY_ID'), secretAccessKey: required('AWS_SECRET_ACCESS_KEY')},
  forcePathStyle: /^(true|1)$/i.test(process.env.S3_CACHE_PATH_STYLE ?? ''),
  requestHandler: {connectionTimeout: 3000, requestTimeout: 10000},
});
const summary = {runId, prefix, requests: 0, deleted: 0, remaining: -1, passed: false};
function transport(signal: AbortSignal) {
  return {async send(command: any): Promise<any> {
    const key = command.input.Key ?? command.input.Prefix;
    if (command.input.Bucket !== bucket || typeof key !== 'string' || !key.startsWith(prefix)) throw Error('Request escaped review fixture scope');
    summary.requests++;
    return client.send(command, {abortSignal: signal});
  }};
}
const parserPath = '../../../../github-ultimate/src/protocol.ts';
const {parseRecord} = await import(parserPath);
const signal = AbortSignal.timeout(90000), io = transport(signal);
const cells = () => new RevisionCells(workspace, path => new S3Backend({bucket, prefix: prefix + path, client: io as any}), 64000);
const store = () => reviewStore(cells(), new ConditionalRecordStore(new ConditionalS3Records(io, bucket, prefix), {
  namespace: workspace, collection: 'review-publications', readOnly: false,
}));
const ctx: ReviewContext = {workspace, actor: 'qualification:author', canRead: true, canPublish: true,
  authorizeReviewer: () => false,
  validateForm(text, id) {const form = parseRecord(text); assert.equal(form.format, 'standard'); assert.equal(form.id, id);},
};
try {
  const first = await cells().put('threads/fixture/a.md', Buffer.from('First native review document'));
  const second = await cells().put('threads/fixture/b.md', Buffer.from('Second native review document'));
  const form = await cells().put('threads/fixture/form.json', Buffer.from(JSON.stringify({format: 'standard', id: 'native_review',
    title: 'Native review fixture', questions: [{type: 'textarea', id: 'additional_notes', title: 'Notes'}]})));
  const input = {requestId: 'native-review-fixture', title: 'Two documents and a form', purpose: 'Tiny native review publication witness', question: 'What should change?',
    members: [{id: 'first', label: 'First', kind: 'document', target: first}, {id: 'second', label: 'Second', kind: 'document', target: second, baseline: first},
      {id: 'form', label: 'Questions', kind: 'form', form_id: 'native_review', dsl: form}]};
  const service = new ReviewService(store(), ctx);
  const tool = reviewPiTool((args, signal) => service.publish(args, signal));
  const result = await tool.execute('fixture-call', input, signal);
  assert.equal(result.structuredContent.task.status, 'not-requested');
  const fresh = new ReviewService(store(), ctx);
  const opened = await fresh.open(result.structuredContent.request, signal);
  assert.equal(opened.schema_version, 3); assert.equal(opened.members.length, 3);
  assert.deepEqual(await fresh.publish(input, signal), result.structuredContent);
  assert.equal(new TextDecoder().decode(await store().read(first, signal)), 'First native review document');
  assert.equal(new TextDecoder().decode(await store().read(second, signal)), 'Second native review document');
  summary.passed = true;
} catch (error: any) {
  console.log(JSON.stringify({error: {name: error?.name ?? 'Error', status: error?.$metadata?.httpStatusCode}}));
  process.exitCode = 2;
} finally {
  const cleanup = transport(AbortSignal.timeout(30000));
  try {
    const page = await cleanup.send(new ListObjectsV2Command({Bucket: bucket, Prefix: prefix, MaxKeys: 80}));
    if (page.IsTruncated) throw Error('Tiny review fixture inventory exceeded');
    for (const item of page.Contents ?? []) {
      await cleanup.send(new DeleteObjectCommand({Bucket: bucket, Key: item.Key})); summary.deleted++;
    }
    const rest = await cleanup.send(new ListObjectsV2Command({Bucket: bucket, Prefix: prefix, MaxKeys: 1}));
    summary.remaining = rest.Contents?.length ?? 0;
    if (summary.remaining) process.exitCode = 2;
  } catch {process.exitCode = 2;}
  client.destroy(); console.log(JSON.stringify({...summary, browserModelRun: false, realBacklogTaskOnProvider: false, productionCutover: false}));
}
