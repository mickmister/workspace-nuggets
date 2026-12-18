import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { open, workspace, record, issue, forward, reverse, Snapshots, instrument, ObservationBarrier } from './domain.mjs';
import { omittedGates } from './verdicts.mjs';
const out=fileURLToPath(new URL('./output/',import.meta.url));
await mkdir(out,{recursive:true});
assert(process.env.TMPDIR, 'run with vd-disposable');
const evidence={kind:'local-fixture',node:process.version,checks:[],timings:{},gates:omittedGates()};
async function test(name,fn){await fn(); evidence.checks.push({name,status:'PASS'});}
await test('canonical attachment-independent identity',()=>{
  const storage={authority:'s3:verified-endpoint/bucket',repository:'owner/storage',namespace:'engagement'};
  const a={...storage,workspace_ref:'ws-'+randomUUID(),sources:['repo-A']};
  const b={...storage,workspace_ref:'ws-'+randomUUID(),sources:['repo-B','repo-C']};
  assert.equal(workspace(a),workspace(b));
  for(const key of ['authority','repository','namespace']) assert.notEqual(workspace(a),workspace({...b,[key]:b[key]+'-other'}));
  assert.notDeepEqual(issue('jira','site-a','42'),issue('jira','site-b','42'));
  assert.notDeepEqual(issue('jira','site-a','42'),issue('linear','site-a','42'));
  assert.throws(()=>issue('jira',' site-a','42'));
});
const dir=join(process.env.TMPDIR,'memory');
let {db,col}=await open(dir);
const fixture=Array.from({length:84},(_,i)=>record(i,[...(i<60?['A']:[]),...(i>=40&&i<75?['B']:[])]));
await col.insertMany(fixture);
const inst=instrument(col);
await test('50 point reads, no warm scans',async()=>{
  inst.reset(); const t=performance.now();
  const result=await forward(col,fixture.slice(0,50).map(r=>r.external_key),false);
  evidence.timings.warm50Ms=performance.now()-t;
  assert.equal(result.length,50); assert(result.every(r=>r.status==='present'));
  assert.equal(inst.counts.get,50); assert.equal(inst.counts.entries,0); assert.equal(inst.counts.filter,0);
  evidence.warmCounters={...inst.counts};
});
await test('full request includes refresh; same oracle',async()=>{
  inst.reset(); const t=performance.now();
  const refreshed=await forward(col,fixture.slice(0,50).map(r=>r.external_key));
  const oracle=fixture.slice(0,50).map(r=>({id:r._id,status:'present',workspace_ids:[...r.workspace_ids]}));
  assert.deepEqual(refreshed,oracle);
  evidence.timings.full50Ms=performance.now()-t; evidence.fullCounters={...inst.counts};
});
await test('raw, byte, duplicate, missing, corrupt, refresh failure',async()=>{
  assert.equal((await forward(col,[fixture[0].external_key,fixture[0].external_key],false)).length,1);
  await assert.rejects(forward(col,Array(51).fill(fixture[0].external_key)),/request-limit/);
  await assert.rejects(forward(col,[issue('jira','x'.repeat(66000),'1')]),/request-limit/);
  assert.equal((await forward(col,[issue('jira','verified-site-01','999')],false))[0].status,'missing');
  await col.upsert(fixture[0]._id,{...fixture[0],schema_version:9});
  await assert.rejects(forward(col,[fixture[0].external_key],false),/corrupt/);
  await col.upsert(fixture[0]._id,fixture[0]);
  await assert.rejects(forward({refresh:async()=>{throw Error('refresh-failed');}},[fixture[0].external_key]),/refresh-failed/);
});
await test('exhaust capped membership before any/all, late overlap oracle',async()=>{
  inst.reset();
  for (const [refs,match] of [[['A'],'any'],[['A','B'],'any'],[['A','B'],'all'],[['A','missing'],'all']]) {
    const got=await reverse(col,refs,match);
    const expected=fixture.filter(r=>match==='any'?refs.some(x=>r.workspace_ids.includes(x)):refs.every(x=>r.workspace_ids.includes(x))).map(r=>r._id).sort();
    assert.deepEqual(got,expected);
  }
  assert.equal(inst.counts.entries,0); assert.equal(inst.counts.filter,0); assert(inst.counts.candidateCalls>10);
  evidence.reverseCounters={...inst.counts};
  await assert.rejects(reverse(col,['A'],'any',10),/bounded-limit/);
});
await test('local binding fixture: detached pages and actor/store/query/grant/generation/expiry/eviction rejection',async()=>{
  let now=0; const snapshots=new Snapshots({now:()=>now});
  const binding={actor:'alice',store:'selected',query:['A','any'],grant:'g1',schema:1,observation:1};
  const ids=await reverse(col,['A'],'any'); const token=snapshots.create(ids,binding);
  await col.upsert(fixture[1]._id,{...fixture[1],workspace_ids:[]});
  assert.deepEqual(snapshots.page(token,binding,5,5),ids.slice(5,10));
  for (const key of ['actor','store','query','grant','schema','observation']) assert.throws(()=>snapshots.page(token,{...binding,[key]:'changed'}),/cursor-expired/);
  snapshots.generation='restart'; assert.throws(()=>snapshots.page(token,binding),/cursor-expired/);
  const s=new Snapshots({now:()=>now}); const t=s.create(ids,binding); now=120001;
  assert.throws(()=>s.page(t,binding),/cursor-expired/); s.items.delete(t); assert.throws(()=>s.page(t,binding),/cursor-expired/);
});
await test('fixture lifecycle barrier excludes mutation during materialization',async()=>{
  const barrier=new ObservationBarrier(); const order=[];
  let release; const pause=new Promise(resolve=>{release=resolve;});
  const observation=barrier.run(async()=>{order.push('begin'); await pause; const ids=await reverse(col,['A'],'any'); order.push('snapshot'); return ids;});
  const mutation=barrier.run(async()=>{order.push('mutation'); await col.upsert(fixture[2]._id,{...fixture[2],workspace_ids:[]});});
  await Promise.resolve(); assert.deepEqual(order,['begin']); release();
  const ids=await observation; await mutation;
  assert(ids.includes(fixture[2]._id)); assert.deepEqual(order,['begin','snapshot','mutation']);
});
await db.close();
const t=performance.now(); ({db,col}=await open(dir));
evidence.timings.reopenMs=performance.now()-t;
assert(await col.findOne(fixture[20]._id)); await db.close();
await writeFile(join(out,'local.json'),JSON.stringify(evidence,null,2));
console.log(JSON.stringify(evidence,null,2));
