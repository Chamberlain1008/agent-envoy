// Replays synthetic two-pass timings only. No external client or agent.
import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {Pair} from './pair.mjs';
import {handoff} from './handoff.mjs';

const read=name=>JSON.parse(readFileSync(new URL('../benchmarks/desktop/2026-12-24-idle-context/'+name+'.json',import.meta.url)));
const samples=read('samples'),fixtures=read('fixtures');
const output=[];
for(const {sample,version,turns} of fixtures.filter(x=>x.turns.length===2)){
  const dir=mkdtempSync(join(tmpdir(),'envoy-cont-'));
  const codex=randomUUID(),agy=randomUUID(),notices=[];
  let busy=false;
  const p=new Pair(dir,()=>({codex:[{id:codex}],agy:[{id:agy,busy}]}),async(id,text)=>{
    assert.equal(id,agy);notices.push(text);return true;
  });
  try{
    p.set({action:'start',codex,agy,revision:p.revision});
    const c=a=>p.handle({...a,id:codex,role:'codex'});
    const g=(ticket,args={})=>p.handle({op:'turn',role:'agy',id:agy,ticket,...args},new AbortController().signal);
    const ask=(i,params)=>handoff({detail:'lean',wait_reply_sec:5,if_busy:'wait',pair_code:p.revision.slice(-8),
      ...params,context:turns[i].changes,content:JSON.parse(turns[i].prompt.split('\n').slice(1).join('\n')).request},c);
    const before=samples.find(x=>x.sample===sample&&x.version===version&&x.turn===2);
    const first=ask(0,{topic:'Offline test',two_pass:true});
    for(let i=0;i<100&&!p.turns.waiters.size;i++)await delay(5);
    const ticket=notices[0].match(/ticket=([\w-]+\.1)/)[1];
    const a=await g(ticket);
    assert.deepEqual(a.fields,turns[0].changes);
    busy=true;
    const receipt=g(ticket,{content:turns[0].answer});
    const initial=await first;
    assert.equal(initial.reply.content,turns[0].answer);
    await delay(before.gapMs);
    const second=ask(1,{room_uri:initial.roomUri,expected_round:2});
    const ack=await receipt;
    assert.equal(ack.nextTicket,ticket.slice(0,-1)+'3');
    const hot=await g(ack.nextTicket,{kept:ack.kept});
    assert.deepEqual({...a.fields,...hot.fields},{...a.fields,...turns[1].changes});
    const cold=await g(ack.nextTicket);
    assert.equal(cold.turns[1].body,turns[0].answer);
    assert.deepEqual(cold.turns[0].changes,turns[0].changes);
    assert.deepEqual(cold.turns[2].changes,turns[1].changes);
    assert.equal((await g(ack.nextTicket,{content:turns[1].answer})).status,'SENT');
    const out=await second;
    assert.equal(out.reply.content,turns[1].answer);
    assert.equal(out.delivery,'same_call');
    assert.equal(p.counts.joinedReplies,1);
    assert.equal(notices.length,1);
    output.push({version,sample,gapMs:before.gapMs,observedOldWaitMs:before.idle,
      simulatedWakes:notices.length,simulatedJoined:p.counts.joinedReplies,historyVerified:true});
  }finally{
    p.pause();rmSync(dir,{recursive:true,force:true});
  }
}
assert.equal(output.length,12);
console.log(JSON.stringify(output,null,2));
