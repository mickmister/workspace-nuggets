import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { open, record, instrument, forward } from './domain.mjs';
import { configured } from './s3.mjs';
import { classifyWriteError } from './verdicts.mjs';
let db,col,inst;
const send=x=>process.send(x);
process.on('message', async msg=>{
  try {
    if(msg.op==='open') {
      const {backend}=configured(msg.prefix,event=>send({event}));
      const t=performance.now();
      ({db,col}=await open(join(process.env.TMPDIR,msg.local),{backend,agentId:msg.actor}));
      inst=instrument(col);
      send({ok:true,ms:performance.now()-t});
    } else if(msg.op==='read') {
      await col.refresh(); const r=await col.findOne(record(msg.i)._id); send({ok:true,record:r,version:col.store.get(record(msg.i)._id)?._version});
    } else if(msg.op==='write') {
      const r=record(msg.i,msg.links); if(msg.revision) r.revision=msg.revision;
      const result=await col.upsert(r._id,r,msg.expected===undefined?{}:{expectedVersion:msg.expected});
      send({ok:true,result});
    } else if(msg.op==='lookup') {
      inst.reset(); const t=performance.now();
      const rows=await forward(col,Array.from({length:50},(_,i)=>record(i).external_key),msg.refresh);
      send({ok:true,ms:performance.now()-t,counters:inst.counts,present:rows.filter(r=>r.status==='present').length});
    } else if(msg.op==='close') {await db.close(); send({ok:true}); process.disconnect();}
  } catch(error) {
    send(classifyWriteError(error,msg.op==='write'?{id:record(msg.i)._id,expected:msg.expected}:{}));
  }
});
