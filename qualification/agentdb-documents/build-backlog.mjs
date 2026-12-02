import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {build} from '../../packages/reviews/node_modules/esbuild/lib/main.js';

const root = fileURLToPath(new URL('../../../backlog-review-binding/', import.meta.url));
const expected = 'b449d9fa975e5773b815f8730aeb17cdf029cfc8';
if (execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim() !== expected) throw Error('Backlog source pin mismatch');
execFileSync('git', ['diff', '--exit-code', 'HEAD', '--', 'src'], {cwd: root});
await build({entryPoints: [root + 'src/engine/index.ts'], bundle: true, packages: 'external', platform: 'node', format: 'esm',
  target: 'node22', outfile: '.generated/backlog-engine.mjs'});
console.log(JSON.stringify({source: 'backloghq/backlog', commit: expected, operationalPackage: false}));
