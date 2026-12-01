import {createHash} from 'node:crypto';

type Input = {Key?: string; Prefix?: string; Body?: Uint8Array | string; Range?: string; IfNoneMatch?: string; IfMatch?: string; ContinuationToken?: string; MaxKeys?: number; Delimiter?: string};
type Event = {op: string; key?: string; bytes: number};
const failure = (name: string, status: number) => Object.assign(new Error(name), {name, $metadata: {httpStatusCode: status}});

/** Deterministic S3 command transport, NOT an AgentDB implementation or provider benchmark. */
export class ObjectService {
  objects = new Map<string, Buffer>();
  events: Event[] = [];
  fault?: {phase: 'before' | 'after'; matches: (key: string, bytes: Buffer) => boolean};
  beforePut?: (key: string, bytes: Buffer) => Promise<void>;
  afterPut?: (key: string, bytes: Buffer) => Promise<void>;
  async send(command: {constructor: {name: string}; input: Input}): Promise<any> {
    const op = command.constructor.name, i = command.input, key = i.Key ?? '';
    const e = {op, key: i.Key ?? i.Prefix, bytes: 0};
    this.events.push(e);
    if (op === 'PutObjectCommand') {
      const bytes = Buffer.from(i.Body ?? '');
      await this.beforePut?.(key, bytes);
      const fault = this.fault?.matches(key, bytes) ? this.fault : undefined;
      if (fault) this.fault = undefined;
      if (fault?.phase === 'before') throw failure('InjectedBeforeWrite', 503);
      if (i.IfNoneMatch === '*' && this.objects.has(key)) throw failure('PreconditionFailed', 412);
      if (i.IfMatch && this.etag(key) !== i.IfMatch) throw failure('PreconditionFailed', 412);
      this.objects.set(key, bytes);
      const version = this.etag(key);
      await this.afterPut?.(key, bytes);
      if (fault?.phase === 'after') throw failure('InjectedLostAcknowledgement', 503);
      return {ETag: version};
    }
    if (op === 'GetObjectCommand') {
      let b = this.objects.get(key);
      if (!b) throw failure('NoSuchKey', 404);
      if (i.Range) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(i.Range);
        if (!m) throw Error(`Unsupported range: ${i.Range}`);
        b = b.subarray(Number(m[1]), Number(m[2]) + 1);
      }
      const bytes = b;
      e.bytes = bytes.length;
      return {ETag: this.etag(key), ContentLength: bytes.length, Body: {
        transformToString: async () => bytes.toString(), transformToByteArray: async () => bytes,
        async *[Symbol.asyncIterator]() {yield bytes;},
      }};
    }
    if (op === 'HeadObjectCommand') {
      if (!this.objects.has(key)) throw failure('NotFound', 404);
      return {ETag: this.etag(key), ContentLength: this.objects.get(key)!.length};
    }
    if (op === 'DeleteObjectCommand') {this.objects.delete(key); return {};}
    if (op === 'ListObjectsV2Command') {
      if (i.Delimiter) throw Error('Delimiter semantics must be implemented before this fixture is used for them');
      const keys = [...this.objects.keys()].filter(k => k.startsWith(i.Prefix ?? '')).sort();
      const start = Number(i.ContinuationToken ?? 0), end = start + Math.min(i.MaxKeys ?? 1000, 1000);
      return {Contents: keys.slice(start, end).map(Key => ({Key, Size: this.objects.get(Key)!.length})), IsTruncated: end < keys.length, NextContinuationToken: end < keys.length ? String(end) : undefined};
    }
    throw Error(`Unsupported S3 command: ${op}`);
  }
  etag(key: string) {const b = this.objects.get(key); return b ? `"${createHash('sha256').update(b).digest('hex')}"` : undefined;}
  summary() {return {requests: this.events.length, getBytes: this.events.reduce((s, e) => s + e.bytes, 0), mutations: this.events.filter(e => /^(Put|Delete)/.test(e.op)).length};}
  /** Independent disposable backup copy. Lease objects are not application data. */
  backup() {return new Map([...this.objects].filter(([k]) => !/\/(\.lock|\.compact-lock)$/.test(k)).map(([k, b]) => [k, Buffer.from(b)]));}
}
