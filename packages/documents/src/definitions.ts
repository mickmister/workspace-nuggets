import {createDefineWrapperWithContext, RpcFunctionsCollectorBase} from 'devframe/rpc';
import {z} from 'zod';
import {DocumentService, writeSchema, documentSchema, documentSummarySchema, resultSchema} from './index.ts';

export type DocumentInvocation = {service: DocumentService; signal: AbortSignal};
const define = createDefineWrapperWithContext<DocumentInvocation>();
const selected = z.strictObject({documentId: z.uuid()});
const exact = selected.extend({revisionId: z.uuid().optional()});
const history = selected.extend({fromRevision: z.uuid().optional(), limit: z.number().int().min(1).max(16).optional()});
const operation = selected.extend({operationId: writeSchema.shape.operationId});

/** All adapters register these exact definitions. Storage/actor/workspace come
 * from the trusted host context, never payload-provided credentials or prefixes.
 */
export const documentDefinitions = [
  define({name: 'document_write', type: 'action', args: [writeSchema] as const,
    returns: z.strictObject({result: resultSchema}),
    agent: {title: 'Write document', description: 'Create/update a task-independent Markdown snapshot. Retain operationId; expectedRevision=null is create-only. Rename by writing a new path with unchanged content. Conflict is not a silent rebase.', safety: 'action'},
    setup: ctx => ({async handler(raw: unknown) {
      return {result: await ctx.service.write(writeSchema.parse(raw), ctx.signal)};
    }}),
  }),
  define({name: 'document_read', type: 'query', args: [exact] as const,
    returns: z.strictObject({document: documentSchema}),
    agent: {title: 'Read document', description: 'Read clean Markdown and metadata by stable document ID, optionally at an exact immutable revision. Paths and task IDs are not identities.', safety: 'read'},
    setup: ctx => ({async handler(raw: unknown) {
      const input = exact.parse(raw);
      return {document: await ctx.service.read(input.documentId, input.revisionId, ctx.signal)};
    }}),
  }),
  define({name: 'document_history', type: 'query', args: [history] as const,
    returns: z.strictObject({items: z.array(documentSummarySchema), nextRevision: z.uuid().nullable()}),
    agent: {title: 'Document history', description: 'Read bounded newest-first revision metadata without repeating Markdown bodies. Read a selected revision with document_read. Pass nextRevision as fromRevision for the next page. No history is pruned.', safety: 'read'},
    setup: ctx => ({async handler(raw: unknown) {
      const input = history.parse(raw);
      return ctx.service.history(input.documentId, input.fromRevision, input.limit, ctx.signal);
    }}),
  }),
  define({name: 'document_reconcile', type: 'query', args: [operation] as const,
    returns: z.strictObject({result: resultSchema}),
    agent: {title: 'Reconcile document write', description: 'Read the outcome of the same actor-bound operation after interruption. Pending is not permission to allocate a new operation or overwrite a newer revision.', safety: 'read'},
    setup: ctx => ({async handler(raw: unknown) {
      const input = operation.parse(raw);
      return {result: await ctx.service.reconcile(input.documentId, input.operationId, ctx.signal)};
    }}),
  }),
] as const;

export async function invokeDocument(ctx: DocumentInvocation, name: string, input: unknown) {
  const definition = documentDefinitions.find(d => d.name === name);
  if (!definition) throw Error('Unknown document capability');
  const collector = new RpcFunctionsCollectorBase<Record<string, (input: unknown) => Promise<unknown>>, DocumentInvocation>(ctx);
  collector.register(definition);
  const handler = await collector.getHandler(name);
  return handler(input);
}
