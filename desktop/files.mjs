// Local only. No caller-supplied paths on the bridge. No file contents in room storage.
import {constants} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {safe} from './handoff.mjs';
import {WIRE} from './limits.mjs';

export const fileMax=1024*1024, sliceMax=16*1024;
export const fileWire=4*Math.ceil(fileMax/3)+WIRE;
const check=(ok,msg='INVALID_FILE')=>{if(!ok)throw Error(msg)};
const digest=b=>createHash('sha256').update(b).digest('hex');
const kinds=['txt','md','diff','patch'];
const validate=b=>{
  check(b.length>0&&b.length<=fileMax,'FILE_SIZE');
  let text;
  try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(b)}catch{throw Error('INVALID_FILE')}
  check(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text));
  check(safe(text)&&!/(?:^|[\s"'(`=])(?:\/(?:Users|home|private|var|tmp|Volumes)\/|~\/|[A-Za-z]:[\\/])|\b(?:authorization|proxy-authorization)\s*:\s*\S|\bBearer\s+\S{6,}/im.test(text),'FILE_BLOCKED');
};
export async function loadFile(base,name){
  check(typeof name==='string'&&/^[\p{L}\p{N}_-][-\p{L}\p{N}_. ()]{0,158}\.(md|txt|diff|patch)$/iu.test(name),'INVALID_FILE_NAME');
  const dir=join(base,'outbox');
  for(const path of [base,dir]){
    const st=await lstat(path);
    check(st.isDirectory()&&st.uid===process.getuid()&&!(st.mode&0o077),'PRIVATE_DIRECTORY_REQUIRED');
  }
  const handle=await open(join(dir,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const st=await handle.stat({bigint:true});
    check(st.isFile()&&st.nlink===1n&&st.uid===BigInt(process.getuid())&&(st.mode&0o777n)===0o600n);
    check(st.size>0n&&st.size<=BigInt(fileMax),'FILE_SIZE');
    const b=Buffer.alloc(Number(st.size));
    check((await handle.read(b,0,b.length,0)).bytesRead===b.length);
    const end=await handle.stat({bigint:true});
    check(end.size===st.size&&end.ctimeNs===st.ctimeNs&&st.mtimeNs===end.mtimeNs,'FILE_CHANGED');
    validate(b);
    return {file_data:b.toString('base64'),file_kind:name.split('.').at(-1).toLowerCase(),tag:digest(b).slice(0,16)};
  }finally{await handle.close()}
}
export function checkFile({file_data,file_kind,...rest}){
  check(['open','send'].includes(rest.op)&&rest.upload===undefined&&kinds.includes(file_kind));
  check(typeof file_data==='string'&&file_data.length<=fileWire-WIRE&&Buffer.byteLength(JSON.stringify(rest))<=WIRE);
}
function lineStart(b,line){
  check(Number.isSafeInteger(line)&&line>0,'INVALID_RANGE');
  let pos=0;
  for(let k=1;k<line;k++){
    pos=b.indexOf(10,pos)+1;
    check(pos>0&&pos<b.length,'INVALID_RANGE');
  }
  return pos;
}
const continuation=(b,i)=>(b[i]&192)===128;
export class Files{
  #items=new Map();
  clear(){for(const x of this.#items.values())clearTimeout(x.timer);this.#items.clear()}
  prepare(a,op){
    if(a.file_data===undefined)return;
    checkFile({...a,op});
    check(a.scope,'SESSION_CHANGED');
    const bytes=Buffer.from(a.file_data,'base64');
    check(bytes.toString('base64')===a.file_data);
    validate(bytes);
    const sha256=digest(bytes);
    check(a.content.includes('[Envoy file '+sha256.slice(0,16)+' · use verified attachments only]'));
    for(const [id,x] of this.#items)if(x.ref.expires<=Date.now()){clearTimeout(x.timer);this.#items.delete(id)}
    check(this.#items.size<16,'FILE_CAPACITY');
    let lines=bytes.at(-1)===10?0:1;
    for(const c of bytes)if(c===10)lines++;
    return {bytes,meta:{kind:'file',format:a.file_kind,size:bytes.length,lines,sha256}};
  }
  bind(file,result,from){
    if(!file)return;
    const id=randomUUID(),ttl=1800000;
    const ref={id,room_uri:result.roomUri,round:result.round,from,...file.meta,expires:Date.now()+ttl};
    const timer=setTimeout(()=>this.#items.delete(id),ttl);timer.unref();
    this.#items.set(id,{ref,bytes:file.bytes,timer});
    result.attachments=[{...ref}];
  }
  list(uri){
    return [...this.#items.values()].map(x=>({...x.ref})).filter(r=>r.room_uri===uri&&r.expires>Date.now());
  }
  read({room_uri,attachment_id,sha256,offset,line,limit=sliceMax}){
    const item=this.#items.get(attachment_id);
    check(item&&item.ref.expires>Date.now()&&item.ref.room_uri===room_uri,'FILE_UNAVAILABLE');
    const {ref,bytes:b}=item;
    check(ref.sha256===sha256,'FILE_VERSION_MISMATCH');
    check((line===undefined||offset===undefined)&&Number.isSafeInteger(limit)&&limit>0&&limit<=sliceMax,'INVALID_RANGE');
    const start=line!==undefined?lineStart(b,line):(offset===undefined?0:offset);
    check(Number.isSafeInteger(start)&&start>=0&&start<b.length&&!continuation(b,start),'INVALID_RANGE');
    let end=Math.min(start+limit,b.length);
    while(end>start&&continuation(b,end))end--;
    check(end>start,'LIMIT_TOO_SMALL');
    return {status:'FILE_SLICE',untrusted:true,attachment_id,sha256,start,end,size:b.length,
      next:end<b.length?end:null,partial:start!==0||end!==b.length,text:b.toString('utf8',start,end)};
  }
}
export const fileWarning='File unavailable. Hold and request explicit reselection. Never substitute a newer version.';
export const missingFile=(room,attached)=>room.messages?.some(m=>{
  if(!m.accepted)return false;
  const tags=m.body.matchAll(/\[Envoy file ([a-f0-9]{16}) · use verified attachments only\]/g);
  for(const [,tag] of tags){
    if(!attached.some(x=>x.kind==='file'&&x.round===m.header?.round&&
      x.from===m.authorId&&x.sha256?.startsWith(tag)))return true;
  }
  return false;
});
