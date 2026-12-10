import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DocumentService, bindDocumentStorage, type WriteResult} from '../src/index.ts';

const root = process.env.NUGS_DOCUMENTS_QUALIFICATION_ROOT;
test('disposable live provider: document race, rename, exact revisions and lost acknowledgement',
  {skip: !root || process.env.NUGS_DOCUMENTS_LIVE_QUALIFICATION !== '1', timeout: 150000}, async () => {
    const req = createRequire(resolve(root!, 'package.json'));
    const load = (path: string) => import(pathToFileURL(resolve(root!, path)).href);
    const [{RevisionCells}, {ConditionalS3Records}, {ConditionalRecordStore}, {S3Backend}, sdk] = await Promise.all([
      load('revision-cells.mts'), load('conditional-s3.mts'), load('../../../agentdb-conditional-publication/src/conditional-records.ts'),
      import(pathToFileURL(req.resolve('@backloghq/opslog-s3')).href), import(pathToFileURL(req.resolve('@aws-sdk/client-s3')).href),
    ]);
    const required = (name: string) => {const value = process.env[name]; if (!value) throw Error(`Missing ${name}`); return value;};
    const workspace = required('VK_WORKSPACE_ID');
    assert.match(workspace, /^[a-f0-9-]{36}$/);
    const runId = randomUUID(), prefix = `workspaces/${workspace}/documents/qualification/task-62a.15/${runId}/`;
    const bucket = required('S3_CACHE_BUCKET'), endpoint = required('AWS_ENDPOINT_URL_S3');
    const budget = AbortSignal.timeout(90000);
    const summary = {runId, prefix, provider: new URL(endpoint).hostname.endsWith('.r2.cloudflarestorage.com') ? 'r2' : 's3-compatible',
      requests: 0, putBytes: 0, getBytes: 0, cleanupDeleted: 0, cleanupRemaining: -1, passed: false};
    const clients = [0, 1].map(() => new sdk.S3Client({endpoint, region: process.env.AWS_REGION ?? required('AWS_DEFAULT_REGION'),
      credentials: {accessKeyId: required('AWS_ACCESS_KEY_ID'), secretAccessKey: required('AWS_SECRET_ACCESS_KEY')},
      maxAttempts: 2, forcePathStyle: /^(true|1)$/i.test(process.env.S3_CACHE_PATH_STYLE ?? ''),
      requestHandler: {connectionTimeout: 3000, requestTimeout: 12000}}));
    let loseHeadReply = false;
    const scoped = (raw: any, signal = budget) => ({async send(command: any) {
      const key = command.input.Key ?? command.input.Prefix;
      if (command.input.Bucket !== bucket || typeof key !== 'string' || !key.startsWith(prefix)) throw Error('Qualification scope escape');
      if (++summary.requests > (signal === budget ? 700 : 900)) throw Error('Qualification request budget exceeded');
      if (command.input.Body) summary.putBytes += Buffer.byteLength(command.input.Body);
      const result = await raw.send(command, {abortSignal: signal});
      if (command.constructor.name === 'GetObjectCommand') summary.getBytes += result.ContentLength ?? 0;
      if (loseHeadReply && command.constructor.name === 'PutObjectCommand' && Buffer.from(command.input.Body).toString().includes('"pointer"')) {
        loseHeadReply = false; throw Error('Injected acknowledgement loss after real successful head PUT');
      }
      return result;
    }});
    const a = scoped(clients[0]), b = scoped(clients[1]);
    const make = (transport: typeof a) => {
      const records = new ConditionalRecordStore(new ConditionalS3Records(transport, bucket, prefix),
        {namespace: workspace, collection: 'task-independent-documents', readOnly: false, maxRecordBytes: 8192});
      const cells = new RevisionCells(workspace, (cell: string) => new S3Backend({bucket, prefix: prefix + cell, client: transport}), 16384);
      return new DocumentService(bindDocumentStorage(records, cells), {workspace, actor: 'qualification', canRead: true, canWrite: true});
    };
    const get = (result: WriteResult) => {assert.equal(result.status, 'published'); if (result.status !== 'published') throw Error('Not published'); return result.document;};
    const list = async (transport: typeof a) => {
      const keys: string[] = []; let token: string | undefined;
      do {
        const page = await transport.send(new sdk.ListObjectsV2Command({Bucket: bucket, Prefix: prefix, MaxKeys: 100, ContinuationToken: token}));
        for (const item of page.Contents ?? []) {
          if (!item.Key?.startsWith(prefix) || keys.length >= 128) throw Error('Cleanup scope/count bound');
          keys.push(item.Key);
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
      return keys;
    };
    try {
      const request = {documentId: randomUUID(), operationId: 'create', expectedRevision: null,
        path: 'projects/spec.md', text: '\ufeff# Live fixture\r\né e\u0301 🙂\n\n'};
      const race = await Promise.all([make(a).write(request), make(b).write({...request, operationId: 'competing', text: 'other'})]);
      assert.deepEqual(race.map(r => r.status).sort(), ['conflict', 'published']);
      const first = await make(b).read(request.documentId);
      const updates = await Promise.all([
        make(a).write({...request, operationId: 'edit-A', expectedRevision: first.revisionId, text: 'A'}),
        make(b).write({...request, operationId: 'edit-B', expectedRevision: first.revisionId, text: 'B'}),
      ]);
      assert.deepEqual(updates.map(r => r.status).sort(), ['conflict', 'published']);
      const head = await make(b).read(request.documentId);
      const rename = {...request, operationId: 'rename', expectedRevision: head.revisionId, path: 'archive/renamed.md'};
      loseHeadReply = true;
      const renamed = get(await make(a).write(rename));
      assert.equal(loseHeadReply, false);
      assert.equal((await make(b).read(request.documentId, renamed.revisionId)).text, request.text);
      const later = get(await make(b).write({...request, operationId: 'later', expectedRevision: renamed.revisionId, text: 'later'}));
      assert.equal(get(await make(a).write(rename)).revisionId, renamed.revisionId);
      assert.equal((await make(b).read(request.documentId)).revisionId, later.revisionId);
      assert.equal((await make(b).read(request.documentId, first.revisionId)).text, first.text);
      assert.equal((await make(b).history(request.documentId)).items.length, 4);
      summary.passed = true;
    } catch (error: any) {
      // Never print SDK messages, request inputs, endpoint, bucket or credentials.
      throw Error(`Live document qualification failed: ${error?.name ?? 'Error'}; status=${error?.$metadata?.httpStatusCode ?? 'none'}`);
    } finally {
      try {
        // Cleanup has its own deadline starting NOW, not when the test began.
        const transport = scoped(clients[0], AbortSignal.timeout(60000));
        for (const key of await list(transport)) {
          await transport.send(new sdk.DeleteObjectCommand({Bucket: bucket, Key: key})); summary.cleanupDeleted++;
        }
        summary.cleanupRemaining = (await list(transport)).length;
        assert.equal(summary.cleanupRemaining, 0);
      } finally {
        clients.forEach(c => c.destroy());
        console.log(JSON.stringify(summary));
      }
    }
  });
