// Optional, local numeric telemetry. Never part of the send or wait path.
// AGY's metadata layout is private. Refuse unknown shapes instead of
// inventing cache hits. Only aggregate complete two-generation windows.
import {DatabaseSync} from 'node:sqlite';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {lstatSync} from 'node:fs';
import {uuid} from './catalog.mjs';

function numberFields(buf,wanted){
  let at=0;
  const out=new Map();
  function read(){
    let v=0;
    for(let j=0;j<10&&at<buf.length;j++){
      const b=buf[at++];
      v+=(b&127)*128**j;
      if(!Number.isSafeInteger(v))throw Error('format');
      if(b<128)return v;
    }
    throw Error('format');
  }
  while(at<buf.length){
    const key=read(),tag=Math.floor(key/8),kind=key%8;
    if(!tag||!Number.isSafeInteger(key))throw Error('format');
    let value;
    if(kind===0)value=read();
    else if(kind===1)at+=8;
    else if(kind===5)at+=4;
    else if(kind===2){
      const n=read();
      if(wanted.includes(tag))value=buf.subarray(at,at+n);
      at+=n;
    }else throw Error('format');
    if(at>buf.length)throw Error('format');
    if(wanted.includes(tag)){
      if(out.has(tag)||value===undefined)throw Error('format');
      out.set(tag,value);
    }
  }
  return out;
}
const valid=x=>Number.isSafeInteger(x)&&x>=0&&x<=100_000_000;
function stamp(m){
  const ts=numberFields(m.get(1),[1,2]),sec=ts.get(1),ns=ts.get(2)??0;
  if(!Number.isSafeInteger(sec)||!Number.isSafeInteger(ns)||ns<0||ns>=1e9)throw Error('time');
  const ms=sec*1000+Math.floor(ns/1e6);
  if(!Number.isSafeInteger(ms))throw Error('time');
  return ms;
}
function decode(m,ms){
  const u=numberFields(m.get(9),[1,2,3,5]);
  const [model,input,output,cache]=[u.get(1),u.get(2),u.get(3),u.get(5)??0];
  if(![model,input,output,cache].every(valid)||!model||(!input&&!cache)||!output)throw Error('count');
  return {ms,model,input,output,cache};
}

export function estimate(id,windows,home=homedir(),roomUri){
  const missing={status:'UNAVAILABLE'};
  if(!uuid.test(id)||!windows.length)return missing;
  let db;
  try{
    const file=join(home,'.gemini/antigravity/conversations',id+'.db');
    if(!lstatSync(file).isFile())return missing;
    db=new DatabaseSync(file,{readOnly:true,allowExtension:false});
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=50');
    // No text, payloads, prompts, response bodies, or other chats.
    const data=db.prepare('SELECT CASE WHEN length(metadata) BETWEEN 1 AND 4096 THEN metadata END AS m FROM steps WHERE step_type=15 ORDER BY idx DESC LIMIT 128').all();
    const chosen=roomUri===undefined?windows:windows.filter(w=>w.uri===roomUri);
    const good=chosen.filter(w=>[w.begin,w.read,w.end].every(Number.isSafeInteger)&&w.begin<w.read&&w.read<w.end);
    const eligible=good.filter(w=>!windows.some(v=>v!==w&&
      Math.min(v.begin,v.read,v.end)<=w.end&&Math.max(v.begin,v.read,v.end)>=w.begin));
    if(!eligible.length)return missing;
    const earliest=Math.min(...eligible.map(x=>x.begin));
    const latest=Math.max(...eligible.map(x=>x.end));
    const parsed=[];
    let bound=Infinity;
    for(const {m} of data){
      if(!m)break;
      let meta,ms;
      try{meta=numberFields(m,[1,9]);ms=stamp(meta)}catch{break}
      if(ms>bound)return missing;
      bound=ms;
      // An in-progress later generation can lack usage. Only skip it
      // when its timestamp is provably outside every eligible window.
      if(ms>latest){parsed.push({ms,invalid:true});continue}
      try{parsed.push(decode(meta,ms))}catch{parsed.push({ms,invalid:true})}
      if(bound<earliest)break;
    }
    const summary={status:'ESTIMATE',windows:0,excluded:chosen.length-eligible.length,input:0,output:0,cacheRead:0,peakInput:0};
    const cache={steps:0,withRead:0,allWarmWindows:0,joinedWindows:0,joinedWithRead:0};
    for(const {begin,read,end,joined} of eligible){
      const steps=parsed.filter(x=>begin<=x.ms&&x.ms<=end);
      if(steps.length!==2||steps.some(x=>x.invalid)||steps[0].model!==steps[1].model||steps[1].ms>=read||steps[0].ms<read||
         (bound>=begin&&parsed.length!==data.length)||(bound>=begin&&data.length===128)){
        summary.excluded++;continue;
      }
      summary.windows++;
      if(steps.every(step=>step.cache>0))cache.allWarmWindows++;
      if(joined)cache.joinedWindows++;
      for(const step of steps){
        cache.steps++;
        if(step.cache>0){
          cache.withRead++;
          if(joined)cache.joinedWithRead++;
        }
        summary.input+=step.input;summary.output+=step.output;summary.cacheRead+=step.cache;
        summary.peakInput=Math.max(summary.peakInput,step.input);
      }
    }
    return summary.windows?{...summary,cache}:missing;
  }catch{return missing}
  finally{db?.close()}
}
