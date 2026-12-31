import {loadFile,fileWire} from './files.mjs';
import {loadImage} from './image-source.mjs';
import {imageWire} from './images.mjs';
import {createHash} from 'node:crypto';
import {WIRE} from './limits.mjs';
import {generation,committed} from './deployment.mjs';
import {openSync,closeSync,constants,fstatSync,readFileSync} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import {projectWrite,readVisible} from './lean.mjs';
import { handoff } from './handoff.mjs';
import {consultAndWait} from './quick.mjs';
import { uuid } from './catalog.mjs';
export const base=process.env.ENVOY_PAIR_DIR||process.env.ENVOY_DESKTOP_STATE_DIR||join(homedir(),'.local','state','envoy-pair');
export function hasConfiguredHelpers(dir=base,env=process.env){
  if(env.ENVOY_MCP_HELPERS==='1')return true;
  if(env.ENVOY_MCP_HELPERS==='0')return false;
  return helperConfiguration(dir).configured;
}
export function helperConfiguration(dir=base){
  const empty={configured:false,codex:false,agy:false};
  try{
    const fd=openSync(join(dir,'groups.json'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
      const st=fstatSync(fd);
      if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||(st.mode&0o077)||st.size>512*1024)return empty;
      const {groups,delegates}=JSON.parse(readFileSync(fd,'utf8'));
      if(!Array.isArray(groups))return empty;
      const has=role=>groups.some(g=>Array.isArray(g?.helpers?.[role])&&g.helpers[role].length>0);
      const codex=has('codex'),agy=has('agy');
      return {configured:codex||agy,codex,agy,delegates:Array.isArray(delegates)&&delegates.length>0};
    }finally{closeSync(fd)}
  }catch{return empty}
}
export const socketPath=join(base,generation?'bridge-'+generation+'.sock':'bridge.sock');
export function caller(role,meta={},env=process.env){
  if(!meta||typeof meta!=='object'||Array.isArray(meta))return;
  if(role==='agy'){
    const id=meta['antigravity.google/root_conversation_id'];
    return typeof id==='string'&&uuid.test(id)?id:undefined;
  }
  if(role!=='codex')return;
  const ids=[meta.threadId,meta['openai.com/threadId'],meta['openai.com/thread_id'],meta['codex/threadId'],meta['codex/thread_id'],meta['codexThreadId'],env.CODEX_THREAD_ID].filter(id=>id!==undefined);
  if(ids.some(id=>typeof id!=='string'||!uuid.test(id)))return;
  return new Set(ids).size===1?ids[0]:undefined;
}
// The installer only needs the panel's aggregate health, never a chat identity.
export function panelHealth(path=socketPath){
  return rpc('diagnostic',undefined,{op:'health'},path);
}
export async function call(role,id,args,path=socketPath){
  const wake=args.op==='delegate'&&['accept','claim'].includes(args.action)||args.op==='review'||args.op==='note'||args.op==='tasks'&&args.action==='claim';
  if(['read','wait'].includes(args.op))return {...await invoke(role,id,args,path),writesAllowed:false};
  if(!wake)return invoke(role,id,args,path);
  // Include bridge refusals (expired tickets, stale claims, busy pairs).
  const out=await invoke(role,id,args,path).catch(()=>({status:'PANEL_OFFLINE',isError:true}));
  if(!out.isError)return out;
  return {...out,...(args.op==='review'?{writesAllowed:false}:{}),instruction:'Stop. Do not resend.'+(out.instruction?' '+out.instruction:'')};
}
async function invoke(role,id,args,path){
  if(typeof id!=='string'||!uuid.test(id))return {status:'NO_THREAD_ID',role,isError:true};
  // Internal callers historically receive the complete room when they omit
  // detail. Only the CLI and MCP choose lean as their presentation default.
  if(args.resume_round!==undefined&&args.op!=='read')return {isError:true,status:'BAD_CONTEXT_OPTIONS'};
  if(args.detail===undefined&&args.prior_context===undefined&&args.prior_reply===undefined&&args.resume_round===undefined)args={...args,detail:args.known_context===undefined?'full':'compact'};
  if((args.prior_context!==undefined||args.prior_reply!==undefined)&&args.op!=='read')return {isError:true,status:'BAD_CONTEXT_OPTIONS'};
  if(args.file_data!==undefined||args.file_kind!==undefined)return {isError:true,status:'INVALID_FILE'};
  if(args.upload!==undefined)return {isError:true,status:'INVALID_IMAGE'};
  const {full_res,...payload}=args;
  if(full_res!==undefined&&typeof full_res!=='boolean')return {isError:true,status:'BAD_IMAGE_REQUEST'};
  if(full_res||args.image!==undefined){
    const images=Array.isArray(args.image)?args.image:[args.image];
    if(!images.length||!images.every(name=>typeof name==='string'&&name.trim()))
      return {isError:true,status:'BAD_IMAGE_REQUEST'};
  }
  args=payload;
  const batch=Array.isArray(args.file)||Array.isArray(args.image);
  const names=Array.isArray(args.file)?args.file:args.image;
  if(batch&&(!Array.isArray(names)||!names.length||names.length>(args.file!==undefined?4:2)||
    names.some(v=>typeof v!=='string')||new Set(names).size!==names.length))
    return {isError:true,status:'BAD_ATTACHMENT_BATCH'};
  const plain=payload=>rpc(role,id,payload,path);
  let exchange=plain;
  if(args.file!==undefined){
    if(args.image!==undefined||!['handoff','open','send'].includes(args.op)||
       typeof args.content!=='string'||!args.content.trim())return {isError:true,status:'BAD_FILE_REQUEST'};
    const info=await plain({op:'doctor',includeContext:false});
    if(info.status!=='READY')return {isError:true,status:info.status};
    if(!info.files||!info.scope||((batch||/\.(csv|json)$/i.test(args.file))&&!info.attachmentBatch))return {isError:true,status:'RELOAD_REQUIRED'};
    if(args.pair_code!==undefined&&args.pair_code!==info.pair_code)return {isError:true,status:'SESSION_CHANGED'};
    const {file,...rest}=args;
    let data;
    try{data=[];for(const name of [file].flat())data.push(await loadFile(base,name))}catch(e){
      return {isError:true,status:['INVALID_JSON_FILE','FILE_BLOCKED','FILE_CHANGED','FILE_SIZE','INVALID_FILE_NAME','PRIVATE_DIRECTORY_REQUIRED'].includes(e.message)?e.message:'INVALID_FILE',
        instruction:'Nothing sent. Check approved UTF-8 text, private staging, size and sensitive data.'};
    }
    const upload=batch?{file_data:data.map(d=>d.file_data),file_kind:data.map(d=>d.file_kind)}:
      {file_data:data[0].file_data,file_kind:data[0].file_kind};
    args={...rest,content:rest.content+data.map(d=>'\n[Envoy file '+d.tag+' · use verified attachments only]').join('')};
    exchange=payload=>{
      if(payload.scope!==undefined&&payload.scope!==info.scope)return {isError:true,status:'SESSION_CHANGED'};
      return plain({...payload,scope:info.scope,...(['open','send'].includes(payload.op)?upload:{})});
    };
  }
  if(args.image!==undefined){
    if(!['handoff','send','open'].includes(args.op)||typeof args.content!=='string'||!args.content.trim())
      return {isError:true,status:'BAD_IMAGE_REQUEST'};
    const info=await plain({op:'doctor',includeContext:false});
    if(info.status!=='READY')return {isError:true,status:info.status};
    if(!info.images||!info.scope||(batch&&!info.attachmentBatch))return {isError:true,status:'RELOAD_REQUIRED'};
    if(args.pair_code!==undefined&&args.pair_code!==info.pair_code)return {isError:true,status:'SESSION_CHANGED'};
    let upload;
    try{upload=[];for(const name of [args.image].flat())upload.push(await loadImage(base,name,{fullRes:full_res===true}))}
    catch(e){return {isError:true,status:['IMAGE_TOO_LARGE','IMAGE_DIMENSIONS','INVALID_IMAGE_NAME','PRIVATE_DIRECTORY_REQUIRED'].includes(e.message)?e.message:'INVALID_IMAGE',
      instruction:'Check the approved outbox file, type and size. No message was sent.'}}
    const tags=upload.map(x=>createHash('sha256').update(x).digest('hex').slice(0,16));
    if(!batch)upload=upload[0];
    const {image,...rest}=args;
    args={...rest,content:rest.content+tags.map(tag=>'\n[Envoy image '+tag+' · use verified attachments only]').join('')};
    exchange=payload=>{
      if(!['send','open'].includes(payload.op))return plain(payload);
      if(payload.scope!==undefined&&payload.scope!==info.scope)return {isError:true,status:'SESSION_CHANGED'};
      return plain({...payload,scope:info.scope,upload});
    };
  }
  if(args.op==='handoff'||(args.op==='open'&&args.context!==undefined))return projectWrite(await handoff(args,exchange,role),args);
  if(args.op==='consult'&&args.wait_reply_sec!==undefined)return consultAndWait(args,exchange);
  if(['read','wait'].includes(args.op)||args.op==='tasks'&&args.action==='claim')return readVisible(args,exchange);
  const result=await exchange(args);
  // These are bridge-internal compare-and-set values. Expose only the short
  // pairing code and whether the feature is usable, never an opaque gate.
  if(args.op==='doctor'&&result){
    if(result.reviewGate)result.can_notify_codex=true;
    delete result.reviewGate;delete result.scope;
  }
  return args.op==='send'?projectWrite(result,args):result;
}
function rpc(role,id,args,path){
  if(!committed())return Promise.resolve({status:'INSTALL_INCOMPLETE',isError:true});
  const image=args.upload!==undefined,file=args.file_data!==undefined;
  const body=JSON.stringify({...args,role,id,generation});
  if(Buffer.byteLength(body)>(file?fileWire:image?imageWire:WIRE))return Promise.resolve({status:'TOO_LARGE',isError:true});
  return new Promise((resolve,reject)=>{
    const req=request({socketPath:path,path:file?'/file':image?'/image':'/call',method:'POST',timeout:96000},res=>{
      let body='',bytes=0;
      res.setEncoding('utf8');
      res.on('error',reject);
      res.on('data',chunk=>{
        if(args.op==='preview'&&(bytes+=Buffer.byteLength(chunk))>3*1024*1024)return res.destroy(Error('TOO_LARGE'));
        body+=chunk;
      });
      res.on('end',()=>{try{resolve(JSON.parse(body))}catch{reject(Error('INVALID_RESPONSE'))}});
    });
    req.on('timeout',()=>req.destroy());req.on('error',()=>reject(Error('PANEL_OFFLINE')));
    req.end(body);
  });
}
