import { createHash, randomUUID } from 'node:crypto';
import { AgentDB, defineSchema } from '@backloghq/agentdb';
export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function atom(x) { if (typeof x !== 'string' || !x.length || x !== x.trim()) throw Error('identity'); return x; }
// Authorities are verified opaque IDs, NOT user URLs. No SSH/HTTPS alias folding.
export function issue(provider, authority, id) {
  if (!['jira', 'linear'].includes(provider)) throw Error('provider');
  return ['issue-v1', provider, atom(authority), atom(id)];
}
export function workspace({authority, repository, namespace}) {
  return hash(['workspace-v1', atom(authority), atom(repository), atom(namespace)]);
}
export const mappingId = key => hash(key);
export const schema = mode => defineSchema({name:'external_issue_mappings', version:1, storageMode:mode,
  arrayIndexes:['workspace_ids'], textSearch:false});
export async function open(dir, opts = {}) {
  const db = await AgentDB.open(dir, {storageMode:'memory', maxFindLimit:7, checkpointThreshold:1000, ...opts});
  const col = await db.collection(schema(opts.storageMode ?? 'memory'));
  return {db, col};
}
export function record(i, links = []) {
  const external_key = issue('jira', 'verified-site-01', String(i));
  return {_id:mappingId(external_key), schema_version:1, external_key, workspace_ids:links, revision:randomUUID()};
}
export function valid(r, id) {
  if (r.schema_version !== 1 || mappingId(r.external_key) !== id || r._id !== id ||
      !Array.isArray(r.workspace_ids) || r.workspace_ids.length > 64 ||
      r.workspace_ids.some(x => typeof x !== 'string') || new Set(r.workspace_ids).size !== r.workspace_ids.length ||
      Buffer.byteLength(JSON.stringify(r)) > 16384) throw Error('corrupt');
  issue(...r.external_key.slice(1));
}
export async function forward(col, keys, refresh = true) {
  // Fixture-only API: selected collection is host-owned; raw admission precedes deduplication.
  if (Buffer.byteLength(JSON.stringify(keys)) > 65536 || keys.length > 50) throw Error('request-limit');
  const unique = new Map(keys.map(k => { if (JSON.stringify(issue(...k.slice(1))) !== JSON.stringify(k)) throw Error('identity'); return [mappingId(k),k]; }));
  if (refresh) await col.refresh(); // errors propagate; no successful empty fallback
  const result = [];
  for (const [id] of unique) {
    const r = await col.findOne(id);
    if (!r) result.push({id,status:'missing'});
    else { valid(r,id); result.push({id,status:'present',workspace_ids:[...r.workspace_ids]}); }
  }
  return result;
}
export async function reverse(col, refs, match, cap = 2000) {
  if (!refs.length || refs.length > 50 || !['any','all'].includes(match)) throw Error('query');
  const sets = [];
  for (const ref of new Set(refs)) {
    const found = new Set(); let offset = 0;
    for (;;) {
      // Requested limit deliberately exceeds effective library cap of 7.
      const page = await col.find({filter:{workspace_ids:{$contains:ref}},limit:50,offset});
      if (page.aborted) throw Error('incomplete');
      if (!page.records.length) break; // exhaustion only on EMPTY, not short/truncated/total
      for (const r of page.records) { valid(r,r._id); found.add(r._id); }
      offset += page.records.length;
      if (offset > cap) throw Error('bounded-limit');
    }
    sets.push(found);
  }
  const ids = [...new Set(sets.flatMap(s => [...s]))].filter(id => match === 'any' || sets.every(s => s.has(id))).sort();
  if (ids.length > cap) throw Error('bounded-limit');
  return ids; // detached strings only; caller holds lifecycle barrier across materialization
}
// Single-process fixture lifecycle exclusion only: no distributed writer ownership claim.
export class ObservationBarrier {
  tail = Promise.resolve();
  run(fn) {
    const result=this.tail.then(fn);
    this.tail=result.catch(()=>{});
    return result;
  }
}
export class Snapshots {
  constructor({now = Date.now, generation = randomUUID()} = {}) { this.now=now; this.generation=generation; this.items=new Map(); }
  create(ids, binding) {
    if (ids.length > 2000 || this.items.size >= 4 || Buffer.byteLength(JSON.stringify(ids)) > 8*1024*1024) throw Error('bounded-limit');
    const token=randomUUID(); this.items.set(token,{ids:[...ids],binding:hash(binding),generation:this.generation,expires:this.now()+120000}); return token;
  }
  page(token,binding,offset=0,size=5) {
    const s=this.items.get(token);
    if (!s || s.binding!==hash(binding) || s.generation!==this.generation || s.expires<=this.now()) throw Error('cursor-expired');
    if (!Number.isInteger(offset) || offset<0 || !Number.isInteger(size) || size<1 || size>200) throw Error('page-limit');
    return s.ids.slice(offset,offset+size);
  }
}
// Explicit installed-JS runtime seams (TS-private, not supported public API). No file modification.
export function instrument(col) {
  const counts={get:0,entries:0,filter:0,candidateCalls:0,candidates:0};
  for (const key of ['get','entries','filter']) {
    const fn=col.store[key].bind(col.store);
    col.store[key]=(...args)=>{counts[key]++; return fn(...args);};
  }
  const fn=col.indexedCandidates.bind(col);
  col.indexedCandidates=(filter)=>{ const ids=fn(filter); counts.candidateCalls++; counts.candidates+=ids?.size ?? 0; return ids; };
  return {counts,reset(){for(const k in counts) counts[k]=0;}};
}
