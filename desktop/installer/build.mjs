// Run from the repository root after installing locked build dependencies.
import fs from 'node:fs';
import {join,resolve,basename} from 'node:path';
import {execFileSync} from 'node:child_process';
import {generateKeyPairSync,sign,createPrivateKey,createPublicKey} from 'node:crypto';
import {tree,hash,verifyBundle} from './integrity.mjs';
const out=resolve(process.argv[2]||'artifacts/envoy-desktop-mac');
if(fs.existsSync(out))throw Error('Choose a new output directory');
const dest=join(out,'payload'),tool=join(out,'installer');
for(const folder of [join(dest,'desktop'),tool])fs.mkdirSync(folder,{recursive:true});
const copy=(source,to)=>fs.copyFileSync(source,join(to,basename(source)));
const ci=cwd=>execFileSync('npm',['ci','--omit=dev','--ignore-scripts','--no-bin-links','--no-audit','--no-fund','--prefer-offline'],{cwd,stdio:'inherit'});
const source='desktop/installer';
for(const file of ['package.json','package-lock.json']){
  copy(file,dest);copy(join(source,file),tool);
}
ci(dest);ci(tool);
const meter=join(dest,'desktop/meter');
fs.mkdirSync(meter);
for(const f of ['package.json','package-lock.json','tokens.mjs'])copy(join('desktop/meter',f),meter);
ci(meter);
execFileSync(process.execPath,['node_modules/typescript/bin/tsc','--outDir',join(dest,'dist')],{stdio:'inherit'});
for(const f of ['access.mjs','approvals.mjs','analytics.mjs','room-stats.mjs','stall.mjs','context-cost.mjs','turn.mjs','files.mjs','lean.mjs','incremental.mjs','images.mjs','image-source.mjs','limits.mjs','receipts.mjs','quick.mjs','reverse.mjs','consult.mjs','delegates.mjs','profiles.mjs','desk.mjs','tasks.mjs','codex-queue.mjs','app.js','ui.mjs','update-check.mjs','view.mjs','index.html','style.css','catalog.mjs','cli.mjs','client.mjs','codex.mjs','deployment.mjs','handoff.mjs','mcp.mjs','pair.mjs','panel.mjs','preview.mjs','README.md'])
  copy(join('desktop',f),join(dest,'desktop'));
for(const f of ['config.mjs','integrity.mjs','icons.mjs','manage.mjs','main.mjs'])copy(join(source,f),tool);
const runtimeInstaller=join(dest,'desktop/installer');
fs.mkdirSync(runtimeInstaller);
for(const file of JSON.parse(fs.readFileSync('package.json','utf8')).files)
  if(file.startsWith('desktop/installer/'))copy(file,runtimeInstaller);
copy('LICENSE',out);
copy('SKILL.md',dest);
copy(join(source,'README.md'),out);
copy(join(source,'envoy-desktop'),out);
fs.chmodSync(join(out,'envoy-desktop'),0o755);
// Development signing key is ephemeral. For a public release supply an independently trusted signer.
const signer=process.env.ENVOY_RELEASE_KEY_FILE;
const privateKey=signer?createPrivateKey(fs.readFileSync(signer)):generateKeyPairSync('ed25519').privateKey;
if(privateKey.asymmetricKeyType!=='ed25519')throw Error('Release key must be Ed25519');
const pub=createPublicKey(privateKey).export({type:'spki',format:'pem'});
const pkgVersion=JSON.parse(fs.readFileSync('package.json','utf8')).version;
const manifest=JSON.stringify({version:pkgVersion+'-local',localTest:!signer,payload:tree(dest),installer:tree(tool),entry:hash(fs.readFileSync(join(out,'envoy-desktop')))},null,2);
fs.writeFileSync(join(out,'manifest.json'),manifest);
fs.writeFileSync(join(out,'public.pem'),pub);
fs.writeFileSync(join(out,'manifest.sig'),sign(null,Buffer.from(manifest),privateKey));
verifyBundle(out);
console.log('Verified bundle. Public key fingerprint (PEM SHA-256)',hash(pub));
