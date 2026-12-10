import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {DocumentService, bindDocumentStorage, type WriteResult} from '../src/index.ts';

/** Explicit source-qualified binding, never an operational source-built CLI.
 * It reuses unchanged prior qualification modules and released AgentDB/opslog.
 * Without the selected source root the gate is SKIPPED, not a provider pass.
 */
const root = process.env.NUGS_DOCUMENTS_QUALIFICATION_ROOT;
test('actual released AgentDB revision cells plus existing conditional-record capability',
  {skip: !root, timeout: 30000}, async () => {
    const directory = resolve(root!);
    const req = createRequire(resolve(directory, 'package.json'));
    const load = (path: string) => import(pathToFileURL(resolve(directory, path)).href);
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], {cwd: directory, encoding: 'utf8'}).trim(),
      '0406a88b27d7c153c892a78ff000b5aa786dfd97');
    execFileSync('git', ['diff', '--exit-code', '--', 'qualification/agentdb-documents'], {cwd: resolve(directory, '../..')});
    const conditionalRoot = resolve(directory, '../../../agentdb-conditional-publication');
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], {cwd: conditionalRoot, encoding: 'utf8'}).trim(),
      '94aa3e95716e986a2a5bce98afc562b803973fff');
    execFileSync('git', ['diff', '--exit-code', '--', 'src/conditional-records.ts'], {cwd: conditionalRoot});
    const [{RevisionCells}, {ConditionalS3Records}, {ObjectService}, {ConditionalRecordStore}, {S3Backend}] = await Promise.all([
      load('revision-cells.mts'), load('conditional-s3.mts'), load('object-service.mts'),
      load('../../../agentdb-conditional-publication/src/conditional-records.ts'),
      import(pathToFileURL(req.resolve('@backloghq/opslog-s3')).href),
    ]);
    assert.equal(JSON.parse(readFileSync(resolve(directory, 'node_modules/@backloghq/agentdb/package.json'), 'utf8')).version, '2.3.0');
    const objects = new ObjectService();
    const make = (workspace = 'documents-qualification') => {
      const records = new ConditionalRecordStore(new ConditionalS3Records(objects, 'fixture', 'agentdb'),
        {namespace: workspace, collection: 'task-independent-documents', readOnly: false, maxRecordBytes: 8192});
      const cells = new RevisionCells(workspace, (prefix: string) => new S3Backend({bucket: 'fixture', prefix, client: objects}), 16384);
      return new DocumentService(bindDocumentStorage(records, cells), {workspace, actor: 'alice', canRead: true, canWrite: true});
    };
    const first = make(), second = make();
    const request = {documentId: randomUUID(), operationId: 'create', expectedRevision: null,
      path: 'projects/spec.md', text: '\ufeff# Exact\r\nUnicode: é e\u0301 🙂\n\n'};
    const get = (result: WriteResult) => {assert.equal(result.status, 'published'); if (result.status !== 'published') throw Error('Not published'); return result.document;};
    const race = await Promise.all([first.write(request), second.write({...request, operationId: 'competing', text: 'other'})]);
    assert.deepEqual(race.map(r => r.status).sort(), ['conflict', 'published']);
    const created = await make().read(request.documentId);
    const updates = await Promise.all([
      first.write({...request, operationId: 'edit-A', expectedRevision: created.revisionId, text: 'A'}),
      second.write({...request, operationId: 'edit-B', expectedRevision: created.revisionId, text: 'B'}),
    ]);
    assert.deepEqual(updates.map(r => r.status).sort(), ['conflict', 'published']);
    const head = await make().read(request.documentId);
    const rename = {...request, operationId: 'rename', expectedRevision: head.revisionId, path: 'archive/renamed.md'};
    objects.fault = {phase: 'after', matches: (key: string, bytes: Buffer) => key.includes('/conditional/') && bytes.toString().includes('"pointer"')};
    const renamed = get(await make().write(rename));
    assert.equal(renamed.documentId, request.documentId);
    assert.equal((await make().read(request.documentId, renamed.revisionId)).text, request.text);
    assert.equal((await make().read(request.documentId, created.revisionId)).text, created.text);
    assert.equal(get(await make().write(rename)).revisionId, renamed.revisionId);
    assert.equal((await make().history(request.documentId)).items.length, 3);
    await assert.rejects(make('other-workspace').read(request.documentId), /not found/);
    console.log(JSON.stringify({binding: 'released-AgentDB-revision-cells+existing-conditional-records',
      provider: 'deterministic-object-transport-NOT-live-S3', ...objects.summary()}));
  });
