// Cost report runs on explicit request, never in the delivery path.
// Keep counters only. No extra transcripts, file names or lease identifiers.
import {Worker} from 'node:worker_threads';
const unavailable={status:'UNAVAILABLE'};
let running=false;
export async function countBodies(messages){
  if(running)return {status:'BUSY'};
  if(!messages?.length||messages.length>6||
     messages.some((m,i)=>!m.accepted||m.header?.round!==i+1||typeof m.body!=='string'||m.body.length>65536))
    return unavailable;
  running=true;
  try{
    const worker=new Worker(new URL('./meter/tokens.mjs',import.meta.url),
      {workerData:messages.map(m=>m.body),execArgv:[],env:{}});
    try{
      return await new Promise(resolve=>{
        const timer=setTimeout(()=>resolve(unavailable),5000);
        worker.once('message',counts=>{
          clearTimeout(timer);
          if(!Array.isArray(counts)||counts.length!==messages.length||counts.some(n=>!Number.isSafeInteger(n)||n<0))
            return resolve(unavailable);
          resolve({status:'ESTIMATE',encoding:'o200k_base',byRound:counts,total:counts.reduce((a,b)=>a+b,0)});
        });
        const stop=()=>{clearTimeout(timer);resolve(unavailable)};
        worker.once('error',stop);worker.once('exit',stop);
      });
    }finally{await worker.terminate()}
  }catch{return unavailable}
  finally{running=false}
}

const stages=['openedAt','notifiedAt','firstReadAt','repliedAt','queuedAt','claimedAt'];
function elapsed(start,end){
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end))return null;
  const ms=end-start;
  return ms>=0&&ms<=7*86400000?ms:null;
}
export class RoomStats{
  #items=new Map();
  note(uri,key,n=1){
    const row=this.#items.get(uri);
    if(row&&['failedCalls','timeouts','fileBytes','imageReads','manual','idleMs'].includes(key)&&Number.isFinite(n))
      row[key]=(row[key]??0)+n;
  }
  mark(uri,key,at=Date.now()){
    const row=this.#items.get(uri);
    if(key==='firstReadAt'&&row?.repliedAt!=null)return;
    if(row&&stages.includes(key)&&Number.isSafeInteger(at)&&at>=0)row[key]??=at;
  }
  wrote({roomUri:uri,round},role){
    if(!this.#items.has(uri)){
      if(this.#items.size>=64)this.#items.delete(this.#items.keys().next().value);
      this.#items.set(uri,{firstRound:round,replyMs:[],timeouts:0,manual:0,failedCalls:0});
    }
    const r=this.#items.get(uri);
    if(round===1){
      r.opener=role;
      this.mark(uri,'openedAt');
    }else if(round===2&&role!==r.opener)this.mark(uri,'repliedAt');
    const now=performance.now();
    if(round%2)r.since=now;
    else if(r.since!==undefined){r.replyMs.push(Math.round(now-r.since));delete r.since}
    r.lastRound=round;
  }
  claims(){
    return new Map([...this.#items].filter(([,r])=>r.claimedAt!=null).map(([uri,r])=>[uri,r.claimedAt]));
  }
  report(uri){
    const row=this.#items.get(uri);
    if(!row)return unavailable;
    const {since,opener,...counts}=row;
    for(const key of stages)counts[key]??=null;
    const {openedAt,notifiedAt,firstReadAt,repliedAt,queuedAt,claimedAt}=counts;
    Object.assign(counts,{
      notifyToReadMs:elapsed(notifiedAt,firstReadAt),readToReplyMs:elapsed(firstReadAt,repliedAt),
      replyToQueueMs:elapsed(repliedAt,queuedAt),queueToClaimMs:elapsed(queuedAt,claimedAt),
      totalMs:elapsed(openedAt,claimedAt)
    });
    return {status:'SESSION',...counts,replyMs:[...counts.replyMs]};
  }
}
