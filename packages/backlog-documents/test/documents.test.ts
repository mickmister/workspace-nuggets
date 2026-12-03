import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { FsBackend } from '@backloghq/opslog';
import * as engine from '../qualification/upstream/index.js';
import { prepare, view, digest, TaskDocumentBoundary, defaultLimits, type Format, type Reference } from '../src/index.ts';

const refs: Reference[] = [{ kind: 'form', id: 'response949f5910', version: '40b6c1eeb51f536367db3c7b2f94610a2f766eae', snapshot: '08f889406fa3464c9e498fcb3266c3122b35e05e' }, { kind: 'review', id: 'fixture-only', version: 'original-review-version', snapshot: 'original-review-snapshot' }];
const originals = ['\uFEFF# café 🦊\r\n' + 'stable line\r\n'.repeat(40) + '\n', '\uFEFF# café 🦊\r\n' + 'stable line\r\n'.repeat(20) + 'edited\r\n' + 'stable line\r\n'.repeat(20) + '\n', '\uFEFF# café 🦊\r\n' + 'stable line\r\n'.repeat(20) + 'edited\r\n' + 'stable line\r\n'.repeat(20)];
const code = (expected: string) => (e: any) => e.code === expected;
function mutate(raw: string, change: (r: any) => void) {
  const marker = '\n\n<!-- backlog-document-history-v1\n', at = raw.lastIndexOf(marker);
  const r = JSON.parse(Buffer.from(raw.slice(at + marker.length, -5), 'base64').toString());
  change(r);
  return raw.slice(0, at) + marker + Buffer.from(JSON.stringify(r)).toString('base64') + '\n-->\n';
}

test('qualification source matches pinned upstream hashes', async () => {
  const sums = await readFile(new URL('../qualification/SHA256SUMS', import.meta.url), 'utf8');
  for (const line of sums.trim().split('\n')) {
    const [hash, file] = line.split(/\s+/);
    assert.equal(createHash('sha256').update(await readFile(new URL('../qualification/' + file, import.meta.url))).digest('hex'), hash);
  }
});

test('both formats reconstruct exact bytes, identities, references and reject invalid history', () => {
  for (const format of ['snapshots', 'reverse-patches'] as Format[]) {
    let raw: string | undefined;
    originals.forEach((s, i) => { raw = prepare(s, refs, format, raw, defaultLimits, `opaque-${i}`); });
    for (let i = 0; i < originals.length; i++) {
      const v = view(raw!, `opaque-${i}`);
      assert.deepEqual(Buffer.from(v.content), Buffer.from(originals[i]));
      assert.deepEqual(v.revisions[i].references, refs);
    }
    assert.equal(prepare(originals[2], refs, format, raw), raw);
    assert.notEqual(view(raw!).revisions[0].id, digest(originals[2]));
    const back = prepare(originals[0], refs, format, raw, defaultLimits, 'opaque-return');
    assert.equal(view(back).revisions[0].digest, digest(originals[0]));
    assert.equal(view(back).revisions[0].id, 'opaque-return');
    const reref = prepare(originals[2], [...refs, { ...refs[1], version: 'next' }], format, raw);
    assert.equal(view(reref).revisions.length, 4);
    assert.throws(() => view(raw!, 'unknown'), code('MISSING_HISTORY'));
    assert.throws(() => view('plain markdown'), code('MISSING_HISTORY'));
    assert.throws(() => view(raw!.slice(0, -1)), code('MISSING_HISTORY'));
    assert.throws(() => view(mutate(raw!, r => r.version = 2)), code('INVALID'));
    assert.throws(() => view(mutate(raw!, r => r.revisions = [])), code('MISSING_HISTORY'));
    assert.throws(() => view(mutate(raw!, r => r.revisions.pop())), code('MISSING_HISTORY'));
    assert.throws(() => view(mutate(raw!, r => r.revisions[1].digest = 'bad')), code('CORRUPT'));
    assert.throws(() => view(mutate(raw!, r => r.revisions[1].id = r.revisions[0].id)), code('CORRUPT'));
    if (format === 'reverse-patches') {
      assert.throws(() => view(mutate(raw!, r => delete r.revisions[1].patch)), code('CORRUPT'));
      assert.throws(() => view(mutate(raw!, r => r.revisions[1].patch.prefix = -1)), code('CORRUPT'));
    }
    assert.throws(() => view('X' + raw!), code('CORRUPT'));
    assert.throws(() => prepare('\ud800', refs, format), code('INVALID'));
    assert.throws(() => prepare('x'.repeat(65536), refs, format), code('LIMIT'));
    assert.throws(() => view(raw!, undefined, { maxBytes: 65536, maxRevisions: 2 }), code('LIMIT'));
    let bounded: string | undefined;
    for (let i = 0; i < 16; i++) bounded = prepare(String(i), [], format, bounded);
    assert.throws(() => prepare('17', [], format, bounded), code('LIMIT'));
    const n = Buffer.byteLength(raw!);
    assert.equal(view(raw!, undefined, { maxBytes: n, maxRevisions: 3 }).content, originals[2]);
    assert.throws(() => view(raw!, undefined, { maxBytes: n - 1, maxRevisions: 3 }), code('LIMIT'));
    console.log(JSON.stringify({ format, contentBytes: originals.map(s => Buffer.byteLength(s)), finalEnvelopeBytes: n }));
  }
});

test('tiny wholesale replacements expose reverse patch overhead', () => {
  const sizes: Record<string, number> = {};
  for (const strategy of ['snapshots', 'reverse-patches'] as Format[]) {
    let raw: string | undefined;
    ['a', 'b', 'c'].forEach((s, i) => raw = prepare(s, [], strategy, raw, defaultLimits, `tiny-${i}`));
    sizes[strategy] = Buffer.byteLength(raw!);
    ['a', 'b', 'c'].forEach((s, i) => assert.equal(view(raw!, `tiny-${i}`).content, s));
  }
  assert.ok(sizes['reverse-patches'] > sizes.snapshots);
  console.log(JSON.stringify({ tinyReplacementEnvelopeBytes: sizes }));
});

test('actual pinned Backlog operations: reopen, ambiguous ack, stale race and blob failure', async () => {
  const dataDir = await mkdtemp(join(homedir(), 'backlog-doc-test-'));
  const backend = new FsBackend();
  const cfg = { dataDir, backend, agentId: 'bounded-qualification' };
  let reads = 0, writes = 0, writeBytes = 0;
  try {
    await engine.ensureSetup(cfg);
    const result = await engine.addTask(cfg, 'Task-owned document qualification', {});
    const task = result.match(/[a-f0-9-]{36}/)![0];
    assert.equal(await engine.countTasks(cfg, ''), 1);
    const ops = {
      readDoc: async (id: string) => { reads++; return engine.readDoc(cfg, id); },
      writeDoc: async (id: string, raw: string) => { writes++; writeBytes += Buffer.byteLength(raw); return engine.writeDoc(cfg, id, raw); }
    };
    const boundary = new TaskDocumentBoundary(ops);
    assert.equal(await ops.readDoc(task), null);
    await assert.rejects(boundary.read(task), code('UNAVAILABLE'));
    for (const strategy of ['snapshots', 'reverse-patches'] as Format[]) {
      // Only this disposable, externally owned new task is initialized.
      await engine.deleteDoc(cfg, task);
      let previous: string | undefined;
      const before = { reads, writes, writeBytes };
      for (let i = 0; i < originals.length; i++) {
        const raw = prepare(originals[i], refs, strategy, previous, defaultLimits, `revision-${i}`);
        await boundary.writePrepared(task, raw, previous ?? null, previous === undefined);
        previous = raw;
      }
      await engine.shutdown(); await engine.ensureSetup(cfg);
      assert.equal(await ops.readDoc(task), previous);
      for (let i = 0; i < 3; i++) assert.equal(view((await ops.readDoc(task))!, `revision-${i}`).content, originals[i]);
      console.log(JSON.stringify({ strategy, actualReadDocCalls: reads - before.reads, actualWriteDocCalls: writes - before.writes, submittedBytes: writeBytes - before.writeBytes }));
    }
      // Reset the real task independently of the measurement loop and other format.
      for (const strategy of ['snapshots', 'reverse-patches'] as Format[]) {
      await engine.deleteDoc(cfg, task);
      assert.equal(await ops.readDoc(task), null);
      const emptyTask = (await engine.exportTasks(cfg, ''))[0];
      assert.notEqual(emptyTask.has_doc, true);
      assert.ok(!emptyTask.tags?.includes('doc'));
      const previous = prepare('initial', refs, strategy, undefined, defaultLimits, 'initial');
      await boundary.writePrepared(task, previous, null, true);
      const prepared = prepare('ack lost\r\n', refs, strategy, previous);
      const lost = new TaskDocumentBoundary({ ...ops, writeDoc: async (id, raw) => { await ops.writeDoc(id, raw); throw new Error('transport acknowledgement lost'); } });
      const beforeLost = writes;
      await assert.rejects(lost.writePrepared(task, prepared, previous), code('UNCERTAIN'));
      assert.equal(writes, beforeLost + 1);
      await engine.shutdown(); await engine.ensureSetup(cfg);
      assert.deepEqual(Buffer.from((await ops.readDoc(task))!), Buffer.from(prepared));
      const completedTask = (await engine.exportTasks(cfg, ''))[0];
      assert.equal(completedTask.has_doc, true);
      assert.ok(completedTask.tags?.includes('doc'));
      const beforeRetry = writes;
      await assert.rejects(boundary.writePrepared(task, prepared, previous), code('UNCERTAIN'));
      assert.equal(prepare('ack lost\r\n', refs, strategy, prepared), prepared);
      await assert.rejects(boundary.writePrepared(task, prepared, prepared), code('UNCERTAIN'));
      assert.equal(writes, beforeRetry); // blob persistence alone cannot establish metadata completion
      await assert.rejects(boundary.writePrepared(task, previous, previous), code('STALE'));
      // Both callers pass the same stale-read guard, then actual public writes race.
      let arrived = 0; let release!: () => void;
      const gate = new Promise<void>(r => release = r);
      const racing = new TaskDocumentBoundary({ ...ops, readDoc: async id => {
        const raw = await ops.readDoc(id); if (++arrived === 2) release(); await gate; return raw;
      }});
      const a = prepare('writer A', refs, strategy, prepared);
      const b = prepare('writer B', refs, strategy, prepared);
      const beforeRace = writes;
      await Promise.all([racing.writePrepared(task, a, prepared), racing.writePrepared(task, b, prepared)]);
      assert.equal(writes, beforeRace + 2);
      const winner = (await ops.readDoc(task))!;
      assert.ok(winner === a || winner === b);
      assert.throws(() => view(winner, view(winner === a ? b : a).revisions[0].id), code('MISSING_HISTORY'));
      assert.equal(await engine.countTasks(cfg, ''), 1); // no fake revision tasks
      const tasks = await engine.exportTasks(cfg, '');
      assert.equal(tasks[0].has_doc, true);
      const readBlob = backend.readBlob.bind(backend);
      backend.readBlob = async path => { if (path.endsWith('/doc')) throw new Error('injected blob I/O failure'); return readBlob(path); };
      assert.equal(await ops.readDoc(task), null); // same value as genuine absence
      await assert.rejects(boundary.read(task), code('UNAVAILABLE'));
      backend.readBlob = readBlob;
      assert.equal(await ops.readDoc(task), winner);
      await engine.deleteDoc(cfg, task);
      assert.equal(await ops.readDoc(task), null);
      assert.equal(await engine.countTasks(cfg, ''), 1);
      // Real writeDoc can persist the blob but fail before its separate metadata update.
      const partial = prepare('blob only', refs, strategy, undefined, defaultLimits, 'partial');
      const writeBlob = backend.writeBlob.bind(backend);
      backend.writeBlob = async (path, content) => {
        await writeBlob(path, content);
        if (path.endsWith('/doc')) throw new Error('failure after blob persistence, before task metadata');
      };
      const beforePartial = writes;
      try {
        await assert.rejects(boundary.writePrepared(task, partial, null, true), code('UNCERTAIN'));
      } finally { backend.writeBlob = writeBlob; }
      await engine.shutdown(); await engine.ensureSetup(cfg);
      assert.deepEqual(Buffer.from((await ops.readDoc(task))!), Buffer.from(partial));
      const partialTask = (await engine.exportTasks(cfg, ''))[0];
      assert.notEqual(partialTask.has_doc, true);
      assert.ok(!partialTask.tags?.includes('doc'));
      await assert.rejects(boundary.writePrepared(task, partial, null, true), code('UNCERTAIN'));
      assert.equal(prepare('blob only', refs, strategy, partial), partial);
      await assert.rejects(boundary.writePrepared(task, partial, partial), code('UNCERTAIN'));
      assert.equal(writes, beforePartial + 1); // do not replay or claim metadata repair
      const unrepairedTask = (await engine.exportTasks(cfg, ''))[0];
      assert.notEqual(unrepairedTask.has_doc, true);
      assert.ok(!unrepairedTask.tags?.includes('doc'));
      assert.deepEqual(Buffer.from((await ops.readDoc(task))!), Buffer.from(partial));
      console.log(JSON.stringify({ strategy, partialWrite: 'blob persisted; metadata absent after reopen; reconciliation remains UNCERTAIN', actualWriteDocCalls: writes - beforePartial }));
    }
  } finally { await engine.shutdown(); await rm(dataDir, { recursive: true, force: true }); }
});


test('actual operations reject corrupt metadata and destructive prepared/observed pairs before writes', async () => {
  const dataDir = await mkdtemp(join(homedir(), 'backlog-doc-validation-'));
  const cfg = { dataDir, backend: new FsBackend(), agentId: 'bounded-validation' };
  let writes = 0;
  try {
    await engine.ensureSetup(cfg);
    const task = (await engine.addTask(cfg, 'Validation qualification', {})).match(/[a-f0-9-]{36}/)![0];
    const boundary = new TaskDocumentBoundary({
      readDoc: id => engine.readDoc(cfg, id),
      writeDoc: (id, raw) => { writes++; return engine.writeDoc(cfg, id, raw); }
    });
    for (const strategy of ['snapshots', 'reverse-patches'] as Format[]) {
      await engine.deleteDoc(cfg, task);
      const first = prepare('first', refs, strategy, undefined, defaultLimits, 'first');
      const current = prepare('second', refs, strategy, first, defaultLimits, 'second');
      await boundary.writePrepared(task, first, null, true);
      await boundary.writePrepared(task, current, first);
      const before = writes;
      const reset = prepare('replacement', [], strategy);
      const changedRefs = mutate(prepare('third', refs, strategy, current), r => r.revisions[1].references[0].id = 'altered');
      const changedBytes = prepare('third', refs, strategy, prepare('altered second', refs, strategy, first, defaultLimits, 'second'));
      for (const destructive of [reset, first, changedRefs, changedBytes]) {
        await assert.rejects(boundary.writePrepared(task, destructive, current), code('INVALID'));
        assert.equal(await engine.readDoc(cfg, task), current);
      }
      // Corrupt a multibyte reference inside canonical base64, leaving content digests valid.
      const unicode = prepare('text', [{ ...refs[0], id: 'référence' }], strategy);
      const marker = '\n\n<!-- backlog-document-history-v1\n';
      const at = unicode.lastIndexOf(marker);
      const metadata = Buffer.from(unicode.slice(at + marker.length, -5), 'base64');
      const byteAt = metadata.indexOf(Buffer.from('é'));
      assert.ok(byteAt >= 0);
      metadata[byteAt] = 0xff;
      const corrupt = unicode.slice(0, at) + marker + metadata.toString('base64') + '\n-->\n';
      assert.throws(() => view(corrupt), code('CORRUPT'));
      assert.throws(() => prepare('next', refs, strategy, corrupt), code('CORRUPT'));
      await assert.rejects(boundary.writePrepared(task, corrupt, current), code('CORRUPT'));
      assert.equal(writes, before);
      assert.equal(await engine.readDoc(cfg, task), current);
      // Explicitly prove no implicit plain-Markdown adoption even with matching observation.
      await engine.writeDoc(cfg, task, 'plain markdown');
      await assert.rejects(boundary.writePrepared(task, reset, 'plain markdown'), code('MISSING_HISTORY'));
      assert.equal(writes, before);
      assert.equal(await engine.readDoc(cfg, task), 'plain markdown');
    }
    assert.equal(await engine.countTasks(cfg, ''), 1);
  } finally { await engine.shutdown(); await rm(dataDir, { recursive: true, force: true }); }
});
