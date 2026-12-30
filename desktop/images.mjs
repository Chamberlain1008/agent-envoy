// Images travel only over the private socket. Neither paths nor image bytes
// belong in room text, queues, notifications or the panel web API.
import {crc32} from 'node:zlib';
import {createHash,randomUUID} from 'node:crypto';
import {WIRE} from './limits.mjs';

const MiB=1024*1024;
export const maxImage=4*MiB;
export const imageWire=8*Math.ceil(maxImage/3)+8+WIRE;
const signature=Buffer.from('89504e470d0a1a0a','hex');
const fail=()=>{throw Error('INVALID_IMAGE')};
export function dimensions(w,h){
  if(!Number.isInteger(w)||!Number.isInteger(h))fail();
  if(!(w>0&&h>0&&w<=8192&&h<=8192&&w*h<=16_000_000))throw Error('IMAGE_DIMENSIONS');
}
// Keep only the still raster and transparency from the system PNG encoder.
export function raster(buf){
  if(!buf.subarray(0,8).equals(signature))fail();
  const parts=[signature];
  let width,height,seen=false;
  for(let i=8;i+12<=buf.length;){
    const n=buf.readUInt32BE(i),end=i+n+12;
    if(end>buf.length||crc32(buf.subarray(i+4,end-4))!==buf.readUInt32BE(end-4))fail();
    const tag=buf.toString('latin1',i+4,i+8);
    if(i===8&&tag!=='IHDR')fail();
    if(tag==='IHDR'){
      if(i!==8||n!==13)fail();
      width=buf.readUInt32BE(i+8);height=buf.readUInt32BE(i+12);
      dimensions(width,height);
    }
    if(['IHDR','PLTE','tRNS','IDAT','IEND'].includes(tag))parts.push(buf.subarray(i,end));
    if(tag==='IDAT'&&n)seen=true;
    if(tag==='IEND'){
      if(n||!seen||end!==buf.length)fail();
      const bytes=Buffer.concat(parts);
      if(bytes.length>maxImage)throw Error('IMAGE_TOO_LARGE');
      return {width,height,bytes};
    }
    i=end;
  }
  fail();
}
export function checkUpload(data){
  const {upload,...rest}=data;
  const items=Array.isArray(upload)?upload:[upload];
  if(!['open','send'].includes(data.op)||items.length<1||items.length>2||
     items.some(x=>typeof x!=='string'||x.length>4*Math.ceil(maxImage/3)))fail();
  if(Buffer.byteLength(JSON.stringify(rest))>WIRE)throw Error('TOO_LARGE');
}
export class Images{
  #items=new Map();
  clear(){for(const x of this.#items.values())clearTimeout(x.timer);this.#items.clear()}
  prepare(a,op){
    if(a.upload===undefined)return;
    checkUpload({...a,op});
    if(!a.scope)throw Error('SESSION_CHANGED');
    if(Array.isArray(a.upload)){
      const parts=a.upload.map(upload=>this.prepare({...a,upload},op));
      if(new Set(parts.map(x=>x.tag)).size!==parts.length)throw Error('DUPLICATE_ATTACHMENT');
      if(this.#items.size+parts.length>16||[...this.#items.values(),...parts].reduce((s,x)=>s+x.bytes.length,0)>16*MiB)
        throw Error('IMAGE_CAPACITY');
      return parts;
    }
    const raw=Buffer.from(a.upload,'base64');
    if(raw.toString('base64')!==a.upload)fail();
    const png=raster(raw);
    png.tag=createHash('sha256').update(a.upload).digest('hex').slice(0,16);
    if(a.content!==undefined&&!a.content.includes('[Envoy image '+png.tag+' · use verified attachments only]'))fail();
    for(const [id,x] of this.#items)if(x.ref.expires<=Date.now()){
      clearTimeout(x.timer);this.#items.delete(id);
    }
    if(this.#items.size>=16||[...this.#items.values()].reduce((s,x)=>s+x.bytes.length,png.bytes.length)>16*MiB)
      throw Error('IMAGE_CAPACITY');
    return png;
  }
  bind(png,result,from){
    if(!png)return;
    if(Array.isArray(png)){
      result.attachments=png.map((x,i)=>{
        const out={roomUri:result.roomUri,round:result.round};
        x.slot=i+1;
        this.bind(x,out,from);return out.attachments[0];
      });
      return;
    }
    const id=randomUUID(),ttl=30*60*1000;
    const ref={id,room_uri:result.roomUri,round:result.round,from,tag:png.tag,...(png.slot?{slot:png.slot}:{}),width:png.width,height:png.height,
      mimeType:'image/png',expires:Date.now()+ttl};
    const timer=setTimeout(()=>this.#items.delete(id),ttl);
    timer.unref();
    this.#items.set(id,{ref,timer,bytes:png.bytes});
    result.attachments=[ref];
  }
  hasLive(now){return [...this.#items.values()].some(x=>x.ref.expires>now)}
  list(uri){
    return [...this.#items.values()].map(x=>x.ref).filter(r=>r.room_uri===uri&&r.expires>Date.now());
  }
  read(uri,id){
    const item=this.#items.get(id);
    if(!item||item.ref.expires<=Date.now()||item.ref.room_uri!==uri)throw Error('ATTACHMENT_UNAVAILABLE');
    return {status:'IMAGE',untrusted:true,attachment:item.ref,data:item.bytes.toString('base64')};
  }
}

export const missing='Missing image. It may have expired or been cleared by pause/restart. Never infer pixels from text.';
export const missingImage=(room,attached)=>room.messages?.some(m=>m.accepted&&
  [...m.body.matchAll(/\[Envoy image ([a-f0-9]{16}) · use verified attachments only\]/g)]
    .some(([,tag])=>!attached.some(x=>x.tag===tag&&x.round===m.header?.round&&x.from===m.authorId)));
