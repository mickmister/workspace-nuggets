import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { open, record } from './domain.mjs';
import { aggregate, omittedGates } from './verdicts.mjs';
assert(process.env.TMPDIR,'run with vd-disposable');
const evidence={kind:'local-disk-diagnostic',checks:[],gate:'UNQUALIFIED',gates:omittedGates()};
const dir=join(process.env.TMPDIR,'disk');
let db,col;
try {
  ({db,col}=await open(dir,{storageMode:'disk'}));
  const rows=Array.from({length:12},(_,i)=>record(i,['A']));
  await col.insertMany(rows); await db.close(); // disk close compacts
  ({db,col}=await open(dir,{storageMode:'disk'}));
  const point=await col.findOne(rows[0]._id);
  assert(point); evidence.checks.push({name:'compacted-point-read',status:'PASS'});
  for(let i=0;i<2;i++) {
    const before=await col.find({filter:{workspace_ids:{$contains:'A'}},limit:7});
    await col.refresh();
    const after=await col.find({filter:{workspace_ids:{$contains:'A'}},limit:7});
    evidence.checks.push({name:'refresh-membership-'+i,status:before.records.length===7&&after.records.length===7?'PASS':'FAILED',before:before.records.length,after:after.records.length,expectedFirstPage:7});
  }
} catch(error){evidence.checks.push({name:'disk-diagnostic',status:'FAILED',error:error.name,code:error.code??null});}
finally {
  if(db) await db.close();
  evidence.gate=aggregate(evidence.checks);
  evidence.gates.diskRefreshCorrectness=evidence.gate;
  await mkdir(new URL('./output/',import.meta.url),{recursive:true});
  await writeFile(new URL('./output/disk.json',import.meta.url),JSON.stringify(evidence,null,2));
  console.log(JSON.stringify(evidence,null,2));
}
