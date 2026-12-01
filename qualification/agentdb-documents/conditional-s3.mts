import {GetObjectCommand, PutObjectCommand} from '@aws-sdk/client-s3';
import type {ConditionalRecordBackend} from '../../../agentdb-conditional-publication/src/conditional-records.ts';

type Client = {send(command: unknown): Promise<any>};
const status = (error: any, code: number) => error?.$metadata?.httpStatusCode === code;

/** Qualification transport for the proposed AgentDB backend capability, not
 * a second nugs head protocol. No GET+PUT emulation, locks, delete or WAL code.
 * A real provider MUST supply atomic IfMatch/IfNoneMatch and strong point reads.
 */
export class ConditionalS3Records implements ConditionalRecordBackend {
  private readonly client: Client;
  private readonly bucket: string;
  private readonly prefix: string;
  constructor(client: Client, bucket: string, prefix: string) {
    this.client = client; this.bucket = bucket; this.prefix = prefix.replace(/\/+$/, '') + '/';
  }
  async readConditionalBlob(path: string, maxBytes: number) {
    let result: any;
    try {result = await this.client.send(new GetObjectCommand({Bucket: this.bucket, Key: this.prefix + path}));}
    catch (error) {if (status(error, 404)) return null; throw error;}
    if (typeof result.ETag !== 'string' || !result.ETag) throw Error('Missing provider version');
    if (!result.Body || !result.Body[Symbol.asyncIterator]) throw Error('Streaming body required');
    const chunks: Buffer[] = []; let size = 0;
    // Do not trust ContentLength alone; cap bytes before buffering each chunk.
    for await (const chunk of result.Body) {
      const bytes = Buffer.from(chunk);
      if (size + bytes.length > maxBytes) throw Error('Conditional record exceeds byte limit');
      chunks.push(bytes); size += bytes.length;
    }
    return {bytes: Buffer.concat(chunks, size), version: result.ETag};
  }
  async compareAndSwapBlob(path: string, bytes: Buffer, expected: string | null) {
    try {
      const result = await this.client.send(new PutObjectCommand({
        Bucket: this.bucket, Key: this.prefix + path, Body: bytes,
        ContentType: 'application/json',
        ...(expected === null ? {IfNoneMatch: '*'} : {IfMatch: expected}),
      }));
      if (typeof result.ETag !== 'string' || !result.ETag) throw Error('Uncertain write: missing provider version');
      return result.ETag;
    } catch (error) {
      // 409/5xx/timeouts may be ambiguous (including automatic SDK retries).
      // Only a definitive 412 is a conflict at this transport boundary; domain
      // code reconciles even 412 before reporting that an operation did not win.
      if (status(error, 412)) return null;
      throw error;
    }
  }
}
