import {build} from 'esbuild';
// Same qualified portability treatment as workflow-tools: devframe 1.4.0
// imports an unused Node validation-cache hash. Tree-shake only that unused
// import; the final metafile MUST contain no external imports.
const unusedNodeHash = {name: 'unused-devframe-node-hash', setup(builder) {
  builder.onResolve({filter: /^node:crypto$/}, () => ({path: 'node:crypto', external: true, sideEffects: false}));
}};
const result = await build({entryPoints: ['src/browser.ts'], outfile: 'dist/documents.mjs',
  bundle: true, format: 'esm', platform: 'browser', conditions: ['browser', 'workerd'], target: 'es2022', metafile: true, plugins: [unusedNodeHash]});
const external = Object.values(result.metafile.outputs).flatMap(o => o.imports).filter(i => i.external);
if (external.length) throw Error('Portable document bundle has external imports');
console.log(JSON.stringify({externalImports: external.length, bytes: result.metafile.outputs['dist/documents.mjs'].bytes}));
