// Local only. No caller-supplied paths on the bridge. No file contents in room storage.
import {constants} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {safe} from './handoff.mjs';
import {WIRE} from './limits.mjs';

export const fileMax=1024*1024, sliceMax=16*1024;
export const fileWire=4*(4*Math.ceil(fileMax/3)+16)+WIRE;
const check=(ok,msg='INVALID_FILE')=>{if(!ok)throw Error(msg)};
const digest=b=>createHash('sha256').update(b).digest('hex');
const kinds=['txt','md','diff','patch','csv','json'];
const scanText=text=>{
  check(safe(text)&&!/(?:^|[\s"'(`=])(?:\/(?:Users|home|private|var|tmp|Volumes)\/|~\/|[A-Za-z]:[\\/])|\b(?:authorization|proxy-authorization)\s*:\s*\S|\bBearer\s+\S{6,}/im.test(text),'FILE_BLOCKED');
};
const validate=(b,kind)=>{
  check(b.length>0&&b.length<=fileMax,'FILE_SIZE');
  let text;
  try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(b)}catch{throw Error('INVALID_FILE')}
  check(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text));
  scanText(text);
  if(kind==='csv'){
    // Do not treat a header declaring sensitive data as a harmless filename.
    const header=text.split(/\r?\n/,1)[0];
    check(!/(?:^|,)\s*"?\s*(?:password|passwd|api[_-]?key|secret|cookie|authorization|(?:access|auth|refresh)[_-]?token)\s*"?\s*(?:,|$)/i.test(header),'FILE_BLOCKED');
  }
  // Scan decoded strings as well as raw JSON, including duplicate properties.
  if(kind==='json'){
    const value=text.replace(/^\uFEFF/,'');
    try{JSON.parse(value)}catch{throw Error('INVALID_JSON_FILE')}
    const decoded=value.replace(/"(?:[^"\\]|\\.)*"/g,s=>'"'+JSON.parse(s)+'"');
    scanText(decoded);
  }
};
export async function loadFile(base,name){
  check(typeof name==='string'&&/^[\p{L}\p{N}_-][-\p{L}\p{N}_. ()]{0,158}\.(md|txt|diff|patch|csv|json)$/iu.test(name),'INVALID_FILE_NAME');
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
    validate(b,name.split(".").at(-1).toLowerCase());
    return {file_data:b.toString('base64'),file_kind:name.split('.').at(-1).toLowerCase(),tag:digest(b).slice(0,16)};
  }finally{await handle.close()}
}
export function checkFile({file_data,file_kind,...rest}){
  check(['open','send'].includes(rest.op)&&rest.upload===undefined);
  const data=Array.isArray(file_data)?file_data:[file_data];
  const formats=Array.isArray(file_kind)?file_kind:[file_kind];
  check(data.length>=1&&data.length<=4&&formats.length===data.length&&
    Array.isArray(file_data)===Array.isArray(file_kind)&&formats.every(x=>kinds.includes(x)));
  check(data.every(x=>typeof x==='string'&&x.length<=4*Math.ceil(fileMax/3))&&Buffer.byteLength(JSON.stringify(rest))<=WIRE);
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

// Return original byte ranges. No JSON reserialization (large integers,
// duplicate keys) or spreadsheet evaluation. CSV record 1 includes any header.
function recordAt(b,kind,n){
  check(Number.isSafeInteger(n)&&n>0&&['csv','json'].includes(kind),'INVALID_RANGE');
  const bom=b[0]===239&&b[1]===187&&b[2]===191?3:0;
  let start=bom,quoted=false,count=0;
  if(kind==='csv'){
    for(let i=start;i<=b.length;i++){
      if(b[i]===34){
        if(quoted&&b[i+1]===34)i++;
        else quoted=!quoted;
      }else if(!quoted&&(i===b.length||b[i]===10||b[i]===13)){
        if(b[i]===13&&b[i+1]===10)i++;
        const end=Math.min(b.length,i+1);
        if(start<end&&++count===n)return [start,end];
        start=end;
      }
    }
  }else{
    const ws=x=>[32,9,10,13].includes(x);
    while(ws(b[start]))start++;
    check(b[start]===91||b[start]===123,'INVALID_RANGE');
    let depth=1;
    start++;
    for(let i=start;i<b.length;i++){
      const x=b[i];
      if(quoted&&x===92){i++;continue}
      if(x===34)quoted=!quoted;
      if(quoted)continue;
      if(x===91||x===123)depth++;
      if(x===93||x===125)depth--;
      if(!depth||(depth===1&&x===44)){
        while(start<i&&ws(b[start]))start++;
        if(start<i&&++count===n)return [start,i];
        start=i+1;
        if(!depth)break;
      }
    }
  }
  throw Error('INVALID_RANGE');
}
// Longest unchanged prefix and suffix, both cut on UTF-8 boundaries.
// Offsets are half-open. A deletion has an empty new range.
function changedRange(old,b){
  let start=0,left=old.length,end=b.length;
  while(start<Math.min(left,end)&&old[start]===b[start])start++;
  while(start>0&&(continuation(old,start)||continuation(b,start)))start--;
  while(left>start&&end>start&&old[left-1]===b[end-1]){left--;end--}
  while(continuation(old,left)||continuation(b,end)){left++;end++}
  return {start,oldEnd:left,end};
}

export class Files{
  #items=new Map();
  clear(){for(const x of this.#items.values())clearTimeout(x.timer);this.#items.clear()}
  prepare(a,op){
    if(a.file_data===undefined)return;
    checkFile({...a,op});
    check(a.scope,'SESSION_CHANGED');
    if(Array.isArray(a.file_data)){
      const parts=a.file_data.map((file_data,i)=>this.prepare({...a,file_data,file_kind:a.file_kind[i]},op));
      check(this.#items.size+parts.length<=16,'FILE_CAPACITY');
      check(new Set(parts.map(x=>x.meta.sha256)).size===parts.length,'DUPLICATE_ATTACHMENT');
      return parts;
    }
    const bytes=Buffer.from(a.file_data,'base64');
    check(bytes.toString('base64')===a.file_data);
    validate(bytes,a.file_kind);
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
    if(Array.isArray(file)){
      result.attachments=file.map((x,i)=>{
        const out={roomUri:result.roomUri,round:result.round};
        x.meta.slot=i+1;
        this.bind(x,out,from);return out.attachments[0];
      });
      return;
    }
    const id=randomUUID(),ttl=1800000;
    const ref={id,room_uri:result.roomUri,round:result.round,from,...file.meta,expires:Date.now()+ttl};
    const timer=setTimeout(()=>this.#items.delete(id),ttl);timer.unref();
    this.#items.set(id,{ref,bytes:file.bytes,timer});
    result.attachments=[{...ref}];
  }
  hasLive(now){return [...this.#items.values()].some(x=>x.ref.expires>now)}
  list(uri){
    return [...this.#items.values()].map(x=>({...x.ref})).filter(r=>r.room_uri===uri&&r.expires>Date.now());
  }
  read({room_uri,attachment_id,sha256,offset,line,record,prior,limit=sliceMax}){
    const item=this.#items.get(attachment_id);
    check(item&&item.ref.expires>Date.now()&&item.ref.room_uri===room_uri,'FILE_UNAVAILABLE');
    const {ref,bytes:b}=item;
    check(ref.sha256===sha256,'FILE_VERSION_MISMATCH');
    check((line===undefined||offset===undefined)&&Number.isSafeInteger(limit)&&limit>0&&limit<=sliceMax,'INVALID_RANGE');
    if(prior!==undefined){
      check(prior&&line===undefined&&offset===undefined&&record===undefined,'INVALID_RANGE');
      const old=this.#items.get(prior.attachment_id);
      check(old&&old.ref.room_uri===room_uri&&old.ref.expires>Date.now(),'FILE_UNAVAILABLE');
      check(old.ref.sha256===prior.sha256&&old.ref.format===ref.format&&old.ref.from===ref.from&&
        old.ref.round<ref.round,'FILE_VERSION_MISMATCH');
      return {status:'FILE_CHANGE',untrusted:true,attachment_id,sha256,previous:old.ref.sha256,
        ...changedRange(old.bytes,b)};
    }
    if(record!==undefined)check(line===undefined,'INVALID_RANGE');
    const [first,stop]=record===undefined?[0,b.length]:recordAt(b,ref.format,record);
    const start=line!==undefined?lineStart(b,line):(offset===undefined?first:offset);
    check(start>=first&&start<stop,'INVALID_RANGE');
    check(Number.isSafeInteger(start)&&start>=0&&start<b.length&&!continuation(b,start),'INVALID_RANGE');
    let end=Math.min(start+limit,stop);
    while(end>start&&continuation(b,end))end--;
    check(end>start,'LIMIT_TOO_SMALL');
    return {status:'FILE_SLICE',untrusted:true,attachment_id,sha256,start,end,size:b.length,
      ...(record===undefined?{}:{record,recordEnd:stop}),next:end<stop?end:null,partial:start!==0||end!==b.length,text:b.toString('utf8',start,end)};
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
