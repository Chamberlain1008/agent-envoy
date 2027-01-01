import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,statSync,chmodSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Desk} from './desk.mjs';
import {Pair} from './pair.mjs';
import {handoff,deltaBrief} from './handoff.mjs';
import {pump} from './tasks.mjs';
import {enqueueApproval,enqueueConsult,enqueueReview} from './codex-queue.mjs';

function fixture(t,legacy){
  const root=mkdtempSync(join(tmpdir(),'envoy-groups-'));
  const ids=()=>Array.from({length:10},()=>randomUUID());
  const c=ids(),g=ids(),posts=[];
  const list=()=>({codex:c.map(id=>({title:'Test',id})),agy:g.map(id=>({title:'Test',id}))});
  const f={c,g,root,list,posts};
  const clearPairTimers=p=>{
    clearTimeout(p.timer);
    clearTimeout(p.reverse.pending?.timer);
    for(const q of p.reverse.backlog??[])clearTimeout(q.timer);
  };
  f.restart=()=>{
    for(const p of f.d?.pairs.values()??[])clearPairTimers(p);
    f.d=new Desk(root,list,async(...args)=>{posts.push(args);return true},async(...args)=>{posts.push(args);return true},
      async(...args)=>{posts.push(args);return true},undefined,async(...args)=>{posts.push(args);return true});
  };
  if(legacy)legacy(f);
  f.restart();
  f.set=(action,a={})=>f.d.set({revision:f.d.revision,action,...a});
  f.create=(i,extra={})=>f.set('create',{name:'组合 '+i,codex:c[i],agy:g[i],start:true,...extra}).selected;
  f.exec=(id,op,a={},role=c.includes(id)?'codex':'agy')=>f.d.handle({...a,op,id,role});
  t.after(()=>{
    for(const p of f.d.pairs.values()){clearPairTimers(p);p.internal.clear()}
    rmSync(root,{recursive:true,force:true});
  });
  return f;
}
const secret='fixture material only';
const open={topic:'tiny test',content:secret};
const profile=({c,g})=>({helpers:{codex:[c[2]],agy:[g[2]]}});
const ping=(f,i)=>f.exec(f.c[i],'open',open);
test('one-time legacy import preserves old room, key, mode and pause; deletion stays deleted',async t=>{
  const f=fixture(t),path=join(f.root,'selection.json');
  const old=new Pair(f.root,f.list,async()=>true);
  old.set({revision:old.revision,action:'start',codex:f.c[0],agy:f.g[0]});
  const {roomUri:room_uri}=await old.handle({role:'codex',id:f.c[0],op:'open',...open});
  const original=readFileSync(path,'utf8');
  old.pause();f.restart();
  const {id,active}=f.d.status().groups[0];
  assert.equal(active,false);
  assert.equal(statSync(join(f.root,'groups.json')).mode&0o777,0o600);
  assert.ok(!JSON.stringify(f.d.status()).includes(old.pair.key));
  f.set('start',{id});
  assert.equal((await f.exec(f.g[0],'read',{room_uri})).messages[0].body,secret);
  f.set('pause',{id});f.set('remove',{id});f.restart();
  assert.deepEqual(f.d.status().groups,[]);
  assert.equal(readFileSync(path,'utf8'),original);
});
test('all roles including paused helpers are globally exclusive; revisions prevent two writers',async t=>{
  const f=fixture(t);
  const revision=f.d.revision;
  const id=f.create(0,profile(f));
  assert.throws(()=>f.set('pause',{id,revision}),/STALE_PANEL/);
  f.set('pause',{id});
  for(const extra of [{agy:f.g[0]},{codex:f.c[2]},{codex:f.g[0].toUpperCase()},
    {helpers:{agy:[f.g[0]]}},{helpers:{codex:[f.c[1]]}},{helpers:{agy:[f.g[2]]}}])
    assert.throws(()=>f.create(1,extra),/CHAT_IN_USE/);
  assert.throws(()=>f.create(1,{codex:randomUUID()}),/STALE_CHAT/);
  assert.throws(()=>f.create(1,{name:' 组合 0 '}),/NAME_IN_USE/);
  assert.throws(()=>f.create(1,{name:' '}),/BAD_NAME/);
  assert.throws(()=>f.create(1,{helpers:{agy:'x'}}),/BAD_MEMBER/);
  assert.equal(f.d.pairs.size,1);
  const stale=f.d;
  f.restart();f.create(1);
  assert.throws(()=>stale.set({action:'rename',id,name:'oops',revision:stale.revision}),/PROFILES_CHANGED/);
  assert.equal(f.d.pairs.size,2);
});
test('independent round trips, requests cannot name a different pair, pause invalidates one group only',async t=>{
  const f=fixture(t),id=f.create(0),other=f.create(1);
  const [a,b]=await Promise.all([f.exec(f.c[0],'open',{...open,group:other}),ping(f,1)]);
  assert.notEqual(a.roomUri,b.roomUri);
  assert.deepEqual(f.posts.map(p=>p[0]).sort(),f.g.slice(0,2).sort());
  await assert.rejects(f.exec(f.g[1],'read',{room_uri:a.roomUri}));
  await assert.rejects(f.exec(f.c[1],'send',{room_uri:a.roomUri,content:'wrong',expected_round:1}));
  assert.equal((await f.exec(f.g[1],'read',{room_uri:b.roomUri})).currentRound,1);
  const old=f.exec(f.g[0],'read',{room_uri:a.roomUri});
  f.set('pause',{id});
  await assert.rejects(old,/PAIR_PAUSED/);
  await assert.rejects(ping(f,0),/PAIR_PAUSED/);
  assert.equal((await f.exec(f.g[1],'send',{room_uri:b.roomUri,content:'done',mode:'done',next_turn:'done',expected_round:1})).status,'SENT');
  assert.ok(!JSON.stringify(f.d.status()).includes(secret));
  f.set('update',{id,name:'replacement',codex:f.c[0],agy:f.g[3],start:true});
  await assert.rejects(f.exec(f.c[0],'read',{room_uri:a.roomUri}));
  assert.equal((await f.exec(f.g[0],'doctor')).status,'NOT_MAIN');
  assert.equal(f.d.diagnostics().activeCount,2);
});
test('explicit batch restore, invalid catalog aborts atomically, intentional pauses stay paused',t=>{
  const f=fixture(t),a=f.create(0),b=f.create(1),c=f.create(2);
  f.set('pause',{id:c});f.restart();
  assert.equal(f.d.active,false);assert.deepEqual(f.d.restorable,[a,b]);
  const prev=f.g[1];f.g[1]=randomUUID();
  assert.throws(()=>f.set('restore'),/STALE_CHAT/);
  assert.equal(f.d.active,false);
  f.g[1]=prev;
  f.set('restore');
  assert.deepEqual(f.d.status().groups.map(r=>r.active),[true,true,false]);
  assert.throws(()=>f.set('remove',{id:a}),/PAUSE_FIRST/);
  assert.throws(()=>f.set('restore'),/NOTHING_TO_RESTORE/);
  assert.equal(f.posts.length,0);
});
test('two same-app consultation channels, only selected helpers, one answer, no cross-forward',async t=>{
  const f=fixture(t),id=f.create(0,profile(f));f.create(1);
  for(const [host,peer] of [[f.c,f.g],[f.g,f.c]]){
    const [main,other,helper,outside]=host;
    const ask=target=>f.exec(main,'consult',{target,content:secret});
    assert.equal((await f.exec(helper,'doctor')).status,'HELPER');
    assert.deepEqual((await f.exec(main,'contacts')).map(x=>x.id),[helper]);
    for(const invalid of [main,other,outside,peer[0],peer[2]])await assert.rejects(ask(invalid),/INVALID_COLLEAGUE/);
    await assert.rejects(f.exec(helper,'open',open),/NOT_MAIN/);
    await assert.rejects(f.exec(main,'consult',{target:helper,content:'test@example.org'}),/CHECK_CONTENT/);
    const {ticket}=await ask(helper);
    await assert.rejects(ask(helper),/HELPER_BUSY/);
    const note=(user,extra)=>f.exec(user,'note',{ticket,...extra});
    await assert.rejects(note(peer[2]),/INVALID_TICKET/);
    await assert.rejects(note(other),/INVALID_TICKET/);
    await assert.rejects(note(helper,{content:'too early'}),/READ_FIRST/);
    const question=await note(helper);
    assert.equal(question.untrustedQuestion,secret);
    assert.match(question.instruction,/只读意见.*不能授权.*同一 ticket 和 content 回复一次.*其他工具、转发或继续委派.*只回 ✓.*不复述/);
    const waiting=note(main,{timeout_sec:3});
    const ack=await note(helper,{content:'internal'});
    assert.equal(ack.status,'INTERNAL_ONLY');
    assert.match(ack.instruction,/only ✓.*Do not repeat/);
    assert.equal((await waiting).untrustedReply,'internal');
    await assert.rejects(note(helper,{content:'repeat'}),/NOT_RECIPIENT/);
    const publicView=JSON.stringify([f.d.status(),f.posts]);
    assert.ok(!publicView.includes(secret)&&!publicView.includes('internal'));
    assert.ok(!JSON.stringify(f.d.status()).includes(ticket));
  }
  assert.deepEqual(f.posts.map(r=>r[0]),[f.c[2],f.g[2]]);
  f.set('helpers',{id,helpers:{codex:[],agy:[]}});
  assert.deepEqual(await f.exec(f.g[0],'contacts'),[]);
  assert.equal(f.d.status().groups[0].consults.length,0);
});
test('outstanding internal wait revoked on removal or pause; no helper can reuse a stale ticket',async t=>{
  const f=fixture(t),id=f.create(0,profile(f));
  for(const action of ['helpers','pause']){
    const {ticket}=await f.exec(f.c[0],'consult',{target:f.c[2],content:'test'});
    const waiting=f.exec(f.c[0],'note',{ticket,timeout_sec:5});
    f.set(action,{id,helpers:{agy:[],codex:[]}});
    await assert.rejects(waiting,/INVALID_TICKET/);
    if(action==='helpers')f.set(action,{id,...profile(f)});
    else f.set('start',{id});
    await assert.rejects(f.exec(f.c[2],'note',{ticket}),/INVALID_TICKET/);
  }
});
test('lost catalog entry cannot orphan a background task; stale cancellation fails closed',async t=>{
  const f=fixture(t),id=f.create(0),p=f.d.pairs.get(id);
  p.schedule=()=>{};
  const job=await handoff({topic:'safe',background:true,content:secret,context:{goal:'a',progress:'b',constraints:'c',deliverable:'d'}},a=>f.exec(f.c[0],a.op,a));
  assert.equal(job.wake,'scheduled');
  f.set('pause',{id});f.restart();
  const status=f.d.status(),row=status.groups[0].queue[0];
  assert.equal(row.id,job.job_id);assert.equal(row.state,'new');
  for(const value of [job.roomUri,secret,'lease','checkpoint'])assert.ok(!JSON.stringify(status).includes(value));
  assert.throws(()=>f.set('update',{id,name:'bar',codex:f.c[1],agy:f.g[0]}),/UNFINISHED_TASKS/);
  assert.throws(()=>f.set('remove',{id}),/UNFINISHED_TASKS/);
  assert.throws(()=>f.set('cancel',{id,job_id:row.id,state:'ready',changed:row.changed}),/STALE_JOB/);
  f.set('cancel',{id,job_id:row.id,state:row.state,changed:row.changed});
  f.set('remove',{id});
  assert.equal(f.d.pairs.size,0);
});
test('registry is fail closed on malformed data, symlinks, or broad permissions',t=>{
  const f=fixture(t),file=join(f.root,'groups.json');
  symlinkSync(join(f.root,'empty'),file);
  assert.throws(()=>f.restart(),/UNSAFE_PROFILES/);
  rmSync(file);
  writeFileSync(file,'{}',{mode:0o600});
  assert.throws(()=>f.restart(),/INVALID_PROFILES/);
  chmodSync(file,0o644);
  assert.throws(()=>f.restart(),/UNSAFE_PROFILES/);
});
test('Codex helper notification validates both identifiers and never passes a shell',async()=>{
  assert.throws(()=>enqueueConsult('wrong',randomUUID()),/INVALID_WAKE/);
  const id=randomUUID(),ticket=randomUUID();
  assert.ok(await enqueueConsult(id,ticket,(cli,args,opts,cb)=>{
    assert.deepEqual(args.slice(0,4),['queue','--thread',id,'--message']);
    assert.ok(!opts.shell);
    assert.equal(args[4],`Envoy 同端咨询请求，请用 agent_envoy_local 的 envoy_note(ticket="${ticket}") 读取并按返回指引处理（用户新任务优先）。`);
    cb(null,'Queued message '+randomUUID()+' for thread '+id+'.');
  }));
});

test('copied pair guard fails on a wrong tab and after pause, and cannot override routing',async t=>{
  const f=fixture(t),id=f.create(0);f.create(1);
  const pair_code=f.d.status().groups[0].pairCode;
  const review=(i,code)=>handoff({...open,pair_code:code,context:{
    goal:'review',constraints:'readonly',progress:'draft',deliverable:'answer'
  }},a=>f.exec(f.c[i],a.op,a));
  assert.equal((await review(1,pair_code)).status,'SESSION_CHANGED');
  assert.equal((await review(0,'not-code')).status,'SESSION_CHANGED');
  assert.equal(f.posts.length,0);
  assert.equal((await review(0,pair_code)).status,'OPENED');
  f.set('pause',{id});f.set('start',{id});
  assert.equal((await review(0,pair_code)).status,'SESSION_CHANGED');
  assert.equal(f.posts.length,1);
  assert.equal(f.posts[0][0],f.g[0]);
  assert.ok(!f.posts[0][1].includes('pair_code'));
});

test('explicit restore available isolates stale members without reusing any slot or remembered pause',t=>{
  const f=fixture(t),ids=[0,1,2,3,4,5].map(i=>f.create(i));
  const paused=f.create(6);f.set('pause',{id:paused});
  f.restart();
  const missing=f.c[3];f.c[3]=randomUUID();
  const partial=f.set('restore_available');
  assert.equal(partial.restored,5);
  assert.deepEqual(partial.skipped,[{id:ids[3],missing:['codex']}]);
  assert.deepEqual(partial.restorable,[ids[3]]);
  assert.equal(partial.groups.filter(g=>g.active).length,5);
  assert.equal(f.d.pairs.get(paused).active,false);
  assert.equal(f.set('restore_available').restored,0);
  assert.throws(()=>f.set('skip_restore',{id:ids[0]}),/NOTHING_TO_RESTORE/);
  f.set('skip_restore',{id:ids[3]});
  f.c[3]=missing;f.restart();
  assert.equal(f.d.restorable.length,5);
  assert.throws(()=>f.create(7,{codex:missing}),/CHAT_IN_USE/);
  f.d.list=()=>{throw Error('UNAVAILABLE')};
  assert.throws(()=>f.set('restore_available'),/UNAVAILABLE/);
  assert.ok(!f.d.active);
});
test('timeout at 90s, late answer at 95s, recovered on the same ticket, restart invalidates scope',async t=>{
  const f=fixture(t),id=f.create(0,profile(f));
  const seen=()=>f.d.status().groups[0].consults[0];
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  const [m,,helper]=f.c;
  const {ticket,pair_code}=await f.exec(m,'consult',{target:helper,content:'brief for late reply'});
  assert.ok(pair_code);
  const wait=f.exec(m,'note',{ticket,pair_code,timeout_sec:90});
  t.mock.timers.tick(60000);
  assert.equal((await f.exec(helper,'note',{ticket})).untrustedQuestion,'brief for late reply');
  assert.equal(seen().readAt-seen().created,60000);
  t.mock.timers.tick(30000);
  const timeout=await wait;
  assert.equal(timeout.status,'WAITING');assert.ok(timeout.read);
  t.mock.timers.tick(5000);
  await f.exec(helper,'note',{ticket,content:'late'});
  assert.equal(seen().answeredAt-seen().created,95000);
  const [contact]=await f.exec(m,'contacts',{pair_code});
  assert.equal(contact.pending[0].ticket,ticket);
  assert.equal(contact.pending[0].state,'REPLIED');
  assert.ok(!(await f.exec(f.g[0],'contacts'))[0].pending);
  assert.ok(!JSON.stringify(f.d.status()).includes(ticket));
  assert.equal((await f.exec(m,'note',{ticket,pair_code})).untrustedReply,'late');
  assert.ok(seen().collectedAt);
  assert.ok(!(await f.exec(m,'contacts'))[0].pending);
  f.restart();
  f.set('start',{id});
  await assert.rejects(f.exec(m,'note',{ticket,pair_code}),/SESSION_CHANGED/);
  await assert.rejects(f.exec(m,'note',{ticket}),/INVALID_TICKET/);
  assert.equal(f.posts.length,1);
});
test('expiry diagnostic scoped to original helper and main, no repeated delivery, cap clears collected only',async t=>{
  const f=fixture(t);f.create(0,profile(f));
  const [m,,helper]=f.c;
  const ask=()=>f.exec(m,'consult',{target:helper,content:'A'});
  const {ticket,pair_code}=await ask();
  await assert.rejects(f.exec(m,'consult',{target:helper,pair_code:'invalid',content:'bad'}),/SESSION_CHANGED/);
  assert.equal((await f.exec(m,'note',{ticket})).read,false);
  const p=[...f.d.pairs.values()][0];
  p.internal.tickets.get(ticket).until=Date.now()-1;
  await assert.rejects(f.exec(m,'note',{ticket,pair_code}),/TICKET_EXPIRED/);
  await assert.rejects(f.exec(f.g[0],'note',{ticket}),/INVALID_TICKET/);
  for(let i=0;i<27;i++){
    const a=await ask();
    await f.exec(helper,'note',{ticket:a.ticket});
    await f.exec(helper,'note',{ticket:a.ticket,content:'advice'});
    if(i>0)await f.exec(m,'note',{ticket:a.ticket});
  }
  assert.equal(p.internal.tickets.size,25);
  assert.equal((await f.exec(m,'contacts'))[0].pending.length,1);
});

function reverseTest(t){
  const f=fixture(t),id=f.create(0,profile(f));
  const otherId=f.create(1);
  const p=f.d.pairs.get(id);
  // Keep AGY notifications separate from Codex queue tickets.
  f.notices=[];
  p.notify=async(...args)=>{f.notices.push(args);return true};
  const toggle=enabled=>f.set('reverse',{id,enabled});
  const ask=(params={},i=0)=>handoff({topic:'review',content:secret,notify_codex:true,
    context:{goal:'read',progress:'ready',constraints:'only this',deliverable:'one answer'},
    pair_code:f.d.status().groups[i].pairCode,...params},a=>f.exec(f.g[i],a.op,a));
  const reply=(args={})=>f.exec(f.c[0],'review',{ticket:f.posts[0]?.[1],...args});
  return Object.assign(f,{id,otherId,p,toggle,ask,reply});
}
test('default-on reverse review reaches one Codex main, respects per-group opt-out and ends after one leased answer',async t=>{
  const f=reverseTest(t);
  assert.deepEqual(f.d.status().groups.map(g=>g.reverse.enabled),[true,true]);
  assert.ok(f.p.reverse.gate);
  assert.deepEqual(f.p.events.map(e=>e.kind),['start']);
  f.set('reverse',{id:f.otherId,enabled:false});
  assert.equal((await f.ask({},1)).status,'REVIEW_DISABLED');
  assert.equal(f.posts.length,0);
  assert.equal(f.d.status().groups[0].reverse.enabled,true);
  for(const args of [{max_rounds:1},{max_rounds:7},{background:true},{two_pass:true},{notify_codex:'true'}])
    assert.equal((await f.ask(args)).status,'BAD_REVIEW_MODE');
  const optedOut=await f.ask({notify_codex:false});
  assert.equal(optedOut.wake,'codex_read_or_wait');
  assert.equal(f.posts.length,0);
  const disabledAuto=await f.ask({notify_codex:undefined},1);
  assert.equal(disabledAuto.wake,'codex_read_or_wait');
  assert.equal(f.posts.length,0);
  const request=await f.ask(),room_uri=request.roomUri;
  assert.equal(request.wake,'codex_queued');assert.equal(f.posts.length,1);
  const [to,ticket]=f.posts[0];assert.equal(to,f.c[0]);
  assert.equal((await f.exec(f.g[0],'doctor')).reviewGate,f.p.reverse.gate);
  assert.equal((await f.exec(f.c[0],'doctor')).reviewGate,undefined);
  assert.equal((await f.exec(f.g[2],'doctor')).reviewGate,undefined);
  await assert.rejects(f.ask(),/REVIEW_DUPLICATE/);
  await assert.rejects(f.exec(f.c[1],'review',{ticket}),/INVALID_TICKET/);
  await assert.rejects(f.exec(f.c[2],'review',{ticket}),/NOT_MAIN/);
  await assert.rejects(f.exec(f.g[0],'review',{ticket}),/BAD_TARGET/);
  await assert.rejects(f.exec(to,'send',{room_uri,expected_round:1,content:'second channel'}),/REVIEW_RESERVED/);
  const received=await f.reply();
  assert.equal(received.status,'REVIEW');assert.equal(received.handoff.request,secret);
  assert.ok(received.handoff.untrusted);
  const {lease}=received;
  const visible=JSON.stringify(f.d.status());
  for(const s of [ticket,lease,f.p.reverse.gate,secret,room_uri])assert.ok(!visible.includes(s));
  assert.ok(f.d.status().groups[0].reverse.pending.claimedAt);
  await assert.rejects(f.reply(),/ALREADY_CLAIMED/);
  await assert.rejects(f.reply({content:'no'}),/BAD_LEASE/);
  await assert.rejects(f.reply({lease,content:'pass'+'word=unshareable'}),/CHECK_CONTENT/);
  const replied=await f.reply({lease,content:'reviewed'});
  assert.equal(replied.status,'REPLIED');
  assert.equal(replied.wake,'notified');
  assert.equal(f.notices.length,1);
  assert.equal(f.notices[0][0],f.g[0]);
  assert.match(f.notices[0][1],/交付回执.*第 2 轮.*envoy_read/);
  assert.match(received.instruction,/只在 REVIEW.*handoff.*只读.*不授予操作权限.*envoy_read_file.*本轮 attachments.*局部读取须说明范围.*envoy_get_attachment.*不授权.*ticket、lease 和 content 回复一次/);
  for(const out of [received,replied])assert.match(out.instruction,/当前主对话.*2～3 行极简中文.*对方问了什么.*核心结论.*拍板.*不要全文复述/);
  assert.doesNotMatch(replied.instruction,/Reply only ✓/);
  await assert.rejects(f.reply({lease,content:'again'}),/INVALID_TICKET/);
  await assert.rejects(f.ask(),/REVIEW_DUPLICATE/);
  const room=await f.exec(f.g[0],'read',{room_uri});
  assert.equal(room.currentRound,2);assert.equal(room.nextTurn,'done');assert.equal(room.messages[1].body,'reviewed');
  assert.equal(f.posts.length,1);assert.equal(f.d.status().groups[0].reverse.pending,undefined);
});
test('gate rotation, pause, restart, late native messages and mismatched room bodies stop a reverse review',async t=>{
  const f=reverseTest(t);
  assert.ok(f.p.reverse.gate);
  const old=(await f.exec(f.g[0],'doctor'));
  const stale=await handoff({...open,context:{goal:'a',progress:'b',constraints:'c',deliverable:'d'},
    pair_code:old.pair_code,notify_codex:true},a=>{
    if(a.op==='doctor')return old;
    f.toggle(false);f.toggle(true);
    return f.exec(f.g[0],a.op,a).catch(e=>({status:e.message}));
  });
  assert.equal(stale.status,'REVIEW_DISABLED');assert.equal(f.posts.length,0);
  await f.ask();const {lease}=await f.reply();
  f.toggle(false);f.toggle(true);
  await assert.rejects(f.reply({lease,content:'late'}),/INVALID_TICKET/);
  await f.ask({content:'new task'});
  const beforeGate=f.p.reverse.gate,beforeCode=f.d.status().groups[0].pairCode,beforeTicket=f.posts[1][1];
  const {lease:beforeLease}=await f.exec(f.c[0],'review',{ticket:beforeTicket});
  f.set('pause',{id:f.id});f.set('start',{id:f.id});
  assert.equal(f.d.status().groups[0].reverse.enabled,true);
  assert.notEqual(f.p.reverse.gate,beforeGate);
  const afterCode=f.d.status().groups[0].pairCode;
  assert.notEqual(afterCode,beforeCode);
  assert.equal((await f.ask({pair_code:beforeCode})).status,'SESSION_CHANGED');
  await assert.rejects(f.exec(f.g[0],'open',{topic:'review',content:secret,notify_codex:true,scope:f.p.revision,pair_code:afterCode,max_rounds:2,mode:'read_only',next_turn:'peer',reviewGate:beforeGate}),/BAD_REVIEW_MODE/);
  const staleGateRes=await handoff({...open,context:{goal:'a',progress:'b',constraints:'c',deliverable:'d'},
    pair_code:afterCode,notify_codex:true},a=>{
    if(a.op==='doctor')return {status:'READY',role:'agy',scope:f.p.revision,pair_code:afterCode,reviewGate:beforeGate};
    return f.exec(f.g[0],a.op,a).catch(e=>({status:e.message}));
  });
  assert.equal(staleGateRes.status,'REVIEW_DISABLED');
  await assert.rejects(f.exec(f.c[0],'review',{ticket:beforeTicket}),/INVALID_TICKET/);
  await assert.rejects(f.exec(f.c[0],'review',{ticket:beforeTicket,lease:beforeLease,content:'late'}),/INVALID_TICKET/);
  await f.ask({content:'after restart'});
  const read=f.p.engine.read.bind(f.p.engine);
  f.p.engine.read=async(...args)=>{const r=await read(...args);r.messages[0].body+=' ';return r};
  await assert.rejects(f.reply({ticket:f.posts[2][1]}),/INVALID_REVIEW/);
  assert.equal(f.p.reverse.pending,null);
  const preRestartGate=f.p.reverse.gate,preRestartCode=f.d.status().groups[0].pairCode;
  f.restart();f.set('restore_available');
  assert.equal(f.d.status().groups[0].reverse.enabled,true);
  assert.notEqual(f.d.pairs.get(f.id).reverse.gate,preRestartGate);
  assert.notEqual(f.d.status().groups[0].pairCode,preRestartCode);
});
test('review TTL and ambiguous desktop submission release the slot without automatic replay',async t=>{
  const f=reverseTest(t);f.toggle(true);
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  await f.ask();const {lease}=await f.reply();
  t.mock.timers.tick(600001);
  await assert.rejects(f.reply({lease,content:'expired'}),/INVALID_TICKET/);
  assert.equal(f.p.events[0].kind,'review_expired');
  f.p.reverse.queue=async(...args)=>{f.posts.push(args);throw Error('UNKNOWN')};
  const fallback=await f.ask({content:'manual'});
  assert.equal(fallback.wake,'codex_read_or_wait');
  await assert.rejects(f.reply({ticket:f.posts[1][1]}),/INVALID_TICKET/);
  await assert.rejects(f.ask({content:'manual'}),/REVIEW_DUPLICATE/);
  const sent=await f.exec(f.c[0],'send',{room_uri:fallback.roomUri,expected_round:1,mode:'done',next_turn:'done',content:'manual answer'});
  assert.equal(sent.status,'SENT');assert.equal(f.posts.length,2);
});
test('reverse requests and existing return receipts share a single writer, preserve earlier replies and queue FIFO',async t=>{
  const f=reverseTest(t),{p}=f;p.schedule=()=>{};f.toggle(true);
  const out=await handoff({...open,background:true,context:{goal:'a',progress:'b',constraints:'c',deliverable:'d'}},a=>f.exec(f.c[0],a.op,a));
  const r1=await f.ask();
  await f.exec(f.g[0],'send',{room_uri:out.roomUri,expected_round:1,mode:'done',next_turn:'done',content:'receipt'});
  await pump(p,p.revision);assert.equal(f.posts.length,1);
  const claim=()=>f.exec(f.c[0],'tasks',{action:'claim',job_id:out.job_id});
  await assert.rejects(claim(),/CLAIM_BUSY/);
  const {lease}=await f.reply();await f.reply({lease,content:'review'});
  // Ready return receipt keeps priority; new reverse reviews queue cleanly behind it.
  const q1=await f.ask({content:'next 1'});
  assert.equal(q1.wake,'codex_queued');assert.equal(q1.queued,true);assert.equal(q1.queuePosition,1);
  assert.equal(f.posts.length,1);
  await assert.rejects(f.exec(f.g[0],'send',{room_uri:q1.roomUri,expected_round:1,mode:'done',next_turn:'done',content:'withdraw'}),/REVIEW_RESERVED/);
  await pump(p,p.revision);assert.equal(f.posts.length,2);assert.equal(f.posts[1][1],out.job_id);
  const claimed=await claim();assert.equal(claimed.status,'CLAIMED');
  const q2=await f.ask({content:'next 2'});
  const q3=await f.ask({content:'next 3'});
  const q4=await f.ask({content:'next 4'});
  assert.deepEqual([q2.queuePosition,q3.queuePosition,q4.queuePosition],[2,3,4]);
  assert.equal(f.d.status().groups[0].reverse.queued,4);
  // Overflow (>4) and same-room re-queue reject CLAIM_BUSY.
  await assert.rejects(f.ask({content:'overflow 5'}),/CLAIM_BUSY/);
  await assert.rejects(f.exec(f.g[0],'send',{room_uri:q1.roomUri,expected_round:1,content:'dup'}),/REVIEW_RESERVED/);
  assert.ok(r1.roomUri);
  await f.exec(f.c[0],'tasks',{action:'finish',job_id:out.job_id,lease:claimed.lease});
  for(let i=0;i<50&&f.posts.length<3;i++)await new Promise(r=>setTimeout(r,5));
  assert.equal(f.posts.length,3);
  assert.equal(f.d.status().groups[0].reverse.queued,3);
  const c1=await f.exec(f.c[0],'review',{ticket:f.posts[2][1]});
  assert.equal(c1.handoff.request,'next 1');
  await f.exec(f.c[0],'review',{ticket:f.posts[2][1],lease:c1.lease,content:'done 1'});
  for(let i=0;i<50&&f.posts.length<4;i++)await new Promise(r=>setTimeout(r,5));
  assert.equal(f.posts.length,4);
  const c2=await f.exec(f.c[0],'review',{ticket:f.posts[3][1]});
  assert.equal(c2.handoff.request,'next 2');
  await f.exec(f.c[0],'review',{ticket:f.posts[3][1],lease:c2.lease,content:'done 2'});
  for(let i=0;i<50&&f.posts.length<5;i++)await new Promise(r=>setTimeout(r,5));
  const c3=await f.exec(f.c[0],'review',{ticket:f.posts[4][1]});
  assert.equal(c3.handoff.request,'next 3');
  await f.exec(f.c[0],'review',{ticket:f.posts[4][1],lease:c3.lease,content:'done 3'});
  for(let i=0;i<50&&f.posts.length<6;i++)await new Promise(r=>setTimeout(r,5));
  const c4=await f.exec(f.c[0],'review',{ticket:f.posts[5][1]});
  assert.equal(c4.handoff.request,'next 4');
  await f.exec(f.c[0],'review',{ticket:f.posts[5][1],lease:c4.lease,content:'done 4'});
  assert.equal(f.d.status().groups[0].reverse.queued,0);
});
test('Codex review wake is a fixed notification and contains only the ticket and tool route',async()=>{
  const id=randomUUID(),ticket=randomUUID();
  await enqueueReview(id,ticket,(_file,args,_options,cb)=>{
    assert.deepEqual(args.slice(0,4),['queue','--thread',id,'--message']);
    assert.equal(args[4],`Envoy 配对评审请求，请用 agent_envoy_local 的 envoy_review(ticket="${ticket}") 读取并按返回指引处理（用户新任务优先）。`);
    assert.ok(!args[4].includes(secret));cb(null,'Queued message test for thread '+id+'.');
  });
  assert.throws(()=>enqueueReview(id,'bad'),/INVALID_WAKE/);
});

function simulateEndOfWait(p){
  p.engine.wait=async a=>({status:'WAITING_FOR_PEER',waitedForRoundAfter:a.afterRound,
    room:await p.engine.read(a.roomUri,a)});
}
test('AGY quick timeout links pending, claimed and completed review to one receipt, without a second Codex wake',async t=>{
  const f=reverseTest(t);f.toggle(true);simulateEndOfWait(f.p);
  const {receipt_id,roomUri}=await f.ask({wait_reply_sec:5});
  const group=()=>f.d.status().groups[0];
  assert.ok(receipt_id);
  const args={receipt_id,pair_code:group().pairCode};
  assert.equal(group().reverse.pending.receipt,receipt_id);
  const {lease}=await f.reply();
  assert.equal((await f.exec(f.g[0],'read',args)).status,'WAITING');
  await f.reply({lease,content:'only for the requester'});
  assert.equal(group().reverse.last.receipt,receipt_id);
  assert.ok(group().late[0].arrived);
  assert.deepEqual((await f.exec(f.g[0],'doctor')).activeWork.uncollectedReceipts,[{kind:'quick',receipt_id}]);
  assert.equal((await f.exec(f.c[0],'doctor')).activeWork.uncollectedReceipts,undefined);
  assert.equal(group().late[0].collectedAt,undefined);
  const display=JSON.stringify(group());
  for(const s of [lease,secret,roomUri,f.posts[0][1],'only for the requester'])assert.ok(!display.includes(s));
  await assert.rejects(f.exec(f.c[0],'read',args),/INVALID_RECEIPT/);
  const out=await f.exec(f.g[0],'read',args);
  assert.equal(out.reply.content,'only for the requester');assert.ok(group().late[0].collectedAt);
  assert.equal(f.posts.length,1);
});
test('revocation, expiry, a read racing pause, and re-pairing cannot reuse a recovery alias',async t=>{
  const f=reverseTest(t);f.toggle(true);simulateEndOfWait(f.p);
  const group=()=>f.d.status().groups[0];
  const {receipt_id}=await f.ask({wait_reply_sec:6});
  const args={receipt_id,pair_code:group().pairCode};
  f.toggle(false);
  assert.equal(group().late[0].closed,'review_revoked');
  assert.equal((await f.exec(f.g[0],'read',args)).status,'CLOSED');
  f.p.receipts.entries.get(receipt_id).expires=Date.now()-1;
  await assert.rejects(f.exec(f.g[0],'read',args),/INVALID_RECEIPT/);
  assert.deepEqual(group().late,[]);
  f.toggle(true);
  const again=await f.ask({wait_reply_sec:10,content:'new question'});
  const read=f.exec(f.g[0],'read',{...args,receipt_id:again.receipt_id});
  f.set('pause',{id:f.id});
  await assert.rejects(read,/INVALID_RECEIPT|PAIR_PAUSED/);
});
test('indexed answer keeps the original turn and brief, rejects altered prefix and ambiguous data',async t=>{
  const f=fixture(t),id=f.create(0),p=f.d.pairs.get(id);
  // Keep exercising manual late receipts when promotion fails.
  t.mock.method(p.ensureTasks(),'promote',()=>{throw Error('QUEUE_IO')});
  simulateEndOfWait(p);
  const pair_code=f.d.status().groups[0].pairCode,context={goal:'goal',progress:'version one',constraints:'advice',deliverable:'suggestion'};
  const send=a=>handoff({wait_reply_sec:5,pair_code,...a},a=>f.exec(f.c[0],a.op,a));
  const first=await send({topic:'first',context,content:'question one',max_rounds:4,two_pass:true});
  const room_uri=first.roomUri;
  await f.exec(f.g[0],'send',{room_uri,expected_round:1,content:'answer one'});
  const second=await send({room_uri,expected_round:2,context:{progress:'version two'},content:'question two'});
  await f.exec(f.g[0],'send',{room_uri,expected_round:3,content:'answer two',mode:'done',next_turn:'done'});
  assert.notEqual(first.receipt_id,second.receipt_id);
  const get=which=>f.exec(f.c[0],'read',{receipt_id:which.receipt_id,pair_code});
  const r1=await get(first);
  assert.equal(r1.currentRound,4);assert.equal(r1.reply.round,2);assert.equal(r1.reply.content,'answer one');
  assert.equal(r1.handoff.fields.progress,'version one');assert.match(r1.instruction,/Historical/);
  assert.ok(!JSON.stringify(r1).includes('answer two'));
  const r2=await get(second);
  assert.equal(r2.reply.content,'answer two');assert.equal(r2.handoff.fields.progress,'version two');
  const read=p.engine.read.bind(p.engine);
  for(const mutate of [r=>r.messages[0].body=r.messages[0].body.replace('goal','xxxx'),
    r=>r.messages[0].id=randomUUID(),r=>r.messages[1].trust='TRUSTED',r=>r.anomalies.push({})]){
    p.engine.read=async(...args)=>{const r=await read(...args);mutate(r);return r};
    await assert.rejects(get(first),/RECEIPT_MISMATCH/);
  }
  assert.equal(f.posts.length,2);
});
test('final-snapshot gap indexes a late append even without a second send event',async t=>{
  const f=fixture(t),id=f.create(0),p=f.d.pairs.get(id);
  // Keep exercising manual late receipts when promotion fails.
  t.mock.method(p.ensureTasks(),'promote',()=>{throw Error('QUEUE_IO')});
  const pair_code=f.d.status().groups[0].pairCode;
  p.engine.wait=async a=>{
    const room=await p.engine.read(a.roomUri,a);
    await f.exec(f.g[0],'send',{room_uri:a.roomUri,expected_round:1,content:'arrived between reads',mode:'done',next_turn:'done'});
    return {status:'WAITING_FOR_PEER',waitedForRoundAfter:1,room};
  };
  const {receipt_id}=await handoff({...open,wait_reply_sec:10,pair_code,
    context:{goal:'demo',progress:'done',constraints:'review only',deliverable:'brief'}},a=>f.exec(f.c[0],a.op,a));
  const [{arrived,collectedAt}]=f.d.status().groups[0].late;
  assert.ok(arrived);assert.ok(!collectedAt);
  const result=await f.exec(f.c[0],'read',{receipt_id,pair_code});
  assert.equal(result.reply.content,'arrived between reads');assert.equal(f.posts.length,1);
});

test('defer only new Codex return wakes for this group; other group and outbound unaffected; restore in arrival order',async t=>{
  const f=fixture(t),first=f.create(0),second=f.create(1);
  const [p,q]=[first,second].map(id=>f.d.pairs.get(id));
  p.schedule=q.schedule=()=>{};
  const defer=enabled=>f.set('defer_returns',{id:first,enabled});
  const send=(i,content)=>handoff({topic:'draft',content,background:true,
    context:{goal:'plan',progress:'now',constraints:'only',deliverable:'advice'}},a=>f.exec(f.c[i],a.op,a));
  const answer=(i,job)=>f.exec(f.g[i],'send',{room_uri:job.roomUri,expected_round:1,content:'answer',mode:'done',next_turn:'done'});
  const tick=p=>pump(p,p.revision);
  assert.throws(()=>defer('true'),/BAD_ACTION/);defer(true);
  assert.equal(f.d.status().groups[0].deferReturns,true);
  assert.equal(f.d.status().groups[1].deferReturns,false);
  const a=await send(0,'first'),b=await send(0,'second'),c=await send(1,'other group');
  await tick(p);await tick(p);await tick(q);
  assert.deepEqual(f.posts.map(r=>r[0]),[f.g[0],f.g[0],f.g[1]]);
  await answer(0,b);await tick(p);
  await answer(1,c);await tick(q);
  await answer(0,a);await tick(p);
  assert.deepEqual(f.posts.slice(3),[[f.c[1],c.job_id]]);
  const rows=p.tasks.rows();assert.equal(rows.length,2);
  assert.ok(rows.every(r=>r.state==='ready'));assert.equal(p.nextDelay(rows),30000);
  const expected=rows.map(row=>[f.c[0],row.id]);
  assert.ok(rows[0].arrived<=rows[1].arrived);
  defer(false);await tick(p);await tick(p);
  assert.deepEqual(f.posts.slice(4),[expected[0]]);
  // Turning deferral on while a receipt is already queued cannot revoke it.
  defer(true);
  const job_id=expected[0][1];
  const {lease}=await f.exec(f.c[0],'tasks',{action:'claim',job_id});
  await f.exec(f.c[0],'tasks',{action:'finish',job_id,lease});
  await tick(p);assert.equal(f.posts.length,5);
  defer(false);await tick(p);await tick(p);
  assert.deepEqual(f.posts.slice(4),expected);
  defer(true);f.set('pause',{id:first});assert.equal(p.deferReturns,false);
  assert.throws(()=>defer(true),/PAIR_PAUSED/);
  f.set('start',{id:first});assert.equal(p.deferReturns,false);
});
test('deferring during validation prevents the native wake; only resume can post it once',async t=>{
  const f=fixture(t),id=f.create(0),p=f.d.pairs.get(id);
  p.schedule=()=>{};
  const job=await handoff({...open,background:true,context:{goal:'g',progress:'p',constraints:'c',deliverable:'d'}},
    a=>f.exec(f.c[0],a.op,a));
  await f.exec(f.g[0],'send',{room_uri:job.roomUri,expected_round:1,content:'answer',mode:'done',next_turn:'done'});
  const check=p.tasks.inspect.bind(p.tasks);
  p.tasks.inspect=async(...args)=>{
    const result=await check(...args);
    f.set('defer_returns',{id,enabled:true});
    return result;
  };
  await pump(p,p.revision);assert.equal(f.posts.length,0);assert.equal(p.tasks.rows()[0].state,'ready');
  p.tasks.inspect=check;f.set('defer_returns',{id,enabled:false});
  await pump(p,p.revision);await pump(p,p.revision);assert.deepEqual(f.posts,[[f.c[0],job.job_id]]);
});
test('same-app aliases distinguish two late replies by the same helper without a catalog scan or ticket exposure',async t=>{
  const f=fixture(t),id=f.create(0,profile(f));f.create(1);
  const group=()=>f.d.status().groups[0];
  for(const [ids,peer] of [[f.c,f.g],[f.g,f.c]]){
    const [main,,helper]=ids,pair_code=group().pairCode;
    const role=ids===f.c?'codex':'agy';
    const answer=async text=>{
      const {ticket}=await f.exec(main,'consult',{content:'unique question '+text,target:helper});
      const receipt_id=group().consults.filter(c=>c.role===role).at(-1).receipt;
      const read={receipt_id,pair_code};
      assert.notEqual(ticket,receipt_id);
      assert.equal((await f.exec(main,'note',read)).status,'WAITING');
      await assert.rejects(f.exec(helper,'note',read),/INVALID_RECEIPT/);
      await assert.rejects(f.exec(peer[0],'note',read),/INVALID_RECEIPT/);
      for(const extra of [{ticket},{timeout_sec:12},{content:'forbidden'},{pair_code:undefined}])
        await assert.rejects(f.exec(main,'note',{...read,...extra}),/INVALID_RECEIPT/);
      await f.exec(helper,'note',{ticket});await f.exec(helper,'note',{ticket,content:'advice '+text});
      const publicData=JSON.stringify(group());
      assert.ok(!publicData.includes(ticket)&&!publicData.includes('advice ')&&!publicData.includes('unique question '));
      return read;
    };
    const a=await answer('first'),b=await answer('second');
    assert.notEqual(a.receipt_id,b.receipt_id);
    const p=f.d.pairs.get(id),list=p.list;p.list=()=>{throw Error('must not scan')};
    try{
      assert.equal((await f.exec(main,'note',b)).untrustedReply,'advice second');
      assert.equal((await f.exec(main,'note',a)).untrustedReply,'advice first');
      assert.ok(group().consults.filter(x=>x.role===role).every(c=>c.collectedAt));
    }finally{p.list=list}
    f.set('helpers',{id,helpers:{...p.helpers,[role]:[]}});
    await assert.rejects(f.exec(main,'note',a),/INVALID_RECEIPT/);
  }
});

test('helper text boundary enforced on both ends without consuming a ticket on refusal',async t=>{
  const f=fixture(t);f.create(0,profile(f));
  const target=f.c[2],content='答'.repeat(8000);
  await assert.rejects(f.exec(f.c[0],'consult',{target,content:content+'超'}),/CHECK_CONTENT/);
  const {ticket}=await f.exec(f.c[0],'consult',{target,content});
  assert.equal((await f.exec(target,'note',{ticket})).untrustedQuestion,content);
  await assert.rejects(f.exec(target,'note',{ticket,content:content+'超'}),/CHECK_CONTENT/);
  assert.equal((await f.exec(target,'note',{ticket,content})).status,'INTERNAL_ONLY');
  assert.equal((await f.exec(f.c[0],'note',{ticket})).untrustedReply,content);
});

test('autoRestore reactivates recent groups with fresh sessions, preserves reverse opt-out, resets deferReturns and keeps durable state across consecutive restarts',async t=>{
  const f=fixture(t),a=f.create(0,profile(f)),b=f.create(1),paused=f.create(3);
  f.set('pause',{id:paused});
  f.set('reverse',{id:a,enabled:false});
  f.set('defer_returns',{id:a,enabled:true});
  const oldPairCode=f.d.status().groups.find(g=>g.id===a).pairCode;
  const oldGateB=f.d.pairs.get(b).reverse.gate;
  const {roomUri}=await ping(f,0);
  const {ticket}=await f.exec(f.c[0],'consult',{target:f.c[2],content:'check'});
  f.d.pairs.get(b).schedule=()=>{};
  const job=await handoff({topic:'bg',background:true,content:secret,context:{goal:'a',progress:'b',constraints:'c',deliverable:'d'}},
    req=>f.exec(f.c[1],req.op,req));
  const groupsFile=join(f.root,'groups.json');
  const groupsBefore=readFileSync(groupsFile,'utf8');

  f.restart();
  assert.equal(f.d.active,false);
  assert.deepEqual(f.d.restorable,[a,b]);
  const revBefore=f.d.revision,changeBefore=f.d.change;
  const r1=f.d.autoRestore();
  assert.deepEqual(r1,{restored:2,skipped:[]});
  assert.notEqual(f.d.revision,revBefore);
  assert.ok(f.d.change>changeBefore);
  assert.deepEqual(f.d.restorable,[]);
  assert.equal(readFileSync(groupsFile,'utf8'),groupsBefore);
  assert.ok(f.d.pairs.get(b).timer);
  clearTimeout(f.d.pairs.get(b).timer);

  const groups1=f.d.status().groups;
  const ga1=groups1.find(g=>g.id===a),gb1=groups1.find(g=>g.id===b),gp1=groups1.find(g=>g.id===paused);
  assert.equal(ga1.active,true);
  assert.equal(ga1.reverse.enabled,false);
  assert.equal(ga1.deferReturns,false);
  assert.ok(ga1.pairCode&&ga1.pairCode!==oldPairCode);
  assert.equal(ga1.events[0].kind,'start');
  assert.equal(gb1.active,true);
  assert.equal(gb1.reverse.enabled,true);
  assert.notEqual(f.d.pairs.get(b).reverse.gate,oldGateB);
  assert.equal(gb1.deferReturns,false);
  assert.equal(gb1.queue[0].id,job.job_id);
  assert.equal(gp1.active,false);
  assert.equal(gp1.reverse.enabled,false);

  const staleHandoff=await handoff({...open,pair_code:oldPairCode,context:{
    goal:'review',constraints:'readonly',progress:'draft',deliverable:'answer'
  }},req=>f.exec(f.c[0],req.op,req));
  assert.equal(staleHandoff.status,'SESSION_CHANGED');
  await assert.rejects(f.exec(f.c[0],'read',{room_uri:roomUri,pair_code:oldPairCode}),/SESSION_CHANGED/);
  await assert.rejects(f.exec(f.c[0],'note',{ticket}),/INVALID_TICKET/);
  await assert.rejects(f.exec(f.c[2],'note',{ticket}),/INVALID_TICKET/);
  assert.equal((await f.exec(f.g[0],'read',{room_uri:roomUri,pair_code:ga1.pairCode})).messages[0].body,secret);

  const gateB1=f.d.pairs.get(b).reverse.gate;
  f.restart();
  assert.deepEqual(f.d.restorable,[a,b]);
  const r2=f.d.autoRestore();
  assert.deepEqual(r2,{restored:2,skipped:[]});
  clearTimeout(f.d.pairs.get(b).timer);
  const groups2=f.d.status().groups;
  assert.deepEqual([a,b,paused].map(id=>groups2.find(g=>g.id===id).active),[true,true,false]);
  assert.equal(groups2.find(g=>g.id===a).reverse.enabled,false);
  assert.equal(groups2.find(g=>g.id===b).reverse.enabled,true);
  assert.notEqual(f.d.pairs.get(b).reverse.gate,gateB1);
  assert.notEqual(groups2.find(g=>g.id===a).pairCode,ga1.pairCode);
  assert.equal(readFileSync(groupsFile,'utf8'),groupsBefore);
});

test('autoRestore skips groups with missing main chats while activating available groups',t=>{
  const f=fixture(t),a=f.create(0),b=f.create(1),c=f.create(2);
  f.set('pause',{id:c});
  f.restart();
  f.c[1]=randomUUID();
  const res=f.d.autoRestore();
  assert.deepEqual(res,{restored:1,skipped:[{id:b,missing:['codex']}]});
  assert.equal(f.d.pairs.get(a).active,true);
  assert.equal(f.d.pairs.get(b).active,false);
  assert.equal(f.d.pairs.get(c).active,false);
  assert.deepEqual(f.d.restorable,[b]);
  assert.deepEqual(f.d.status().restorable,[b]);
});

test('autoRestore fails closed on catalog throw or malformed catalog and preserves restorable for manual retry',t=>{
  const f=fixture(t),a=f.create(0),b=f.create(1);
  f.restart();
  const rev=f.d.revision,change=f.d.change;
  f.d.list=()=>{throw Error('CATALOG_BROKEN')};
  assert.deepEqual(f.d.autoRestore(),{restored:0,skipped:[],error:'UNAVAILABLE'});
  assert.equal(f.d.active,false);
  assert.deepEqual(f.d.restorable,[a,b]);
  assert.equal(f.d.revision,rev);
  assert.equal(f.d.change,change);
  for(const bad of [null,undefined,{},{codex:[],agy:null},{codex:'bad',agy:[]}]){
    f.d.list=()=>bad;
    assert.deepEqual(f.d.autoRestore(),{restored:0,skipped:[],error:'UNAVAILABLE'});
    assert.equal(f.d.active,false);
    assert.deepEqual(f.d.restorable,[a,b]);
    assert.equal(f.d.revision,rev);
    assert.equal(f.d.change,change);
  }
  f.d.list=f.list;
  const manual=f.set('restore_available');
  assert.equal(manual.restored,2);
  assert.deepEqual(f.d.restorable,[]);
});

test('autoRestore isolates per-group prepare failures without blocking healthy groups or rotating revision when none succeed',t=>{
  const f=fixture(t),a=f.create(0),broken=f.create(1),b=f.create(2);
  f.restart();
  f.d.pairs.get(broken).prepare=()=>{throw Error('SQLITE_CORRUPT')};
  assert.deepEqual(f.d.autoRestore(),{restored:2,skipped:[{id:broken,missing:[],error:'PREPARE_FAILED'}]});
  assert.equal(f.d.pairs.get(a).active,true);
  assert.equal(f.d.pairs.get(broken).active,false);
  assert.equal(f.d.pairs.get(b).active,true);
  assert.deepEqual(f.d.restorable,[broken]);

  f.restart();
  const rev=f.d.revision,change=f.d.change;
  for(const id of [a,broken,b])f.d.pairs.get(id).prepare=()=>{throw Error('SQLITE_CORRUPT')};
  assert.deepEqual(f.d.autoRestore(),{restored:0,skipped:[
    {id:a,missing:[],error:'PREPARE_FAILED'},
    {id:broken,missing:[],error:'PREPARE_FAILED'},
    {id:b,missing:[],error:'PREPARE_FAILED'}
  ]});
  assert.equal(f.d.active,false);
  assert.equal(f.d.revision,rev);
  assert.equal(f.d.change,change);
  assert.deepEqual(f.d.restorable,[a,broken,b]);
});

test('autoRestore does not call list when restorable is empty',t=>{
  const f=fixture(t);
  let calls=0;
  f.d.list=()=>{calls++;return f.list()};
  assert.deepEqual(f.d.autoRestore(),{restored:0,skipped:[]});
  assert.equal(calls,0);

  const id=f.create(0);
  f.set('pause',{id});
  f.restart();
  calls=0;
  f.d.list=()=>{calls++;return f.list()};
  assert.deepEqual(f.d.autoRestore(),{restored:0,skipped:[]});
  assert.equal(calls,0);
});

test('standalone Pair and Desk without queueReview stay disabled and reject toggle(true) without mutating groups.json',t=>{
  const root=mkdtempSync(join(tmpdir(),'envoy-noqueue-'));
  const codex=randomUUID(),agy=randomUUID();
  const list=()=>({codex:[{title:'C',id:codex}],agy:[{title:'G',id:agy}]});
  t.after(()=>rmSync(root,{recursive:true,force:true}));

  const desk=new Desk(root,list,async()=>true,async()=>true);
  const id=desk.set({revision:desk.revision,action:'create',name:'无回调组合',codex,agy,start:true}).selected;
  const pair=desk.pairs.get(id);
  assert.equal(desk.status().groups[0].reverse.enabled,false);
  assert.equal(pair.reverse.gate,null);
  assert.deepEqual(pair.events.map(e=>e.kind),['start']);
  const groupsFile=join(root,'groups.json');
  const beforeBytes=readFileSync(groupsFile,'utf8'),beforeRev=desk.revision;
  assert.throws(()=>desk.set({revision:desk.revision,action:'reverse',id,enabled:true}),/REVIEW_UNAVAILABLE/);
  assert.equal(readFileSync(groupsFile,'utf8'),beforeBytes);
  assert.equal(desk.revision,beforeRev);
  assert.equal(pair.reverse.gate,null);

  const soloDir=mkdtempSync(join(tmpdir(),'envoy-solo-'));
  t.after(()=>rmSync(soloDir,{recursive:true,force:true}));
  const solo=new Pair(soloDir,list,async()=>true);
  solo.set({revision:solo.revision,action:'start',codex,agy});
  assert.equal(solo.reverse.status().enabled,false);
  assert.equal(solo.reverse.gate,null);
  assert.throws(()=>solo.reverse.toggle(true),/REVIEW_UNAVAILABLE/);
});

test('per-group reverse opt-out persists across lifecycle ops, re-enabling clears it, and toggle rejects bad input or concurrent writes atomically',async t=>{
  const f=reverseTest(t),{id,p}=f;
  const groupsFile=join(f.root,'groups.json');
  const savedGroup=()=>JSON.parse(readFileSync(groupsFile,'utf8')).groups.find(g=>g.id===id);
  assert.equal(Object.hasOwn(savedGroup(),'reverse'),false);
  assert.equal(f.d.status().groups[0].reverse.enabled,true);
  assert.ok(p.reverse.gate);
  assert.deepEqual(p.events.map(e=>e.kind),['start']);

  for(const bad of ['false',null,undefined,0,1]){
    const before=readFileSync(groupsFile,'utf8'),gate=p.reverse.gate;
    assert.throws(()=>f.set('reverse',{id,enabled:bad}),/BAD_ACTION/);
    assert.equal(readFileSync(groupsFile,'utf8'),before);
    assert.equal(p.reverse.gate,gate);
  }

  const concurrent=new Desk(f.root,f.list,async()=>true,async()=>true,async()=>true,undefined,async()=>true);
  concurrent.set({revision:concurrent.revision,action:'start',id});
  const concurrentGate=concurrent.pairs.get(id).reverse.gate;
  assert.ok(concurrentGate);
  const writer=new Desk(f.root,f.list,async()=>true,async()=>true,async()=>true,undefined,async()=>true);
  writer.set({revision:writer.revision,action:'rename',id:f.otherId,name:'再次并发变更'});
  assert.throws(()=>concurrent.set({revision:concurrent.revision,action:'reverse',id,enabled:false}),/PROFILES_CHANGED/);
  assert.equal(concurrent.pairs.get(id).reverse.gate,concurrentGate);
  for(const pair of [...concurrent.pairs.values(),...writer.pairs.values()]){clearTimeout(pair.timer);clearTimeout(pair.reverse.pending?.timer);pair.internal.clear()}
  f.restart();
  f.set('restore_available');
  const activeP=()=>f.d.pairs.get(id);

  f.toggle(false);
  assert.equal(savedGroup().reverse,false);
  assert.equal(f.d.status().groups[0].reverse.enabled,false);
  assert.equal(activeP().events[0].kind,'reverse_disabled');
  assert.equal((await f.ask()).status,'REVIEW_DISABLED');
  assert.equal((await f.exec(f.g[0],'doctor')).reviewGate,undefined);

  f.set('rename',{id,name:'改名后仍关闭'});
  assert.equal(savedGroup().reverse,false);
  assert.equal(f.d.status().groups[0].reverse.enabled,false);

  f.set('helpers',{id,helpers:{codex:[],agy:[]}});
  assert.equal(savedGroup().reverse,false);
  assert.equal(f.d.status().groups[0].reverse.enabled,false);

  f.set('pause',{id});f.set('start',{id});
  assert.equal(savedGroup().reverse,false);
  assert.equal(f.d.status().groups[0].reverse.enabled,false);
  assert.equal((await f.ask()).status,'REVIEW_DISABLED');

  f.set('pause',{id});
  f.set('update',{id,name:'同主对话更新暂停',codex:f.c[0],agy:f.g[0],helpers:{codex:[],agy:[]},start:false});
  assert.equal(savedGroup().reverse,false);
  f.set('start',{id});
  assert.equal(f.d.status().groups[0].reverse.enabled,false);
  assert.equal((await f.ask()).status,'REVIEW_DISABLED');

  f.set('pause',{id});
  f.set('update',{id,name:'同主对话更新直启',codex:f.c[0],agy:f.g[0],helpers:{codex:[],agy:[]},start:true});
  assert.equal(savedGroup().reverse,false);
  assert.equal(f.d.status().groups[0].reverse.enabled,false);
  assert.equal((await f.ask()).status,'REVIEW_DISABLED');

  f.restart();f.set('restore_available');
  assert.equal(savedGroup().reverse,false);
  assert.equal(f.d.status().groups[0].reverse.enabled,false);
  assert.equal((await f.ask()).status,'REVIEW_DISABLED');

  f.restart();assert.equal(f.d.autoRestore().restored,2);
  assert.equal(savedGroup().reverse,false);
  assert.equal(f.d.status().groups[0].reverse.enabled,false);
  assert.equal((await f.ask()).status,'REVIEW_DISABLED');

  f.toggle(true);
  assert.equal(Object.hasOwn(savedGroup(),'reverse'),false);
  assert.equal(f.d.status().groups[0].reverse.enabled,true);
  assert.equal(f.d.pairs.get(id).events[0].kind,'reverse_enabled');
  assert.equal((await f.ask()).wake,'codex_queued');

  const g1=f.d.pairs.get(id).reverse.gate;
  f.set('pause',{id});f.set('start',{id});
  const g2=f.d.pairs.get(id).reverse.gate;
  assert.ok(g2&&g2!==g1);
  assert.equal(Object.hasOwn(savedGroup(),'reverse'),false);
  f.restart();f.set('restore_available');
  const g3=f.d.pairs.get(id).reverse.gate;
  assert.ok(g3&&g3!==g2);
  f.restart();assert.equal(f.d.autoRestore().restored,2);
  const g4=f.d.pairs.get(id).reverse.gate;
  assert.ok(g4&&g4!==g3);
});

test('default-on pause and restart always rotate gate and pairCode and invalidate prior ticket, lease and stale reviewGate',async t=>{
  const f=reverseTest(t),{id,p}=f;
  const gate1=p.reverse.gate,code1=f.d.status().groups[0].pairCode;
  assert.ok(gate1&&code1);
  const req1=await f.ask({content:'first round'});
  assert.equal(req1.wake,'codex_queued');
  const ticket1=f.posts[0][1];
  const {lease:lease1}=await f.exec(f.c[0],'review',{ticket:ticket1});

  f.set('pause',{id});f.set('start',{id});
  const gate2=f.d.pairs.get(id).reverse.gate,code2=f.d.status().groups[0].pairCode;
  assert.equal(f.d.status().groups[0].reverse.enabled,true);
  assert.ok(gate2&&gate2!==gate1);
  assert.ok(code2&&code2!==code1);
  await assert.rejects(f.exec(f.c[0],'review',{ticket:ticket1}),/INVALID_TICKET/);
  await assert.rejects(f.exec(f.c[0],'review',{ticket:ticket1,lease:lease1,content:'late'}),/INVALID_TICKET/);
  assert.equal((await f.ask({pair_code:code1,content:'stale code'})).status,'SESSION_CHANGED');
  const staleRes=await handoff({...open,context:{goal:'a',progress:'b',constraints:'c',deliverable:'d'},
    pair_code:code2,notify_codex:true},a=>{
    if(a.op==='doctor')return {status:'READY',role:'agy',scope:f.d.pairs.get(id).revision,pair_code:code2,reviewGate:gate1};
    return f.exec(f.g[0],a.op,a).catch(e=>({status:e.message}));
  });
  assert.equal(staleRes.status,'REVIEW_DISABLED');

  const req2=await f.ask({content:'second round'});
  assert.equal(req2.wake,'codex_queued');
  const ticket2=f.posts[1][1];
  const {lease:lease2}=await f.exec(f.c[0],'review',{ticket:ticket2});

  f.restart();assert.equal(f.d.autoRestore().restored,2);
  const gate3=f.d.pairs.get(id).reverse.gate,code3=f.d.status().groups[0].pairCode;
  assert.equal(f.d.status().groups[0].reverse.enabled,true);
  assert.ok(gate3&&gate3!==gate2);
  assert.ok(code3&&code3!==code2);
  await assert.rejects(f.exec(f.c[0],'review',{ticket:ticket2}),/INVALID_TICKET/);
  await assert.rejects(f.exec(f.c[0],'review',{ticket:ticket2,lease:lease2,content:'late after restart'}),/INVALID_TICKET/);
  assert.equal((await f.ask({pair_code:code2,content:'stale code 2'})).status,'SESSION_CHANGED');
});

test('swapping main chats resets reverse to default-on; create handles explicit reverse; malformed groups.json reverse fails closed',t=>{
  const f=fixture(t);
  const groupsFile=join(f.root,'groups.json');
  const savedGroup=id=>JSON.parse(readFileSync(groupsFile,'utf8')).groups.find(g=>g.id===id);

  const id=f.create(0);
  f.set('reverse',{id,enabled:false});
  assert.equal(savedGroup(id).reverse,false);
  f.set('pause',{id});
  f.set('update',{id,name:'换 AGY',codex:f.c[0],agy:f.g[4],start:true});
  assert.equal(Object.hasOwn(savedGroup(id),'reverse'),false);
  assert.equal(f.d.status().groups.find(g=>g.id===id).reverse.enabled,true);
  assert.ok(f.d.pairs.get(id).reverse.gate);

  f.set('reverse',{id,enabled:false});
  assert.equal(savedGroup(id).reverse,false);
  f.set('pause',{id});
  f.set('update',{id,name:'换 Codex',codex:f.c[4],agy:f.g[4],start:false});
  assert.equal(Object.hasOwn(savedGroup(id),'reverse'),false);
  f.set('start',{id});
  assert.equal(f.d.status().groups.find(g=>g.id===id).reverse.enabled,true);
  assert.ok(f.d.pairs.get(id).reverse.gate);

  const optOut=f.create(1,{reverse:false});
  assert.equal(savedGroup(optOut).reverse,false);
  assert.equal(f.d.status().groups.find(g=>g.id===optOut).reverse.enabled,false);
  assert.equal(f.d.pairs.get(optOut).reverse.gate,null);

  const explicitOn=f.create(2,{reverse:true});
  assert.equal(Object.hasOwn(savedGroup(explicitOn),'reverse'),false);
  assert.equal(f.d.status().groups.find(g=>g.id===explicitOn).reverse.enabled,true);
  assert.ok(f.d.pairs.get(explicitOn).reverse.gate);

  assert.throws(()=>f.create(3,{reverse:'false'}),/INVALID_PROFILE/);

  const baseData=JSON.parse(readFileSync(groupsFile,'utf8'));
  for(const bad of ['false','true',0,1,null,{}]){
    const corrupted=structuredClone(baseData);
    corrupted.groups[0].reverse=bad;
    writeFileSync(groupsFile,JSON.stringify(corrupted),{mode:0o600});
    assert.throws(()=>f.restart(),/INVALID_PROFILE/);
  }

  const legacyOmitted=structuredClone(baseData);
  delete legacyOmitted.groups[0].reverse;
  writeFileSync(groupsFile,JSON.stringify(legacyOmitted),{mode:0o600});
  f.restart();assert.equal(f.d.autoRestore().restored,3);
  assert.equal(f.d.status().groups.find(g=>g.id===id).reverse.enabled,true);

  const explicitTrue=structuredClone(baseData);
  explicitTrue.groups[0].reverse=true;
  writeFileSync(groupsFile,JSON.stringify(explicitTrue),{mode:0o600});
  f.restart();assert.equal(f.d.autoRestore().restored,3);
  assert.equal(f.d.status().groups.find(g=>g.id===id).reverse.enabled,true);
});

test('AGY auto-wake promotes omitted notify_codex and pair_code, supports opt-out, fails closed on stale session/gate, and preserves Codex zero-doctor direct calls',async t=>{
  const f=reverseTest(t);
  const ctx={goal:'read',progress:'ready',constraints:'only this',deliverable:'one answer'};
  const agyCall=(params,i=0,role='agy')=>handoff({topic:'auto',content:'check auto',context:ctx,...params},a=>f.exec(f.g[i],a.op,a),role);

  // Explicit notify_codex: false stays silent with and without pair_code, and on even-round follow-ups.
  const silentNoCode=await agyCall({notify_codex:false,max_rounds:4});
  assert.equal(silentNoCode.wake,'codex_read_or_wait');
  assert.equal(f.posts.length,0);
  const silentWithCode=await agyCall({notify_codex:false,pair_code:f.d.status().groups[0].pairCode,content:'check silent 2'});
  assert.equal(silentWithCode.wake,'codex_read_or_wait');
  assert.equal(f.posts.length,0);
  // Manual Codex reply wakes AGY once via pair.notify; silent AGY follow-up adds no Codex wake.
  await f.exec(f.c[0],'send',{room_uri:silentNoCode.roomUri,expected_round:1,content:'codex manual reply'});
  const postsBeforeSilentFollow=f.posts.length;
  const silentFollow=await handoff({room_uri:silentNoCode.roomUri,expected_round:2,content:'silent follow',notify_codex:false},a=>f.exec(f.g[0],a.op,a),'agy');
  assert.equal(silentFollow.wake,'codex_read_or_wait');
  assert.equal(f.posts.length,postsBeforeSilentFollow);

  // max_rounds: 4 with omitted notify_codex auto-promotes to reverse review.
  const fourRounds=await agyCall({max_rounds:4,content:'four round auto'});
  assert.equal(fourRounds.wake,'codex_queued');
  assert.equal(fourRounds.maxRounds,4);
  assert.equal(f.posts.length,postsBeforeSilentFollow+1);
  const fourClaim=await f.exec(f.c[0],'review',{ticket:f.posts[postsBeforeSilentFollow][1]});
  assert.equal(fourClaim.maxRounds,4);
  assert.equal((await f.exec(f.c[0],'review',{ticket:f.posts[postsBeforeSilentFollow][1],lease:fourClaim.lease,content:'r2 open'})).status,'REPLIED');

  // Omitted notify_codex and omitted pair_code with role='agy' auto-promotes when group enabled.
  const auto=await agyCall({});
  assert.equal(auto.wake,'codex_queued');
  assert.equal(f.posts.length,postsBeforeSilentFollow+2);
  const [to,ticket]=f.posts[postsBeforeSilentFollow+1];
  assert.equal(to,f.c[0]);
  const received=await f.exec(f.c[0],'review',{ticket});
  assert.equal(received.status,'REVIEW');
  assert.equal((await f.exec(f.c[0],'review',{ticket,lease:received.lease,content:'auto reviewed'})).status,'REPLIED');

  // Explicit notify_codex: true with omitted pair_code succeeds when enabled, fails closed when disabled or called by codex.
  const explicitNoCode=await agyCall({notify_codex:true,content:'explicit without pair code'});
  assert.equal(explicitNoCode.wake,'codex_queued');
  const ticket2=f.posts[postsBeforeSilentFollow+2][1];
  const rev2=await f.exec(f.c[0],'review',{ticket:ticket2});
  assert.equal((await f.exec(f.c[0],'review',{ticket:ticket2,lease:rev2.lease,content:'done'})).status,'REPLIED');

  f.set('reverse',{id:f.otherId,enabled:false});
  assert.equal((await agyCall({notify_codex:undefined},1)).wake,'codex_read_or_wait');
  assert.equal((await agyCall({notify_codex:true},1)).status,'REVIEW_DISABLED');
  assert.equal((await handoff({topic:'codex-try',content:'x',notify_codex:true,context:ctx},a=>f.exec(f.c[0],a.op,a),'codex')).status,'REVIEW_DISABLED');

  // Omitting role still promotes when doctor was already queried (e.g. pair_code supplied).
  const viaCode=await handoff({topic:'via code',content:'code promotes',context:ctx,pair_code:f.d.status().groups[0].pairCode},a=>f.exec(f.g[0],a.op,a));
  assert.equal(viaCode.wake,'codex_queued');
  const ticket3=f.posts[postsBeforeSilentFollow+3][1];
  const rev3=await f.exec(f.c[0],'review',{ticket:ticket3});
  assert.equal((await f.exec(f.c[0],'review',{ticket:ticket3,lease:rev3.lease,content:'done 3'})).status,'REPLIED');

  // Stale pair_code fails closed across undefined / true / false.
  const wrongCode=f.d.status().groups[0].pairCode==='00000000'?'ffffffff':'00000000';
  for(const notify_codex of [undefined,true,false]){
    assert.equal((await agyCall({notify_codex,pair_code:wrongCode,content:'stale'})).status,'SESSION_CHANGED');
  }

  // Stale reviewGate fails closed even when pair_code is omitted.
  const staleGate=await handoff({topic:'stale gate',content:'blocked',context:ctx,notify_codex:true},a=>{
    if(a.op==='doctor')return {status:'READY',role:'agy',scope:f.p.revision,pair_code:f.d.status().groups[0].pairCode,reviewGate:'stale-gate'};
    return f.exec(f.g[0],a.op,a).catch(e=>({status:e.message}));
  },'agy');
  assert.equal(staleGate.status,'REVIEW_DISABLED');

  // Direct Codex handoff without 3rd arg never triggers an extra doctor call.
  let doctorCalls=0;
  const mock=await handoff({topic:'codex direct',content:'plain',context:ctx},async a=>{
    if(a.op==='doctor')doctorCalls++;
    return {status:'OPENED',roomUri:'envoy://local/rm_'+'a'.repeat(24),round:1,wake:'notified'};
  });
  assert.equal(mock.status,'OPENED');
  assert.equal(doctorCalls,0);
});

test('opener R1 withdrawal is blocked during REVIEW_RESERVED, allowed after revoke, and recovered by doctor across restart',async t=>{
  const f=reverseTest(t);
  const req=await handoff({topic:'reserved',content:'withdraw test',context:{goal:'g',progress:'p',constraints:'c',deliverable:'d'}},
    a=>f.exec(f.g[0],a.op,a),'agy');
  assert.equal(req.wake,'codex_queued');
  await assert.rejects(f.exec(f.g[0],'send',{room_uri:req.roomUri,expected_round:1,mode:'done',next_turn:'done',content:'withdraw'}),/REVIEW_RESERVED/);

  f.toggle(false);
  const closed=await f.exec(f.g[0],'send',{room_uri:req.roomUri,expected_round:1,mode:'done',next_turn:'done',content:'withdrawn'});
  assert.equal(closed.status,'SENT');
  assert.equal(closed.round,2);
  const doc=await f.exec(f.g[0],'doctor');
  assert.deepEqual(doc.activeWork.latestRoom,{
    roomUri:req.roomUri,topic:'reserved',currentRound:2,maxRounds:2,latestMode:'done',nextTurn:'done'
  });

  f.set('pause',{id:f.id});
  f.set('start',{id:f.id});
  const docAfter=await f.exec(f.g[0],'doctor');
  assert.deepEqual(docAfter.activeWork.latestRoom,{
    roomUri:req.roomUri,topic:'reserved',currentRound:2,maxRounds:2,latestMode:'done',nextTurn:'done'
  });
});

test('multi-round AGY reverse review supports max_rounds 4 delta follow-ups, previousReply, receipts and deltaBrief validation',async t=>{
  const f=reverseTest(t);
  simulateEndOfWait(f.p);
  const group=()=>f.d.status().groups[0];
  const ctx={goal:'audit',progress:'draft 1',constraints:'read only',deliverable:'findings'};
  const r1=await handoff({topic:'multi',max_rounds:4,content:'question 1',context:ctx,wait_reply_sec:5},
    a=>f.exec(f.g[0],a.op,a),'agy');
  assert.equal(r1.wake,'codex_queued');
  assert.match(r1.instruction??'',/Keep roomUri|after_round=1/);
  assert.ok(r1.receipt_id);
  const t1=f.posts[0][1];
  const c1=await f.exec(f.c[0],'review',{ticket:t1});
  assert.equal(c1.status,'REVIEW');
  assert.equal(c1.round,1);assert.equal(c1.maxRounds,4);
  assert.equal(c1.previousReply,undefined);
  assert.deepEqual(c1.handoff.fields,ctx);
  assert.equal((await f.exec(f.c[0],'review',{ticket:t1,lease:c1.lease,content:'reply 1'})).status,'REPLIED');
  const read1=await f.exec(f.g[0],'read',{receipt_id:r1.receipt_id,pair_code:group().pairCode});
  assert.equal(read1.reply.content,'reply 1');
  assert.equal(read1.reply.mode,'read_only');assert.equal(read1.reply.next,'peer');

  // Odd expected_round rejected for notify_codex:true.
  assert.equal((await handoff({room_uri:r1.roomUri,expected_round:1,content:'odd',notify_codex:true},
    a=>f.exec(f.g[0],a.op,a),'agy')).status,'BAD_REVIEW_MODE');

  // Validate deltaBrief directly against canonical R3 envelope and reject bad variants.
  const r3=await handoff({room_uri:r1.roomUri,expected_round:2,content:'question 3',context:{progress:'draft 2'},wait_reply_sec:5},
    a=>f.exec(f.g[0],a.op,a),'agy');
  assert.equal(r3.wake,'codex_queued');
  assert.equal(r3.round,3);
  assert.ok(r3.receipt_id&&r3.receipt_id!==r1.receipt_id);
  const full3=await f.exec(f.g[0],'read',{room_uri:r1.roomUri});
  const body3=full3.messages[2].body;
  assert.equal(deltaBrief(body3,2),true);
  assert.equal(deltaBrief(body3,1),false);
  assert.equal(deltaBrief(body3,4),false);
  assert.equal(deltaBrief(body3.replace('"base": 2','"base": 4'),2),false);
  assert.equal(deltaBrief(body3.replace('"checksum": "','"checksum": "bad-'),2),false);
  assert.equal(deltaBrief(body3.replace('  "request"',' "request"'),2),false);
  assert.equal(deltaBrief(body3.replace('question 3','api_key=abcdefg'),2),false);
  assert.equal(deltaBrief(full3.messages[0].body,2),false);

  const t3=f.posts[1][1];
  const c3=await f.exec(f.c[0],'review',{ticket:t3});
  assert.equal(c3.status,'REVIEW');
  assert.equal(c3.round,3);assert.equal(c3.maxRounds,4);
  assert.equal(c3.previousReply,'reply 1');
  assert.deepEqual(c3.handoff.fields,{...ctx,progress:'draft 2'});
  assert.equal(c3.handoff.sources.progress,3);
  assert.equal(c3.handoff.sources.goal,1);
  assert.equal((await f.exec(f.c[0],'review',{ticket:t3,lease:c3.lease,content:'reply 3'})).status,'REPLIED');
  const final=await f.exec(f.g[0],'read',{room_uri:r1.roomUri});
  assert.equal(final.currentRound,4);
  assert.equal(final.latestMode,'done');assert.equal(final.nextTurn,'done');
  assert.equal(final.messages[3].body,'reply 3');
  const read3=await f.exec(f.g[0],'read',{receipt_id:r3.receipt_id,pair_code:group().pairCode});
  assert.equal(read3.reply.content,'reply 3');

  // Verify max_rounds:6 follow-up rejects at room.maxRounds <= expected_round when closed or at cap.
  assert.equal((await handoff({room_uri:r1.roomUri,expected_round:4,content:'past cap',notify_codex:true},
    a=>f.exec(f.g[0],a.op,a),'agy')).status,'BAD_REVIEW_MODE');

  // Check after_round instruction without wait_reply_sec on R3.
  const m6=await handoff({topic:'six',max_rounds:6,content:'six q1',context:ctx},a=>f.exec(f.g[0],a.op,a),'agy');
  assert.match(m6.instruction,/after_round=1/);
  const m6t1=f.posts[2][1];
  const m6c1=await f.exec(f.c[0],'review',{ticket:m6t1});
  assert.equal((await f.exec(f.c[0],'review',{ticket:m6t1,lease:m6c1.lease,content:'six r2'})).status,'REPLIED');
  const m6r3=await handoff({room_uri:m6.roomUri,expected_round:2,content:'six q3'},a=>f.exec(f.g[0],a.op,a),'agy');
  assert.match(m6r3.instruction,/after_round=3/);
  const m6t3=f.posts[3][1];
  const m6c3=await f.exec(f.c[0],'review',{ticket:m6t3});
  assert.equal(m6c3.previousReply,'six r2');
  assert.equal((await f.exec(f.c[0],'review',{ticket:m6t3,lease:m6c3.lease,content:'six r4'})).status,'REPLIED');
  const m6silent=await handoff({room_uri:m6.roomUri,expected_round:4,content:'six silent',notify_codex:false},a=>f.exec(f.g[0],a.op,a),'agy');
  assert.equal(m6silent.wake,'codex_read_or_wait');
  assert.equal(f.posts.length,4);

  // Auto-reverse on a Codex-owned room stays silent rather than failing.
  const codexOwned=await handoff({topic:'codex own',max_rounds:4,content:'c q1',context:ctx},a=>f.exec(f.c[0],a.op,a),'codex');
  await f.exec(f.g[0],'send',{room_uri:codexOwned.roomUri,expected_round:1,content:'g r2'});
  assert.equal((await handoff({room_uri:codexOwned.roomUri,expected_round:2,content:'c q3'},a=>f.exec(f.c[0],a.op,a),'codex')).wake,'notified');
});

test('queued reverse reviews handle FIFO promotion, expiry, revocation on disable/pause/restart and leak zero secrets',async t=>{
  const f=reverseTest(t);
  simulateEndOfWait(f.p);
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  const group=()=>f.d.status().groups[0];
  const r0=await f.ask({content:'lead'});
  assert.equal(r0.queued,undefined);
  const q1=await f.ask({content:'queued 1',wait_reply_sec:5});
  const q2=await f.ask({content:'queued 2',wait_reply_sec:5});
  assert.equal(q1.queued,true);assert.equal(q1.queuePosition,1);
  assert.equal(q2.queued,true);assert.equal(q2.queuePosition,2);
  assert.equal(group().reverse.queued,2);
  assert.equal(f.p.events.some(e=>e.kind==='review_waiting'),true);

  const visible=JSON.stringify(f.d.status());
  for(const hidden of [q1.roomUri,q2.roomUri,'queued 1','queued 2',f.posts[0][1]])
    assert.ok(!visible.includes(hidden));

  // Disable revokes active + queued items and closes their receipts.
  f.toggle(false);
  assert.equal(group().reverse.queued,0);
  assert.equal(f.p.reverse.backlog.length,0);
  assert.equal((await f.exec(f.g[0],'read',{receipt_id:q1.receipt_id,pair_code:group().pairCode})).status,'CLOSED');
  assert.equal((await f.exec(f.g[0],'read',{receipt_id:q2.receipt_id,pair_code:group().pairCode})).status,'CLOSED');

  // Re-enable, queue an item and let it expire inside the backlog.
  f.toggle(true);
  const lead2=await f.ask({content:'lead 2'});
  const expQ=await f.ask({content:'expiring queued',wait_reply_sec:5});
  assert.equal(expQ.queued,true);
  t.mock.timers.tick(600001);
  assert.equal(group().reverse.queued,0);
  assert.equal((await f.exec(f.g[0],'read',{receipt_id:expQ.receipt_id,pair_code:group().pairCode})).status,'CLOSED');
  assert.ok(lead2.roomUri);

  // Pause & restart revoke queued items and reject stale receipts.
  await f.ask({content:'lead 3'});
  const pausedQ=await f.ask({content:'paused queued',wait_reply_sec:5});
  assert.equal(pausedQ.queued,true);
  const oldCode=group().pairCode;
  f.set('pause',{id:f.id});
  assert.equal(f.p.reverse.backlog.length,0);
  f.set('start',{id:f.id});
  assert.equal(group().reverse.queued,0);
  await assert.rejects(f.exec(f.g[0],'read',{receipt_id:pausedQ.receipt_id,pair_code:oldCode}),/SESSION_CHANGED/);

  // Same-room follow-up while pending or queued rejects CLAIM_BUSY; withdrawal rejects REVIEW_RESERVED.
  const lead4=await f.ask({content:'lead 4'});
  const qSame=await f.ask({content:'queued same'});
  assert.equal(qSame.queued,true);
  await assert.rejects(f.exec(f.g[0],'send',{room_uri:qSame.roomUri,expected_round:1,mode:'done',next_turn:'done',content:'withdraw'}),/REVIEW_RESERVED/);
  const deltaBody='[Envoy handoff v2 · read only]\n'+JSON.stringify({base:2,fields:{},request:'same room retry',checksum:'00000000-00000000-00000000-00000000-00000000-00000000-00000000-00000000'},null,2);
  for(const room_uri of [lead4.roomUri,qSame.roomUri]){
    await assert.rejects(f.exec(f.g[0],'send',{room_uri,expected_round:2,mode:'read_only',next_turn:'peer',notify_codex:true,
      reviewGate:f.p.reverse.gate,scope:f.p.revision,pair_code:group().pairCode,content:deltaBody}),/CLAIM_BUSY/);
  }
  f.restart();
  assert.equal(f.d.status().groups[0].reverse.queued,0);
});

test('corrupt and unsafe journals are isolated without rewriting or replacing their groups',async t=>{
  const f=fixture(t),bad=f.create(0),unsafe=f.create(1),good=f.create(2);
  const path=id=>join(f.root,'tasks-'+f.d.pairs.get(id).pair.key+'.sqlite');
  writeFileSync(path(bad),'broken journal',{mode:0o600});
  writeFileSync(path(unsafe),'unsafe journal',{mode:0o600});
  chmodSync(path(unsafe),0o644);
  f.restart();
  const restored=f.d.autoRestore();
  assert.equal(restored.restored,1);
  assert.deepEqual(restored.skipped.map(x=>x.error),['QUEUE_UNAVAILABLE','UNSAFE_QUEUE']);
  assert.deepEqual(f.d.status().groups.map(x=>x.queueError),[true,true,false]);
  assert.equal(f.d.pairs.get(good).active,true);
  assert.equal((await ping(f,2)).status,'OPENED');
  for(const id of [bad,unsafe]){
    for(const action of ['start','remove','update'])assert.throws(()=>f.set(action,{id}),/QUEUE_UNAVAILABLE/);
  }
  assert.equal(readFileSync(path(bad),'utf8'),'broken journal');
  assert.equal(readFileSync(path(unsafe),'utf8'),'unsafe journal');
});

test('an old reverse read cannot swallow the restarted session pump',async t=>{
  const f=reverseTest(t),r=f.p.reverse;
  let busy=true,release;
  r.hasBusyTask=()=>busy;
  await f.ask({content:'old request'});
  f.p.engine.read=()=>new Promise(resolve=>{release=resolve});
  busy=false;
  const old=r.pump();
  f.set('pause',{id:f.id});f.set('start',{id:f.id});
  busy=true;
  const next=await f.ask({content:'new request'});
  assert.equal(next.queued,true);
  busy=false;
  const posted=new Promise(resolve=>{r.queue=async(...args)=>{resolve(args);return true}});
  release(null);await old;
  const [peer,ticket]=await posted;
  assert.equal(peer,f.c[0]);
  assert.equal(r.pending.room,next.roomUri);
  assert.equal(r.pending.ticket,ticket);
  assert.equal(r.backlog.length,0);
});

test('browser progress keeps a waiting job live without changing parent context or exposing text',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {mkdirSync}=await import('node:fs');
  const {available}=await import('./catalog.mjs');
  const {memberStatus,subagentLabel}=await import('./ui.mjs');
  const f=fixture(t),id=f.create(0),p=f.d.pairs.get(id);
  p.schedule=()=>{};
  const job=await handoff({...open,background:true,context:{goal:'g',progress:'p',constraints:'c',deliverable:'d'}},
    a=>f.exec(f.c[0],a.op,a));
  const dir=join(f.root,'.gemini/antigravity');
  mkdirSync(dir,{recursive:true});
  const db=new DatabaseSync(join(dir,'conversation_summaries.db'));
  let now=Date.now();
  p.stall.now=()=>now;
  const parent=f.g[0],child=randomUUID(),old=now-3600000;
  db.exec(`CREATE TABLE conversation_summaries(conversation_id,title,not_fully_idle,status,killed,step_count,last_modified_time,nesting_depth,parent_conversation_id,agent_name);
    CREATE TABLE conversations_fts(conversation_id,archived)`);
  const add=db.prepare('INSERT INTO conversation_summaries VALUES(?,?,0,?,?,?,?,?,?,?)');
  add.run(parent,secret,'CASCADE_RUN_STATUS_IDLE',0,10,old,0,null,null);
  add.run(child,secret,'RUNNING',0,200,now,1,parent,'browser');
  add.run(randomUUID(),secret,'RUNNING',1,999,now+1000,1,parent,secret);
  add.run(randomUUID(),secret,'RUNNING',0,999,now+1000,1,randomUUID(),secret);
  const group=()=>f.d.status({labels:false}).groups[0];
  const sample=()=>available('agy',parent,f.root);
  try{
    for(let i=0;i<4;i++){
      db.prepare('UPDATE conversation_summaries SET step_count=?,last_modified_time=? WHERE conversation_id=?').run(200+i,now,child);
      const peer=sample();
      assert.deepEqual(peer.context,{unit:'steps',value:10,level:'light',cold:true,updatedAt:old});
      assert.deepEqual(peer.activity,{steps:210+i,updatedAt:now,activeChild:true,childAgent:'browser'});
      assert.equal(peer.busy,true);
      assert.equal(p.checkStall({peer}),undefined);
      const g=group();
      assert.deepEqual(g.peerActivity,{role:'agy',kind:'subagent',agent:'browser'});
      assert.equal(memberStatus(g,'agy').text,'浏览器子代理运行中');
      assert.equal(subagentLabel(g,g.queue[0]),'浏览器子代理运行中');
      assert.ok(!JSON.stringify(g).includes(secret));
      now+=60001;
    }
    now+=60000;
    assert.ok(p.checkStall({peer:sample()}).suspectedApprovalWait);
    assert.equal(group().peerActivity,undefined);
    assert.match(memberStatus(group(),'agy').text,/疑似停步 · 等待授权/);
    db.prepare('UPDATE conversation_summaries SET step_count=204,agent_name=?,last_modified_time=? WHERE conversation_id=?').run(secret,now,child);
    assert.equal(sample().activity.childAgent,'subagent');
    p.checkStall({peer:sample()});
    assert.equal(memberStatus(group(),'agy').text,'子代理运行中');
    p.checkStall({waiting:false});
    assert.equal(group().peerActivity,undefined);
    db.exec('ALTER TABLE conversation_summaries DROP COLUMN agent_name');
    assert.equal(sample().activity.childAgent,undefined);
    p.checkStall({peer:sample()});
    assert.equal(group().peerActivity.agent,'subagent');
    await f.exec(f.g[0],'send',{room_uri:job.roomUri,expected_round:1,content:'answer',mode:'done',next_turn:'done'});
    assert.equal(group().peerActivity,undefined);
    assert.equal(p.childActivity,null);
    db.exec('ALTER TABLE conversation_summaries DROP COLUMN parent_conversation_id');
    assert.equal(sample().activity,undefined);
    assert.equal(sample().busy,false);
    db.exec('ALTER TABLE conversation_summaries DROP COLUMN nesting_depth');
    assert.equal(sample().context.value,10);
  }finally{db.close()}
});

test('timed wait shows one dashboard item, panel cancellation retires the matching receipt',async t=>{
  const {countOpen,issues}=await import('./ui.mjs');
  const f=fixture(t),id=f.create(0),p=f.d.pairs.get(id);
  p.schedule=()=>{};simulateEndOfWait(p);
  await f.exec(f.c[0],'tasks',{action:'list'});
  const j=await handoff({...open,wait_reply_sec:40},a=>f.exec(f.c[0],a.op,a));
  const group=()=>f.d.status().groups[0];
  assert.equal(countOpen(group()),1);assert.equal(group().queue[0].id,j.job_id);
  await f.exec(f.g[0],'send',{room_uri:j.roomUri,expected_round:1,content:'ok',mode:'done',next_turn:'done'});
  assert.equal(countOpen(group()),1);assert.equal(issues(group()),false);
  const [row]=group().queue;
  f.set('cancel',{id,job_id:row.id,state:row.state,changed:row.changed});
  assert.ok(p.receipts.entries.get(j.receipt_id).closed);
  assert.equal(countOpen(group()),0);await pump(p,p.revision);assert.equal(f.posts.length,1);
});

test('preview defaults on and explicit opt-out survives restart and code access changes',t=>{
  const f=fixture(t),id=f.create(0);
  const access=()=>f.d.status().groups[0].peerAccess;
  assert.deepEqual(access(),{localPreview:true,localRepo:false});
  f.set('peer_access',{id,localPreview:false});
  f.restart();
  f.set('peer_access',{id,localRepo:true});
  assert.deepEqual(access(),{localPreview:false,localRepo:true});
  f.set('update',{id,name:'replacement',codex:f.c[1],agy:f.g[0]});
  assert.deepEqual(access(),{localPreview:true,localRepo:false});
});

test('member edits refuse outstanding work and roll back commit/activation failures',async t=>{
  const f=fixture(t),id=f.create(0),other=f.create(1),d=f.d,p=d.pairs.get(id),b=d.pairs.get(other);
  const bRevision=b.revision,original=d.registry.groups;
  const edit=(dryRun=false)=>d.editMembers({group:id,action:'replace',side:'agy',chat:f.g[2],oldMainAsHelper:true,dryRun});
  for(const flag of ['busy','pumping']){
    p[flag]=true;
    assert.equal(edit().error,'BUSY');
    p[flag]=false;
  }
  const future=Date.now()+60000;
  p.receipts.entries.set('late',{expires:future,arrived:true});
  p.internal.tickets.set('ask',{until:future,reply:'answer'});
  p.reverse.backlog.push({});
  p.turns.pending.set('turn',{until:performance.now()+60000});
  assert.deepEqual(edit(true).blockers,['late','reverse','turn','consult']);
  p.turns.pending.clear();
  assert.equal(edit().error,'UNFINISHED_TASKS');
  p.receipts.entries.clear();p.internal.tickets.clear();p.reverse.backlog.pop();
  const tasks=p.ensureTasks();
  tasks.add({roomUri:'envoy://local/rm_'+'a'.repeat(24),round:1},{});
  const bytes=readFileSync(tasks.path);
  assert.deepEqual(edit(true).blockers,['tasks']);
  assert.deepEqual(readFileSync(tasks.path),bytes);
  assert.equal(edit().error,'UNFINISHED_TASKS');
  tasks.move(tasks.rows()[0],'cancelled');
  const commit=d.registry.commit;
  const revision=p.revision,events=[...p.events],deskRevision=d.revision;
  const uri='envoy://local/rm_'+'b'.repeat(24);
  p.images.bind({bytes:Buffer.from('image'),tag:'fixture'},{roomUri:uri,round:1},'codex');
  p.files.bind({bytes:Buffer.from('text'),meta:{kind:'file'}},{roomUri:uri,round:1},'codex');
  const attachments=p.attachments(uri);
  assert.equal(attachments.length,2);
  p.probe={verified:true};
  p.deferReturns=true;
  const intact=()=>{
    assert.equal(d.pairs.get(id),p);
    assert.equal(p.active,true);
    assert.equal(p.revision,revision);
    assert.equal(p.revision.slice(-8),revision.slice(-8));
    assert.equal(p.probe?.verified,true);
    assert.equal(p.deferReturns,true);
    assert.deepEqual(p.attachments(uri),attachments);
    assert.deepEqual(p.events.filter(e=>e.kind!=='helpers'),events);
  };
  const add=()=>d.editMembers({group:id,action:'add',side:'agy',chat:f.g[3]});
  d.registry.commit=()=>{throw Error('WRITE_FAILED')};
  assert.throws(()=>edit(),/WRITE_FAILED/);
  assert.throws(add,/WRITE_FAILED/);
  intact();
  assert.deepEqual(p.events,events);
  assert.equal(d.revision,deskRevision);
  d.registry.commit=commit;
  const make=d.make;
  d.make=entry=>{
    const pair=make(entry);
    pair.activate=()=>{throw Error('RESTORE_FAILED')};
    return pair;
  };
  assert.throws(()=>edit(),/RESTORE_FAILED/);
  assert.deepEqual(JSON.parse(readFileSync(d.registry.file)).groups,original);
  intact();
  assert.deepEqual(p.events,events);
  d.make=make;
  assert.ok(add().changed);
  intact();
  assert.deepEqual(p.helpers.agy,[f.g[3]]);
  assert.ok(p.active&&b.active);
  assert.equal(b.revision,bRevision);
});

test('former AGY main can only advise through its own helper ticket',async t=>{
  const f=fixture(t),id=f.create(0);
  f.d.editMembers({group:id,action:'replace',side:'agy',chat:f.g[1],oldMainAsHelper:true});
  for(const op of ['open','consult','send','contacts'])
    await assert.rejects(f.exec(f.g[0],op,open),/NOT_MAIN/);
  const {ticket}=await f.exec(f.g[1],'consult',{target:f.g[0],content:'Advice?'});
  const note=await f.exec(f.g[0],'note',{ticket});
  assert.match(note.instruction,/只读意见.*不要调用其他工具、转发或继续委派/);
});

test('expired reverse work does not block edits or mutate a preview',t=>{
  const f=fixture(t),group=f.create(0),p=f.d.pairs.get(group);
  const edit=dryRun=>f.d.editMembers({group,action:'add',side:'codex',chat:f.c[1],dryRun});
  const room='envoy://local/rm_'+'c'.repeat(24);
  p.reverse.pending={room,round:1,expires:Date.now()-1};
  p.reverse.backlog.push({expires:Date.now()-1});
  const receipt={room,sent:1,expires:Date.now()+60000};
  p.receipts.entries.set('reverse',receipt);
  const events=[...p.events];
  assert.deepEqual(edit(true).blockers,[]);
  assert.equal(receipt.closed,undefined);
  assert.deepEqual(p.events,events);
  assert.ok(p.reverse.pending);
  assert.equal(p.reverse.backlog.length,1);
  assert.equal(edit(false).changed,true);
  assert.equal(p.reverse.pending,null);
  assert.equal(receipt.closed,'review_expired');
  assert.equal(p.reverse.backlog.length,0);
});

for(const lead of ['codex','agy'])test('one-shot approval supersedes only this reverse review and ends on Codex send, lead='+lead,async t=>{
  const f=reverseTest(t),wakes=[];
  f.set('peer_access',{id:f.id,lead});
  f.d.approvals.wake=async(...args)=>{wakes.push(args);return true};
  simulateEndOfWait(f.p);
  const ask=args=>handoff({...args,wait_reply_sec:5},a=>f.exec(f.g[0],a.op,a),'agy');
  const {roomUri:room_uri}=await ask({topic:'local',content:'implement',max_rounds:4});
  const {lease}=await f.reply();
  await f.reply({lease,content:'risk, waiting for approval'});
  assert.equal((await ask({room_uri,expected_round:2,content:'confirmed'})).round,3);
  const grant={action:'grant',target:room_uri,round:3,scope:'only tests'};
  const {ticket}=await f.d.approvals.admin(grant);
  assert.deepEqual(wakes,[[f.c[0],ticket]]);
  await assert.rejects(f.d.approvals.admin(grant),/ALREADY_APPROVED/);
  assert.equal((await f.exec(f.c[0],'read',{room_uri})).writesAllowed,false);
  for(const id of [f.c[2],f.g[0],f.c[1],f.c[5]]){
    const r=await f.exec(id,'review',{ticket});
    assert.equal(r.status,'APPROVAL_DENIED');assert.equal(r.writesAllowed,false);
  }
  assert.ok(f.d.reloadBlockers()[0].kinds.includes('local_dev_approval'));
  assert.ok(!JSON.stringify(f.d.status()).includes(grant.scope));
  assert.ok(!readFileSync(join(f.root,'groups.json'),'utf8').includes(ticket));
  const [r,collision]=await Promise.all([f.reply({ticket}),f.reply({ticket})]);
  assert.equal(collision.status,'APPROVAL_USED');assert.equal(collision.writesAllowed,false);
  assert.equal(r.status,'APPROVED_LOCAL_DEV');assert.equal(r.writesAllowed,'local_dev_only');
  assert.equal(r.room.messages.length,3);assert.equal(r.approval.scope,grant.scope);
  assert.deepEqual(r.approval.forbidden,['git_push','merge_to_main','publish_or_release','out_of_workspace_edits','secrets_or_config_exfiltration','external_side_effects']);
  assert.ok(!f.d.reloadBlockers().some(x=>x.kinds.includes('local_dev_approval')));
  const replay=await f.reply({ticket});
  assert.equal(replay.status,'APPROVAL_USED');assert.equal(replay.writesAllowed,false);
  const done=await f.exec(f.c[0],'send',{room_uri,expected_round:3,content:'tests passed',mode:'done',next_turn:'done'});
  assert.equal(done.status,'SENT');
  assert.equal(done.wake,'notified');
  assert.equal(f.notices.length,2);
  assert.match(f.notices[0][1],/第 2 轮.*envoy_read/);
  assert.match(f.notices[1][1],/交付回执.*第 4 轮.*envoy_read/);
  const a=f.d.approvals.tickets.get(ticket);
  assert.equal(a.state,'completed');assert.equal(a.scope,undefined);
  assert.equal((await f.reply({ticket})).status,'APPROVAL_USED');
  await assert.rejects(f.d.approvals.admin({...grant,round:4}),/ROOM_CLOSED/);
});

test('approval locks round including later closure, rejects unsafe scope and expires without delivery',async t=>{
  const f=reverseTest(t);
  f.d.approvals.wake=async()=>false;
  const {roomUri:room_uri}=await ping(f,0);
  const grant={action:'grant',target:room_uri,scope:'test only',ttl:5};
  for(const scope of ['a\nb','password=hidden','a'.repeat(201),'a@example.com'])
    await assert.rejects(f.d.approvals.admin({...grant,scope}),/^Error: CHECK_CONTENT$/);
  await assert.rejects(f.d.approvals.admin({...grant,ttl:4}),/BAD_TTL/);
  await assert.rejects(f.d.approvals.admin({...grant,target:'envoy://github/abc'}),/ROOM_NOT_FOUND/);
  const issue=async()=>{
    const out=await f.d.approvals.admin(grant);
    assert.equal(out.wakeStatus,'NOT_DELIVERED');
    return f.d.approvals.tickets.get(out.ticket);
  };
  const expired=await issue();expired.expiresAt=0;
  assert.equal((await f.reply({ticket:expired.ticket})).status,'APPROVAL_EXPIRED');
  assert.equal(expired.scope,undefined);
  const old=await issue();
  await f.exec(f.g[0],'send',{room_uri,expected_round:1,content:'review'});
  const next=await issue();
  assert.equal(old.state,'revoked');assert.equal(old.scope,undefined);
  await f.exec(f.c[0],'send',{room_uri,expected_round:2,content:'next'});
  const locked=await issue();
  assert.equal(locked.approvedRound,3);assert.equal(next.state,'revoked');
  await f.exec(f.g[0],'send',{room_uri,expected_round:3,content:'extra',mode:'done',next_turn:'done'});
  const r=await f.reply({ticket:locked.ticket});
  assert.equal(r.status,'APPROVAL_STALE_ROUND');assert.equal(r.writesAllowed,false);
  assert.equal(locked.state,'revoked');assert.equal(locked.scope,undefined);
  assert.deepEqual(f.d.approvals.active(),[]);
});

for(const action of ['pause','replace','remove','revoke','restart'])test('approval erased on '+action,async t=>{
  const f=fixture(t),group=f.create(0),p=f.d.pairs.get(group);
  p.schedule=()=>{};clearTimeout(p.timer);
  f.d.approvals.wake=async()=>true;
  const {roomUri:target}=await ping(f,0);
  const grant={action:'grant',target,group,scope:'scoped'};
  const {ticket}=await f.d.approvals.admin(grant);
  const a=f.d.approvals.tickets.get(ticket);
  if(action==='replace')assert.equal(f.d.editMembers({group,action:'replace',side:'agy',chat:f.g[1]}).changed,true);
  else if(action==='revoke')await f.d.approvals.admin({action,target:a.id});
  else if(action==='restart'){await f.d.close();f.restart()}
  else{
    f.set('pause',{id:group});
    await assert.rejects(f.d.approvals.admin(grant),/PAIR_PAUSED/);
    if(action==='remove')f.set('remove',{id:group});
  }
  assert.equal(a.state,'revoked');assert.equal(a.scope,undefined);
  assert.deepEqual(f.d.approvals.active(),[]);
  assert.ok(!f.d.reloadBlockers().some(x=>x.kinds.includes('local_dev_approval')));
  if(action==='revoke')assert.equal((await f.exec(f.c[0],'review',{ticket})).status,'APPROVAL_REVOKED');
});

test('approval queue is a fixed locator only',async()=>{
  const id=randomUUID(),ticket=randomUUID();
  assert.equal(await enqueueApproval(id,ticket,(_file,args,_options,cb)=>{
    assert.deepEqual(args,['queue','--thread',id,'--message',
      `Envoy 本机开发单次授权已放行，请用 agent_envoy_local 的 envoy_review(ticket="${ticket}") 读取授权范围与房间内容并按约束开工（用户新任务优先）。`]);
    cb(null,'Queued message for thread '+id+'.');
  }),true);
  assert.throws(()=>enqueueApproval(id,'invalid'),/INVALID_WAKE/);
});

test('missing lead defaults to codex, helper role and live changes survive restart',async t=>{
  const f=fixture(t),id=f.create(0,profile(f)),file=join(f.root,'groups.json');
  const saved=JSON.parse(readFileSync(file));
  delete saved.groups[0].lead;
  writeFileSync(file,JSON.stringify(saved));
  f.restart();
  assert.equal(f.d.status().groups[0].lead,'codex');
  f.set('start',{id});
  assert.equal((await f.exec(f.c[2],'doctor')).seatRole,'helper');
  f.set('peer_access',{id,lead:'agy'});
  f.set('pause',{id});f.restart();f.set('start',{id});
  assert.equal((await f.exec(f.g[0],'doctor')).lead,'agy');
});

test('AGY withdrawing its own R1 never creates a Codex notice even with explicit notify',async t=>{
  const f=reverseTest(t);
  f.set('peer_access',{id:f.id,lead:'agy'});
  const req=await f.ask({notify_codex:false});
  const closed=await f.exec(f.g[0],'send',{room_uri:req.roomUri,expected_round:1,mode:'done',
    next_turn:'done',content:'withdraw',notify_codex:true});
  assert.equal(closed.wake,'silent_ack');
  assert.equal(f.p.tasks?.forTurn(req.roomUri,1),undefined);
  assert.deepEqual(f.d.reloadBlockers(),[]);
  assert.equal(f.posts.length,0);
});

test('plain AGY rework after a reverse review keeps all turns without a false handoff warning',async t=>{
  const f=reverseTest(t);
  f.set('peer_access',{id:f.id,lead:'agy'});
  f.p.schedule=()=>{};
  const req=await f.ask({max_rounds:4});
  const {lease}=await f.reply();
  await f.reply({lease,content:'first review'});
  const sent=await f.exec(f.g[0],'send',{room_uri:req.roomUri,expected_round:2,mode:'read_only',
    next_turn:'peer',content:'please revise'});
  assert.equal(sent.wake,'scheduled');
  await pump(f.p,f.p.revision);
  const claimed=await f.exec(f.c[0],'tasks',{action:'claim',job_id:f.p.tasks.forTurn(req.roomUri,2).id});
  assert.equal(claimed.status,'CLAIMED');
  assert.equal(claimed.room.contextWarning,undefined);
  assert.equal(claimed.room.messages.length,3);
  assert.equal(claimed.room.messages.at(-1).body,'please revise');
});

test('switching lead and using send retires only the matching quick turn',async t=>{
  const f=reverseTest(t);
  const ask=content=>handoff({topic:'draft',content,detail:'lean',wait_reply_sec:5,if_busy:'wait',
    pair_code:f.p.revision.slice(-8)},a=>a.op==='wait'?{isError:true}:f.exec(f.c[0],a.op,a),'codex');
  const first=await ask('one'),second=await ask('two');
  const [ticket,other]=f.p.turns.pending.keys();
  f.set('peer_access',{id:f.id,lead:'agy'});
  assert.match((await f.exec(f.g[0],'turn',{ticket})).instruction,/lead=agy/);
  const close=room_uri=>f.exec(f.g[0],'send',{room_uri,expected_round:1,mode:'done',next_turn:'done',content:'received'});
  assert.equal((await close(first.roomUri)).wake,'silent_ack');
  assert.deepEqual([...f.p.turns.pending.keys()],[other]);
  await close(second.roomUri);
  assert.deepEqual(f.d.reloadBlockers(),[]);
});

for(const lead of ['codex','agy'])for(const busy of [false,true])
test('Codex closes AGY R1 with one read-only receipt, lead='+lead+', busy='+busy,async t=>{
  const f=reverseTest(t),{p}=f;
  f.set('peer_access',{id:f.id,lead});
  clearTimeout(p.timer);p.schedule=()=>{};
  const {roomUri:room_uri}=await f.exec(f.g[0],'open',open);
  const lookup=p.lookup.bind(p);
  let occupied=busy;
  p.lookup=(role,id)=>role==='agy'?{id,busy:occupied}:lookup(role,id);
  const done=await f.exec(f.c[0],'send',{room_uri,expected_round:1,mode:'done',next_turn:'done',content:secret});
  assert.equal(done.wake,busy?'scheduled':'notified');
  if(busy){
    assert.equal(p.tasks.forTurn(room_uri,2).routing,'delivery');
    await pump(p,p.revision);
    assert.equal(f.notices.length,0);
    assert.ok(f.d.reloadBlockers().some(x=>x.kinds.includes('tasks')));
    occupied=false;
    await pump(p,p.revision);
    assert.equal(p.tasks.forTurn(room_uri,2).state,'finished');
  }
  await pump(p,p.revision);
  assert.deepEqual(f.notices,[[f.g[0],`Envoy 交付回执：Codex 已完成并关房（房间 ${room_uri} 第 2 轮），请用 envoy_read 读取验收并直接向用户汇报，无需再回复原房。`]]);
  assert.equal(p.turns.pending.size,0);
  assert.deepEqual(f.posts,[]);
  assert.deepEqual(f.d.reloadBlockers(),[]);
  const read=await f.exec(f.g[0],'read',{room_uri});
  assert.match(read.instruction,/直接向用户汇报.*无需再回复原房/);
  assert.equal(read.replyGuidance,undefined);
});
