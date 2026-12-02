import {ConditionalRecordStore, type ConditionalRecordToken} from '../../../agentdb-conditional-publication/src/conditional-records.ts';
import {RevisionCells} from './revision-cells.mts';
import type {ReviewStore, NativePin, PublicationState} from '../../packages/reviews/src/index.ts';

/** Qualification host adapter. The maintained portable package has no source-fork
 * imports; only this private binding uses the proposed AgentDB capability.
 */
export function reviewStore(cells: RevisionCells, records: ConditionalRecordStore): ReviewStore {
  return {
    async read(pin: NativePin, signal) {signal.throwIfAborted(); const bytes = await cells.read(pin); signal.throwIfAborted(); return bytes;},
    async stage(resource, bytes, signal) {signal.throwIfAborted(); const pin = await cells.put(resource, bytes); signal.throwIfAborted(); return pin;},
    async state(id, signal) {signal.throwIfAborted(); const r = await records.get<PublicationState>(id); return r ? {value: r.value, version: r.token} : undefined;},
    async compareAndSwap(id, state, version, signal) {
      signal.throwIfAborted();
      const r = await records.compareAndSwap(id, state, version as ConditionalRecordToken | null);
      return r ? {value: r.value, version: r.token} : undefined;
    },
  };
}
