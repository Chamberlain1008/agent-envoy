import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Desk} from './desk.mjs';
import {handoff} from './handoff.mjs';
import {pump} from './tasks.mjs';

const done={mode:'done',next_turn:'done',content:'verified'};
const peer={mode:'read_only',next_turn:'peer',content:'needs revision'};
const send=(room_uri,expected_round,args)=>({op:'send',room_uri,expected_round,...args});
const denied=(out,status)=>{
  assert.equal(out.status,status);
  assert.equal(out.writesAllowed,false);
  assert.equal(out.isError,true);
};

// Real Desk, local rooms, reverse leases and SQLite jobs. Only the two
// desktop hosts and native queues are synthetic. Advance the pump explicitly.
function setup(t,lead,busy){
  const dir=mkdtempSync(join(tmpdir(),'matrix-')),codex=randomUUID(),agy=randomUUID();
  const notices=[],returns=[],reviews=[],grants=[];
  const capture=list=>async(...args)=>{list.push(args);return true};
  let occupied=busy;
  const d=new Desk(dir,()=>({codex:[{id:codex}],agy:[{id:agy,busy:occupied}]}),
    capture(notices),capture(returns),undefined,undefined,capture(reviews),undefined,{enqueueApproval:capture(grants)});
  const group=d.set({revision:d.revision,action:'create',name:'Matrix',codex,agy,start:true}).selected;
  d.set({revision:d.revision,action:'peer_access',id:group,lead});
  const p=d.pairs.get(group);
  clearTimeout(p.timer);p.schedule=()=>{};
  t.after(async()=>{await d.close();rmSync(dir,{recursive:true,force:true})});
  const run=()=>pump(p,p.revision);
  const c=a=>d.handle({...a,id:codex,role:'codex'});
  const g=a=>d.handle({...a,id:agy,role:'agy'});
  const open=(content='assign',notify_codex=true,max_rounds=4)=>
    handoff({topic:'work',content,max_rounds,notify_codex},g,'agy');
  const approve=(target,round)=>d.approvals.admin({action:'grant',target,round,scope:'local tests'});
  const read=async(fn,room_uri)=>{
    const r=await fn({op:'read',room_uri});
    assert.equal(r.writesAllowed,false);
    return r;
  };
  async function claim(uri,round,replyAction){
    const {ticket,id}=await approve(uri,round);
    assert.notEqual(id,ticket);
    assert.deepEqual(grants.at(-1),[codex,ticket]);
    for(const view of [d.status(),await d.approvals.admin({action:'list'})]){
      assert.ok(JSON.stringify(view).includes(id));
      assert.ok(!JSON.stringify(view).includes(ticket));
    }
    const out=await c({op:'review',ticket});
    assert.equal(out.status,'APPROVED_LOCAL_DEV');
    assert.equal(out.replyAction,replyAction);
    assert.equal(out.approval.scope,'local tests');
    assert.equal(out.approved_round,round);
    assert.equal(out.writesAllowed,'local_dev_only');
    const record=d.approvals.tickets.get(ticket);
    assert.ok(!Object.hasOwn(record,'scope'));
    if(replyAction==='envoy_handoff'){
      assert.equal(out.originalRoomUri,uri);
      assert.match(out.guidance,/请勿.*envoy_send.*envoy_handoff/);
    }else assert.ok(out.guidance.includes('expected_round='+round));
    denied(await c({op:'review',ticket}),'APPROVAL_USED');
    await read(c,uri);
    return record;
  }
  async function delivered(uri,round,write,closed){
    const before=notices.length,queued=returns.length;
    occupied=busy;
    const out=await write();
    uri??=out.roomUri;
    assert.equal(out.wake,busy?'scheduled':'notified');
    if(busy){
      assert.equal(p.tasks.forTurn(uri,round).routing,'delivery');
      await run();
      assert.equal(notices.length,before);
      occupied=false;
      await run();
      assert.equal(p.tasks.forTurn(uri,round).state,'finished');
    }
    await run();await run();
    assert.equal(notices.length,before+1);
    const [recipient,message]=notices.at(-1);
    assert.equal(recipient,agy);
    assert.ok(message.includes(uri)&&message.includes('第 '+round+' 轮'));
    assert.equal(message.includes('交付回执'),closed);
    assert.equal(returns.length,queued);
    const view=await read(g,uri);
    assert.equal(view.currentRound,round);
    assert.equal(view.lastAuthorId,'codex');
    assert.equal(view.latestMode,closed?'done':'read_only');
    assert.deepEqual(d.reloadBlockers(),[]);
    return out;
  }
  async function review(uri,round=2,closed=false){
    const [to,ticket]=reviews.at(-1);
    assert.equal(to,codex);
    const {lease}=await c({op:'review',ticket});
    const r=await delivered(uri,round,()=>c({op:'review',ticket,lease,content:'risk report'}),closed);
    assert.equal(r.status,'REPLIED');
  }
  async function finish(uri,round){
    const record=await claim(uri,round,'envoy_send');
    await delivered(uri,round+1,()=>c(send(uri,round,done)),true);
    assert.equal(record.state,'completed');
    denied(await c({op:'review',ticket:record.ticket}),'APPROVAL_USED');
    assert.deepEqual(d.status().groups[0].localApprovals,[]);
  }
  async function submit(uri,options={}){
    const record=await claim(uri,2,'envoy_handoff');
    const wrong=await c(send(uri,2,done));
    assert.equal(wrong.status,'USE_HANDOFF_FOR_DELIVERY');
    assert.ok(wrong.isError&&wrong.instruction.includes('envoy_handoff'));
    assert.equal(record.state,'claimed');
    const out=await delivered(null,1,()=>handoff({topic:'delivery',content:record.roomId+' passed',...options},c,'codex'),false);
    assert.notEqual(out.roomUri,uri);
    assert.equal(out.deliveryOnly,true);
    assert.equal(record.state,'completed');
    assert.equal((await read(c,uri)).currentRound,2);
    assert.equal((await c(send(uri,2,done))).status,'NOT_YOUR_TURN');
    assert.deepEqual(d.status().groups[0].localApprovals,[]);
    return out.roomUri;
  }
  return {d,p,c,g,open,read,approve,claim,delivered,review,finish,submit,notices,returns,reviews,run,idle:()=>{occupied=false}};
}

for(const lead of ['agy','codex'])for(const busy of [false,true]){
  const path=(name,fn)=>test(name+' / '+lead+' / '+(busy?'busy':'idle'),async t=>{
    const f=setup(t,lead,busy);
    await fn(f);
    await f.run();
    assert.deepEqual(f.d.reloadBlockers(),[]);
  });
  path('1. grant on assignment',async f=>{
    const req=await f.open();
    await f.finish(req.roomUri,1);
    assert.equal(f.reviews.length,1);
    assert.deepEqual(f.returns,[]);
  });
  for(const reverse of [true,false])path('2. grant on '+(reverse?'review':'send')+' answer',async f=>{
    const {roomUri:uri}=await f.open('review',reverse,reverse?6:4);
    if(reverse)await f.review(uri);
    else await f.delivered(uri,2,()=>f.c(send(uri,1,peer)),false);
    const delivery=await f.submit(uri);
    assert.equal((await f.g(send(delivery,1,done))).wake,'silent_ack');
    await f.run();
    assert.equal(f.reviews.length,Number(reverse));
    assert.deepEqual(f.returns,[]);
  });
  path('3. silent confirmation then grant',async f=>{
    const {roomUri:uri}=await f.open();
    await f.review(uri);
    await f.g(send(uri,2,{...peer,notify_codex:false}));
    await f.finish(uri,3);
    assert.equal(f.reviews.length,1);
    assert.deepEqual(f.returns,[]);
  });
  path('4a. rework after closure',async f=>{
    const original=await f.open();
    await f.finish(original.roomUri,1);
    const next=await f.open('new rework',true,2);
    assert.notEqual(next.roomUri,original.roomUri);
    await f.review(next.roomUri,2,true);
    assert.equal(f.reviews.length,2);
    assert.deepEqual(f.returns,[]);
  });
  path('4b. fresh rework notice, then grant on AGY-authored R2',async f=>{
    const {roomUri:uri}=await f.open();
    await f.review(uri);
    const delivery=await f.submit(uri,busy?{background:true,checkpoint:'abc1234'}:{});
    if(busy)f.p.tasks.use(db=>db.prepare('UPDATE jobs SET created=?,changed=? WHERE room=?')
      .run(Date.now()-25*3600000,Date.now()-25*3600000,delivery));
    const reply=await f.g(send(delivery,1,peer));
    assert.equal(reply.wake,'scheduled');
    await f.run();await f.run();
    const row=f.p.tasks.forTurn(delivery,1);
    assert.equal(row.checkpoint,null);
    assert.equal(row.routing,'notice');
    assert.equal(f.returns.length,1);
    const job=await f.c({op:'tasks',action:'claim',job_id:row.id});
    assert.equal(job.status,'CLAIMED');
    assert.equal(job.room.contextWarning,undefined);
    assert.equal(job.room.messages.at(-1).body,peer.content);
    await f.finish(delivery,2);
    assert.equal(f.returns.length,1);
  });
  path('5. withdrawals and legacy background receipts',async f=>{
    const a=await f.open('withdraw',false);
    await f.g(send(a.roomUri,1,{...done,notify_codex:true}));
    const b=await handoff({topic:'withdraw',content:'cancel',background:true},f.c,'codex');
    await f.c(send(b.roomUri,1,done));
    await f.run();
    assert.deepEqual([f.notices.length,f.returns.length,f.reviews.length],[0,0,0]);
    assert.deepEqual(f.d.reloadBlockers(),[]);
    for(const notify_codex of [false,undefined]){
      const j=await handoff({topic:'question',content:'review',background:true},f.c,'codex');
      await f.run();
      await f.g(send(j.roomUri,1,{...done,notify_codex}));
      await f.run();await f.run();
      const expected=lead==='codex'&&notify_codex===undefined;
      assert.equal(f.returns.length,Number(expected));
      if(expected){
        const job_id=j.job_id;
        const {lease}=await f.c({op:'tasks',action:'claim',job_id});
        await f.c({op:'tasks',action:'finish',job_id,lease});
      }
    }
  });
  path('6. stale, revoked and used tickets fail closed',async f=>{
    const {roomUri:uri}=await f.open('locked',false);
    const old=await f.approve(uri,1);
    await f.delivered(uri,2,()=>f.c(send(uri,1,peer)),false);
    denied(await f.c({op:'review',ticket:old.ticket}),'APPROVAL_STALE_ROUND');
    const locked=await f.approve(uri,2);
    await f.g(send(uri,2,{...done,notify_codex:false}));
    denied(await f.c({op:'review',ticket:locked.ticket}),'APPROVAL_STALE_ROUND');
    const req=await f.open('withdraw',false);
    const grant=await f.approve(req.roomUri,1);
    await f.d.approvals.admin({action:'revoke',target:grant.id});
    denied(await f.c({op:'review',ticket:grant.ticket}),'APPROVAL_REVOKED');
    const record=await f.claim(req.roomUri,1,'envoy_send');
    await f.d.approvals.admin({action:'revoke',target:record.roomId});
    denied(await f.c({op:'review',ticket:record.ticket}),'APPROVAL_REVOKED');
  });
}

test('renewal replaces stale grant, withdrawal invalidates new ticket',async t=>{
  const f=setup(t,'agy',false);
  const {roomUri:uri}=await f.open('renew',false);
  const first=await f.approve(uri,1);
  await f.c(send(uri,1,peer));
  const panel=f.d.status().groups[0];
  assert.equal(panel.recentRoom.round,2);
  assert.equal(panel.localApprovals[0].approvedRound,1);
  assert.equal(panel.localApprovals[0].stale,true);
  const next=await f.approve(uri,2);
  assert.equal(f.d.approvals.tickets.get(first.ticket).state,'revoked');
  assert.equal(f.d.status().groups[0].localApprovals[0].id,next.id);
  await f.d.approvals.admin({action:'revoke',target:next.id});
  const req=await f.open('withdraw',false);
  const pending=await f.approve(req.roomUri,1);
  await f.g(send(req.roomUri,1,{...done,notify_codex:true}));
  denied(await f.c({op:'review',ticket:pending.ticket}),'APPROVAL_STALE_ROUND');
  assert.deepEqual(f.d.reloadBlockers(),[]);
});

test('terminal retention follows completion order and preserves live grants',async t=>{
  const f=setup(t,'agy',false),a=f.d.approvals;
  const {roomUri}=await f.open('active',false);
  const live=await f.approve(roomUri,1);
  const markers=Array.from({length:1025},()=>({ticket:randomUUID(),state:'pending'}));
  for(const row of markers)a.tickets.set(row.ticket,row);
  for(const row of markers.reverse())a.end(row,'completed');
  assert.equal(a.tickets.size,1025);
  assert.ok(!a.tickets.has(markers[0].ticket));
  assert.ok(a.tickets.has(markers.at(-1).ticket));
  assert.equal((await f.c({op:'review',ticket:live.ticket})).status,'APPROVED_LOCAL_DEV');
});

test('two outstanding grants require a unique source and only a committed delivery completes it',async t=>{
  const f=setup(t,'agy',false);
  const pending=async content=>{
    const {roomUri}=await f.open(content,false);
    await f.c(send(roomUri,1,peer));
    return f.claim(roomUri,2,'envoy_handoff');
  };
  const a=await pending('first'),b=await pending('second');
  const submit=content=>handoff({topic:'delivery',content},f.c,'codex');
  await submit('unrelated review');
  assert.equal(a.state,'claimed');assert.equal(b.state,'claimed');
  const blocked=t.mock.method(f.p.engine,'open',async()=>({status:'BLOCKED_BY_REDACTION_GATE'}),{times:1});
  assert.equal((await submit(a.roomId+' blocked')).status,'BLOCKED_BY_REDACTION_GATE');
  assert.equal(blocked.mock.callCount(),1);
  assert.equal(a.state,'claimed');
  await submit(a.roomId+' verified');
  assert.equal(a.state,'completed');assert.equal(b.state,'claimed');
  await submit(b.roomId+' verified');
  assert.equal(b.state,'completed');
  assert.deepEqual(f.d.reloadBlockers(),[]);
});

test('six-round reverse answers deliver once at each cursor, then close',async t=>{
  const f=setup(t,'agy',true);
  const {roomUri:room_uri}=await f.open('review 1',true,6);
  await f.review(room_uri);
  for(const expected_round of [2,4]){
    const next=await handoff({room_uri,expected_round,content:'review '+(expected_round+1)},f.g,'agy');
    assert.equal(next.wake,'codex_queued');
    await f.review(room_uri,expected_round+2,expected_round===4);
  }
  assert.equal(f.notices.length,3);
  assert.equal(f.reviews.length,3);
  assert.deepEqual(f.returns,[]);
});

for(const lead of ['codex','agy'])test('claimed Codex R1 cannot be withdrawn by a mistaken delivery / '+lead,async t=>{
  const f=setup(t,lead,false);
  const {roomUri}=await handoff({topic:'design',content:'draft',max_rounds:4},f.c,'codex');
  const grant=await f.claim(roomUri,1,'envoy_handoff');
  const before=f.notices.length;
  const engineSend=t.mock.method(f.p.engine,'send');
  const wrong=await f.c(send(roomUri,1,done));
  assert.equal(wrong.status,'USE_HANDOFF_FOR_DELIVERY');
  assert.equal(wrong.originalRoomUri,roomUri);
  assert.equal((await f.c(send(roomUri,1,peer))).status,'USE_HANDOFF_FOR_DELIVERY');
  assert.equal(engineSend.mock.callCount(),0);
  assert.equal(grant.state,'claimed');
  const original=await f.read(f.c,roomUri);
  assert.equal(original.currentRound,1);
  assert.equal(original.latestMode,'read_only');
  assert.equal(f.notices.length,before);
  await f.delivered(null,1,()=>handoff({topic:'delivery',content:grant.roomId+' passed'},f.c,'codex'),false);
  assert.equal(grant.state,'completed');
});

test('a claimed delivery does not mask stale cursors or a closed room',async t=>{
  const f=setup(t,'codex',false);
  for(const reply of [peer,done]){
    const {roomUri}=await handoff({topic:'design',content:'draft'},f.c,'codex');
    await f.claim(roomUri,1,'envoy_handoff');
    await f.g(send(roomUri,1,{...reply,notify_codex:false}));
    const wrong=await f.c(send(roomUri,1,done));
    assert.equal(wrong.status,reply===peer?'STALE_DECISION_CURSOR':'ROOM_CLOSED');
  }
});

async function pendingHandoff(f){
  const {roomUri}=await f.open('implement',false);
  await f.c(send(roomUri,1,peer));
  return f.claim(roomUri,2,'envoy_handoff');
}

test('one pending delivery preserves an unrelated Codex-led background receipt',async t=>{
  const f=setup(t,'codex',false),grant=await pendingHandoff(f);
  const ask=await handoff({topic:'design',content:'compare options',background:true},f.c,'codex');
  assert.equal(grant.state,'claimed');
  assert.ok(!ask.deliveryOnly);
  assert.equal(f.p.tasks.forTurn(ask.roomUri,1).routing,'receipt');
  await f.run();
  assert.equal((await f.g(send(ask.roomUri,1,done))).wake,'scheduled');
  await f.run();await f.run();
  assert.equal(f.returns.length,1);
  assert.equal(f.returns[0][1],ask.job_id);
  const job=await f.c({op:'tasks',action:'claim',job_id:ask.job_id});
  await f.c({op:'tasks',action:'finish',job_id:ask.job_id,lease:job.lease});
  assert.equal(grant.state,'claimed');
  assert.deepEqual(f.d.reloadBlockers(),[]);
});

for(const named of [false,true])test('Codex-led synchronous question keeps its wait / source named='+named,async t=>{
  const f=setup(t,'codex',false),grant=await pendingHandoff(f);
  const content=(named?grant.roomId+' ':'')+'compare options';
  const ask=await handoff({topic:'design',content,wait_reply_sec:5},async a=>{
    if(a.op==='wait')await f.g(send(a.room_uri,1,done));
    return f.c(a);
  },'codex');
  assert.equal(grant.state,'claimed');
  assert.ok(!ask.deliveryOnly);
  assert.equal(ask.reply_status,'DONE');
  assert.equal(ask.reply.content,done.content);
  assert.deepEqual(f.returns,[]);
});

test('two-pass review referencing the approved room stays open for follow-up',async t=>{
  const f=setup(t,'codex',false),grant=await pendingHandoff(f);
  const ask=await handoff({topic:'review',content:grant.roomId+' check design',two_pass:true},f.c,'codex');
  assert.equal(grant.state,'claimed');
  assert.ok(!ask.deliveryOnly);
  assert.ok(ask.replyGuidance);
  assert.ok(f.p.keepFirstOpen(ask.roomUri));
});

for(const route of ['closed','review','handoff','wait']){
  test('busy AGY consumes queued delivery before idle / '+route,async t=>{
    const f=setup(t,'agy',true);
    const round=route==='handoff'?1:2;
    const {roomUri:uri}=round===1?await handoff({topic:'work',content:'report'},f.c,'codex'):
      await f.open('assign',route==='review');
    if(route==='review'){
      const [,ticket]=f.reviews.at(-1);
      const {lease}=await f.c({op:'review',ticket});
      await f.c({op:'review',ticket,lease,content:'risk report'});
    }else if(round===2)await f.c(send(uri,1,route==='closed'?done:peer));
    const job=()=>f.p.tasks.forTurn(uri,round);
    assert.equal(job().routing,'delivery');
    assert.equal(job().state,'new');
    await f.run();
    const view=route==='wait'?(await f.g({op:'wait',room_uri:uri,after_round:1,timeout_sec:1})).room:
      await f.read(f.g,uri);
    assert.equal(view.currentRound,round);
    assert.equal(job().state,'finished');
    assert.ok(f.p.notified.has(uri+'#'+round));
    assert.deepEqual(f.d.reloadBlockers(),[]);
    f.idle();
    await f.run();
    assert.equal(f.notices.length,0);
  });
}

test('AGY reading R1 leaves the Codex receipt pending until R2',async t=>{
  const f=setup(t,'codex',true);
  const {roomUri:uri,job_id}=await handoff({topic:'work',content:'review',background:true},f.c,'codex');
  const job=()=>f.p.tasks.forTurn(uri,1);
  assert.equal(job().routing,'receipt');
  await f.read(f.g,uri);
  assert.equal(job().state,'new');
  assert.equal(f.returns.length,0);
  await f.g(send(uri,1,done));
  await f.run();
  assert.deepEqual(f.returns,[[f.p.pair.codex,job_id]]);
});

test('reading R1 leaves a later R2 delivery eligible for one wake',async t=>{
  const f=setup(t,'agy',true);
  const {roomUri:uri}=await f.open('assign',false);
  await f.read(f.g,uri);
  await f.c(send(uri,1,peer));
  assert.equal(f.p.tasks.finishDelivery(uri,1),0);
  assert.equal(f.p.tasks.forTurn(uri,2).state,'new');
  f.idle();
  await f.run();await f.run();
  assert.equal(f.notices.length,1);
  assert.equal(f.p.tasks.forTurn(uri,2).state,'finished');
});
