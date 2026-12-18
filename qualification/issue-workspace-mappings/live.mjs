import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { configured, sdk } from './s3.mjs';
import { raceVerdict, staleVerdict, omittedGates, aggregate } from './verdicts.mjs';
const output=fileURLToPath(new URL('./output/',import.meta.url));
await mkdir(output,{recursive:true});
assert(process.env.TMPDIR,'run with vd-disposable');
const prefix='agentic/build-cache/v1/qualifications/task-0wr.15.13/'+randomUUID();
const evidence={kind:'live-selected-endpoint-only',prefix,owner:randomUUID(),started:new Date().toISOString(),provider:process.env.AWS_ENDPOINT_URL_S3?.includes('r2.cloudflarestorage.com')?'Cloudflare R2':'selected S3-compatible endpoint',checks:[],events:[],createdKeys:[],gates:{...omittedGates(),safeIndependentWriter:'UNQUALIFIED'}};
const owned=new Set(); const workers=[];
function event(e){evidence.events.push(e); if(e.command==='PutObjectCommand'&&e.phase==='response') owned.add(e.key);}
function spawn(actor){
  const child=fork(new URL('./worker.mjs',import.meta.url),[],{execArgv:['--max-old-space-size=192'],stdio:['ignore','ignore','ignore','ipc']});
  workers.push(child); let pending;
  child.on('message',m=>{if(m.event) event({...m.event,actor}); else if(pending){const p=pending; pending=null; clearTimeout(p.timer); p.resolve(m);}});
  const request=msg=>new Promise((resolve,reject)=>{
    assert(!pending,'one command per worker');
    const timer=setTimeout(()=>{pending=null;reject(Error('worker-timeout'));},25000);
    pending={resolve,reject,timer}; child.send(msg);
  });
  return {child,request,async open(){const r=await request({op:'open',actor,prefix,local:actor+'-'+randomUUID()}); assert(r.ok,JSON.stringify(r)); evidence.checks.push({name:'fresh-directory-open-'+actor,status:'PASS',ms:r.ms});}};
}
async function ok(worker,msg){const r=await worker.request(msg); assert(r.ok,JSON.stringify(r)); return r;}
let client,bucket;
try {
  ({client,bucket}=configured(prefix,event));
  await client.send(new sdk.PutObjectCommand({Bucket:bucket,Key:prefix+'/ownership.json',Body:JSON.stringify({owner:evidence.owner,task:'task-0wr.15.13'})}));
  const a=spawn('a'); await a.open();
  for(let i=1;i<=5;i++) await ok(a,{op:'write',i,links:i===3?['X']:[]});
  const b=spawn('b'); await b.open();
  const fresh=await ok(b,{op:'read',i:1}); assert.deepEqual(fresh.record.workspace_ids,[]);
  evidence.checks.push({name:'create-and-fresh-client-reread',status:'PASS'});
  for(const refresh of [false,true]) {
    const start=evidence.events.length;
    const r=await ok(b,{op:'lookup',refresh}); assert.equal(r.present,5);
    const events=evidence.events.slice(start);
    evidence.checks.push({name:refresh?'full50-refresh':'warm50-lookup',status:'PASS',...r,s3:{requests:events.filter(e=>e.phase==='request').length,getBodyBytes:events.filter(e=>e.phase==='response').reduce((n,e)=>n+(e.downloadBytes??0),0)}});
  }
  async function race(name,i,left,right,expected){
    // Both independent processes ACK their observation before either receives write permission.
    const observed=await Promise.all([ok(a,{op:'read',i}),ok(b,{op:'read',i})]);
    assert.deepEqual(observed[0].record,observed[1].record);
    assert.equal(observed[0].version,observed[1].version);
    const writes=await Promise.all([a.request({op:'write',i,links:left,expected:observed[0].version}),b.request({op:'write',i,links:right,expected:observed[1].version})]);
    const read=await ok(a,{op:'read',i});
    const got=read.record?.workspace_ids;
    const status=raceVerdict(writes,got,[left,right],expected,name==='opposing-link-unlink-state');
    evidence.checks.push({name,status,sameObservedRevision:observed[0].record?.revision??null,versions:observed.map(r=>r.version??null),writes,observedLinks:got,proposals:[left,right],requiredLinks:expected});
  }
  await race('independent-deterministic-creation',99,['A'],['B'],['A','B']);
  await race('same-issue-disjoint-additions',1,['A'],['B'],['A','B']);
  // Opposing actions on same pair can legitimately serialize to either state, but both
  // expected-version writes succeeding demonstrates absent cross-process conflict detection.
  await race('opposing-link-unlink-state',3,[],['X'],[]);
  const opposing=evidence.checks.at(-1);
  opposing.requirement='only one same-version opposing update may be acknowledged without conflict';
  // ABA: B retains pre-unlink observation while A unlinks and relinks under new revisions.
  const old=await ok(b,{op:'read',i:4});
  await ok(a,{op:'read',i:4}); await ok(a,{op:'write',i:4,links:['X']}); await ok(a,{op:'write',i:4,links:[]});
  const abaPreserved=await ok(a,{op:'read',i:4});
  const retry=await b.request({op:'write',i:4,links:['X'],expected:old.version});
  const after=await ok(a,{op:'read',i:4});
  evidence.checks.push({name:'stale-retry-ABA',status:staleVerdict(retry,abaPreserved.record,after.record),retry,preservedRecord:abaPreserved.record,observedRecord:after.record,observedLinks:after.record.workspace_ids});
  // Suppress the successful storage acknowledgement at the application boundary, then
  // apply a later opposing mutation. B retries using its old local precondition.
  const before=await ok(b,{op:'read',i:5});
  await ok(b,{op:'write',i:5,links:['X'],expected:before.version});
  await ok(a,{op:'read',i:5}); await ok(a,{op:'write',i:5,links:[]});
  const unlinkPreserved=await ok(a,{op:'read',i:5});
  const lostAckRetry=await b.request({op:'write',i:5,links:['X'],expected:(before.version??0)+1});
  const result=await ok(a,{op:'read',i:5});
  evidence.checks.push({name:'lost-application-ack-then-opposing-mutation',status:staleVerdict(lostAckRetry,unlinkPreserved.record,result.record),preservedRecord:unlinkPreserved.record,observedRecord:result.record,ackLoss:'fixture suppresses delivered storage ack; not network fault injection',retry:lostAckRetry,observedLinks:result.record.workspace_ids});
  // Kill without close after durable immediate write; a third process receives no metadata.
  await ok(b,{op:'write',i:6,links:['crash-survives']});
  b.child.kill('SIGKILL'); await once(b.child,'exit');
  const c=spawn('c'); await c.open(); const recovered=await ok(c,{op:'read',i:6});
  assert.deepEqual(recovered.record.workspace_ids,['crash-survives']);
  evidence.checks.push({name:'crash-restart-no-copied-metadata',status:'PASS'});
  await ok(c,{op:'close'}); await ok(a,{op:'close'});
  evidence.gates.safeIndependentWriter=aggregate(evidence.checks.filter(c=>['independent-deterministic-creation','same-issue-disjoint-additions','stale-retry-ABA','lost-application-ack-then-opposing-mutation','opposing-link-unlink-state'].includes(c.name)));
} catch(error) {
  evidence.blocker={name:error.name,code:error.Code??error.code??null,reason:error.message.startsWith('missing-live')?error.message:'probe-failed-see-sanitized-checks'};
  process.exitCode=1;
} finally {
  if (evidence.checks.some(c=>c.status==='FAILED')) evidence.gates.safeIndependentWriter='FAILED';
  await Promise.all(workers.map(async w=>{if(w.exitCode===null&&w.signalCode===null){const exited=once(w,'exit'); w.kill('SIGKILL'); await exited;}}));
  evidence.createdKeys=[...owned].sort();
  // Preserve exact owned keys and counters before deleting anything.
  await writeFile(output+'/live.json',JSON.stringify(evidence,null,2));
  if(client){
    try {
      const listed=[]; let token;
      do {const r=await client.send(new sdk.ListObjectsV2Command({Bucket:bucket,Prefix:prefix+'/',ContinuationToken:token})); listed.push(...(r.Contents??[]).map(x=>x.Key)); token=r.NextContinuationToken;}while(token);
      // An attempted PUT can have an uncertain acknowledgement. Inside this UUID namespace,
      // record any surviving key only if a PUT attempt from this run named that exact key.
      for(const key of listed) {
        if(!owned.has(key)&&evidence.events.some(e=>e.command==='PutObjectCommand'&&e.phase==='attempt'&&e.key===key)) owned.add(key);
        assert(owned.has(key),'unowned-key-no-cleanup');
      }
      evidence.createdKeys=[...owned].sort();
      await writeFile(output+'/live.json',JSON.stringify(evidence,null,2));
      for(const Key of listed) await client.send(new sdk.DeleteObjectCommand({Bucket:bucket,Key}));
      const remaining=await client.send(new sdk.ListObjectsV2Command({Bucket:bucket,Prefix:prefix+'/'}));
      assert.equal((remaining.Contents??[]).length,0); evidence.cleanup='PASS: owned keys deleted and empty prefix verified';
    }catch(error){evidence.cleanup={status:'FAILED',name:error.name,code:error.code??null};process.exitCode=1;}
    client.destroy();
  }
  evidence.counters={};
  for(const e of evidence.events){const c=evidence.counters[e.command]??={attempts:0,requests:0,responses:0,uploadBytes:0,getBodyBytes:0};if(e.phase==='attempt'){c.attempts++;c.uploadBytes+=e.uploadBytes??0;}else if(e.phase==='request'){c.requests++;}else{c.responses++;c.getBodyBytes+=e.downloadBytes??0;}}
  await writeFile(output+'/live.json',JSON.stringify(evidence,null,2));
  await writeFile(output+'/live-'+prefix.split('/').at(-1)+'.json',JSON.stringify(evidence,null,2));
  console.log(JSON.stringify({prefix,checks:evidence.checks,gates:evidence.gates,blocker:evidence.blocker,cleanup:evidence.cleanup,counters:evidence.counters},null,2));
}
