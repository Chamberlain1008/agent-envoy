// One short-lived worker per cache miss. Bodies and log lines never leave it.
import {Worker,parentPort,workerData} from 'node:worker_threads';
import {constants,openSync,closeSync,fstatSync,lstatSync,readSync,opendirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {homedir} from 'node:os';
import {join,relative,sep,basename} from 'node:path';
import {parseEnvelope} from '../dist/protocol.js';
import {validId,ensure} from './profiles.mjs';
import {available} from './catalog.mjs';
import {sanitizeTaskSummary} from './tasks.mjs';
import {safe} from './handoff.mjs';

const valid=n=>Number.isSafeInteger(n)&&n>=0;
const percent=(n,d,digits=1)=>d?Number((100*n/d).toFixed(digits)):null;
function median(values){
  if(!values.length)return null;
  values.sort((a,b)=>a-b);
  const i=Math.floor(values.length/2);
  return values.length%2?values[i]:(values[i-1]+values[i])/2;
}
function directory(path,mask=0o077){
  const s=lstatSync(path);
  ensure(s.isDirectory()&&s.uid===process.getuid()&&!(s.mode&mask),'UNSAFE_DIRECTORY');
}
function regular(s,limit,mask=0o077){
  ensure(s.isFile()&&s.nlink===1&&s.uid===process.getuid()&&!(s.mode&mask)&&s.size<=limit,'UNSAFE_FILE');
}
function read(path,limit,fn,mask=0o077){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const s=fstatSync(fd);
    regular(s,limit,mask);
    return fn(fd,s);
  }finally{closeSync(fd)}
}
function json(path,limit){
  return read(path,limit,(fd,{size})=>{
    const b=Buffer.alloc(size);
    ensure(readSync(fd,b,0,size,0)===size,'SHORT_READ');
    return JSON.parse(b.toString());
  });
}
// Never construct Tasks or call snapshot here. Both perform housekeeping writes.
function pickups(dir,key){
  const path=join(dir,'tasks-'+key+'.sqlite');
  const result=new Map();
  try{
    regular(lstatSync(path),Infinity);
    const db=new DatabaseSync(path,{readOnly:true,allowExtension:false});
    try{
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=50');
      for(const row of db.prepare("SELECT room,arrived,changed,state FROM jobs WHERE sent=1 AND state IN ('claimed','finished')").iterate())
        if(valid(row.arrived)&&valid(row.changed)&&row.changed>=row.arrived)result.set(row.room,row);
    }finally{db.close()}
  }catch{} // Foreground rooms may have no journal at all.
  return result;
}
function room(root,id,jobs,claims,count){
  const dir=join(root,id),messages=join(dir,'messages');
  directory(dir);directory(messages);
  const m=json(join(dir,'room.json'),4096);
  ensure(m.version===1&&m.roomId===id&&['codex','agy'].includes(m.opener)&&
    m.expectedPeer===(m.opener==='codex'?'agy':'codex')&&typeof m.topic==='string','INVALID_ROOM');
  const createdAt=Date.parse(m.createdAt);
  ensure(valid(createdAt),'INVALID_ROOM');
  const files=opendirSync(messages);
  let rounds=0;
  try{
    for(let e;e=files.readSync();){
      ensure(++rounds<=6&&e.isFile()&&/^00000[1-6]\.json$/.test(e.name),'INVALID_MESSAGE');
    }
  }finally{files.closeSync()}
  if(!rounds)return; // R1 publishes the room.
  let sent,arrived,done=false,envoyTokens=0;
  for(let n=1;n<=rounds;n++){
    const entry=json(join(messages,'00000'+n+'.json'),512*1024);
    const {header:h,body}=parseEnvelope(entry.text);
    const withdrawn=n===2&&h?.mode==='done'&&h.from===m.opener;
    ensure(!done&&entry.seq===n&&h?.round===n&&h.maxRounds>=n&&h.maxRounds<=6&&
      h.from===entry.authorId&&(withdrawn||h.from===(n%2?m.opener:m.expectedPeer))&&
      (h.mode==='done')===(h.next==='done')&&body.length<=65536,'INVALID_MESSAGE');
    done=h.mode==='done';
    envoyTokens+=count(body);
    if(n===1)sent=Date.parse(entry.createdAt);
    if(n===2&&!withdrawn)arrived=Date.parse(entry.createdAt);
  }
  const uri='envoy://local/'+id,job=jobs.get(uri);
  const matched=valid(arrived)&&job?.arrived===arrived;
  if(rounds===2&&matched&&job.state==='finished')done=true;
  const end=claims.get(uri)??(matched?job.changed:null);
  const replyMs=valid(sent)&&valid(arrived)&&arrived>=sent?arrived-sent:null;
  const pickupWaitMs=valid(arrived)&&valid(end)&&end>=arrived?end-arrived:null;
  const topic=sanitizeTaskSummary(m.topic,4096);
  const summary=topic&&safe(topic)&&!/[\\/]/.test(topic)?sanitizeTaskSummary(topic):null;
  return {id,summary,state:done?'done':'open',direction:m.opener,rounds,envoyTokens,replyMs,pickupWaitMs,createdAt};
}
async function aggregate({dir,key,claims}){
  const base=join(dir,key),root=join(base,'rooms');
  const rooms=[],replies=[],waits=[];
  let roomsTotal=0,roomsClosed=0,envoyTotalTokens=0,skippedRooms=0;
  directory(dir);
  let files;
  try{directory(base);directory(root);files=opendirSync(root)}
  catch(e){if(e.code!=='ENOENT')throw e}
  if(files)try{
    const jobs=pickups(dir,key);
    let count;
    for(let e;e=files.readSync();){
      if(!/^rm_[0-9a-f]{24}$/.test(e.name))continue;
      count??=(await import('./meter/tokens.mjs')).countTokens;
      let r;
      try{r=room(root,e.name,jobs,claims,count)}catch{skippedRooms++;continue}
      if(!r)continue;
      roomsTotal++;
      if(r.state==='done')roomsClosed++;
      envoyTotalTokens+=r.envoyTokens;
      if(r.replyMs!==null)replies.push(r.replyMs);
      if(r.pickupWaitMs!==null)waits.push(r.pickupWaitMs);
      rooms.push(r);rooms.sort((a,b)=>b.createdAt-a.createdAt||a.id.localeCompare(b.id));
      if(rooms.length>20)rooms.pop();
    }
  }finally{files.closeSync()}
  return {roomsTotal,roomsClosed,closureRate:percent(roomsClosed,roomsTotal),envoyTotalTokens,
    envoyAvgTokensPerRoom:roomsTotal?Math.round(envoyTotalTokens/roomsTotal):null,
    medianReplyMs:median(replies),medianPickupWaitMs:median(waits),rooms,skippedRooms};
}

function parseLine(bytes){
  try{return JSON.parse(bytes.toString())}catch{return}
}
function tokenUsage(event){
  const p=event?.payload;
  if(event?.type!=='event_msg'||p?.type!=='token_count')return;
  const u=p.info?.total_token_usage;
  if(!u)return;
  const {input_tokens:i,cached_input_tokens:c,output_tokens:o,reasoning_output_tokens:r}=u;
  if(![i,c,o].every(valid)||r!=null&&!valid(r))return;
  return {available:true,totalInputTokens:i,cachedInputTokens:c,outputTokens:o,reasoningOutputTokens:r??null,
    effectiveNewTokens:Math.max(0,i-c)+o,cacheHitRate:percent(c,i)};
}
function usage(fd,size,id,{requireSessionMeta}){
  let hasMeta=false;
  const block=Buffer.alloc(256*1024),limit=2*1024*1024;
  const pending=Buffer.alloc(limit+1);
  // Check the thread before trusting any cumulative count, even on huge logs.
  for(let pos=0;pos<size&&pos<=limit;){
    const n=readSync(fd,pending,pos,Math.min(block.length,size-pos,pending.length-pos),pos);
    ensure(n>0,'SHORT_READ');
    const nl=pending.subarray(pos,pos+n).indexOf(10);
    if(nl>=0||pos+n===size){
      const end=pos+(nl<0?n:nl);
      const first=end<=limit&&parseLine(pending.subarray(0,end));
      hasMeta=first?.type==='session_meta';
      if(hasMeta)ensure(first.payload?.id===id,'WRONG_THREAD');
      break;
    }
    pos+=n;
  }

  ensure(!requireSessionMeta||hasMeta,'WRONG_THREAD');

  // Prepend fragments as bytes so split UTF-8 and oversized lines stay bounded.
  const floor=Math.max(0,size-64*1024*1024);
  let used=0;
  for(let pos=size;pos>floor;){
    const n=Math.min(block.length,pos-floor);
    pos-=n;
    ensure(readSync(fd,block,0,n,pos)===n,'SHORT_READ');
    for(let end=n;end>0;){
      const nl=block.lastIndexOf(10,end-1),start=nl+1;
      used+=end-start;
      if(used<=limit)block.copy(pending,limit-used,start,end);
      if(nl<0&&pos>0)break; // Never parse a partial line at the window boundary.
      if(used&&used<=limit){
        const result=tokenUsage(parseLine(pending.subarray(limit-used,limit)));
        if(result)return result;
      }
      used=0;
      end=nl;
    }
  }
}
function ledger({home,codex,previous}){
  try{
    const root=join(home,'.codex'),index=join(root,'state_5.sqlite');
    directory(root,0o022);regular(lstatSync(index),Infinity,0o022);
    const db=new DatabaseSync(index,{readOnly:true,allowExtension:false});
    let path;
    try{
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=50');
      path=db.prepare('SELECT rollout_path FROM threads WHERE id=? LIMIT 1').get(codex)?.rollout_path;
    }finally{db.close()}
    const sessions=join(root,'sessions'),parts=relative(sessions,path).split(sep);
    ensure(parts[0]!=='..'&&join(sessions,...parts)===path&&basename(path).endsWith('.jsonl'),'INVALID_LOG');
    let folder=sessions;
    directory(folder,0o022);
    for(const part of parts.slice(0,-1)){folder=join(folder,part);directory(folder,0o022)}
    return read(path,Infinity,(fd,s)=>{
      const requireSessionMeta=!basename(path).endsWith(codex+'.jsonl');
      const stamp=[requireSessionMeta,s.dev,s.ino,s.mtimeMs,s.size].join(':');
      if(previous?.stamp===stamp)return previous;
      const result=usage(fd,s.size,codex,{requireSessionMeta});
      return result?{stamp,result}:null;
    },0o022);
  }catch{return null}
}
function steps({home,agy}){
  try{
    const root=join(home,'.gemini'),dir=join(root,'antigravity');
    directory(root,0o022);directory(dir,0o022);
    regular(lstatSync(join(dir,'conversation_summaries.db')),Infinity,0o022);
    return available('agy',agy,home)?.context?.value??null;
  }catch{return null}
}
if(parentPort&&workerData?.analytics){
  const totals=await aggregate(workerData);
  const log=ledger(workerData);
  const codex=log?{...log.result,envoySharePct:percent(totals.envoyTotalTokens,log.result.effectiveNewTokens,2)}:{available:false};
  parentPort.postMessage({log,result:{...totals,codex,agy:{ledgerAvailable:false,steps:steps(workerData)}}});
}

async function compute(data){
  const worker=new Worker(new URL(import.meta.url),{workerData:{analytics:true,...data},execArgv:[],env:{}});
  let timer;
  try{
    return await new Promise((resolve,reject)=>{
      const fail=()=>reject(Error('UNAVAILABLE'));
      timer=setTimeout(fail,60000);
      worker.once('message',resolve);worker.once('exit',fail);worker.once('error',fail);
    });
  }finally{clearTimeout(timer);await worker.terminate()}
}

export function createAnalytics(desk,home=homedir()){
  const cache=new Map(),running=new Map();
  return async data=>{
    ensure(validId(data?.groupId)&&Object.keys(data).every(k=>['groupId','refresh'].includes(k))&&
      (data.refresh===undefined||typeof data.refresh==='boolean'),'BAD_ACTION');
    const {groupId,refresh}=data,pair=desk.pairs.get(groupId);
    ensure(pair&&validId(pair.pair?.key),'INVALID_PAIR');
    const {key,codex,agy}=pair.pair;
    const current=()=>desk.pairs.get(groupId)?.pair?.key===key;
    const cached=cache.get(groupId);
    const hit=cached?.key===key&&!refresh;
    if(hit&&cached.until>Date.now())return cached.result;
    if(running.has(key)&&!refresh)return running.get(key);
    ensure(!running.has(key)&&running.size<2,'BUSY');
    const work=compute({dir:pair.dir,key,codex,agy,home,claims:pair.roomStats.claims(),previous:hit?cached.log:null})
      .then(value=>{
        ensure(current(),'SESSION_CHANGED');
        cache.delete(groupId);
        if(cache.size>=32)cache.delete(cache.keys().next().value);
        cache.set(groupId,{...value,key,until:Date.now()+30000});
        return value.result;
      }).finally(()=>running.delete(key));
    running.set(key,work);
    return work;
  };
}
