// Replaced at installation with a unique per-install ID; development builds stay standalone.
import { readFileSync } from 'node:fs';
export const generation=null;
export const terminal='node ~/.local/share/'+(generation?'envoy-desktop-v1':'envoy-desktop')+'/desktop/codex.mjs';
export function committed(){
  if(!generation)return true;
  try{return readFileSync(new URL('../READY',import.meta.url),'utf8')===generation}
  catch{return false}
}
