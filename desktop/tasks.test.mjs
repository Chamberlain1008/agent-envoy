import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Pair} from './pair.mjs';
import {pump} from './tasks.mjs';
import {compactContext,handoff} from './handoff.mjs';
import {enqueue} from './codex-queue.mjs';

const ctx={goal:'review',constraints:'read only',progress:'v1',deliverable:'feedback'};
function make(t){
 const dir=mkdtempSync(join(tmpdir(),'eq-')),codex=randomUUID(),agy=randomUUID(),other=randomUUID();
 const f={dir,codex,agy,other,posts:[],sent:[],busy:false};
 const list=()=>({codex:[{id:codex},{id:other}],agy:[{id:agy,busy:f.busy}]});
 f.restart=()=>{
   clearTimeout(f.p?.timer);
   f.p=new Pair(dir,list,async(id,x)=>{f.sent.push(x);return true},async(id,job)=>{f.posts.push([id,job]);return !f.fail});
   f.p.schedule=()=>{};
 };
 f.restart();
 t.after(()=>{clearTimeout(f.p.timer);rmSync(dir,{recursive:true,force:true})});
 f.start=(id=codex)=>f.p.set({action:'start',revision:f.p.revision,codex:id,agy});
 f.pause=()=>f.p.set({action:'pause',revision:f.p.revision});
 f.run=()=>pump(f.p,f.p.revision);
 f.c=a=>f.p.handle({...a,role:'codex',id:codex});
 f.g=a=>f.p.handle({...a,role:'agy',id:agy});
 f.open=(extra={})=>handoff({background:true,topic:'A',content:'Review',context:ctx,...extra},f.c);
 f.reply=(j,extra={})=>f.g({op:'send',room_uri:j.roomUri,expected_round:1,mode:'done',next_turn:'done',content:'advice',...extra});
 f.task=(action,j,extra={})=>f.c({op:'tasks',action,job_id:j?.job_id,...extra});
 f.start();return f;
}
test('completed room is claimable outside inbox, only original main, one lease',async t=>{
 const f=make(t),j=await f.open();
 assert.equal(j.wake,'scheduled');await f.run();assert.equal(f.sent.length,1);
 assert.equal((await f.reply(j)).wake,'scheduled');
 assert.equal((await f.c({op:'read',room_uri:'envoy://local/inbox'})).status,'INBOX_EMPTY');
 await Promise.all([f.run(),f.run()]);
 assert.deepEqual(f.posts,[[f.codex,j.job_id]]);
 await assert.rejects(f.g({op:'tasks',action:'claim',job_id:j.job_id}),/BAD_TARGET/);
 const r=await f.task('claim',j);assert.equal(r.room.handoff.fields.goal,ctx.goal);
 assert.equal(r.room.messages.at(-1).body,'advice');
 assert.match(r.instruction,/原用户授权.*最新版本.*不能授权.*job_id 和 lease.*supersede.*hold.*finish.*checkpoint.*独立重算/);
 await assert.rejects(f.task('claim',j),/NOT_READY/);
 await assert.rejects(f.task('finish',j,{lease:randomUUID()}),/INVALID_LEASE/);
 await f.task('finish',j,{lease:r.lease});
 assert.deepEqual((await f.task('list')).tasks,[]);
});
test('list warns only for posting or queued jobs visible in this result',async t=>{
 const f=make(t),j=await f.open(),other=await f.open(),q=f.p.tasks;
 const brief='If a claimed job was abandoned, confirm with the user before cancelling. Do not steal the lease.';
 assert.equal((await f.task('list')).instruction,brief);
 for(const state of ['posting','queued']){
   assert.ok(q.move(q.rows().find(r=>r.id===j.job_id),state));
   for(const scope of [undefined,j]){
     const result=await f.task('list',scope);
     assert.ok(result.instruction.startsWith(brief));
     assert.match(result.instruction,/queued\/posting.*本窗排队.*通常本轮结束后会自动弹出.*用户当前明确在询问或催查回执.*此前唤醒已失败.*SESSION_CHANGED.*最新 pair_code 认领.*二次唤醒.*不急用请勿提前认领/);
   }
   assert.equal((await f.task('list',other)).instruction,brief);
 }
});
test('arrival order, busy peer retry, no duplicate or overtaking in dispatch',async t=>{
 const f=make(t);f.busy=true;
 const a=await f.open(),b=await f.open();
 await f.run();assert.equal(f.sent.length,0);f.busy=false;
 await f.run();await f.run();await f.run();assert.equal(f.sent.length,2);
 await f.reply(b);await f.run();await f.reply(a);await f.run();
 assert.deepEqual(f.posts,[[f.codex,b.job_id]]);
 const {lease}=await f.task('claim',b);await f.run();assert.equal(f.posts.length,1);
 await f.task('finish',b,{lease});await f.run();assert.equal(f.posts[1][1],a.job_id);
});
test('pause, restart, cancel late reply and pairing isolation',async t=>{
 const f=make(t),a=await f.open(),b=await f.open();
 await f.task('cancel',a);await f.reply(a);await f.reply(b);
 f.pause();await f.run();assert.equal(f.posts.length,0);
 f.restart();await assert.rejects(f.task('list'),/PAIR_PAUSED/);
 f.start();await f.run();assert.deepEqual(f.posts,[[f.codex,b.job_id]]);
 f.restart();f.start();await f.run();assert.equal(f.posts.length,1);
 f.pause();f.start(f.other);
 await assert.rejects(f.task('claim',b),/NOT_MAIN/);
 assert.deepEqual((await f.p.handle({id:f.other,role:'codex',op:'tasks',action:'list'})).tasks,[]);
});
test('checkpoint mismatch holds, explicit recheck, no external replay',async t=>{
 const f=make(t),j=await f.open({checkpoint:'a123456'});
 await f.reply(j);f.fail=true;await f.run();await f.run();
 assert.equal(f.posts.length,1);assert.equal((await f.task('list')).tasks[0].state,'manual');
 assert.equal((await f.task('claim',j,{checkpoint:'b123456'})).status,'CHECKPOINT_CHANGED');
 const heldOut=await f.task('claim',j,{checkpoint:'a123456'});
 assert.equal(heldOut.status,'HELD');
 assert.equal(heldOut.recheck_required,true);
 assert.equal(heldOut.lease,undefined);
 assert.match(heldOut.instruction,/恢复认领/);
 const r=await f.task('claim',j,{checkpoint:'a123456',recheck:true});
 assert.equal(r.status,'CLAIMED');await f.task('hold',j,{lease:r.lease});
 assert.equal((await f.task('list')).tasks[0].state,'held');
});
test('no unsolicited wake, no implicit downgrade and no target supplied by peer',async t=>{
 const f=make(t);
 await f.g({op:'open',topic:'peer',content:'test'});
 const s=await f.open({background:undefined});await f.reply(s);
 await f.run();assert.deepEqual(f.posts,[]);
 await assert.rejects(f.g({op:'open',topic:'peer',content:'test',background:true}),/BAD_BACKGROUND/);
 const r=await handoff({background:true,content:'hi',topic:'test',context:ctx},async()=>({status:'READY',role:'codex'}));
 assert.equal(r.status,'BACKGROUND_UNAVAILABLE');
});
test('recover append before return registration, no reissue of ambiguous notification',async t=>{
 const f=make(t),j=await f.open();await f.run();
 await f.p.engine.send({roomUri:j.roomUri,selfHandle:'agy',expectedRound:1,mode:'done',nextTurn:'done',content:'ok'});
 f.restart();f.start();await f.run();assert.equal(f.posts.length,1);
 f.restart();f.start();await f.run();assert.equal(f.posts.length,1);
});
test('native adapter passes two validated values and queues without starting daemon',async()=>{
 const jid=randomUUID(),id=randomUUID();
 assert.throws(()=>enqueue('--help',jid),/INVALID_WAKE/);
 const ok=await enqueue(id,jid,(file,args,opts,cb)=>{
  assert.deepEqual(args.slice(0,4),['queue','--thread',id,'--message']);
  assert.equal(args.length,5);assert.equal(args[4],`Envoy 回执已到，请用 agent_envoy_local 的 envoy_tasks(action="claim", job_id="${jid}") 认领并按返回指引处理（用户新任务优先）。`);assert.ok(!opts.shell);
  cb(null,'Queued message '+randomUUID()+' for thread '+id+'.');
 });
 assert.equal(ok,true);
});
test('database rejects two active owners even from separate handles',async t=>{
 const f=make(t);
 const a=await f.open(),b=await f.open();await f.reply(a);await f.reply(b);
 const q=f.p.tasks, [first,second]=q.rows();
 assert.equal(q.move(first,'claimed',randomUUID()),true);
 assert.equal(q.move(second,'claimed',randomUUID()),false);
 assert.equal(q.move(second,'posting'),false);
 assert.equal(q.rows().filter(r=>r.state==='claimed').length,1);
});
test('malformed or unaccepted terminal message never causes a wake',async t=>{
 const f=make(t),j=await f.open();await f.reply(j);
 const e=f.p.engine,read=e.read.bind(e);
 e.read=async(...a)=>{const r=await read(...a);r.messages[1].accepted=false;return r};
 await f.run();assert.equal(f.posts.length,0);
 assert.equal((await f.task('list')).tasks[0].state,'held');
});
test('cancel during an in-flight queue operation cannot record a successful wake',async t=>{
 const f=make(t),j=await f.open();await f.reply(j);
 f.p.enqueue=async()=>{await f.task('cancel',j);return true};
 await f.run();assert.ok(!f.p.events.some(e=>e.kind==='queued'));
 assert.deepEqual((await f.task('list')).tasks,[]);
});
test('expired jobs leave the active set and are eventually deleted',async t=>{
 const f=make(t);await f.open();const q=f.p.tasks;
 q.use(db=>db.exec("UPDATE jobs SET created=0"));
 assert.deepEqual(q.rows(),[]);
 q.use(db=>db.exec("UPDATE jobs SET changed=0"));
 q.rows();
 assert.equal(q.use(db=>db.prepare("SELECT COUNT(*) n FROM jobs").get().n),0);
});
test('transient read failure leaves reply ready for next dispatch',async t=>{
 const f=make(t),j=await f.open();await f.reply(j);
 const read=f.p.engine.read;
 f.p.engine.read=async()=>{throw Error('TRANSIENT')};
 await f.run();assert.equal(f.posts.length,0);
 assert.equal(f.p.tasks.rows()[0].state,'ready');
 f.p.engine.read=read;await f.run();assert.equal(f.posts.length,1);
});

test('a busy receiver avoids rescanning every room and recovery still catches out-of-band appends',async t=>{
  const f=make(t);f.busy=true;
  const a=await f.open();await f.open();await f.open();
  await f.run();
  const read=f.p.engine.read.bind(f.p.engine);let n=0;
  f.p.engine.read=(...args)=>{n++;return read(...args)};
  for(let i=0;i<4;i++)await f.run();
  assert.equal(n,0);
  await f.p.engine.send({roomUri:a.roomUri,selfHandle:'agy',expectedRound:1,mode:'done',nextTurn:'done',content:'done'});
  f.p.nextRecovery=0;
  await f.run();
  assert.deepEqual(f.posts,[[f.codex,a.job_id]]);
  f.busy=false;
  await f.run();
  assert.equal(f.sent.length,1);
});
test('a slow queue acknowledgement does not block a concurrent outbound review',async t=>{
  const f=make(t);
  const j=await f.open();
  await f.reply(j);
  await f.open();
  let unlock;
  const latch=new Promise(resolve=>{unlock=resolve});
  f.p.enqueue=()=>latch;
  const pending=f.run();
  try{
    for(let i=0;i<100&&!f.sent.length;i++)await new Promise(r=>setTimeout(r,5));
    assert.equal(f.sent.length,1);
  }finally{unlock(true);await pending}
  assert.equal((await f.task('list')).tasks[0].state,'queued');
});
test('a catalog change during verification prevents delivery even to a formerly idle target',async t=>{
  const f=make(t);await f.open();
  const original=f.p.tasks.inspect.bind(f.p.tasks);
  f.p.tasks.inspect=async(...args)=>{const result=await original(...args);f.busy=true;return result};
  await f.run();assert.equal(f.sent.length,0);
  assert.equal((await f.task('list')).tasks[0].state,'new');
});

test('persistent read failure backs off without delaying another head or starving outbound jobs',async t=>{
  const f=make(t),a=await f.open(),b=await f.open();
  await f.reply(a);await f.reply(b);
  const p=f.p,head=p.tasks.rows();
  const original=p.engine.read;
  p.engine.read=async()=>{throw Error('TRANSIENT')};
  for(const delay of [250,500,1000,2000,4000,8000,10000,10000]){
    await f.run();assert.equal(p.nextDelay(p.tasks.rows()),delay);
  }
  assert.equal(p.nextDelay([...head,{state:'new'}]),2500);
  assert.deepEqual(f.posts,[]);
  assert.equal(p.nextDelay(head.slice(1)),250);
  assert.equal(p.nextDelay([...head,{state:'claimed'}]),30000);
  assert.equal(p.nextDelay(head),250);
  assert.equal(p.nextDelay([]),undefined);
  p.engine.read=original;
  await f.run();await f.run();
  assert.deepEqual(f.posts,[[f.codex,a.job_id]]);
});

test('missed notification can be read by exact job only, with guarded reply and no room search',async t=>{
  const f=make(t),pair_code=f.p.revision.slice(-8);
  f.p.notify=async()=>false;
  const a=await f.open({content:'first advice'}),b=await f.open({content:'second advice',two_pass:true});
  const args={op:'read',pair_code,job_id:b.job_id};
  await assert.rejects(f.g(args),/STALE_JOB/);
  await f.run();await f.run();
  await assert.rejects(f.c(args),/INVALID_RECEIPT/);
  await assert.rejects(f.g({...args,room_uri:a.roomUri}),/INVALID_RECEIPT/);
  await assert.rejects(f.g({...args,pair_code:undefined}),/INVALID_RECEIPT/);
  await assert.rejects(f.g({...args,receipt_id:randomUUID()}),/INVALID_RECEIPT/);
  const request=await f.g(args);
  assert.equal(request.status,'MANUAL_REQUEST');
  assert.equal(request.room.roomUri,b.roomUri);
  assert.ok(!JSON.stringify(request).includes('first advice'));
  assert.equal(request.replyWith.mode,'read_only');assert.equal(request.replyWith.next_turn,'peer');
  const send=extra=>f.g({op:'send',content:'answer',...request.replyWith,...extra});
  for(const extra of [{room_uri:a.roomUri},{job_id:a.job_id},{expected_round:2},{mode:'done',next_turn:'done'}])
    await assert.rejects(send(extra),/STALE_JOB/);
  assert.equal((await send({})).status,'SENT');
  await assert.rejects(send({}),/STALE_JOB/);
  await assert.rejects(f.g(args),/STALE_JOB/);
  const first=await f.g({...args,job_id:a.job_id});assert.equal(first.replyWith.mode,'done');
  await f.task('cancel',a);
  await assert.rejects(f.g({op:'send',content:'after cancellation',...first.replyWith}),/STALE_JOB/);
  assert.equal((await f.c({op:'read',room_uri:a.roomUri})).currentRound,1);
});

test('job-scoped list inspects and returns only that pending request',async t=>{
  const f=make(t),first=await f.open(),second=await f.open();
  const seen=[],read=f.p.engine.read;
  f.p.engine.read=async(...args)=>{seen.push(args[0]);return read.apply(f.p.engine,args)};
  const single=await f.task('list',second);
  assert.deepEqual(seen,[second.roomUri]);
  assert.deepEqual(single.tasks.map(t=>t.job_id),[second.job_id]);
  assert.deepEqual((await f.task('list',{job_id:randomUUID()})).tasks,[]);
  await assert.rejects(f.task('list',{job_id:'invalid'}),/BAD_JOB/);
  assert.ok(!seen.includes(first.roomUri));
  assert.equal((await f.task('list')).tasks.length,2);
});

test('a busy AGY leaves quick questions unsent by default; explicit fallback enqueues exactly one room and one reply',async t=>{
  const f=make(t);f.busy=true;
  const pair_code=f.p.revision.slice(-8);
  const question={topic:'ask',content:'single answer',context:ctx,wait_reply_sec:5,pair_code};
  const calls=[];
  const route=a=>{calls.push(a.op);return f.c(a)};
  const open=f.p.engine.open.bind(f.p.engine);let writes=0;
  f.p.engine.open=a=>{writes++;return open(a)};
  await assert.rejects(handoff(question,route),/PEER_BUSY/);
  assert.equal(writes,0);assert.deepEqual(f.sent,[]);
  assert.equal(f.p.tasks,null);
  const job=await handoff({...question,if_busy:'background'},route);
  assert.equal(job.reply_status,'DEFERRED');assert.equal(job.wake,'scheduled');assert.ok(job.job_id);
  assert.equal(writes,1);assert.deepEqual(calls,['doctor','open','doctor','open']);
  await f.run();assert.deepEqual(f.sent,[]);
  f.busy=false;
  await f.run();await f.run();assert.equal(f.sent.length,1);assert.ok(f.sent[0].includes(job.roomUri));
  await f.reply(job);await f.run();await f.run();assert.deepEqual(f.posts,[[f.codex,job.job_id]]);
  const r=await f.task('claim',job);
  assert.equal(r.room.handoff.request,question.content);
  assert.equal((await f.task('finish',job,{lease:r.lease})).status,'FINISHED');
});
test('quick busy policy rechecks exactly before notification; an uncertain attempt never changes routes',async t=>{
  for(const change of ['busy','fail','disappear','throw']){
    const f=make(t);
    const pair_code=f.p.revision.slice(-8);
    const original=f.p.engine.open.bind(f.p.engine);let attempted=0;
    f.p.engine.open=async a=>{
      const result=await original(a);
      if(change==='busy')f.busy=true;
      if(change==='disappear')f.p.available=()=>undefined;
      if(change==='throw')f.p.available=()=>{throw Error('catalog')};
      return result;
    };
    f.p.notify=async()=>{attempted++;throw Error('uncertain')};
    const r=await handoff({topic:'guard',content:'ask',context:ctx,wait_reply_sec:5,pair_code,if_busy:'background'},f.c);
    assert.equal(r.status,'OPENED');assert.ok(r.roomUri);
    assert.equal(attempted,change==='fail'?1:0);
    if(change==='busy'){
      assert.equal(r.reply_status,'DEFERRED');assert.equal(f.p.tasks.rows().length,1);
    }else{
      assert.equal(r.reply_status,'MANUAL');assert.equal(r.job_id,undefined);assert.equal(f.p.tasks,null);
    }
  }
});
test('busy fallback keeps an existing handoff in its original room and respects deferred returns',async t=>{
  const f=make(t),pair_code=f.p.revision.slice(-8);
  const a=await handoff({topic:'base',content:'first',context:ctx,two_pass:true,max_rounds:4},f.c);
  await f.reply(a,{mode:'read_only',next_turn:'peer'});
  f.busy=true;f.p.deferReturns=true;
  const follow={room_uri:a.roomUri,expected_round:2,content:'second',context:{progress:'v2'},wait_reply_sec:5,pair_code};
  await assert.rejects(handoff(follow,f.c),/PEER_BUSY/);
  const b=await handoff({...follow,if_busy:'background'},f.c);
  assert.equal(b.reply_status,'DEFERRED');assert.equal(b.roomUri,a.roomUri);assert.equal(b.round,3);
  assert.deepEqual(b.handoff.changed,['progress']);
  f.busy=false;await f.run();assert.equal(f.sent.length,2);
  await f.reply(b,{expected_round:3});await f.run();assert.deepEqual(f.posts,[]);
  f.p.deferReturns=false;await f.run();assert.deepEqual(f.posts,[[f.codex,b.job_id]]);
});

test('version changes hold before claim and again before finish; wrong reference never takes a lease',async t=>{
 const f=make(t),checkpoint='abcdef12',context={...ctx,evidence:'材料'.repeat(500)};
 const j=await f.open({context,checkpoint});
 await f.reply(j);
 const known_context=j.context_ref;
 assert.ok(known_context);
 const required=await f.task('claim',j,{known_context});
 assert.equal(required.status,'CHECKPOINT_REQUIRED');
 assert.match(required.instruction,/Independently compute.*checkpoint.*unverifiable.*stop.*Never resend/);
 const got=await f.task('claim',j,{checkpoint,known_context});
 assert.equal(got.room.handoff.omitted,'evidence');
 assert.equal(got.room.messages[0].body,'advice');
 assert.equal((await f.task('finish',j,{lease:got.lease,checkpoint:'9999999'})).status,'CHECKPOINT_CHANGED');
 assert.equal((await f.task('list',j)).tasks[0].state,'held');
 const restored=await f.task('claim',j,{checkpoint,recheck:true,detail:'full'});
 assert.equal(restored.room.handoff.fields.evidence,context.evidence);
 assert.equal((await f.task('finish',j,{lease:restored.lease,checkpoint})).status,'FINISHED');
 const k=await f.open({context});await f.reply(k);
 assert.equal((await f.task('claim',k,{known_context})).status,'CONTEXT_MISMATCH');
 assert.equal((await f.task('list',k)).tasks[0].state,'held');
 assert.equal(f.p.tasks.rows()[0].lease,null);
});
test('superseded jobs survive restart, release queue, reject late wake and obsolete finish',async t=>{
 const f=make(t),a=await f.open(),b=await f.open();
 await f.run();await f.task('supersede',a);await f.reply(a);await f.reply(b);
 f.pause();f.restart();f.start();await f.run();
 assert.deepEqual(f.posts,[[f.codex,b.job_id]]);
 await assert.rejects(f.task('claim',a,{recheck:true}),/NOT_READY/);
 const {lease}=await f.task('claim',b);
 await assert.rejects(f.task('supersede',b),/INVALID_LEASE/);
 await f.task('supersede',b,{lease});
 await assert.rejects(f.task('finish',b,{lease}),/INVALID_LEASE/);
 assert.ok((await f.task('list')).tasks.every(j=>j.state==='superseded'));
 await f.task('cancel',a);await f.task('cancel',b);
 assert.equal(f.p.tasks.rows().length,0);
});

test('supersede only once and never rewrite a completed, cancelled or expired job',async t=>{
 const f=make(t);
 for(const state of ['finished','cancelled','expired','superseded']){
   const j=await f.open();
   const row=f.p.tasks.rows().find(r=>r.id===j.job_id);
   assert.ok(f.p.tasks.move(row,state));
   await assert.rejects(f.task('supersede',j),state==='superseded'?/STALE_JOB/:/JOB_NOT_FOUND/);
   assert.equal(f.p.tasks.snapshot().find(r=>r.id===j.job_id).state,state);
 }
});

function grace(f,extra={}){
 const started=Promise.withResolvers();
 f.p.onChange=()=>{if(f.p.events[0].kind==='wake_wait')started.resolve()};
 f.busy=true;
 const result=handoff({topic:'test',pair_code:f.p.revision.slice(-8),context:ctx,content:'private question',...extra},f.c);
 return {ready:started.promise,result};
}
test('foreground grace releases pair lock, waits for verified idle, no extra message or task',async t=>{
 const f=make(t),a=await handoff({topic:'base',content:'first',context:ctx,two_pass:true},f.c);
 await f.reply(a,{mode:'read_only',next_turn:'peer'});
 const {ready,result}=grace(f,{room_uri:a.roomUri,expected_round:2,topic:undefined,context:{progress:'v2'}});
 await ready;assert.equal(f.p.busy,false);
 f.busy=false;
 const r=await result;
 assert.equal(r.wake,'notified');assert.ok(r.idle_ms>0);assert.equal(f.sent.length,2);
 assert.ok(f.sent[1].includes(a.roomUri)&&!f.sent[1].includes('private question'));
 assert.equal((await f.g({op:'read',room_uri:r.roomUri})).currentRound,3);
 assert.equal(f.p.tasks,null);
});
for(const event of ['pause','missing','answered','failed','throws','catalog']){
 test('foreground wake stops on '+event,async t=>{
  const f=make(t),{ready,result}=grace(f);await ready;
  let calls=0;
  f.p.notify=async()=>{calls++;if(event==='throws')throw Error('unknown');return false};
  if(event==='pause'){f.pause();f.start()}
  if(event==='missing')f.p.available=()=>undefined;
  if(event==='catalog')f.p.available=()=>{throw Error('read failure')};
  if(event==='answered'){
    const r=await f.g({op:'read',room_uri:'envoy://local/inbox'});
    await f.reply(r);
  }
  f.busy=false;
  const r=await result;
  assert.equal(r.wake,'manual');
  assert.equal(r.wake_reason,({pause:'wake_revoked',missing:'wake_missing',answered:'wake_stale',catalog:'wake_lookup_failed'})[event]??'wake_unknown');
  assert.equal(calls,['throws','failed'].includes(event)?1:0);assert.equal(f.p.tasks,null);
 });
}
test('combined receipt while busy never queues a second Codex turn',async t=>{
 const f=make(t);let writer;
 f.p.notify=async(id,text)=>{
   const roomUri=text.match(/envoy:\/\/local\/rm_[0-9a-f]+/)[0];
   // The reader can observe the message before the writer finishes
   // its idempotency link. Join the writer before fixture teardown.
   writer=new Promise(resolve=>setTimeout(resolve,50))
     .then(()=>f.reply({roomUri},{content:'full reply '+ '结'.repeat(3000)}))
     .catch(error=>({error}));
   return true;
 };
 const {ready,result}=grace(f,{if_busy:'wait',wait_reply_sec:5});await ready;f.busy=false;
 const r=await result.finally(async()=>{const done=await writer;if(done?.error)throw done.error});
 assert.equal(r.wake,'notified');assert.equal(r.reply_status,'DONE');
 assert.equal(r.reply.content,'full reply '+'结'.repeat(3000));
 assert.equal(f.p.tasks,null);assert.ok(r.reply.untrusted);
});
test('sustained busy times out once, no delayed notification', {timeout:18000}, async t=>{
 const f=make(t);f.p.idleBudget=350;const {result}=grace(f);
 const r=await result;
 assert.equal(r.wake_reason,'wake_timeout');assert.equal(f.sent.length,0);
 assert.ok(r.idle_ms>=340);assert.equal(f.p.pendingWake,null);
});
test('pending idle wake is cancellable until notification starts, then serialized',async t=>{
 const f=make(t),entered=Promise.withResolvers(),release=Promise.withResolvers();
 f.p.notify=()=>{entered.resolve();return release.promise};
 const {ready,result}=grace(f);await ready;f.busy=false;await entered.promise;
 try{
   assert.throws(()=>f.pause(),/BUSY/);
   await assert.rejects(f.c({op:'open',topic:'later',content:'other'}),/BUSY/);
 }finally{release.resolve(true)}
 assert.equal((await result).wake,'notified');assert.equal(f.p.busy,false);
 f.pause();
});

test('user work interrupts queue inspection; obsolete reply stays retired while surviving reply is restored after restart',async t=>{
  const f=make(t),evidence='原始版本，禁止写入。'.repeat(300);
  const old=await f.open(),keep=await f.open({context:{...ctx,evidence}});
  await f.run();await f.run();
  await f.reply(old,{content:'not current'});
  const inspect=f.p.tasks.inspect.bind(f.p.tasks);
  f.p.tasks.inspect=async(...args)=>{
    const v=await inspect(...args);
    f.p.deferReturns=true;
    return v;
  };
  await f.run();
  assert.deepEqual(f.posts,[]);
  await f.task('supersede',old);
  const answer='unresolved\n'.repeat(100)+'保留末行分歧';
  await f.reply(keep,{content:answer});
  await f.run();assert.deepEqual(f.posts,[]);
  f.pause();f.restart();f.start();await f.run();
  assert.deepEqual(f.posts,[[f.codex,keep.job_id]]);
  await assert.rejects(f.task('claim',old),/NOT_READY/);
  const claim=await f.task('claim',keep,{detail:'full'});
  assert.equal(claim.room.handoff.fields.evidence,evidence);
  assert.equal(claim.room.messages.at(-1).body,answer);
  await f.task('finish',keep,{lease:claim.lease});
  await f.run();assert.equal(f.posts.length,1);
});

test('idle hints coalesce activity, retain missed-event fallback and release on abort',async()=>{
 const {idleHints}=await import('./catalog.mjs');
 const a=new AbortController();
 let notify,disposed=0;
 const h=idleHints(cb=>{notify=cb;return ()=>disposed++},a.signal);
 const first=h.next(2000);
 for(let i=0;i<80;i++)notify();
 assert.equal(await first,true);
 assert.equal(await h.next(5),false);
 const late=h.next(2500);a.abort();assert.equal(await late,false);
 h.dispose();assert.equal(disposed,1);
 const already=idleHints(()=>assert.fail('already aborted'),a.signal);
 assert.equal(await already.next(1),false);already.dispose();
 const fallback=idleHints(undefined,new AbortController().signal);
 assert.equal(await fallback.next(5),false);fallback.dispose();
});

async function withFile(f){
 const bytes=Buffer.from('bounded evidence');
 const tag=createHash('sha256').update(bytes).digest('hex').slice(0,16);
 return handoff({background:true,topic:'A',context:ctx,
   content:'Review [Envoy file '+tag+' · use verified attachments only]'},
   x=>f.c(x.op==='open'?{...x,scope:f.p.revision,file_kind:'txt',file_data:bytes.toString('base64')}:x));
}
test('restart with missing material never wakes a reviewer, independent text can still return',async t=>{
 const f=make(t),old=await withFile(f);
 f.pause();f.restart();f.start();await f.run();
 assert.equal(f.sent.length,0);
 assert.equal((await f.task('list',old)).tasks[0].state,'held');
 const next=await f.open();
 await f.run();await f.reply(next);await f.run();
 assert.deepEqual(f.posts,[[f.codex,next.job_id]]);
 await assert.rejects(f.task('claim',old,{recheck:true}),/CLAIM_BUSY|MATERIAL_EXPIRED/);
});
test('lost attachment after reply, before claim and after claim never authorizes completion',async t=>{
 for(const stage of ['ready','queued','claimed']){
   const f=make(t),job=await withFile(f);
   await f.run();await f.reply(job);
   if(stage!=='ready')await f.run();
   const lease=stage==='claimed'?(await f.task('claim',job)).lease:null;
   f.pause();f.restart();f.start();await f.run();
   if(stage==='ready')assert.equal(f.posts.length,0);
   if(stage==='queued')await assert.rejects(f.task('claim',job),/MATERIAL_EXPIRED/);
   if(lease)assert.equal((await f.task('finish',job,{lease})).status,'HELD');
   assert.equal((await f.task('list',job)).tasks[0].state,'held');
   await assert.rejects(f.task('claim',job,{recheck:true}),/MATERIAL_EXPIRED/);
 }
});
test('task usage is scoped and optional, does not disclose text or revive counters on restart',async t=>{
 const f=make(t),j=await f.open();
 await f.run();await f.reply(j);
 const q={op:'doctor',usage:true,room_uri:j.roomUri};
 await assert.rejects(f.g(q),/BAD_USAGE_REQUEST/);
 await assert.rejects(f.c({...q,usage:false}),/BAD_USAGE_REQUEST/);
 assert.equal((await f.c({op:'doctor',usage:true})).taskUsage,undefined);
 const {taskUsage:r}=await f.c(q);
 assert.equal(r.messageTokens.status,'ESTIMATE');
 assert.equal(r.messageTokens.byRound.length,2);
 assert.equal(r.timing.replyMs.length,1);
 assert.equal(r.messageTokens.total,r.messageTokens.byRound.reduce((a,b)=>a+b));
 assert.ok(!JSON.stringify(r).includes('advice'));
 f.pause();f.start();
 const {taskUsage:p}=await f.c(q);
 assert.equal(p.timing.status,'UNAVAILABLE');
 assert.deepEqual(p.messageTokens,r.messageTokens);
});

test('manual AGY read leaves expired materials and cleanup to reconciliation',async t=>{
 const f=make(t),j=await f.open(),q=f.p.tasks;
 assert.ok(q.move(q.rows()[0],'manual_agy'));
 f.p.warning=()=>true;
 const prune=q.prune;
 q.prune=()=>assert.fail('read must not prune');
 await assert.rejects(f.g({op:'read',job_id:j.job_id,pair_code:f.p.revision.slice(-8)}),/MATERIAL_EXPIRED/);
 q.prune=prune;
 assert.equal(q.rows()[0].state,'manual_agy');
 await f.run();
 assert.equal(q.rows()[0].state,'held');
});

test('deferred pump shares one rows snapshot and busy sample but rechecks before wake',async t=>{
 const f=make(t);f.busy=true;
 await f.open();await f.run();
 const q=f.p.tasks,rows=q.rows.bind(q);
 let queries=0,probes=0;
 q.rows=()=>{queries++;return rows()};
 f.p.lookup=()=>({id:f.agy,busy:++probes!==2});
 const snapshot=await f.run();
 assert.equal(snapshot[0].state,'new');
 assert.equal(queries,1);assert.equal(probes,1);
 await f.run();
 assert.equal(probes,3);assert.equal(f.sent.length,0);
});

test('quick receipt alone triggers one delayed sample and preserves stall hints',async t=>{
 const f=make(t),p=f.p;
 p.queueFailure='QUEUE_UNAVAILABLE'; // Exercise manual late receipts.
 t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
 let checks=0,alerts=0;
 p.alert=()=>alerts++;
 p.engine.wait=async a=>{
   const room=await p.engine.read(a.roomUri,a);
   const start=Date.now();
   t.mock.timers.tick(180000);
   p.lookup=()=>({id:f.agy,busy:true,context:{value:3,updatedAt:start}});
   return {room,status:'WAITING_FOR_PEER',waitedForRoundAfter:a.afterRound};
 };
 const out=await f.open({background:undefined,wait_reply_sec:5});
 assert.ok(out.receipt_id);assert.ok(out.peerStalled);
 assert.ok((await f.c({op:'doctor',includeContext:false})).peerStalled);
 assert.equal(alerts,1);assert.ok(!p.tasks);
 const room=await p.engine.read(out.roomUri,{selfHandle:'codex'});
 p.engine.read=async()=>{checks++;return room};
 t.mock.timers.tick(p.stall.thresholdMs);await Promise.resolve();
 t.mock.timers.tick(p.stall.thresholdMs);await Promise.resolve();
 assert.equal(checks,1);assert.equal(alerts,1);
});

test('quick timeout with fresh steps alerts once at threshold without a background task',async t=>{
 const f=make(t),p=f.p;
 p.queueFailure='QUEUE_UNAVAILABLE'; // Exercise manual late receipts.
 t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
 let alerts=0;
 p.alert=()=>alerts++;
 p.engine.wait=async a=>{
   const room=await p.engine.read(a.roomUri,a);
   p.lookup=()=>({id:f.agy,busy:true,context:{value:7}});
   return {room,status:'WAITING_FOR_PEER',waitedForRoundAfter:a.afterRound};
 };
 const out=await f.open({background:undefined,wait_reply_sec:5});
 assert.ok(out.receipt_id);assert.equal(out.peerStalled,undefined);
 const room=await p.engine.read(out.roomUri,{selfHandle:'codex'});
 p.engine.read=async()=>room;
 t.mock.timers.tick(p.stall.thresholdMs-1);assert.equal(alerts,0);
 t.mock.timers.tick(1);await Promise.resolve();
 assert.equal(alerts,1);
 assert.ok((await f.c({op:'doctor'})).peerStalled);
 assert.equal(alerts,1);assert.equal(f.sent.length,1);
});

test('queued return receipt stays claimable for 30m and returns HELD recovery hint after timeout',async t=>{
 const f=make(t);
 t.mock.timers.enable({apis:['Date'],now:Date.now()});
 const a=await f.open(),b=await f.open();
 await f.run();await f.run();
 await f.reply(a);await f.run();
 assert.deepEqual(f.posts,[[f.codex,a.job_id]]);
 // Still claimable at 29 minutes (previously held at 15 minutes).
 t.mock.timers.tick(29*60*1000);
 const claimedA=await f.task('claim',a);
 assert.equal(claimedA.status,'CLAIMED');
 await f.task('finish',a,{lease:claimedA.lease});

 // Exceeding 30 minutes transitions queued receipt to held with guided recovery.
 await f.reply(b);await f.run();
 assert.equal(f.posts[1][1],b.job_id);
 t.mock.timers.tick(30*60*1000+1000);
 const heldB=await f.task('claim',b);
 assert.equal(heldB.status,'HELD');
 assert.equal(heldB.recheck_required,true);
 assert.equal(heldB.job_id,b.job_id);
 assert.equal(heldB.lease,undefined);
 assert.match(heldB.instruction,/30 minutes.*Do not auto-claim or resend.*still saved.*恢复认领/);
 assert.match(heldB.instruction,/recheck=true/);
 const resumedB=await f.task('claim',b,{recheck:true});
 assert.equal(resumedB.status,'CLAIMED');
 assert.equal(resumedB.room.messages.at(-1).body,'advice');
 await f.task('finish',b,{lease:resumedB.lease});
});

test('preview reads every arrived state without maintenance, lease changes or recovery',async t=>{
 const f=make(t),j=await f.open({checkpoint:'abc1234'}),q=f.p.tasks;
 await f.reply(j);
 const preview=async state=>{
   const snapshot=q.snapshot()[0];
   assert.equal(snapshot.state,state);assert.equal(snapshot.readable,true);
   const read=()=>q.use(db=>db.prepare('SELECT * FROM jobs').all(),true);
   const before=read(),prune=q.prune;
   q.prune=()=>assert.fail('preview tried maintenance');
   const result=await f.p.previewReply(j.job_id);
   q.prune=prune;
   assert.equal(result.body,'advice');assert.equal(result.state,state);
   assert.equal(result.unclaimed,!['claimed','finished'].includes(state));
   assert.deepEqual(read(),before);
 };
 await preview('ready');
 for(const state of ['posting','queued','manual','held']){
   assert.ok(q.move(q.rows()[0],state));await preview(state);
 }
 assert.equal((await f.task('claim',j)).status,'HELD');
 assert.equal((await f.task('claim',j,{recheck:true})).status,'CHECKPOINT_REQUIRED');
 const {lease}=await f.task('claim',j,{checkpoint:'abc1234',recheck:true});
 await preview('claimed');
 await f.task('finish',j,{checkpoint:'abc1234',lease});await preview('finished');
 assert.deepEqual(f.posts,[]);
});

test('first-exchange timings use observed endpoints only and reject text or unbounded intervals',async()=>{
 const {RoomStats}=await import('./room-stats.mjs');
 const stats=new RoomStats(),uri='test-room';
 stats.wrote({roomUri:uri,round:1,topic:'private-title',body:'private-text'},'codex');
 const start=stats.report(uri).openedAt;
 stats.mark(uri,'notifiedAt',start+4);stats.mark(uri,'firstReadAt',start+15);
 stats.mark(uri,'firstReadAt',start+17);stats.mark(uri,'repliedAt',start+35);
 stats.mark(uri,'queuedAt',start+37);stats.mark(uri,'claimedAt',start+50);
 stats.note(uri,'title','private-title');stats.mark(uri,'path','private-path');
 const r=stats.report(uri);
 assert.deepEqual([r.notifyToReadMs,r.readToReplyMs,r.replyToQueueMs,r.queueToClaimMs,r.totalMs],[11,20,2,13,50]);
 assert.doesNotMatch(JSON.stringify(r),/private-|test-room|title|path|body/);
 stats.wrote({roomUri:'empty',round:1},'codex');
 stats.mark('empty','notifiedAt',100);stats.mark('empty','firstReadAt',90);
 stats.mark('empty','claimedAt',start+9*86400000);
 const missing=stats.report('empty');
 for(const key of ['queuedAt','repliedAt','notifyToReadMs','readToReplyMs','replyToQueueMs','queueToClaimMs','totalMs'])
   assert.equal(missing[key],null);
});

test('doctor sees real background claim and synchronous delivery, preview and failed claim do not count',async t=>{
 const f=make(t),j=await f.open({checkpoint:'abc1234'});
 await f.run();await f.g({op:'read',room_uri:j.roomUri});await f.reply(j);await f.run();
 assert.equal((await f.task('claim',j)).status,'CHECKPOINT_REQUIRED');
 assert.equal((await f.p.previewReply(j.job_id)).timing.claimedAt,null);
 await f.task('claim',j,{checkpoint:'abc1234'});
 const {taskUsage:{timing}}=await f.c({op:'doctor',usage:true,room_uri:j.roomUri});
 for(const key of ['notifyToReadMs','readToReplyMs','replyToQueueMs','queueToClaimMs','totalMs'])
   assert.ok(Number.isSafeInteger(timing[key])&&timing[key]>=0,key);
 const sync=await handoff({topic:'short',content:'review'},f.c);
 await f.reply(sync);await f.c({op:'read',room_uri:sync.roomUri});
 const r=f.p.roomStats.report(sync.roomUri);
 assert.equal(r.queuedAt,null);assert.equal(r.firstReadAt,null);assert.ok(r.claimedAt>=r.repliedAt);
});

test('finished job preview identifies a newer peer reply in the same verified room',async t=>{
 const f=make(t),j=await f.open({two_pass:true});
 await f.reply(j,{mode:'read_only',next_turn:'peer'});
 const {lease}=await f.task('claim',j);
 await f.task('finish',j,{lease});
 await handoff({room_uri:j.roomUri,expected_round:2,content:'second question'},f.c);
 await f.reply(j,{expected_round:3,content:'latest answer'});
 const result=await f.p.previewReply(j.job_id);
 assert.equal(result.round,4);assert.equal(result.jobRound,2);
 assert.equal(result.body,'latest answer');assert.equal(result.state,'finished');
});

test('task snapshot extracts sanitized short room topic only when requested and retains more than 6 finished items',async t=>{
 const {sanitizeTaskSummary}=await import('./tasks.mjs');
 assert.equal(sanitizeTaskSummary('  A\n\tB\u202eC  '),'A B C');
 assert.equal(sanitizeTaskSummary('   '),undefined);
 const longTopic='主题'.repeat(25);
 const clipped=sanitizeTaskSummary(longTopic,36);
 assert.equal(Array.from(clipped).length,36);
 assert.ok(clipped.endsWith('…'));

 const f=make(t);
 const jobs=[];
 for(let i=0;i<7;i++){
  const topic=i===0?'长主题\n'+ '评'.repeat(40):'任务摘要 '+i;
  const j=await f.open({topic,content:'SECRET_BODY_'+i});
  await f.reply(j,{content:'SECRET_REPLY_'+i});
  const {lease}=await f.task('claim',j);
  await f.task('finish',j,{lease});
  jobs.push(j);
 }
 const withoutSummaries=f.p.tasks.snapshot();
 assert.equal(withoutSummaries.length,7);
 assert.ok(withoutSummaries.every(row=>!('summary' in row)));

 const withSummaries=f.p.tasks.snapshot({summaries:true});
 assert.equal(withSummaries.length,7);
 assert.ok(withSummaries.every(row=>typeof row.summary==='string'&&Array.from(row.summary).length<=36));
 assert.ok(!JSON.stringify(withSummaries).includes('SECRET_BODY_'));
 assert.ok(!JSON.stringify(withSummaries).includes('SECRET_REPLY_'));
 const first=withSummaries.find(row=>row.id===jobs[0].job_id);
 assert.ok(first.summary.startsWith('长主题 ')&&first.summary.endsWith('…'));
});

test('readSummary and cached snapshot enforce private dir chain and reject symlinks',async t=>{
 const fs=await import('node:fs');
 const f=make(t);
 const j=await f.open({topic:'私密目录链主题',content:'body'});
 const q=f.p.tasks;
 assert.equal(q.readSummary(j.roomUri),'私密目录链主题');
 assert.equal(q.snapshot({summaries:true})[0].summary,'私密目录链主题');

 fs.chmodSync(q.pairDir,0o755);
 try{
  assert.equal(q.readSummary(j.roomUri),undefined);
  assert.ok(!('summary' in q.snapshot({summaries:true})[0]));
 }finally{fs.chmodSync(q.pairDir,0o700)}
 assert.equal(q.readSummary(j.roomUri),'私密目录链主题');

 fs.chmodSync(q.dir,0o755);
 try{
  assert.equal(q.readSummary(j.roomUri),undefined);
  assert.ok(!('summary' in q.snapshot({summaries:true})[0]));
 }finally{fs.chmodSync(q.dir,0o700)}

 const realRooms=q.roomsDir+'-real';
 fs.renameSync(q.roomsDir,realRooms);
 fs.symlinkSync(realRooms,q.roomsDir);
 try{
  assert.equal(q.readSummary(j.roomUri),undefined);
  assert.ok(!('summary' in q.snapshot({summaries:true})[0]));
 }finally{
  fs.unlinkSync(q.roomsDir);
  fs.renameSync(realRooms,q.roomsDir);
 }
 assert.equal(q.readSummary(j.roomUri),'私密目录链主题');
});

test('explicit keep-open survives a fresh Pair with no background job',async t=>{
 const f=make(t),j=await f.open({background:undefined,two_pass:true});
 f.restart();f.start();
 const view=await f.g({op:'read',room_uri:j.roomUri});
 assert.match(view.instruction,/expected_round=1, mode=read_only, next_turn=peer.*留房追问/);
 assert.doesNotMatch(view.instruction,/PING/);
});

async function timedPair(t,{queue=true,race=false}={}){
 const f=make(t);
 if(queue)await f.task('list');
 f.p.engine.wait=async a=>{
   const room=await f.p.engine.read(a.roomUri,a);
   if(race)await f.reply(room);
   return {status:'WAITING_FOR_PEER',room,waitedForRoundAfter:a.afterRound};
 };
 f.quick=extra=>f.open({background:undefined,wait_reply_sec:40,...extra});
 f.read=j=>f.c({op:'read',receipt_id:j.receipt_id,pair_code:f.p.revision.slice(-8)});
 f.entry=j=>f.p.receipts.entries.get(j.receipt_id);
 return f;
}
test('first foreground timeout creates the SQLite queue and wakes Codex on R2',async t=>{
 const f=await timedPair(t,{queue:false}),path=join(f.dir,'tasks-'+f.p.pair.key+'.sqlite');
 assert.equal(f.p.tasks,null);assert.equal(existsSync(path),false);
 const j=await f.quick();
 assert.ok(j.job_id&&j.receipt_id);assert.ok(existsSync(path));
 assert.equal(f.p.tasks.rows()[0].id,j.job_id);
 await f.reply(j);await f.run();await f.run();
 assert.deepEqual(f.posts,[[f.codex,j.job_id]]);
});
test('timeout keeps both handles, posts one native line and retires the late receipt on claim',async t=>{
 const f=await timedPair(t),checkpoint='caffe12';
 const j=await f.quick({checkpoint});
 assert.equal(j.reply_status,'WAITING');assert.ok(j.job_id&&j.receipt_id);
 assert.equal(j.instruction,'已自动接入后台回执队列，请直接结束本轮等待 Envoy 自动唤醒，不要再手动调用 envoy_read、轮询或重发。');
 const [job]=f.p.tasks.rows();
 assert.equal(job.state,'waiting');assert.equal(job.checkpoint,checkpoint);
 assert.equal(job.created,f.entry(j).created);assert.equal(f.entry(j).timer,undefined);
 assert.equal(f.p.receipts.pending(),undefined);
 const again=await f.c({op:'wait',room_uri:j.roomUri,after_round:1,timeout_sec:1});
 assert.equal(again.status,'WAITING_FOR_PEER');assert.equal(again.job_id,j.job_id);
 assert.equal(compactContext(again).instruction,j.instruction);
 assert.equal(again.receipt_id,j.receipt_id);assert.equal(f.p.tasks.rows().length,1);
 f.p.enqueue=(id,key)=>enqueue(id,key,(_,args,opts,done)=>{
   assert.equal(id,f.codex);assert.equal(key,j.job_id);
   assert.equal(args[4].split('\n').length,1);assert.ok(args[4].includes(key));f.posts.push(args[4]);
   done(null,'Queued message ok for thread '+id+'.');
 });
 await f.run();assert.equal(f.sent.length,1);assert.equal(f.posts.length,0);
 await f.reply(j);await Promise.all([f.run(),f.run()]);
 assert.equal(f.posts.length,1);assert.equal(f.p.tasks.rows()[0].state,'queued');
 assert.equal((await f.c({op:'doctor'})).activeWork.uncollectedReceipts,undefined);
 assert.equal((await f.task('claim',j)).status,'CHECKPOINT_REQUIRED');assert.ok(!f.entry(j).collectedAt);
 const claim=await f.task('claim',j,{checkpoint});
 assert.equal(claim.status,'CLAIMED');assert.ok(f.entry(j).collectedAt);
 assert.equal((await f.task('finish',j,{checkpoint,lease:claim.lease})).status,'FINISHED');
 await f.run();assert.equal(f.posts.length,1);assert.deepEqual(f.p.tasks.rows(),[]);
});
for(const queued of [false,true])for(const byRoom of [false,true])
test('manual collection wins once via '+(byRoom?'room':'receipt')+(queued?' after':' before')+' posting',async t=>{
 const f=await timedPair(t),j=await f.quick();
 await f.reply(j);
 if(queued)await f.run();
 if(byRoom)assert.equal((await f.c({op:'read',room_uri:j.roomUri})).currentRound,2);
 else assert.equal((await f.read(j)).status,'RECEIVED');
 assert.ok(f.entry(j).collectedAt);assert.deepEqual(f.p.tasks.rows(),[]);
 await f.run();await f.run();assert.equal(f.posts.length,Number(queued));
 const late=await f.task('claim',j);
 assert.ok(!late.isError);
 assert.equal(late.status,'ALREADY_FINISHED');
 assert.equal(late.job_id,j.job_id);assert.equal(late.room_uri,j.roomUri);
 assert.match(late.instruction,/无需重复认领或重发.*主对话.*一句简短的话.*迟到的重复唤醒.*回执已处理完.*无需再操作/);
 assert.match(late.instruction,/不要只回 ✓，也不要报错/);
});
test('claim still rejects unknown and cancelled jobs',async t=>{
 const f=await timedPair(t),j=await f.quick();
 await assert.rejects(f.task('claim',{job_id:randomUUID()}),/JOB_NOT_FOUND/);
 await f.task('cancel',j);
 await assert.rejects(f.task('claim',j),/JOB_NOT_FOUND/);
});
test('append in timeout gap reconciles immediately and respects deferred returns',async t=>{
 const f=await timedPair(t,{race:true});f.p.deferReturns=true;
 const j=await f.quick();
 assert.equal(f.p.tasks.rows()[0].state,'ready');assert.ok(f.entry(j).arrived);
 await f.run();assert.equal(f.posts.length,0);
 f.p.deferReturns=false;await f.run();await f.run();
 assert.deepEqual(f.posts,[[f.codex,j.job_id]]);assert.equal(f.sent.length,1);
});
test('unavailable queue and failed inserts retain manual receipt recovery',async t=>{
 for(const mode of ['unsafe','failed','io']){
   const f=await timedPair(t,{queue:mode!=='unsafe'});
   if(mode==='unsafe')mkdirSync(join(f.dir,'tasks-'+f.p.pair.key+'.sqlite'));
   if(mode==='failed')f.p.queueFailure='QUEUE_UNAVAILABLE';
   if(mode==='io')f.p.tasks.promote=()=>{throw Error('QUEUE_IO')};
   const j=await f.quick();assert.ok(j.receipt_id);assert.equal(j.job_id,undefined);
   if(mode==='unsafe'){
     assert.equal(f.p.queueFailure,'UNSAFE_QUEUE');assert.ok(f.p.active);
     assert.ok(f.p.events.some(e=>e.kind==='queue_error'));
   }
   assert.match(j.instruction,/Use envoy_read/);
   await f.reply(j);assert.equal((await f.read(j)).status,'RECEIVED');
   await f.run();assert.deepEqual(f.posts,[]);
 }
});
test('cancel and supersede keep late replies closed even after a subsequent append',async t=>{
 for(const action of ['cancel','supersede']){
   const f=await timedPair(t),j=await f.quick();
   await f.task(action,j);await f.reply(j);await f.run();
   assert.ok(f.entry(j).closed);assert.equal((await f.read(j)).status,'CLOSED');
   assert.deepEqual(f.posts,[]);
 }
});
test('pause invalidates the locator, resumed manual room read closes only the promoted job',async t=>{
 const f=await timedPair(t),j=await f.quick();
 f.pause();await f.run();assert.deepEqual(f.posts,[]);
 f.restart();f.start();await assert.rejects(f.read(j),/INVALID_RECEIPT/);
 await f.reply(j);await f.c({op:'read',room_uri:j.roomUri});await f.run();
 assert.deepEqual(f.p.tasks.rows(),[]);assert.deepEqual(f.posts,[]);
 const explicit=await f.open();await f.run();await f.reply(explicit);
 await f.c({op:'read',room_uri:explicit.roomUri});await f.run();
 assert.deepEqual(f.posts,[[f.codex,explicit.job_id]]);
});
test('fresh read wait promotes once, restart reuses the job and a concurrent manual read wins before posting',async t=>{
 const f=await timedPair(t),j=await f.open({background:undefined});
 const wait=()=>f.c({op:'wait',room_uri:j.roomUri,after_round:1,timeout_sec:1});
 const first=await wait();assert.ok(first.receipt_id&&first.job_id);
 f.pause();f.restart();f.start();
 f.p.engine.wait=async a=>({room:await f.p.engine.read(a.roomUri,a),status:'WAITING_FOR_PEER',waitedForRoundAfter:1});
 const second=await wait();
 assert.equal(second.job_id,first.job_id);assert.notEqual(second.receipt_id,first.receipt_id);
 await f.reply(j);
 const q=f.p.tasks,inspect=q.inspect.bind(q);
 q.inspect=async(...a)=>{const v=await inspect(...a);await f.read(second);return v};
 await f.run();assert.deepEqual(f.posts,[]);assert.deepEqual(q.rows(),[]);
});
test('normal scheduler delivers one delayed return without a manual pump or second AGY notice',async t=>{
 const f=await timedPair(t);
 delete f.p.schedule;
 const posted=new Promise(resolve=>{
   f.p.enqueue=async(id,job)=>{f.posts.push([id,job]);resolve();return true};
 });
 const j=await f.quick();await f.reply(j);
 let timer;
 try{
   await Promise.race([posted,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('wake missing')),3000)})]);
 }finally{clearTimeout(timer)}
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(f.posts,[[f.codex,j.job_id]]);assert.equal(f.sent.length,1);
 assert.equal(f.p.tasks.rows()[0].state,'queued');
});

for(const busy of [false,true])test('AGY lead receives a one-way submission and closes silently, busy='+busy,async t=>{
  const f=make(t);
  f.p.pair.lead='agy';
  f.busy=busy;
  const job=await handoff({topic:'draft',content:'ready',wait_reply_sec:5,pair_code:f.p.revision.slice(-8),if_busy:'background'},f.c);
  assert.equal(job.deliveryOnly,true);
  assert.match(job.instruction,/直接结束本轮.*不要等待/);
  if(busy){
    assert.equal(job.reply_status,'DEFERRED');
    await f.run();assert.equal(f.sent.length,0);
    f.busy=false;
    f.pause();f.restart();f.start();f.p.pair.lead='agy';
    await f.run();
    assert.equal(f.p.tasks.forTurn(job.roomUri,1).state,'finished');
  }else assert.equal(job.job_id,undefined);
  assert.equal(f.sent.length,1);
  const view=await f.g({op:'read',room_uri:job.roomUri});
  assert.match(view.instruction,/主控端（lead=agy）.*已收到.*静默关房.*next_turn="peer"/);
  assert.equal((await f.reply(job,{content:'已收到'})).wake,'silent_ack');
  await f.run();
  assert.equal(f.posts.length,0);
  assert.equal(f.p.tasks?.rows().length??0,0);
});
for(const [lead,background,mode,notify,wakes] of [
  ['agy',false,'read_only',undefined,1],['agy',true,'propose',undefined,1],
  ['agy',true,'done',true,1],['agy',false,'done',true,1],['agy',true,'read_only',false,0],
  ['agy',true,'done',undefined,0],['codex',true,'done',false,0],['codex',true,'done',undefined,1]
])test('reply routing '+[lead,background,mode,notify].join('/'),async t=>{
  const f=make(t);f.p.pair.lead=lead;
  const job=await f.open({background:background||undefined});
  await f.run();
  const content=mode==='done'?'已收到':'这里有2处要改';
  const result=await f.reply(job,{content,mode,next_turn:mode==='done'?'done':'peer',notify_codex:notify});
  assert.equal(result.wake,wakes?'scheduled':'silent_ack');
  await f.run();await f.run();
  assert.equal(f.posts.length,wakes);
  if(wakes){
    const receipt=await f.task('claim',{job_id:f.posts[0][1]});
    assert.equal(receipt.room.messages.at(-1).body,content);
  }else assert.equal(f.p.tasks.rows().length,0);
});

test('silent close wins before a busy peer delivery, including recovery', async t=>{
  const f=make(t);
  f.p.pair.lead='agy';f.busy=true;
  const job=await handoff({topic:'submission',content:'ready'},f.c);
  assert.equal(job.wake,'scheduled');
  assert.equal(f.p.tasks.forTurn(job.roomUri,1).routing,'delivery');
  assert.equal((await f.reply(job)).wake,'silent_ack');
  f.pause();f.restart();f.start();f.busy=false;
  await f.run();
  assert.equal(f.p.tasks.forTurn(job.roomUri,1).state,'finished');
  assert.deepEqual([f.sent.length,f.posts.length],[0,0]);
});

test('a rejected silent reply cannot suppress a later valid Codex receipt',async t=>{
  const f=make(t),job=await f.open();
  await f.run();
  const failed=await f.reply(job,{notify_codex:false,content:'hidden@example.com'});
  assert.equal(failed.status,'BLOCKED_BY_REDACTION_GATE');
  assert.equal((await f.reply(job)).wake,'scheduled');
  await f.run();assert.equal(f.posts.length,1);
});

for(const aged of [true,false])test('delivery becomes a fresh notice without stale metadata, aged='+aged,async t=>{
  const f=make(t);f.p.pair.lead='agy';
  const job=await f.open(aged?{}:{checkpoint:'abcdef0'});
  await f.run();
  const q=f.p.tasks;
  assert.equal(q.forTurn(job.roomUri,1).state,'finished');
  if(aged)q.use(db=>db.prepare('UPDATE jobs SET created=?,changed=? WHERE id=?')
    .run(Date.now()-25*3600000,Date.now()-25*3600000,job.job_id));
  else assert.equal(q.forTurn(job.roomUri,1).checkpoint,'abcdef0');
  const start=Date.now();
  const reply=await f.reply(job,{mode:'read_only',next_turn:'peer',content:'please revise'});
  assert.equal(reply.wake,'scheduled');
  const row=q.forTurn(job.roomUri,1);
  assert.ok(row.created>=start);
  assert.equal(row.checkpoint,null);
  await f.run();await f.run();
  assert.deepEqual(f.posts,[[f.codex,job.job_id]]);
  assert.equal((await f.task('claim',job)).status,'CLAIMED');
});

test('closed delivery survives restart and never queues a Codex return',async t=>{
  const f=make(t);
  const {roomUri:room_uri}=await f.g({op:'open',topic:'work',content:'request'});
  f.busy=true;
  const done=await f.c({op:'send',room_uri,expected_round:1,mode:'done',next_turn:'done',content:'completed'});
  assert.equal(done.wake,'scheduled');
  f.pause();f.restart();f.start();
  await f.run();
  assert.deepEqual(f.sent,[]);
  f.busy=false;
  await f.run();await f.run();
  assert.equal(f.sent.length,1);
  assert.match(f.sent[0],/交付回执.*envoy_read/);
  assert.equal(f.p.tasks.forTurn(room_uri,2).state,'finished');
  assert.deepEqual(f.posts,[]);
});

test('ambiguous closed receipt never retries through the delivery queue',async t=>{
  const f=make(t);
  const {roomUri:room_uri}=await f.g({op:'open',topic:'work',content:'request'});
  f.p.notify=async(id,msg)=>{f.sent.push(msg);throw Error('unknown')};
  const done=await f.c({op:'send',room_uri,expected_round:1,mode:'done',next_turn:'done',content:'completed'});
  assert.equal(done.wake,'manual');
  assert.equal(done.job_id,undefined);
  await f.run();
  assert.equal(f.sent.length,1);
  assert.deepEqual(f.posts,[]);
});

test('pump retires a delivery queued after the matching read',async t=>{
 const f=make(t);
 const {roomUri}=await f.g({op:'open',topic:'task',content:'review'});
 const out=await f.p.engine.send({selfHandle:'codex',roomUri,expectedRound:1,content:'report',mode:'read_only',nextTurn:'peer'});
 await f.g({op:'read',room_uri:roomUri});
 const q=f.p.ensureTasks();
 q.add(out,{},true);
 await f.run();
 assert.equal(q.forTurn(roomUri,2).state,'finished');
 assert.deepEqual(f.sent,[]);
});

test('finishDelivery clears only outbound deliveries through the selected round',t=>{
 const f=make(t),q=f.p.ensureTasks(),roomUri='envoy://local/rm_'+'a'.repeat(24);
 for(const [i,state] of ['new','notifying','waiting','manual_agy','held'].entries()){
   q.add({roomUri,round:i+1},{},true);
   if(i)assert.ok(q.move(q.forTurn(roomUri,i+1),state));
 }
 q.notice(roomUri,6);
 q.add({roomUri:roomUri.replace('aaa','bbb'),round:1},{},true);
 assert.equal(q.finishDelivery(roomUri,6),4);
 assert.deepEqual(q.rows().map(r=>r.state).sort(),['held','new','waiting']);
 assert.equal(q.forTurn(roomUri,6).routing,'notice');
});
