import {checkFile,fileWire} from './files.mjs';
import {imageWire,checkUpload} from './images.mjs';
import {readRequest as input,fits} from './limits.mjs';
import {generation,committed} from './deployment.mjs';
import http from 'node:http';
import fs from 'node:fs';
import { PACKAGE_VERSION } from '../dist/server.js';
import { setTimeout as delay } from 'node:timers/promises';
import { constants } from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { enqueue,enqueueConsult,enqueueReview,enqueueDelegate } from './codex-queue.mjs';
import { desktopNotify } from './stall.mjs';
import {checkForUpdate,updateNotice} from './update-check.mjs';
import {createAnalytics} from './analytics.mjs';
import {Desk} from './desk.mjs';

// Hold one conditional request while the visible tab is idle. Events wake it
// immediately. A bounded refresh still picks up expiries and third-party exits.
const snapshots=new WeakMap();
export function panelStatus(req,res,desk,wait=24000){
  if(!desk.listeners)return json(res,desk.status({labels:false}));
  const provided=req.headers['if-none-match'];
  const publish=()=>{
    if(res.destroyed||res.writableEnded)return;
    // Expiries may change the public view without a host message. Snapshot
    // the actual serialized response and never return 304 for changed data.
    const body=JSON.stringify(desk.status({labels:false}));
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
const iconCache=new Map();
async function localizeIndex(raw,apps){
  if(!raw.includes('<!--codex-icon-->')&&!raw.includes('<!--agy-icon-->'))return raw;
  const key=(apps??'/Applications')+'\0'+raw;
  if(iconCache.has(key))return iconCache.get(key);
  let out=raw;
  try{
    const {localize}=await import('./installer/icons.mjs');
    out=localize(raw,apps);
  }catch{}
  if(iconCache.size>=8)iconCache.clear();
  iconCache.set(key,out);
  return out;
}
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
  BAD_REVIEW_MODE:'Only a paired AGY main can request a read-only reverse review (max_rounds 2-6 or valid even-round follow-up).',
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
// Project only transport-owned status and scope names. CLI paths, identities,
// diagnostic strings and login output never cross the panel boundary.
async function diagnose(transport){
  const feishu=transport.name==='feishu';
  const result=await transport.doctor().catch(()=>({status:'error'}));
  const {status}=result;
  const missingRecommendedScopes=result.details?.missingRecommendedScopes??[];
  const commands=feishu?{
    not_installed:'open https://github.com/larksuite/cli',
    not_logged_in:'lark-cli auth login --domain im,contact',
    error:'lark-cli auth status --json',
    ready:missingRecommendedScopes.length?'lark-cli auth login --domain im,contact':null
  }:{not_installed:'brew install gh',not_logged_in:'gh auth login',error:'gh auth status',ready:null};
  return {status,loggedIn:status==='ready',missingRecommendedScopes,command:commands[status],
    scopeSummary:status!=='ready'?'权限未核实':!feishu?'仓库访问权限未核实':
      missingRecommendedScopes.length?'以下推荐权限缺失或未核实':'推荐权限齐全'};
}

async function crossDevice(route,data,{runner,dist=new URL('../dist/',import.meta.url)}){
  const doctor=route==='/cross-device/doctor';
  const fields=doctor?[]:['channel','topic','peer','content','strictEmails'];
  if(!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).some(k=>!fields.includes(k)))
    throw Error('INVALID_REQUEST');
  const {channel,topic='',peer='',content,strictEmails=false}=data;
  const feishu=channel==='feishu';
  if(!doctor&&(!['feishu','github'].includes(channel)||!fits(content)||!content.trim()||
    !fits(topic,120)||!fits(peer,128)||typeof strictEmails!=='boolean'||
    /[\x00-\x1f\x7f]/.test(topic+peer)||content.includes('\0')))throw Error('INVALID_REQUEST');

  const load=file=>import(new URL(file,dist).href);
  try{
    if(doctor){
      const [{FeishuTransport},{GitHubTransport}]=await Promise.all([load('transports/feishu.js'),load('transports/github.js')]);
      const [feishu,github]=await Promise.all([diagnose(new FeishuTransport({runner})),diagnose(new GitHubTransport({runner}))]);
      return {available:true,readOnly:true,feishu,github};
    }

    const [{scanOutbound},{formatEnvelope,isValidHandle}]=await Promise.all([load('redaction.js'),load('protocol.js')]);
    const rules=new Set();
    for(const text of [topic,peer,content]){
      for(const finding of scanOutbound(text,{strictEmails:feishu||strictEmails}).findings)rules.add(finding.type);
    }
    const blocked=()=>({ok:false,channel,findings:[...rules].map(type=>({type})),preview:null,scopeSummary:null});
    if(rules.size)return blocked();
    if(peer&&!isValidHandle(peer))throw Error('INVALID_REQUEST');

    // These are offline fixtures, never observations about a real audience.
    const sender=feishu?'ou_preview_self':'preview_self';
    const recipient=feishu?(peer.startsWith('ou_')?peer:'ou_preview_peer'):peer||'peer';
    const body=formatEnvelope({round:1,maxRounds:2,mode:'read_only',from:sender,next:recipient},
      [topic,feishu&&peer&&peer!==recipient?'对方 · '+peer:'',content].filter(Boolean).join('\n'));
    // Whitespace between fields can complete an assignment or auth header.
    for(const finding of scanOutbound(body,{strictEmails:feishu||strictEmails}).findings)rules.add(finding.type);
    if(rules.size)return blocked();
    let preview=body;
    if(feishu){
      const {preview:check}=await load('transports/feishu-preview.js');
      try{
        preview=check({chat:'oc_preview',sender,recipient,body,assets:[]},
          {privateInternal:true,complete:true,users:[sender,recipient],bots:0},Date.now()).visible.body;
      }catch(e){
        rules.add(e.message==='AUDIENCE_UNVERIFIED'?'audience_unverified':'blocked_text');
        return blocked();
      }
    }
    return {ok:true,channel,findings:[],preview,scopeSummary:feishu?
      '模拟内部双人私聊，无机器人。实际身份和成员尚未核实。':
      '模拟私有仓库 Issue，有读取权限的成员均可见。实际仓库权限尚未核实。'};
  }catch(e){
    if(e.code==='ERR_MODULE_NOT_FOUND')return {available:false,reason:'BUILD_REQUIRED'};
    throw Error('INVALID_REQUEST');
  }
}

export function servers(pair,port=48773,options={}){
  const analytics=createAnalytics(pair,options.analyticsHome);
  let reloading=false;
  const supervised=process.env.ENVOY_SUPERVISED==='1'||typeof options.onReload==='function';
  const shutdown=async()=>{
    await Promise.all([web,rpc].map(server=>new Promise(resolve=>{
      server.close(resolve);
      server.closeAllConnections();
    })));
    await pair.close?.();
    if(options.onReload)await options.onReload();
    else process.exit(RELOAD_EXIT_CODE);
  };
  pair.panelPort=()=>web.address()?.port||port;
  const hostFor=()=>'127.0.0.1:'+(port||web.address().port);
  const csrf=randomBytes(24).toString('hex');
  const assets=new Map([['/',['index.html','text/html']],['/app.js',['app.js','text/javascript']],['/ui.mjs',['ui.mjs','text/javascript']],['/view.mjs',['view.mjs','text/javascript']],['/style.css',['style.css','text/css']]]);
  const web=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    if(reloading||!committed())return json(res,{},503);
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
        const raw=fs.readFileSync(join(here,path),'utf8');
        const body=req.url==='/'?(await localizeIndex(raw,options.apps)).replace('__SESSION__',csrf):raw.replace('__SESSION__',csrf);
        return res.end(body);
      }
      if(req.headers['x-envoy-panel']!==csrf)return json(res,{},403);
      if(req.url==='/pair/approve'){
        if(req.method!=='POST'||req.headers.origin!=='http://'+host||
           req.headers['sec-fetch-site']!=='same-origin'||req.headers['content-type']!=='application/json')
          return json(res,{},403);
        const data=await input(req,4096);
        if(reloading||!committed())return json(res,{},503);
        if(!data.revision||!data.group||!['grant','revoke'].includes(data.action)||
           (data.action==='grant'&&!Number.isInteger(data.round)))throw Error('BAD_ACTION');
        const {ticket,...publicResult}=await pair.approvals.admin(data);
        return json(res,publicResult);
      }
      if(req.url==='/pair/preview-reply'||req.url==='/pair/analytics'){
        if(req.method!=='POST'||req.headers.origin!=='http://'+host||
           req.headers['sec-fetch-site']!=='same-origin'||req.headers['content-type']!=='application/json')
          return json(res,{},403);
        const data=await input(req,512);
        const reply=req.url==='/pair/analytics'?await analytics(data):await pair.previewReply(data);
        return committed()?json(res,reply):json(res,{},503);
      }
      if(req.method==='GET'&&req.url==='/status')return panelStatus(req,res,pair);
      if(req.method==='GET'&&req.url==='/list')return json(res,{...pair.list(),
        // User labels may be derived from chat titles. Keep them off /status.
        groupNames:Object.fromEntries((pair.registry?.groups??[]).map(g=>[g.id,g.name])),
        taskSummaries:pair.taskSummaries?.()??{}});
      if(req.method==='POST'&&req.headers.origin==='http://'+host&&req.headers['content-type']==='application/json'){
        if(req.url==='/pair/access'){
          if(req.headers['sec-fetch-site']!=='same-origin')return json(res,{},403);
          const {revision,id,lead,localPreview,localRepo}=await input(req);
          return reloading?json(res,{},503):json(res,pair.set({action:'peer_access',revision,id,lead,localPreview,localRepo}));
        }
        if(req.url==='/pair'){
          const body=await input(req);
          if(body?.lead!==undefined&&req.headers['sec-fetch-site']!=='same-origin')return json(res,{},403);
          return reloading?json(res,{},503):json(res,pair.set(body));
        }
        if(req.url==='/cross-device/doctor'||req.url==='/cross-device/preview')
          return json(res,await crossDevice(req.url,await input(req),options));
      }
      return json(res,{},404);
    }catch(e){return json(res,redacted(e),409)}
  });
  const hosts=new Set();
  const rpc=http.createServer(async(req,res)=>{
    if(req.method!=='POST'||!['/call','/image','/file','/admin'].includes(req.url))return json(res,{},404);
    try{
      const upload=req.url==='/image',file=req.url==='/file',admin=req.url==='/admin';
      const data=await input(req,file?fileWire:upload?imageWire:undefined);
      if(file)checkFile(data);
      else if(data.file_data!==undefined||data.file_kind!==undefined)throw Error('INVALID_FILE');
      if(upload)checkUpload(data);
      else if(data.upload!==undefined)throw Error('INVALID_IMAGE');
      if(!committed()||generation&&data.generation!==generation)
        return json(res,{status:'RELOAD_REQUIRED',isError:true},409);
      if(reloading)return json(res,{status:'RELOADING',isError:true},409);
      if(admin){
        if(!data||typeof data!=='object'||Array.isArray(data))throw Error('BAD_ACTION');
        if(data.op==='status')return json(res,{status:'ONLINE',...pair.status(),pid:process.pid,supervised});
        if(data.op==='approve')return json(res,{status:'ONLINE',edit:await pair.approvals.admin(data)});
        if(data.op==='delegates')return json(res,{status:'ONLINE',edit:pair.editDelegates(data)});
        if(data.op==='members'){
          const edit=pair.editMembers(data);
          return json(res,{status:'ONLINE',edit});
        }
        if(data.op==='reload'){
          if(!supervised)return json(res,{status:'NOT_SUPERVISED',isError:true,
            message:'Panel is not running under supervisor. Restart the Envoy automation in Antigravity once to enable reload.'},409);
          if(pair.busy||pair.pumping)throw Error('BUSY');
          if(data.force!==true){
            const blockers=pair.reloadBlockers();
            if(blockers.length)return json(res,{status:'RELOAD_BLOCKED',isError:true,blockers,
              message:'Wait for pending work, previews and attachments to clear, then retry desktop reload. --force rotates pair_code and clears in-memory attachments.'},409);
          }
          reloading=true;
          res.once('close',()=>{if(!res.writableFinished)reloading=false});
          res.once('finish',shutdown);
          return json(res,{status:'RELOADING',version:PACKAGE_VERSION,pid:process.pid});
        }
        if(data.op==='list')return json(res,{status:'ONLINE',catalog:pair.list(),desk:pair.status()});
        if(data.op==='set'){
          if(!data.group||typeof data.group!=='object'||Array.isArray(data.group))throw Error('BAD_ACTION');
          const result=pair.set(data.group);
          return committed()?json(res,{status:'ONLINE',...result}):
            json(res,{status:'RELOAD_REQUIRED',isError:true},409);
        }
        throw Error('BAD_ACTION');
      }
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
export function startupAutoRestore(desk,env=process.env){
  if(env?.ENVOY_NO_AUTO_RESTORE==='1')return {restored:0,skipped:[],disabled:true};
  return desk.autoRestore();
}
export const RELOAD_EXIT_CODE=75;
export async function supervise(scriptPath,args=process.argv.slice(2)){
  let child,stopping;
  const forward=signal=>{
    stopping=signal;
    child?.kill(signal);
  };
  process.on('SIGINT',forward);
  process.on('SIGTERM',forward);
  const reloads=[];
  try{
    while(!stopping){
      child=spawn(process.execPath,[scriptPath,...args],{
        stdio:'inherit',env:{...process.env,ENVOY_PANEL_WORKER:'1',ENVOY_SUPERVISED:'1'}
      });
      const code=await new Promise((resolve,reject)=>{
        child.once('error',reject);
        child.once('exit',(code,signal)=>resolve(code??128+constants.signals[signal]));
      });
      child=undefined;
      if(code!==RELOAD_EXIT_CODE)return code;
      if(stopping)break;
      const now=performance.now();
      while(reloads.length&&now-reloads[0]>=30000)reloads.shift();
      reloads.push(now);
      if(reloads.length>5){
        console.error('RELOAD_LIMIT: more than five panel reloads in 30 seconds');
        return 1;
      }
      await delay(150);
    }
    return 128+constants.signals[stopping];
  }finally{
    process.off('SIGINT',forward);
    process.off('SIGTERM',forward);
  }
}

export async function refreshUpdate(desk,stateDir,options={}){
  const result=await checkForUpdate({...options,currentVersion:PACKAGE_VERSION,stateDir});
  desk.update=updateNotice(PACKAGE_VERSION,result);
  desk.changed();
}

function startPanel(){
  if(!committed())throw Error('INSTALL_INCOMPLETE');
  process.umask(0o077);
  fs.mkdirSync(base,{recursive:true,mode:0o700});
  const st=fs.lstatSync(base);
  if(!st.isDirectory()||st.uid!==process.getuid()||st.mode&0o077)throw Error('PRIVATE_DIRECTORY_REQUIRED');
  const desk=new Desk(base,catalog,send,enqueue,enqueueConsult,available,enqueueReview,desktopNotify,{panel:true,enqueueDelegate});
  const raw=process.env.ENVOY_PANEL_PORT||'48773';
  if(!/^\d+$/.test(raw)||Number(raw)>65535)throw Error('INVALID_PORT');
  const port=Number(raw);
  const {web,rpc}=servers(desk,port);
  web.listen(port,'127.0.0.1',()=>{
    if(fs.existsSync(socketPath)){
      if(!fs.lstatSync(socketPath).isSocket())throw Error('UNEXPECTED_SOCKET_PATH');
      fs.unlinkSync(socketPath);
    }
    rpc.listen(socketPath,()=>{
      fs.chmodSync(socketPath,0o700);
      startupAutoRestore(desk);
      if(process.env.ENVOY_NO_UPDATE_CHECK!=='1')void refreshUpdate(desk,base).catch(()=>{});
    });
  });
}

const scriptPath=fileURLToPath(import.meta.url);
if(process.argv[1]&&fs.realpathSync(process.argv[1])===scriptPath){
  if(process.env.ENVOY_PANEL_WORKER!=='1'&&process.env.ENVOY_NO_SUPERVISOR!=='1')
    process.exitCode=await supervise(scriptPath);
  else startPanel();
}
