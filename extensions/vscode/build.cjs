'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {pack} = require('./pack.cjs');

const root = path.resolve(__dirname, '../..');
const compiled = path.join(root, 'packages/cli/dist/npm');
const dist = path.join(root, 'dist');
fs.mkdirSync(dist, {recursive: true});
const stage = fs.mkdtempSync(path.join(dist, 'vsix-'));
const runtime = path.join(stage, 'runtime');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const ver = read(path.join(__dirname,'package.json')).version;
const cli = read(path.join(compiled, 'package.json'));
if (ver !== cli.version) throw Error('Rebuild the CLI and align the two package versions.');
const copy = (source, dest) => {
  fs.mkdirSync(path.dirname(dest), {recursive: true});
  fs.copyFileSync(source, dest);
};
for (const name of ['extension.js','model.js','README.md','package.json','media/agent-control.svg']) {
  copy(path.join(__dirname,name),path.join(stage,name));
}
for (const name of ['main.mjs','agent-ctrl.mjs','package.json']) copy(path.join(compiled,name),path.join(runtime,name));
for (const name of fs.readdirSync(path.join(compiled,'chunks'))) {
  if (!name.endsWith('.mjs')) throw Error('Unexpected CLI chunk');
  copy(path.join(compiled,'chunks',name),path.join(runtime,'chunks',name));
}

// Copy only the production dependency tree in the lockfile. Preserve nested versions.
const seen = new Set();
const notices = [];
const lock = read(path.join(root,'package-lock.json')).packages;
function include(name, parent) {
  let dir;
  for (let p=parent; p===root || p.startsWith(root+path.sep); p=path.dirname(p)) {
    const candidate=path.join(p,'node_modules',name);
    if (fs.existsSync(path.join(candidate,'package.json'))) { dir=candidate; break; }
  }
  if (!dir) throw Error('Missing dependency '+name);
  if (seen.has(dir)) return;
  seen.add(dir);
  const rel = path.relative(root,dir);
  const info = read(path.join(dir,'package.json'));
  if (lock[rel.split(path.sep).join('/')]?.version !== info.version) throw Error('Unexpected version of '+name);
  const license = /^(license|licence|notice|copyright|copying)/i;
  let attributed=false;
  function includeFolder(from) {
    for (const entry of fs.readdirSync(from,{withFileTypes:true})) {
      const src = path.join(from,entry.name);
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        if (!/^(node_modules|test|tests|bench|benchmarks|docs|examples|coverage)$/i.test(entry.name)) includeFolder(src);
      } else if (entry.isFile() && (license.test(entry.name) || /\.(?:js|mjs|cjs|json)$/i.test(entry.name))) {
        if (license.test(entry.name)) attributed=true;
        copy(src,path.join(runtime,path.relative(root,src)));
      }
    }
  }
  includeFolder(dir);
  if (!attributed) throw Error('Check license for '+name);
  notices.push(name+' '+info.version+'  '+info.license);
  for (const child of Object.keys(info.dependencies||{})) include(child,dir);
}
for(const name of Object.keys(cli.dependencies)) include(name,path.join(root,'packages/cli'));
fs.writeFileSync(path.join(stage,'THIRD-PARTY-NOTICES.txt'),notices.sort().join('\n')+'\n\nLicense files are included in the respective package folders.\n');
console.log(pack(stage,path.join(dist,'Agent-Control-'+ver+'.vsix')));
