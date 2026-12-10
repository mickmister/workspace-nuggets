import {createHash, randomUUID} from 'node:crypto';
import type {Cell, DocumentStorage, RecordValue} from '../src/index.ts';

/** Atomic test double, not a qualified provider or substitute for AgentDB. */
export class MemoryStorage implements DocumentStorage {
  records = new Map<string, RecordValue<unknown>>();
  cells = new Map<string, Uint8Array>();
  writes = 0;
  afterCas?: (key: string, value: any) => Promise<void>;
  beforeCas?: (key: string, value: any) => Promise<void>;
  stageFailure = false;
  readFailure = false;
  async readRecord(key: string, signal: AbortSignal) {
    signal.throwIfAborted(); if (this.readFailure) throw Error('Injected unavailable store');
    return structuredClone(this.records.get(key) ?? null);
  }
  async compareAndSwap(key: string, value: unknown, version: unknown, signal: AbortSignal) {
    signal.throwIfAborted(); await this.beforeCas?.(key, value); signal.throwIfAborted();
    const current = this.records.get(key);
    if ((current?.version ?? null) !== version) return null;
    const next = {value: structuredClone(value), version: String(++this.writes)};
    this.records.set(key, next);
    await this.afterCas?.(key, value);
    return structuredClone(next);
  }
  async stage(resource: string, bytes: Uint8Array, signal: AbortSignal): Promise<Cell> {
    signal.throwIfAborted();
    const pin: Cell = {format: 'agentdb-revision-cell-v1', workspace: 'ws-test', resource,
      revision: createHash('sha256').update(bytes).digest('hex'), cell: randomUUID(), bytes: bytes.length};
    this.cells.set(pin.cell, bytes.slice());
    if (this.stageFailure) {this.stageFailure = false; throw Error('Injected staging acknowledgement loss');}
    return pin;
  }
  async readCell(pin: Cell, signal: AbortSignal) {
    signal.throwIfAborted(); const bytes = this.cells.get(pin.cell);
    if (!bytes) throw Error('Exact cell unavailable');
    if (createHash('sha256').update(bytes).digest('hex') !== pin.revision) throw Error('Corrupt immutable cell');
    return bytes.slice();
  }
}
