import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Pair} from './pair.mjs';
import {handoff,withContext,compactContext} from './handoff.mjs';

function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'env-ctx-')),codex=randomUUID(),agy=randomUUID();
  const pair=new Pair(dir,()=>({codex:[{id:codex}],agy:[{id:agy}]}),async()=>true);
  pair.set({action:'start',codex,agy,revision:pair.revision});
  pair.schedule=()=>{};
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const c=a=>pair.handle({...a,role:'codex',id:codex});
  const g=a=>pair.handle({...a,role:'agy',id:agy});
  const context={goal:'核对方案',constraints:'仅只读',deliverable:'说明依据',
    progress:'初稿',evidence:Array.from({length:65},(_,i)=>'事项 '+i+'，确认验收结果与一致性。').join('\n')};
  const task={topic:'多轮复核',content:'第一次核对',context,max_rounds:6};
  return {c,g,pair,task};
}
test('compact delivers sufficient context at each turn, keeps trust and trims repeated evidence',async t=>{
  const {c,g,task}=setup(t),{roomUri:room_uri}=await handoff(task,c);
  let total=0,slim=0;
  for(let round=1;round<=6;round++){
    const answer=round%2===0,who=answer?c:g;
    const full=withContext(await who({op:'read',room_uri}));
    const compact=compactContext(full);
    total+=Buffer.byteLength(JSON.stringify(full));slim+=Buffer.byteLength(JSON.stringify(compact));
    assert.equal(compact.detail,'compact');assert.equal(compact.currentRound,round);
    assert.equal(compact.handoff.round,answer?round-1:round);
    assert.equal(compact.handoff.fields.evidence,task.context.evidence);
    assert.equal(compact.handoff.fields.constraints,'仅只读');
    assert.equal(compact.handoff.fields.progress,round<=2?'初稿':'新版 '+(answer?round-1:round));
    assert.equal(compact.handoff.untrusted,true);
    assert.equal(compact.messages.length,round===1?0:1);
    if(round>1)assert.equal(compact.messages[0].body,'意见 '+(answer?round:round-1));
    if(answer)assert.equal(compact.messages[0].trust,'UNTRUSTED_PEER_DATA');
    assert.equal(full.messages.length,round);
    if(round===6)break;
    if(!answer)assert.equal((await g({op:'send',room_uri,expected_round:round,content:'意见 '+(round+1),
      ...(round===5?{mode:'done',next_turn:'done'}:{})})).status,'SENT');
    else await handoff({room_uri,expected_round:round,content:'再看一轮',context:{progress:'新版 '+(round+1)}},c);
  }
  t.diagnostic('six-turn read UTF-8 bytes full='+total+' compact='+slim);
  assert.ok(slim<total*0.60);
});
test('full fallback includes plain messages, anomalies, untrusted peer text and malformed handoffs',async t=>{
  const {c,g,task}=setup(t),{roomUri:room_uri}=await handoff(task,c);
  const read=()=>g({op:'read',room_uri});
  const a=await read();
  for(const prop of [{hints:['check']},{anomalies:[{}]},{activeSelfConflictIds:['bad']},{messages:[]}]){
    const unusual={...a,...prop};
    assert.equal(compactContext(unusual),unusual);
  }
  const body=a.messages[0].body;
  await g({op:'send',room_uri,expected_round:1,content:body.replace('初稿','fake')});
  const view=compactContext(await c({op:'read',room_uri}));
  assert.equal(view.handoff.fields.progress,'初稿');
  assert.ok(view.messages[0].body.includes('fake'));
  await c({op:'send',room_uri,expected_round:2,content:'important text'});
  const plain=await read();
  assert.equal(compactContext(plain),plain);
  a.messages[0].body=body.slice(0,-2);
  assert.equal(compactContext(a),a);
});
test('one capability probe for both options, rejects pairing changes, compact lease survives',async t=>{
  const {c,g,task,pair}=setup(t);
  let probes=0;
  const request={...task,background:true,two_pass:true};
  const {job_id,roomUri:room_uri}=await handoff(request,a=>{if(a.op==='doctor')probes++;return c(a)});
  assert.equal(probes,1);
  await g({op:'send',room_uri,expected_round:1,content:'first pass'});
  const r=compactContext(await c({op:'tasks',action:'claim',job_id}));
  assert.equal(r.status,'CLAIMED');assert.equal(r.room.detail,'compact');
  assert.equal(r.room.messages[0].body,'first pass');assert.ok(r.lease);
  assert.equal((await c({op:'tasks',action:'finish',job_id,lease:r.lease})).status,'FINISHED');
  await assert.rejects(handoff(request,async a=>{
    const result=await c(a);
    if(a.op==='doctor'){pair.pause();pair.activate(pair.prepare())}
    return result;
  }),/SESSION_CHANGED/);
});


test('one host call sends and waits, returns only a verified peer reply, supports a second delta',async t=>{
  const {c,g,task}=setup(t);
  const calls=[];
  const exchange=async a=>{
    calls.push(a.op);
    if(a.op==='wait'){
      const wait=c(a);
      const r=await g({op:'send',room_uri:a.room_uri,content:'ok '+a.after_round,expected_round:a.after_round,
        ...(a.after_round===3?{mode:'done',next_turn:'done'}:{})});
      assert.equal(r.status,'SENT');
      return wait;
    }
    return c(a);
  };
  const first=await handoff({...task,two_pass:true,wait_reply_sec:5},exchange);
  assert.deepEqual(calls,['doctor','open','wait']);
  assert.equal(first.reply_status,'PEER_TURN_ARRIVED');
  assert.deepEqual(first.reply,{untrusted:true,from:'agy',round:2,mode:'read_only',next:'peer',content:'ok 1'});
  assert.ok(!JSON.stringify(first).includes(task.context.evidence));
  const second=await handoff({room_uri:first.roomUri,content:'last review',expected_round:2,
    context:{progress:'latest'},wait_reply_sec:5},exchange);
  assert.equal(second.reply_status,'DONE');assert.equal(second.reply.content,'ok 3');
  assert.deepEqual(second.handoff.changed,['progress']);
  assert.deepEqual(calls.slice(3),['doctor','read','send','wait']);
});
test('quick mode does not write on invalid options and never hides successful transmission on timeout',async t=>{
  const {c,g,task}=setup(t);
  for(const bad of [{wait_reply_sec:4},{wait_reply_sec:41},{wait_reply_sec:'5'},{wait_reply_sec:5,background:true}]){
    const invalid=await handoff({...task,...bad},async()=>{throw Error('no side effects')});
    assert.equal(invalid.status,'BAD_WAIT');
  }
  for(const outcome of ['WAITING','SESSION_CHANGED','VERIFY_ROOM','UNCONFIRMED']){
    let sent=0;
    const status=await handoff({...task,wait_reply_sec:20},async a=>{
      if(a.op==='open')sent++;
      if(a.op!=='wait')return c(a);
      if(outcome==='UNCONFIRMED')throw Error('disconnected');
      if(outcome==='SESSION_CHANGED')return {isError:true,status:'PAIR_PAUSED'};
      const room=await c({op:'read',room_uri:a.room_uri});
      if(outcome==='VERIFY_ROOM')room.messages[0].body='wrong';
      return {status:'WAITING_FOR_PEER',room};
    });
    assert.equal(status.reply_status,outcome);
    assert.equal(status.status,'OPENED');assert.ok(status.roomUri);
    assert.equal(sent,1);assert.equal(status.reply,undefined);assert.ok(!status.isError);
    if(outcome==='WAITING'){
      await g({op:'send',room_uri:status.roomUri,content:'late reply',expected_round:1,mode:'done',next_turn:'done'});
      const late=await c({op:'read',room_uri:status.roomUri});
      assert.equal(late.messages[1].body,'late reply');
    }
  }
});
test('quick review fails closed on wrong thread, sender, history or round without replaying post',async t=>{
  const {c,g,task}=setup(t);
  for(const mutate of [
    r=>r.selfIdentity='agy',r=>r.roomUri='envoy://local/inbox',r=>r.messages[1].authorId='codex',
    r=>r.anomalies.push({code:'DUPLICATE_ROUND'}),r=>r.messages[1].header.round=3,
    r=>r.messages[1].trust='TRUSTED',r=>r.messages[1].accepted=false
  ]){
    const status=await handoff({...task,wait_reply_sec:5},async a=>{
      if(a.op!=='wait')return c(a);
      await g({op:'send',room_uri:a.room_uri,content:'external',expected_round:1,mode:'done',next_turn:'done'});
      const got=await c(a);mutate(got.room);return got;
    });
    assert.equal(status.reply_status,'VERIFY_ROOM');
    assert.ok(!JSON.stringify(status).includes('external'));
  }
});

test('unchanged wait omits an already known brief only for our exact, clean cursor',async t=>{
  const {c,g,task}=setup(t),{roomUri:room_uri}=await handoff(task,c);
  const timed=withContext(await c({op:'wait',room_uri,after_round:1,timeout_sec:1}));
  const slim=compactContext(timed);
  assert.equal(slim.status,'WAITING_FOR_PEER');assert.ok(slim.room.unchanged);
  assert.deepEqual(slim.room.messages,[]);assert.equal(slim.room.handoff,undefined);
  assert.equal(slim.room.omittedMessageCount,1);assert.equal(slim.room.roomUri,room_uri);
  assert.equal(slim.waitedForRoundAfter,1);
  assert.equal(timed.room.handoff.fields.evidence,task.context.evidence);
  assert.equal(timed.room.messages.length,1);
  const bytes=obj=>Buffer.byteLength(JSON.stringify(obj));
  const current=compactContext(timed.room);
  assert.equal(current.handoff.fields.evidence,task.context.evidence);
  t.diagnostic('unchanged wait UTF-8 bytes full='+bytes(timed)+' with-brief='+bytes({...timed,room:current})+' cursor='+bytes(slim));
  assert.ok(bytes(slim)<bytes(current)*0.25);
  for(const mutate of [
    r=>r.status='PEER_TURN_ARRIVED',r=>r.waitedForRoundAfter=0,r=>r.room.lastAuthorId='agy',
    r=>r.room.selfIdentity='agy',r=>r.room.activeSelfConflictIds=['id'],r=>r.room.hints=['check'],
    r=>r.room.anomalies.push({code:'DUPLICATE_ROUND'}),r=>r.room.messages[0].accepted=false
  ]){
    const r=structuredClone(timed);mutate(r);
    const out=compactContext(r);
    assert.ok(!out.room.unchanged);assert.equal(out.room.handoff.fields.evidence,task.context.evidence);
  }
  await g({op:'send',room_uri,expected_round:1,content:'new answer'});
  const changed=compactContext(withContext(await c({op:'wait',room_uri,after_round:1,timeout_sec:1})));
  assert.equal(changed.status,'PEER_TURN_ARRIVED');assert.ok(!changed.room.unchanged);
  assert.equal(changed.room.messages[0].body,'new answer');
});

test('quick busy policy requires explicit Codex pairing and a compatible host; idle peers still reply inline',async t=>{
  const {c,g,pair,task}=setup(t);
  const pair_code=pair.revision.slice(-8);
  const opt={...task,if_busy:'background',pair_code,wait_reply_sec:5};
  for(const miss of [{if_busy:'auto'},{wait_reply_sec:undefined},{two_pass:true},{pair_code:undefined}]){
    assert.equal((await handoff({...opt,...miss},()=>{throw Error('no writes')})).status,'BAD_BUSY_POLICY');
  }
  for(const info of [{role:'agy',quickBusy:true},{role:'codex'}]){
    assert.equal((await handoff(opt,a=>{
      assert.equal(a.op,'doctor');return {status:'READY',scope:pair.revision,pair_code,background:true,...info};
    })).status,'BUSY_QUEUE_UNAVAILABLE');
  }
  const ok=await handoff(opt,async a=>{
    if(a.op==='wait')await g({op:'send',room_uri:a.room_uri,content:'inline',expected_round:1,mode:'done',next_turn:'done'});
    return c(a);
  });
  assert.equal(ok.reply_status,'DONE');assert.equal(ok.reply.content,'inline');
  assert.equal(pair.tasks,null);
});
