import {build} from 'esbuild';
const result = await build({entryPoints: ['src/index.ts'], bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
  outfile: 'dist/browser.mjs', metafile: true});
const imports = Object.values(result.metafile.outputs).flatMap(output => output.imports);
if (imports.length) throw Error('Unexpected runtime imports in portable review bundle');
console.log(JSON.stringify({bytes: Object.values(result.metafile.outputs)[0].bytes, externalImports: imports.length}));
