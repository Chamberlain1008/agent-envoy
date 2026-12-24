import {checkFile,fileWire} from './files.mjs';
import {imageWire,checkUpload} from './images.mjs';
import {readRequest as input} from './limits.mjs';
import {generation,committed} from './deployment.mjs';
import http from 'node:http';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { enqueue,enqueueConsult,enqueueReview } from './codex-queue.mjs';
import {Desk} from './desk.mjs';

// Hold one conditional request while the visible tab is idle. Events wake it
// immediately. A bounded refresh still picks up expiries and third-party exits.
const snapshots=new WeakMap();
export function panelStatus(req,res,desk,wait=24000){
  if(!desk.listeners)return json(res,desk.status());
  const provided=req.headers['if-none-match'];
  const publish=()=>{
    if(res.destroyed||res.writableEnded)return;
    // Expiries may change the public view without a host message. Snapshot
    // the actual serialized response and never return 304 for changed data.
    const body=JSON.stringify(desk.status());
    let cached=snapshots.get(desk);
    if(!cached||cached.body!==body){
      cached={tag:'"envoy-'+randomBytes(12).toString('hex')+'"',body,change:desk.change};
      snapshots.set(desk,cached);
    }else cached.change=desk.change;
    res.setHeader('ETag',cached.tag);
    if(provided===cached.tag){res.writeHead(304);res.end();return}
    res.writeHead(200,{'Content-Type':'application/json'});res.end(cached.body);
  };
  const last=snapshots.get(desk);
  if(!last||provided!==last.tag||last.change!==desk.change)return publish();
  if(desk.listeners.size>=24)return json(res,{status:'TOO_MANY_TABS'},429);
  const close=()=>{clearTimeout(timer);desk.listeners.delete(wake);res.off('close',close)};
  const wake=()=>{
    close();
    // Flush once after this whole synchronous action, never half a batch.
    queueMicrotask(()=>{try{publish()}catch{res.destroy()}});
  };
  const timer=setTimeout(wake,wait);
  desk.listeners.add(wake);res.once('close',close);
}
import { base,socketPath } from './client.mjs';
import { catalog,uuid,available } from './catalog.mjs';

const here=fileURLToPath(new URL('.',import.meta.url));
const send=(id,msg)=>new Promise(resolve=>{
  if(!uuid.test(id)||!process.env.ANTIGRAVITY_LS_ADDRESS)return resolve(false);
  execFile(join(homedir(),'.gemini/antigravity/bin/agentapi'),['send-message',id,msg],
    {timeout:12000,maxBuffer:64000},(err,stdout)=>{
      try{const r=JSON.parse(stdout);resolve(!err&&!r.error)}catch{resolve(false)}
    });
});
const recovery={
  MATERIAL_EXPIRED:'Task held. Check the intended version and ask for reselection. Never automatically resend.',
  DUPLICATE_ATTACHMENT:'No message sent. Select distinct approved versions.',
  FILE_UNAVAILABLE:'Hold. Ask for explicit reselection of the intended version.',
  FILE_VERSION_MISMATCH:'Stop and verify the original manifest. Do not combine versions.',
  LIMIT_TOO_SMALL:'Keep the exact offset and increase the byte limit to at least 4 for one UTF-8 code point.',
  INVALID_RANGE:'Use a valid line or byte cursor on a UTF-8 boundary, 1–16384 bytes.',
  ATTACHMENT_UNAVAILABLE:'Check the original room and round. Images expire after 30 minutes or on pause or restart. Do not auto-resend.',
  IMAGE_CAPACITY:'No message sent. Pair image allowance is full (16 images or 16 MiB). Allow earlier images to expire.',
  PEER_BUSY:'AGY is busy. Nothing was written or sent. Stop here. Do not retry or switch to background without user consent.',
  STALE_CHAT:'The chosen chat is unavailable. Check the group. Do not choose another chat or resend.',
  BAD_REVIEW_MODE:'Only a paired AGY main with current pair_code can request one new two-turn read-only review.',
  REVIEW_DISABLED:'AGY notifications are off for this group. No room was created. Do not resend.',
  REVIEW_DUPLICATE:'This review was already submitted. Read the original room. Do not repeat.',
  CLAIM_BUSY:'A prior notification is still pending. Finish the original task first. Do not poll or auto-retry.',
  REVIEW_RESERVED:'This review uses envoy_review. Do not resubmit with envoy_send.',
  SESSION_CHANGED:'Session changed (pause, restart or re-pair). Old requests are invalid. Do not retry.',
  INVALID_RECEIPT:'This locator is not valid for this chat, session or group. Do not retry or resend.',
  RECEIPT_MISMATCH:'Unable to verify the original question and answer. Stop and check the original room.',
  INVALID_TICKET:'Not available for this chat or no longer retained. Check your current group. Do not resend.',
  TICKET_EXPIRED:'The 10-minute consultation expired. No message was resent.',
  NOT_DELIVERED:'Delivery unconfirmed. Do not automatically resubmit.'
};
const redacted=e=>{
  const status=/^[A-Z_]{3,60}$/.test(e.message)?e.message:'UNAVAILABLE';
  return {isError:true,status,...(Object.hasOwn(recovery,status)?{instruction:recovery[status]}:{})};
};
const json=(res,obj,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(obj))};
export function servers(pair,port=48773){
  const hostFor=()=>'127.0.0.1:'+(port||web.address().port);
  const csrf=randomBytes(24).toString('hex');
  const assets=new Map([['/',['index.html','text/html']],['/app.js',['app.js','text/javascript']],['/ui.mjs',['ui.mjs','text/javascript']],['/view.mjs',['view.mjs','text/javascript']],['/style.css',['style.css','text/css']]]);
  const web=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    if(!committed())return json(res,{},503);
    const host=hostFor();
    // A link from another app may navigate to the shell, never to its private API.
    const navigation=req.method==='GET'&&req.url==='/'&&req.headers['sec-fetch-mode']==='navigate';
    const otherOrigin=req.headers.origin&&req.headers.origin!=='http://'+host;
    const otherSite=req.headers['sec-fetch-site']&&!['none','same-origin'].includes(req.headers['sec-fetch-site']);
    if(req.headers.host!==host||(!navigation&&(otherOrigin||otherSite)))return json(res,{},403);
    try{
      if(req.method==='GET'&&assets.has(req.url)){
        const [path,mime]=assets.get(req.url);
        res.setHeader('Content-Type',mime+'; charset=utf-8');
        return res.end(fs.readFileSync(join(here,path),'utf8').replace('__SESSION__',csrf));
      }
      if(req.headers['x-envoy-panel']!==csrf)return json(res,{},403);
      if(req.method==='GET'&&req.url==='/status')return panelStatus(req,res,pair);
      if(req.method==='GET'&&req.url==='/list')return json(res,pair.list());
      if(req.method==='POST'&&req.url==='/pair'&&req.headers.origin==='http://'+host&&req.headers['content-type']==='application/json')
        return json(res,pair.set(await input(req)));
      return json(res,{},404);
    }catch(e){return json(res,redacted(e),409)}
  });
  const hosts=new Set();
  const rpc=http.createServer(async(req,res)=>{
    if(req.method!=='POST'||!['/call','/image','/file'].includes(req.url))return json(res,{},404);
    try{
      const upload=req.url==='/image',file=req.url==='/file';
      const data=await input(req,file?fileWire:upload?imageWire:undefined);
      if(file)checkFile(data);
      else if(data.file_data!==undefined||data.file_kind!==undefined)throw Error('INVALID_FILE');
      if(upload)checkUpload(data);
      else if(data.upload!==undefined)throw Error('INVALID_IMAGE');
      if(!committed()||generation&&data.generation!==generation)
        return json(res,{status:'RELOAD_REQUIRED',isError:true},409);
      if(data.op==='health')return json(res,pair.diagnostics?.()??{status:'ONLINE',active:pair.active,hosts:[...hosts],
        verified:!!pair.probe?.verified,latest:pair.events[0]?.kind});
      // A continuation can only return on the still-open AGY request.
      // Never accept a liveness assertion from the JSON payload.
      const channel=new AbortController();
      const close=()=>channel.abort();
      res.once('close',close);
      if(res.destroyed)close();
      let out;
      try{out=await pair.handle(data,channel.signal)}
      finally{res.removeListener('close',close)}
      if(pair.active&&['codex','agy'].includes(data.role)&&pair.pair?.[data.role]===data.id&&!out.isError)
        hosts.add(data.role);
      return json(res,committed()?out:{status:'RELOAD_REQUIRED',isError:true});
    }
    catch(e){return json(res,redacted(e),409)}
  });
  return {web,rpc};
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
  if(!committed())throw Error('INSTALL_INCOMPLETE');
  process.umask(0o077);
  fs.mkdirSync(base,{recursive:true,mode:0o700});
  const st=fs.lstatSync(base);
  if(!st.isDirectory()||st.uid!==process.getuid()||st.mode&0o077)throw Error('PRIVATE_DIRECTORY_REQUIRED');
  const {web,rpc}=servers(new Desk(base,catalog,send,enqueue,enqueueConsult,available,enqueueReview));
  web.listen(48773,'127.0.0.1',()=>{
    if(fs.existsSync(socketPath)){
      if(!fs.lstatSync(socketPath).isSocket())throw Error('UNEXPECTED_SOCKET_PATH');
      fs.unlinkSync(socketPath);
    }
    rpc.listen(socketPath);
  });
}
