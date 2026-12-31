import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {Desk} from './desk.mjs';
import {enqueueDelegate} from './codex-queue.mjs';
import {Registry,editDelegates} from './profiles.mjs';

function fixture(t){
  const dir=fs.mkdtempSync(join(tmpdir(),'delegate-'));
  const c=Array.from({length:5},()=>randomUUID()),g=c.map(()=>randomUUID()),posts=[];
  const list=()=>({codex:c.map(id=>({id,busy:true})),agy:g.map(id=>({id}))});
  const enqueue=(...args)=>enqueueDelegate(...args,(_,argv,opts,done)=>{
    posts.push(argv);done(null,'Queued message test for thread '+argv[2]+'.');
  });
  const start=()=>new Desk(dir,list,async()=>true,undefined,undefined,undefined,undefined,undefined,{panel:true,enqueueDelegate:enqueue});
  const f={dir,c,g,posts,d:start(),file:join(dir,'delegates.sqlite')};
  t.after(async()=>{await f.d.close();fs.rmSync(dir,{recursive:true,force:true})});
  f.set=(action,args)=>f.d.set({action,revision:f.d.revision,...args});
  const [from,to,third]=['Agent','Bench','Other'].map((name,i)=>f.set('create',{name,codex:c[i],agy:g[i],start:true}).selected);
  Object.assign(f,{from,to,third});
  f.route=(action,a=from,b=to)=>f.d.editDelegates({action,from:a,to:b});
  f.route('allow');
  f.call=(i,action,job_id,args={})=>f.d.handle({role:'codex',id:c[i],op:'delegate',action,job_id,...args});
  f.dispatch=(args={})=>f.call(0,'dispatch',undefined,{pair_code:f.d.pairs.get(from).revision.slice(-8),
    to_group:'Bench',topic:'blind check',content:'private task',...args});
  f.deliver=(args={},i=1)=>f.call(i,'deliver',undefined,{pair_code:f.d.pairs.get([from,to,third][i]).revision.slice(-8),
    to_group:'Agent',topic:'private topic',content:'private summary',...args});
  f.complete=(id,args={})=>f.call(1,'complete',id,{content:'private result',outcome:'done',...args});
  f.restart=async()=>{await f.d.close();f.d=start();f.d.autoRestore()};
  f.age=(id,field,ms)=>{
    const db=new DatabaseSync(f.file);
    try{db.prepare('UPDATE jobs SET '+field+'=? WHERE id=?').run(Date.now()-ms,id)}finally{db.close()}
  };
  return f;
}
test('L batch queues locators only, local work never returns a result implicitly',async t=>{
  const f=fixture(t);
  const {job_id:id,status,instruction}=await f.dispatch();
  assert.equal(status,'DELEGATED');assert.match(instruction,/结束本轮/);
  assert.equal(fs.statSync(f.file).mode&0o777,0o600);
  assert.equal(f.d.status().delegationJobs[0].state,'queued_to_peer');
  await assert.rejects(f.complete(id),/STALE_JOB/);
  const a=await f.call(1,'accept',id);
  assert.equal(a.untrustedTask.content,'private task');assert.equal(a.untrusted,true);
  assert.deepEqual(await f.call(1,'accept',id),a);
  const room=await f.d.handle({id:f.c[1],role:'codex',op:'open',topic:'local',content:'independent review'});
  await f.d.handle({id:f.g[1],role:'agy',op:'send',room_uri:room.roomUri,expected_round:1,content:'checked',mode:'done',next_turn:'done'});
  assert.equal(f.posts.length,1);assert.equal(f.d.status().delegationJobs[0].state,'accepted');
  const done=f.complete(id);
  await assert.rejects(f.complete(id),/STALE_JOB/);
  assert.equal((await done).status,'COMPLETED');
  assert.equal(f.posts.length,2);
  for(const [i,action] of ['accept','claim'].entries()){
    const argv=f.posts[i];
    assert.deepEqual(argv.slice(0,4),['queue','--thread',f.c[1-i],'--message']);
    assert.ok(argv[4].includes('action="'+action+'", job_id="'+id+'"'));
    assert.doesNotMatch(argv[4],/private|blind check|\n/);
  }
  assert.doesNotMatch(JSON.stringify(f.d.status()),/private task|private result/);
  assert.match((await f.call(0,'list')).instruction,/回执自动唤醒已在排队.*用户当前明确在询问或催查.*此前唤醒已失败.*最新 pair_code 认领.*否则不急用请勿抢先认领/);
  const claim=await f.call(0,'claim',id);
  assert.equal(claim.untrustedReply,'private result');assert.equal(claim.untrusted,true);
  await assert.rejects(f.call(0,'finish',id,{lease:randomUUID()}),/INVALID_LEASE/);
  assert.equal((await f.call(0,'finish',id,{lease:claim.lease})).status,'FINISHED');
  const late=await f.call(0,'claim',id);
  assert.equal(late.status,'ALREADY_FINISHED');assert.match(late.instruction,/不要只回/);
  assert.equal(f.posts.length,2);
});
test('reload follows persisted delegation through restart, claim and finish',async t=>{
  const f=fixture(t),{job_id:id}=await f.dispatch();
  const blocked=()=>assert.deepEqual(f.d.reloadBlockers().map(g=>g.groupId),[f.from,f.to]);
  await f.restart();
  blocked();
  await f.call(1,'accept',id);
  blocked();
  await f.complete(id);
  blocked();
  const {lease}=await f.call(0,'claim',id);
  blocked();
  await f.call(0,'finish',id,{lease});
  assert.deepEqual(f.d.reloadBlockers(),[]);
});
test('one-way, main only, no forwarding even with another route, pair guard and redaction',async t=>{
  const f=fixture(t);
  await assert.rejects(f.dispatch({pair_code:undefined}),/SESSION_CHANGED/);
  await assert.rejects(f.dispatch({to_group:f.third}),/DELEGATE_DENIED/);
  await assert.rejects(f.call(0,'list',null,{role:'agy',id:f.g[0]}),/NOT_MAIN/);
  const credential=['api_key',randomUUID()].join('='),localPath=join(tmpdir(),'fixture.txt');
  for(const value of [credential,localPath,'a\x00b','a'.repeat(16001)]){
    await assert.rejects(f.dispatch({content:value}),/CHECK_CONTENT/);
    await assert.rejects(f.dispatch({topic:value}),/CHECK_CONTENT/);
  }
  const {job_id:id}=await f.dispatch({allow_peer_agy:false});
  await assert.rejects(f.call(2,'accept',id),/BAD_JOB/);
  assert.match((await f.call(1,'accept',id)).instruction,/禁止转交/);
  f.route('allow',f.to,f.third);
  const pair_code=f.d.pairs.get(f.to).revision.slice(-8);
  for(const to_group of [f.from,f.third])await assert.rejects(f.call(1,'dispatch',null,{to_group,pair_code}),/DELEGATE_HOP_LIMIT/);
  await assert.rejects(f.complete(id,{content:credential}),/CHECK_CONTENT/);
  await assert.rejects(f.complete(id,{missing:[localPath]}),/CHECK_CONTENT/);
  assert.equal(f.posts.length,1);
});
test('cancellation stops late accepts, completions and claims at each phase',async t=>{
  const f=fixture(t);
  for(let i=0;i<3;i++){
    const {job_id:id}=await f.dispatch();
    if(i)await f.call(1,'accept',id);
    if(i===2)await f.complete(id);
    await f.call(0,'cancel',id);
    for(const result of [await f.call(1,'accept',id),await f.complete(id),await f.call(0,'claim',id)]){
      assert.equal(result.status,'CANCELLED');assert.ok(!result.isError);
    }
  }
  assert.equal(f.posts.length,4);
});
test('long execution survives restart, stale reply requires explicit recheck, lease cannot be reused',async t=>{
  const f=fixture(t);
  const {job_id:id}=await f.dispatch();
  await f.call(1,'accept',id);
  f.age(id,'created',3600000);
  await f.restart();await f.complete(id);
  f.age(id,'completed',1800001);
  await f.restart();
  assert.equal((await f.call(0,'claim',id)).status,'HELD');
  const {lease}=await f.call(0,'claim',id,{recheck:true});
  assert.equal((await f.call(0,'hold',id,{lease})).status,'HELD');
  await f.call(0,'claim',id,{recheck:true});
  await assert.rejects(f.call(0,'finish',id,{lease}),/INVALID_LEASE/);
  const next=await f.dispatch();
  f.age(next.job_id,'created',86400001);
  await assert.rejects(f.call(1,'accept',next.job_id),/STALE_JOB/);
  assert.equal(f.posts.length,3);
});
for(const change of ['pause','revoke','offline','replace','remove'])test('old bindings cannot be resurrected by '+change,async t=>{
  const f=fixture(t);
  const {job_id:id}=await f.dispatch();await f.call(1,'accept',id);
  const receipt=await f.deliver();
  if(change==='pause'||change==='remove'){
    f.set('pause',{id:f.from});
    if(change==='remove'){
      f.set('remove',{id:f.from});
      assert.deepEqual(f.d.registry.delegates,[]);
    }else f.set('start',{id:f.from});
  }else if(change==='replace'){
    f.d.editMembers({action:'replace',group:f.from,side:'codex',chat:f.c[3]});
  }else if(change==='offline'){
    await f.d.close();
    const reg=new Registry(f.dir,{panel:true});
    try{for(const action of ['revoke','allow'])editDelegates(reg,{action,from:f.from,to:f.to})}
    finally{reg.releasePanelLock()}
  }else{f.route('revoke');f.route('allow')}
  await f.restart();
  await assert.rejects(f.complete(id),/STALE_JOB/);
  assertCleared(f,receipt.job_id,'expired');
  await assert.rejects(f.call(change==='replace'?3:0,'claim',receipt.job_id),change==='remove'?/NOT_MAIN/:/STALE_JOB/);
  assert.equal(f.posts.length,2);
});
test('partial and needs_user require safe gaps and original checkpoint at both gates',async t=>{
  const f=fixture(t),checkpoint='abc0123';
  for(const outcome of ['partial','needs_user']){
    const {job_id:id}=await f.dispatch({checkpoint});
    await f.call(1,'accept',id);
    await assert.rejects(f.complete(id,{outcome}),/BAD_MISSING/);
    await f.complete(id,{outcome,missing:['second device']});
    await assert.rejects(f.call(0,'claim',id),/CHECKPOINT_REQUIRED/);
    await assert.rejects(f.call(0,'claim',id,{checkpoint:'abc0124'}),/CHECKPOINT_CHANGED/);
    assert.equal((await f.call(0,'claim',id,{checkpoint})).status,'HELD');
    const r=await f.call(0,'claim',id,{checkpoint,recheck:true});
    assert.deepEqual(r.missing,['second device']);assert.equal(r.outcome,outcome);
    await assert.rejects(f.call(0,'finish',id,{lease:r.lease}),/CHECKPOINT_REQUIRED/);
    await assert.rejects(f.call(0,'finish',id,{lease:r.lease,checkpoint:'abcdef0'}),/CHECKPOINT_CHANGED/);
    const {lease}=await f.call(0,'claim',id,{checkpoint,recheck:true});
    assert.equal((await f.call(0,'finish',id,{lease,checkpoint})).status,'FINISHED');
  }
});
test('reject unsafe store and invalid routes',async t=>{
  const f=fixture(t),reg=f.d.registry;
  for(const edges of [[...reg.delegates,...reg.delegates],[{from:f.from,to:f.from}],[{from:f.from,to:randomUUID()}]]){
    assert.throws(()=>reg.commit(reg.groups,reg.recent,edges),/INVALID_DELEGATES/);
  }
  await f.dispatch();
  fs.chmodSync(f.file,0o644);
  await assert.rejects(f.dispatch(),/UNSAFE_DELEGATES/);
  fs.chmodSync(f.file,0o600);fs.linkSync(f.file,f.file+'.link');
  await assert.rejects(f.dispatch(),/UNSAFE_DELEGATES/);
});
test('unconfirmed queue delivery is recoverable, never retried on startup',async t=>{
  const f=fixture(t);
  f.d.enqueueDelegate=async()=>false;
  const {job_id:id,status}=await f.dispatch();
  assert.equal(status,'NOT_DELIVERED');
  await f.call(1,'accept',id);
  assert.equal((await f.complete(id)).delivery,'unconfirmed');
  await f.restart();
  assert.match((await f.call(0,'list')).instruction,/尚未确认/);
  assert.equal((await f.call(0,'claim',id)).status,'CLAIMED');
  assert.equal(f.posts.length,0);
});

function assertCleared(f,id,state){
  const db=new DatabaseSync(f.file,{readOnly:true});
  try{
    const row=db.prepare('SELECT state,task,reply,missing,lease FROM jobs WHERE id=?').get(id);
    assert.deepEqual({...row},{state,task:null,reply:null,missing:null,lease:null});
  }finally{db.close()}
}
test('standalone delivery queues one locator, survives restart and clears all receipt fields',async t=>{
  const f=fixture(t);
  const {job_id:id,status,delivery,pair_code}=await f.deliver();
  assert.equal(status,'DELIVERED');assert.equal(delivery,'queued');
  assert.equal(pair_code,f.d.pairs.get(f.to).revision.slice(-8));
  assert.equal(f.posts.length,1);
  assert.deepEqual(f.posts[0].slice(0,4),['queue','--thread',f.c[0],'--message']);
  assert.ok(f.posts[0][4].includes('action="claim", job_id="'+id+'"'));
  assert.doesNotMatch(f.posts[0][4],/private|\n/);
  await f.restart();
  assert.deepEqual(f.d.reloadBlockers().map(g=>g.groupId),[f.from,f.to]);
  const jobs=f.d.status().delegationJobs;
  assert.doesNotMatch(JSON.stringify(jobs),/private/);
  assert.equal(jobs[0].state,'reply_queued');
  assert.equal(jobs[0].created,jobs[0].accepted);assert.equal(jobs[0].created,jobs[0].completed);
  await assert.rejects(f.call(1,'claim',id),/BAD_JOB/);
  await assert.rejects(f.complete(id),/STALE_JOB/);
  const r=await f.call(0,'claim',id);
  assert.equal(r.kind,'receipt');assert.equal(r.topic,'private topic');
  assert.equal(r.outcome,'done');assert.equal(r.untrusted,true);assert.equal(r.untrustedReply,'private summary');
  assert.match(r.instruction,/不授权.*反向派活.*lease.*总结/);
  await f.call(0,'finish',id,{lease:r.lease});
  assertCleared(f,id,'finished');
  assert.deepEqual(f.d.reloadBlockers(),[]);
  const late=await f.call(0,'claim',id);
  assert.equal(late.status,'ALREADY_FINISHED');assert.match(late.instruction,/不要只回/);
});
test('delivery requires active mains, reverse whitelist, current code and safe fields',async t=>{
  const f=fixture(t);
  f.d.editMembers({action:'add',group:f.to,side:'codex',chat:f.c[3]});
  await assert.rejects(f.deliver({id:f.c[3]}),/DELEGATE_DENIED/);
  await assert.rejects(f.deliver({role:'agy',id:f.g[1]}),/NOT_MAIN/);
  await assert.rejects(f.deliver({to_group:f.to},0),/DELEGATE_DENIED/);
  await assert.rejects(f.deliver({},2),/DELEGATE_DENIED/);
  await assert.rejects(f.deliver({pair_code:'stale'}),/SESSION_CHANGED/);
  const secret=['api_key',randomUUID()].join('=');
  for(const args of [{topic:secret},{content:secret},{missing:[secret]},{topic:'x'.repeat(101)},
    {topic:undefined},{content:''},{content:'x'.repeat(16001)},{missing:['x'.repeat(257)]}]){
    await assert.rejects(f.deliver(args),/CHECK_CONTENT/);
  }
  for(const args of [{missing:Array(13).fill('x')},{missing:null},{outcome:'partial'},{outcome:'needs_user',missing:[]}]){
    await assert.rejects(f.deliver(args),/BAD_MISSING/);
  }
  await assert.rejects(f.deliver({checkpoint:'abcdefg'}),/BAD_CHECKPOINT/);
  await assert.rejects(f.deliver({outcome:null}),/BAD_OUTCOME/);
  f.set('pause',{id:f.from});
  await assert.rejects(f.deliver(),/PAIR_PAUSED/);
  f.set('start',{id:f.from});f.set('pause',{id:f.to});
  await assert.rejects(f.deliver(),/PAIR_PAUSED/);
  assert.equal(f.posts.length,0);
});
test('receipt quota counts queued, claimed and held per edge until cancellation',async t=>{
  const f=fixture(t);
  f.route('allow',f.third,f.to);
  const ids=[];
  for(let i=0;i<8;i++)ids.push((await f.deliver()).job_id);
  await f.call(0,'claim',ids[0]);
  f.age(ids[1],'completed',1800001);
  assert.equal((await f.call(0,'claim',ids[1])).status,'HELD');
  assert.equal((await f.call(0,'claim',ids[1],{recheck:true})).kind,'receipt');
  f.age(ids[1],'claimed',1800001);
  await assert.rejects(f.deliver(),/TOO_MANY_RECEIPTS/);
  assert.equal((await f.deliver({to_group:f.third})).status,'DELIVERED');
  await f.call(0,'cancel',ids[0]);
  assertCleared(f,ids[0],'cancelled');
  assert.equal((await f.call(0,'claim',ids[0])).status,'CANCELLED');
  assert.equal((await f.deliver()).status,'DELIVERED');
});
test('unconfirmed receipt is recoverable with both checkpoint gates',async t=>{
  const f=fixture(t),checkpoint='ABC0123',missing=['device check'];
  f.d.enqueueDelegate=async()=>false;
  const {job_id:id,status}=await f.deliver({checkpoint,outcome:'partial',missing});
  assert.equal(status,'NOT_DELIVERED');
  await f.restart();
  const list=await f.call(0,'list');
  assert.equal(list.jobs[0].notified,0);assert.equal(list.jobs[0].id,id);
  assert.match(list.instruction,/尚未确认/);
  await assert.rejects(f.call(0,'claim',id),/CHECKPOINT_REQUIRED/);
  const r=await f.call(0,'claim',id,{checkpoint});
  assert.deepEqual(r.missing,missing);assert.equal(r.outcome,'partial');
  await assert.rejects(f.call(0,'finish',id,{lease:r.lease,checkpoint:'abc0124'}),/CHECKPOINT_CHANGED/);
  assert.equal((await f.call(0,'claim',id,{checkpoint})).status,'HELD');
  const {lease}=await f.call(0,'claim',id,{checkpoint,recheck:true});
  assert.equal((await f.call(0,'finish',id,{checkpoint,lease})).status,'FINISHED');
});

function withHelpers(t){
  const f=fixture(t);
  for(const chat of f.c.slice(3))f.d.editMembers({action:'add',group:f.to,side:'codex',chat});
  f.submit=(i=3,args={})=>f.call(i,'deliver',undefined,{topic:'review',content:'private summary',...args});
  f.doctor=i=>f.d.handle({role:'codex',id:f.c[i],op:'doctor'});
  return f;
}
test('helper scope, parent selection, private list and lifecycle across restart',async t=>{
  const f=withHelpers(t);
  const {from,to,third}=f;
  await f.dispatch();
  assert.equal((await f.submit(1)).status,'DELIVERED');
  await assert.rejects(f.submit(0),/DELEGATE_DENIED/);
  const doctor=await f.doctor(3);
  assert.equal(doctor.status,'HELPER');
  assert.deepEqual(doctor.deliverTargets,[{groupId:to,groupName:'Bench',relation:'own_main',active:true}]);
  assert.deepEqual((await f.doctor(1)).deliverTargets,[{groupId:from,groupName:'Agent',relation:'delegate_parent',active:true}]);
  f.route('allow',third,to);
  const multiple=await f.submit(1);
  assert.equal(multiple.status,'AMBIGUOUS_TARGET');
  assert.deepEqual(multiple.candidates,(await f.doctor(1)).deliverTargets.map(({groupId,groupName})=>({groupId,groupName})));
  assert.equal(multiple.candidates.length,2);
  for(const to_group of [from,third,'Agent','Other','unknown'])await assert.rejects(f.submit(3,{to_group}),/DELEGATE_DENIED/);
  await assert.rejects(f.submit(3,{pair_code:'stale'}),/SESSION_CHANGED/);
  await f.submit(4,{to_group:'Bench'});
  const {job_id:id,status}=await f.submit();
  assert.equal(status,'DELIVERED');
  assert.equal(f.posts.at(-1)[2],f.c[1]);
  for(const action of ['dispatch','accept','complete','claim','finish','hold','cancel'])
    await assert.rejects(f.call(3,action,id),/NOT_MAIN/);
  await f.restart();
  const own=(await f.call(3,'list')).jobs;
  assert.deepEqual(own.map(j=>j.id),[id]);
  assert.doesNotMatch(JSON.stringify(own),/private/);
  const main=(await f.call(1,'list')).jobs.find(j=>j.id===id);
  assert.equal(main.kind,'helper_receipt');assert.equal(main.helperId,f.c[3]);
  const claim=await f.call(1,'claim',id);
  assert.equal(claim.kind,'helper_receipt');assert.equal(claim.helperId,f.c[3]);
  assert.equal(claim.untrusted,true);
  await f.call(1,'finish',id,{lease:claim.lease});
  assertCleared(f,id,'finished');
  assert.deepEqual((await f.call(3,'list')).jobs,[]);
});
test('unconfirmed helper receipt is recoverable, blocked through hold and erased on timeout',async t=>{
  const f=withHelpers(t);
  f.d.enqueueDelegate=async()=>false;
  const {job_id:id,status}=await f.submit();
  assert.equal(status,'NOT_DELIVERED');
  const blocked=()=>assert.deepEqual(f.d.reloadBlockers().map(g=>g.kinds),[['helper_receipt']]);
  blocked();
  assert.equal((await f.call(1,'list')).jobs[0].id,id);
  const {lease}=await f.call(1,'claim',id);
  blocked();
  await f.call(1,'hold',id,{lease});blocked();
  f.age(id,'claimed',1800001);
  await assert.rejects(f.call(1,'claim',id,{recheck:true}),/STALE_JOB/);
  assertCleared(f,id,'expired');
  assert.deepEqual(f.d.reloadBlockers(),[]);
});
test('helper quota is independent and removal revokes only that helper',async t=>{
  const f=withHelpers(t),ids=[];
  for(let i=0;i<8;i++)ids.push((await f.submit()).job_id);
  await assert.rejects(f.submit(),/TOO_MANY_RECEIPTS/);
  const other=await f.submit(4);
  await f.call(1,'cancel',ids[0]);assertCleared(f,ids.shift(),'cancelled');
  await f.call(1,'claim',ids[0]);
  f.d.editMembers({action:'remove',group:f.to,side:'codex',chat:f.c[3]});
  for(const id of ids)assertCleared(f,id,'expired');
  assert.equal((await f.call(1,'claim',other.job_id)).kind,'helper_receipt');
  f.set('pause',{id:f.to});assertCleared(f,other.job_id,'expired');
  f.set('remove',{id:f.to});assertCleared(f,other.job_id,'expired');
});
test('rotating Main revokes helper receipts and erases their lease',async t=>{
  const f=fixture(t);
  f.d.editMembers({action:'add',group:f.to,side:'codex',chat:f.c[3]});
  const {job_id:id}=await f.call(3,'deliver',undefined,{topic:'review',content:'checked'});
  await f.call(1,'claim',id);
  f.d.editMembers({action:'replace',group:f.to,side:'codex',chat:f.c[4]});
  assertCleared(f,id,'expired');
});

test('v0.5.2/3 journal retains old dispatch alongside helper receipt without migration',async t=>{
  const f=withHelpers(t),id=randomUUID();
  const [a,b]=[f.from,f.to].map(key=>f.d.pairs.get(key).pair);
  fs.closeSync(fs.openSync(f.file,'wx',0o600));
  const db=new DatabaseSync(f.file);
  try{
    db.exec(`CREATE TABLE jobs(
      id TEXT PRIMARY KEY, fromGroupId TEXT, toGroupId TEXT, fromMain TEXT, toMain TEXT,
      fromKey TEXT, toKey TEXT, state TEXT, created INTEGER, accepted INTEGER, completed INTEGER,
      task TEXT, checkpoint TEXT, outcome TEXT, reply TEXT, missing TEXT, lease TEXT, claimed INTEGER, notified INTEGER DEFAULT 0
    ) STRICT;`);
    db.prepare(`INSERT INTO jobs(id,fromGroupId,toGroupId,fromMain,toMain,fromKey,toKey,state,created,task)
      VALUES(?,?,?,?,?,?,?,'queued_to_peer',?,?)`).run(id,a.id,b.id,a.codex,b.codex,a.key,b.key,Date.now(),
        JSON.stringify({topic:'legacy',content:'review',allow_peer_agy:false}));
    const version=()=>db.prepare('PRAGMA schema_version').get().schema_version;
    const before=version();
    await f.restart();
    const receipt=await f.submit();
    assert.equal((await f.call(1,'accept',id)).untrustedTask.topic,'legacy');
    assert.equal((await f.call(1,'claim',receipt.job_id)).kind,'helper_receipt');
    assert.equal(version(),before);
  }finally{db.close()}
});
