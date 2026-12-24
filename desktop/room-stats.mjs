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

export class RoomStats{
  #items=new Map();
  note(uri,key,n=1){
    const row=this.#items.get(uri);
    if(row)row[key]=(row[key]??0)+n;
  }
  wrote({roomUri:uri,round}){
    if(!this.#items.has(uri)){
      if(this.#items.size>=64)this.#items.delete(this.#items.keys().next().value);
      this.#items.set(uri,{firstRound:round,replyMs:[],timeouts:0,manual:0,failedCalls:0});
    }
    const r=this.#items.get(uri);
    const now=performance.now();
    if(round%2)r.since=now;
    else if(r.since!==undefined){r.replyMs.push(Math.round(now-r.since));delete r.since}
    r.lastRound=round;
  }
  report(uri){
    const row=this.#items.get(uri);
    if(!row)return unavailable;
    const {since,...counts}=row;
    return {status:'SESSION',...counts,replyMs:[...counts.replyMs]};
  }
}
