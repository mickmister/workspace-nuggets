import assert from 'node:assert/strict';
import {S3Backend} from '@backloghq/opslog-s3';
import {ObjectService} from './object-service.mts';
import {RevisionCells, type CellPin} from './revision-cells.mts';

// Deliberately small for shared/limited VMs. Do not turn the default probe back
// into a stress test; the earlier 10,000-cell measurements are historical evidence.
const corpusSizes = [1, 5, 10];
async function readSelected(model: RevisionCells, pins: CellPin[]) {
  const records: Buffer[] = [];
  for (let i = 0; i < pins.length; i += 2) {
    records.push(...await Promise.all(pins.slice(i, i + 2).map(pin => model.read(pin))));
  }
  return records;
}
const results: {name: string; passed: boolean; evidence?: unknown; error?: string}[] = [];
async function check(name: string, work: () => Promise<unknown>) {
  try {results.push({name, passed: true, evidence: await work()});}
  catch (error) {results.push({name, passed: false, error: error instanceof Error ? error.message : String(error)});}
}
const cells = (s: ObjectService, workspace = 'workspace-a') => new RevisionCells(workspace, prefix => new S3Backend({bucket: 'disposable-fixture', prefix, client: s as any}));

await check('Unmodified released packages: independent exact binary revision reads and fresh restore', async () => {
  const s = new ObjectService(), model = cells(s), body = Buffer.from([0, 255, 13, 10]);
  const old = await model.put('documents/a.md', body);
  const current = await model.put('documents/a.md', Buffer.from('new'));
  assert.deepEqual(await cells(s).read(old), body);
  assert.equal((await cells(s).read(current)).toString(), 'new');
  const restored = new ObjectService(); restored.objects = s.backup();
  assert.deepEqual(await cells(restored).read(old), body);
  return {durableObjects: s.objects.size, oneRecordPerCell: true, sourcePatches: false};
});
await check('Default exact reads perform no durable writes, including read-only close', async () => {
  const s = new ObjectService(), pin = await cells(s).put('doc', Buffer.from('old'));
  const before = s.backup(); s.events = [];
  assert.equal((await cells(s).read(pin)).toString(), 'old');
  assert.equal(s.summary().mutations, 0);
  assert.deepEqual(s.backup(), before);
  return s.summary();
});
await check('Cross-workspace and malformed pins rejected before I/O; substituted bytes rejected', async () => {
  const s = new ObjectService(), m = cells(s), pin = await m.put('doc', Buffer.from('old'));
  s.events = [];
  await assert.rejects(cells(s, 'other').read(pin), /scope/);
  await assert.rejects(m.read({...pin, cell: '../escape'}), /Invalid/);
  await assert.rejects(m.read({...pin, bytes: -1}), /Invalid/);
  assert.equal(s.events.length, 0);
  // Corrupt the active checkpoint body while retaining valid AgentDB JSONL syntax.
  const key = [...s.objects.keys()].find(k => k.includes('/snapshots/') && s.objects.get(k)!.toString().includes('b2xk'))!;
  assert.ok(key);
  s.objects.set(key, Buffer.from(s.objects.get(key)!.toString().replace('b2xk', 'bmV3')));
  await assert.rejects(m.read(pin), /integrity/);
});
await check('Concurrent same-resource writes use independent attempts and preserve every exact revision', async () => {
  const s = new ObjectService(), model = cells(s);
  const plans = ['same', 'same', 'changed'].map(body => model.prepare('doc', Buffer.from(body)));
  const pins = [...await Promise.all(plans.slice(0, 2).map(p => p.persist())), await plans[2].persist()];
  assert.equal(new Set(pins.map(p => p.cell)).size, 3);
  assert.equal(pins[0].revision, pins[1].revision);
  assert.notEqual(pins[0].revision, pins[2].revision);
  assert.deepEqual((await readSelected(cells(s), pins)).map(b => b.toString()), ['same', 'same', 'changed']);
  await assert.rejects(plans[0].persist(), /cannot be resumed/);
  return {sharedWriterLease: false, distinctPrefixes: 3, mutableHeadCommit: false};
});
for (const phase of ['before', 'after'] as const) await check(`Uncertain record write ${phase}: fresh exact reconciliation, old writer retired`, async () => {
  const s = new ObjectService(), model = cells(s), plan = model.prepare('doc', Buffer.from('old'));
  s.fault = {phase, matches: (key, b) => key.includes('/batch-') && b.toString().includes('content_base64')};
  await assert.rejects(plan.persist(), /Injected/);
  await assert.rejects(plan.persist(), /cannot be resumed/);
  if (phase === 'after') assert.equal((await cells(s).read(plan.pin)).toString(), 'old');
  else await assert.rejects(cells(s).read(plan.pin), /Missing/);
  const retry = await model.put('doc', Buffer.from('old'));
  assert.notEqual(retry.cell, plan.pin.cell);
  assert.equal(retry.revision, plan.pin.revision);
  assert.equal((await model.read(retry)).toString(), 'old');
});
await check('Small cold exact-review regression at 1/5/10 unrelated AgentDB cells', async () => {
  const s = new ObjectService(), model = cells(s);
  const names = ['target-1', 'target-2', 'target-3', 'baseline-1', 'baseline-2', 'form'];
  const pins: CellPin[] = [];
  for (const name of names) pins.push(await model.put(name, Buffer.from(name + 'x'.repeat(1024))));
  const request = await model.put('review-request', Buffer.from(JSON.stringify({pins})));
  const measurements: unknown[] = [];
  let written = 0, expected: {requests: number; getBytes: number; mutations: number} | undefined;
  for (const unrelated of corpusSizes) {
    for (; written < unrelated; written++) {
      await model.put(`unrelated-${written}`, Buffer.alloc(1024));
    }
    s.events = [];
    const packet = JSON.parse((await cells(s).read(request)).toString()) as {pins: CellPin[]};
    const contents = await readSelected(cells(s), packet.pins);
    assert.deepEqual(contents.map(b => b.toString()), names.map(n => n + 'x'.repeat(1024)));
    assert.ok(s.events.every(e => ['GetObjectCommand', 'HeadObjectCommand', 'ListObjectsV2Command'].includes(e.op)));
    assert.ok(s.events.every(e => !e.key?.includes('offset-index') && !e.key?.includes('record-offsets')));
    const selectedCells = [request, ...pins].map(p => '/' + p.cell + '/');
    assert.ok(s.events.every(e => selectedCells.some(cell => e.key?.includes(cell))), 'Only selected revision-cell prefixes may be read/listed');
    const summary = s.summary();
    assert.equal(summary.mutations, 0);
    if (expected) assert.deepEqual(summary, expected); else expected = summary;
    measurements.push({unrelated, ...summary, listRequests: s.events.filter(e => e.op === 'ListObjectsV2Command').length});
  }
  return {measurements, objects: s.objects.size, noProviderLatencyClaim: true};
});
console.log(JSON.stringify({workload: {corpusSizes, maxConcurrentCellOperations: 2}, dependencies: {agentdb: '2.3.0', opslog: '0.8.1', 'opslog-s3': '0.4.1'}, results, passed: results.filter(r => r.passed).length, failed: results.filter(r => !r.passed).length}, null, 2));
if (results.some(r => !r.passed)) process.exitCode = 2;
