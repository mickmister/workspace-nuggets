import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { open, record } from './domain.mjs';
import { join } from 'node:path';
import { classifyWriteError, raceVerdict, staleVerdict, omittedGates, aggregate } from './verdicts.mjs';
assert(process.env.TMPDIR,'run with vd-disposable');
const checks=[];
function test(name,fn){fn();checks.push({name,status:'PASS'});}
const id=record(1)._id;
const conflict=classifyWriteError(new Error(`Conflict: record '${id}' is at version 2, expected 1`),{id,expected:1});
const accepted={ok:true};
test('exact controlled conflict classification',()=>assert.deepEqual(conflict,{ok:false,code:'VERSION_CONFLICT'}));
for(const message of ['AccessDenied','Unauthorized','InternalError','storage timeout',
  `Conflict: record '${id}' is at version 1, expected 1`,
  `Conflict: record '${record(2)._id}' is at version 2, expected 1`,
  `Conflict: record '${id}' is at version 2, expected 0`]) {
  const failure=classifyWriteError(new Error(message),{id,expected:1});
  test('unexpected error never qualifies '+checks.length,()=>{
    assert.deepEqual(failure,{ok:false,code:'UNEXPECTED_ERROR'});
    assert.equal(raceVerdict([accepted,failure],['A'],[['A'],['B']],['A','B']),'FAILED');
    assert.equal(staleVerdict(failure,{revision:'new'},{revision:'new'}),'FAILED');
  });
}
test('genuine conflict requires preserved winning state',()=>{
  assert.equal(raceVerdict([accepted,conflict],['A'],[['A'],['B']],['A','B']),'PASS');
  assert.equal(raceVerdict([accepted,conflict],['B'],[['A'],['B']],['A','B']),'FAILED');
  assert.equal(raceVerdict([conflict,conflict],[],[['A'],['B']],['A','B']),'FAILED');
});
test('acknowledged lost link and opposing writes remain failed',()=>{
  assert.equal(raceVerdict([accepted,accepted],['B'],[['A'],['B']],['A','B']),'FAILED');
  assert.equal(raceVerdict([accepted,accepted],[],[[],['X']],[],true),'FAILED');
});
test('ABA and lost-ack stale acceptance cannot pass even with unchanged links',()=>{
  const before={revision:'post-unlink',workspace_ids:[]};
  assert.equal(staleVerdict(accepted,before,before),'FAILED');
  assert.equal(staleVerdict(conflict,before,before),'PASS');
  assert.equal(staleVerdict(conflict,before,{...before,revision:'changed'}),'FAILED');
  assert.equal(staleVerdict(conflict,before,{...before,workspace_ids:['X']}),'FAILED');
});
// Exercise the actual installed conflict throw, not only synthetic strings.
const {db,col}=await open(join(process.env.TMPDIR,'classifier'));
try {
  await col.upsert(id,record(1));
  await col.upsert(id,record(1),{expectedVersion:1});
  let actual;
  try {await col.upsert(id,record(1),{expectedVersion:1});} catch(error){actual=classifyWriteError(error,{id,expected:1});}
  test('installed AgentDB version conflict matches controlled classifier',()=>assert.deepEqual(actual,conflict));
} finally {await db.close();}
await mkdir(new URL('./output/',import.meta.url),{recursive:true});
await writeFile(new URL('./output/classification.json',import.meta.url),JSON.stringify({kind:'offline-classification-with-installed-local-artifact',checks,gates:omittedGates()},null,2));
// Derived evidence only: archived live files remain byte-for-byte untouched.
const source=new URL('./output/live.json',import.meta.url);
const bytes=await readFile(source).catch(error=>{if(error.code==='ENOENT') return null; throw error;});
if (bytes) {
const old=JSON.parse(bytes);
const relevant=old.checks.filter(c=>['independent-deterministic-creation','same-issue-disjoint-additions','opposing-link-unlink-state','stale-retry-ABA','lost-application-ack-then-opposing-mutation'].includes(c.name));
const derived=relevant.map(c=>{
  const status=c.writes ? raceVerdict(c.writes,c.observedLinks,c.proposals??(c.name==='opposing-link-unlink-state'?[[],['X']]:[['A'],['B']]),c.requiredLinks,c.name==='opposing-link-unlink-state') : staleVerdict(c.retry,c.preservedRecord,c.observedRecord);
  return {name:c.name,status};
});
assert(derived.length===5); assert(derived.every(c=>c.status==='FAILED'));
await writeFile(new URL('./output/live-derived-classification.json',import.meta.url),JSON.stringify({kind:'offline-derived-not-new-live-execution',sourcePrefix:old.prefix,sourceSha256:createHash('sha256').update(bytes).digest('hex'),checks:derived,gates:{...omittedGates(),safeIndependentWriter:aggregate(derived)},limitations:'Archived accepted writes remain failed. Old evidence lacks preserved-record conflict checks; unclassified errors could not pass.'},null,2));
console.log(JSON.stringify({derivedLiveWriterGate:aggregate(derived)}));
}
console.log(JSON.stringify({offlineChecks:checks.length,status:'PASS',derivedEvidence:bytes?'written':'not available: no saved live.json'}));
