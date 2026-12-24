import fs from 'node:fs';
import {join} from 'node:path';
import {createHash,verify} from 'node:crypto';
export const hash=data=>createHash('sha256').update(data).digest('hex');
export function tree(root,skipReady=false){
  const h=createHash('sha256');
  function walk(rel){
    for(const name of fs.readdirSync(join(root,rel)).sort()){
      const part=join(rel,name),p=join(root,part),s=fs.lstatSync(p);
      if(skipReady&&(part==='READY'||name==='.DS_Store'))continue;
      if(s.isDirectory()){walk(part);continue}
      if(!s.isFile())throw Error('UNSAFE_ENTRY');
      h.update(JSON.stringify([part,hash(fs.readFileSync(p))]));
    }
  }
  walk('');return h.digest('hex');
}
export function verifyBundle(base){
  const read=name=>fs.readFileSync(join(base,name));
  const manifest=read('manifest.json');
  if(!verify(null,manifest,read('public.pem'),read('manifest.sig')))throw Error('INVALID_SIGNATURE');
  const m=JSON.parse(manifest);
  if(m.payload!==tree(join(base,'payload'))||m.installer!==tree(join(base,'installer'))||
    m.entry!==hash(read('envoy-desktop')))throw Error('BUNDLE_CHANGED');
  return m;
}
