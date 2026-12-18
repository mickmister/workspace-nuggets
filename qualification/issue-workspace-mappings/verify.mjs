import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const pins={
  '@backloghq/agentdb':['2.3.0','sha512-OGtMKLX2i0PyjoSFTKJmhZUYp1lsCV6HUDY6NDPAY6BlJq0DFI7XxwwlHGNyuKWkCdrBW0Loq+crIWTjcLt6Ug=='],
  '@backloghq/opslog-s3':['0.4.1','sha512-+ej9vaD/0AHPVr5uJwfUk9LVthiFaOObSRZS4HQvoAaWJ7zV2R0hL3cY1v0bqPez8P6bBhx0Gl1wUHYNg2nMuw==']
};
const root=fileURLToPath(new URL('./',import.meta.url));
const lock=await readFile(root+'pnpm-lock.yaml','utf8');
const results=[];
for(const [name,[version,integrity]] of Object.entries(pins)){
  const pkg=JSON.parse(await readFile(root+'node_modules/'+name+'/package.json','utf8'));
  assert.equal(pkg.version,version); assert(lock.includes(integrity));
  const metadata=await (await fetch(`https://registry.npmjs.org/${name}/${version}`)).json();
  assert.equal(metadata.dist.integrity,integrity);
  const response=await fetch(metadata.dist.tarball); assert(response.ok);
  const bytes=Buffer.from(await response.arrayBuffer());
  assert.equal('sha512-'+createHash('sha512').update(bytes).digest('base64'),integrity);
  assert(process.env.TMPDIR,'run verify with vd-disposable');
  const unpack=join(process.env.TMPDIR,name.replace('/','-'));
  await mkdir(unpack,{recursive:true});
  const archive=join(unpack,'package.tgz'); await writeFile(archive,bytes);
  execFileSync('tar',['-xzf',archive,'-C',unpack]);
  let files=0;
  async function compare(relative='') {
    for(const item of await readdir(join(unpack,'package',relative),{withFileTypes:true})) {
      const path=join(relative,item.name);
      if(item.isDirectory()) await compare(path);
      else { assert(item.isFile(),'unexpected tar member'); assert.deepEqual(await readFile(join(unpack,'package',path)),await readFile(root+'node_modules/'+name+'/'+path),name+'/'+path); files++; }
    }
  }
  await compare();
  results.push({name,version,integrity,tarBytes:bytes.length,installedFilesByteCompared:files});
}
// Inventory the isolated installed closure, including entry-file digests; pnpm store status
// additionally checks content-addressed store files. Lock SHA pins the complete resolution.
const closure=[];
for (const item of await readdir(root+'node_modules/.pnpm',{withFileTypes:true})) {
  const entry=item.name;
  if (!item.isDirectory() || entry==='node_modules' || entry.startsWith('.')) continue;
  const modules=root+'node_modules/.pnpm/'+entry+'/node_modules/';
  for(const scope of await readdir(modules)) {
    if(scope.startsWith('.')) continue;
    const names=scope.startsWith('@')?(await readdir(modules+scope)).map(n=>scope+'/'+n):[scope];
    for(const name of names) {
      const pkg=JSON.parse(await readFile(modules+name+'/package.json','utf8'));
      if(!entry.startsWith(name.replace('/','+')+'@')) continue;
      const data=await readFile(modules+name+'/package.json');
      closure.push({name:pkg.name,version:pkg.version,packageJsonSha256:createHash('sha256').update(data).digest('hex')});
    }
  }
}
assert(closure.length>=100);
await mkdir(root+'output',{recursive:true});
await writeFile(root+'output/artifacts.json',JSON.stringify({pins:results,lockSha256:createHash('sha256').update(lock).digest('hex'),closure},null,2));
console.log(JSON.stringify({pins:results,closurePackages:closure.length}));
