// Run after npm run build. Offline, synthetic, no host databases or real chat IDs.
// Measure from send() to a verified local reply, excluding model and host latency.
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {EnvoyEngine} from '../dist/engine.js';
import {LocalTransport} from '../dist/transports/local.js';

const dir=await mkdtemp(join(tmpdir(),'envoy-wake-bench-'));
try{
  const transport=new LocalTransport(dir);
  const reader=new EnvoyEngine({transports:{local:transport}});
  const writer=process.argv.includes('--independent')?
    new EnvoyEngine({transports:{local:new LocalTransport(dir)}}):reader;
  const samples=[];
  for(let i=0;i<12;i++){
    const {roomUri}=await reader.open({transport:'local',selfHandle:'codex',target:'agy',
      nextTurn:'peer',topic:'Synthetic '+i,content:'Review this example.'});
    const reading=reader.wait({roomUri,selfHandle:'codex',afterRound:1,timeoutSec:5})
      .then(result=>({result,observed:performance.now()}));
    await delay(30); // Let the reader enter its wait.
    const start=performance.now();
    const answer=await writer.send({roomUri,expectedRound:1,selfHandle:'agy',
      mode:'done',nextTurn:'done',content:'Example reply '+i});
    const sent=performance.now();
    const {result,observed}=await reading;
    assert.equal(answer.status,'SENT');
    assert.equal(result.status,'DONE');
    assert.equal(result.room.messages.at(-1).body,'Example reply '+i);
    samples.push({write:sent-start,endToEnd:observed-start});
  }
  const column=k=>{
    const a=samples.map(row=>row[k]).sort((a,b)=>a-b);
    const ms=v=>Math.round(v*10)/10;
    return {median:ms((a[5]+a[6])/2),max:ms(a.at(-1)),min:ms(a[0])};
  };
  console.log(JSON.stringify({shared:reader===writer,n:samples.length,writeMs:column('write'),observedMs:column('endToEnd')}));
}finally{await rm(dir,{recursive:true,force:true})}
