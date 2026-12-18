// Anchored to installed agentdb@2.3.0 dist/collection.js::checkVersion.
// Never forward raw error messages, names, storage codes or record IDs over IPC.
export function classifyWriteError(error, {id, expected} = {}) {
  if (error?.constructor === Error && /^[a-f0-9]{64}$/.test(id ?? '') &&
      Number.isSafeInteger(expected) && expected >= 0) {
    const prefix = `Conflict: record '${id}' is at version `;
    const suffix = `, expected ${expected}`;
    const message = error.message;
    if (message.startsWith(prefix) && message.endsWith(suffix)) {
      const current = message.slice(prefix.length, -suffix.length);
      if (/^(0|[1-9][0-9]*)$/.test(current) && Number.isSafeInteger(Number(current)) && Number(current) !== expected)
        return {ok:false,code:'VERSION_CONFLICT'};
    }
  }
  return {ok:false,code:'UNEXPECTED_ERROR'};
}
const equalSet = (a,b) => Array.isArray(a) && Array.isArray(b) &&
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
export function raceVerdict(writes, observedLinks, proposals, requiredLinks, requireConflict = false) {
  if (writes.some(w => w.ok !== true && w.code !== 'VERSION_CONFLICT')) return 'FAILED';
  const accepted = writes.flatMap((w,i) => w.ok === true ? [i] : []);
  // Conflict alone is insufficient: one acknowledged winner's exact state must survive.
  if (writes.some(w => w.code === 'VERSION_CONFLICT'))
    return accepted.length === 1 && equalSet(observedLinks,proposals[accepted[0]]) ? 'PASS' : 'FAILED';
  return !requireConflict && accepted.length === writes.length && equalSet(observedLinks,requiredLinks) ? 'PASS' : 'FAILED';
}
export function staleVerdict(retry, before, after) {
  // Preserve full logical record (including application revision), not only empty links.
  return retry.ok === false && retry.code === 'VERSION_CONFLICT' && before !== undefined &&
    JSON.stringify(before) === JSON.stringify(after) ? 'PASS' : 'FAILED';
}
export const omittedGates = () => Object.fromEntries([
  'productionAuth','realNetworkUncertainOutcomesAndQuarantine','nonwritingReadOnlyLifecycle',
  'staleViewCancellation','otherProvider','otherProviderDisk','crossWriterDisk','preallocation'
].map(name => [name,'UNQUALIFIED']));
export function aggregate(checks) {
  return checks.some(c=>c.status === 'FAILED') ? 'FAILED' :
    checks.length && checks.every(c=>c.status === 'PASS') ? 'PASS' : 'UNQUALIFIED';
}
