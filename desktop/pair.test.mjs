import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync, renameSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pair } from './pair.mjs';
import { caller,hasConfiguredHelpers } from './client.mjs';

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'envoy-pair-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const [codex,agy,other,worker]=Array.from({length:4},()=>randomUUID());
  const list=()=>({codex:[{id:codex},{id:other}],agy:[{id:agy},{id:worker}]});
  const sent=[];
  const notify=async(id,text)=>{sent.push({id,text});return true};
  const pair=new Pair(dir,list,notify);
  const start=(c=codex)=>pair.set({action:'start',revision:pair.revision,codex:c,agy});
  const pause=()=>pair.set({action:'pause',revision:pair.revision});
  const c=(op,a={})=>pair.handle({role:'codex',id:codex,op,...a});
  const g=(op,a={})=>pair.handle({role:'agy',id:agy,op,...a});
  const ping={topic:'ping only',content:'PING abc45678'};
  return {pair,dir,list,notify,codex,agy,other,worker,sent,start,pause,c,g,ping};
}
test('doctor reports paired numeric context only and tolerates unavailable hosts',async t=>{
  const {pair,c,g,start,other}=fixture(t);start();
  const self={unit:'tokens',value:10,level:'light'},peer={unit:'steps',value:1000,level:'heavy'};
  pair.available=(role,id)=>({id,title:'private title',path:'/private/path',context:role==='agy'?peer:self});
  const lookup=t.mock.method(pair,'lookup');
  const preflight=await c('doctor',{includeContext:false});
  assert.equal(preflight.status,'READY');
  assert.equal(preflight.context,undefined);
  assert.equal(preflight.contextHint,undefined);
  assert.equal(lookup.mock.callCount(),0);
  const info=await c('doctor');
  assert.equal(lookup.mock.callCount(),2);
  assert.deepEqual(info.context,{self,peer});
  assert.equal(info.contextHint,'当前对话上下文偏重：默认省略 context（不重复填 goal/progress/constraints/deliverable），超过约 1000 字长文案改走 file 只读切片，只传本轮核心问题。');
  assert.doesNotMatch(JSON.stringify(info),/private/);
  assert.deepEqual((await g('doctor')).context,{self:peer,peer:self});
  assert.equal((await c('doctor',{id:other})).context,undefined);
  pair.available=role=>{if(role==='agy')throw Error('locked');return {context:self}};
  assert.equal((await c('doctor')).contextHint,undefined);
  self.cold=true;
  assert.ok((await g('doctor')).contextHint);
  pair.available=()=>{throw Error('locked')};
  const missing=await c('doctor');
  assert.equal(missing.status,'READY');
  assert.equal(missing.context,undefined);
});
test('paused, one main per host, deny missing and wrong identity, no implicit replacement',async t=>{
  const {pair,c,g,start,ping,other,worker}=fixture(t);
  await assert.rejects(c('open',ping),/PAIR_PAUSED/);
  const stale=pair.revision;start();
  assert.throws(()=>pair.set({action:'pause',revision:stale}),/STALE_PANEL/);
  assert.throws(()=>start(other),/PAUSE_FIRST/);
  for(const id of [undefined,other,worker,'codex'])await assert.rejects(c('open',{...ping,id}),/NOT_MAIN/);
  await assert.rejects(g('read',{id:worker,room_uri:'envoy://local/inbox'}),/NOT_MAIN/);
  await assert.rejects(c('open',{...ping,target:'worker'}),/BAD_TARGET/);
  await assert.rejects(c('open',{...ping,transport:'feishu'}),/BAD_TARGET/);
  await assert.rejects(g('read',{room_uri:'github://demo/1'}),/INVALID_ROOM/);
  assert.equal((await c('open',{...ping,content:'test@example.org'})).isError,true);
});
test('real local store round trip, wake contains no body, no duplicate notification',async t=>{
  const {c,g,start,ping,sent,agy}=fixture(t);start();
  const {roomUri:room_uri,wake}=await c('open',ping);
  assert.equal(wake,'notified');assert.equal(sent.length,1);assert.equal(sent[0].id,agy);
  assert.ok(sent[0].text.includes(room_uri)&&!sent[0].text.includes(ping.content));
  assert.equal((await g('read',{room_uri})).messages[0].body,ping.content);
  const reply={room_uri,content:'PONG abc45678',mode:'done',next_turn:'done'};
  await assert.rejects(g('send',reply),/ROUND_REQUIRED/);
  assert.ok((await g('send',{...reply,expected_round:2})).isError);
  assert.equal((await g('send',{...reply,expected_round:1})).status,'SENT');
  const r=await c('wait',{room_uri,after_round:1,timeout_sec:5});
  assert.equal(r.status,'DONE');assert.equal(r.room.messages[1].body,reply.content);
  assert.equal(sent.length,1);assert.ok((await g('send',{...reply,expected_round:1})).isError);
});
test('revision revokes pending reads, swap isolates old history, restart paused',async t=>{
  const {c,g,start,pause,other,ping,pair,dir,list,notify}=fixture(t);start();
  const {roomUri:room_uri}=await c('open',ping);
  const read=g('read',{room_uri});pause();start(other);
  await assert.rejects(read,/PAIR_PAUSED/);
  await assert.rejects(c('read',{room_uri}),/NOT_MAIN/);
  await assert.rejects(g('read',{room_uri}));
  assert.equal((await g('read',{room_uri:'envoy://local/inbox'})).status,'INBOX_EMPTY');
  const next=new Pair(dir,list,notify);
  assert.deepEqual(next.status().selected,pair.status().selected);assert.equal(next.active,false);
});
test('internal one-time reply cannot cross apps or send into paired room',async t=>{
  const {start,g,c,worker,other,sent,pause,pair}=fixture(t);start();
  await assert.rejects(g('consult',{target:worker,content:'review'}),/INVALID_COLLEAGUE/);
  pair.helpers.agy=[worker];
  const {ticket}=await g('consult',{target:worker,content:'review'});
  assert.equal(sent.length,1);assert.equal(sent[0].id,worker);
  assert.equal((await g('note',{ticket,id:worker})).untrustedQuestion,'review');
  await assert.rejects(c('note',{ticket,id:other}),/INVALID_TICKET/);
  await assert.rejects(g('send',{id:worker}),/NOT_MAIN/);
  await g('note',{ticket,id:worker,content:'suggestion'});
  await assert.rejects(g('note',{ticket,id:worker,content:'dup'}),/NOT_RECIPIENT/);
  assert.equal((await g('note',{ticket})).untrustedReply,'suggestion');
  assert.equal(sent.length,1);pause();await assert.rejects(g('note',{ticket}),/INVALID_TICKET/);
});
test('MCP identity only from host',()=>{
  const id=randomUUID();assert.equal(caller('agy',{'antigravity.google/root_conversation_id':id}),id);
  assert.equal(caller('agy',{id},{CODEX_THREAD_ID:id}),undefined);
  assert.equal(caller('agy',null),undefined);
  assert.equal(caller('agy',{'antigravity.google/root_conversation_id':'wrong'}),undefined);
  assert.equal(caller('agy',{'antigravity.google/root_conversation_id':[id]}),undefined);
  assert.equal(caller('codex',{id},{}),undefined);
  assert.equal(caller('codex',{threadId:id},{}),id);
  assert.equal(caller('codex',{threadId:id},{CODEX_THREAD_ID:id}),id);
  assert.equal(caller('codex',{threadId:id},{CODEX_THREAD_ID:randomUUID()}),undefined);
  assert.equal(caller('codex',{threadId:'invalid'},{CODEX_THREAD_ID:id}),undefined);
  assert.equal(caller('codex',{}, {CODEX_THREAD_ID:id}),id);
});
test('unavailable or busy AGY preserves the task and never notifies another chat',async t=>{
 const {pair,c,g,ping,start,list,sent}=fixture(t);start();
 pair.list=()=>({...list(),agy:list().agy.map(r=>({...r,busy:true}))});
 const {roomUri,wake}=await c('open',ping);
 assert.equal(wake,'manual');assert.equal(sent.length,0);
 assert.equal((await g('read',{room_uri:roomUri})).currentRound,1);
});
test('AGY can initiate without silently resuming an arbitrary Codex conversation',async t=>{
 const {g,c,start,ping,sent}=fixture(t);start();
 const {roomUri,wake}=await g('open',ping);
 assert.equal(wake,'codex_read_or_wait');assert.equal(sent.length,0);
 assert.equal((await c('read',{room_uri:'envoy://local/inbox'})).roomUri,roomUri);
});
test('one challenge per active session, mismatch never verifies, restart cannot reuse proof',async t=>{
  const {start,pause,c,g,sent,pair}=fixture(t);start();
  await assert.rejects(g('selftest'),/BAD_TARGET/);
  for(const good of [false,true]){
    const {roomUri:room_uri,status}=await c('selftest');
    assert.equal(status,'PENDING');
    assert.equal((await c('selftest')).roomUri,room_uri);
    assert.equal(sent.length,good?2:1);
    const view=await g('read',{room_uri});
    assert.match(view.instruction,/Exact PING .*8 hex: reply PONG with same digits/);
    const ping=view.messages[0].body;
    assert.match(ping,/^PING [0-9a-f]{8}$/);
    const ack=await g('send',{room_uri,expected_round:1,content:good?ping.replace('PING','PONG'):'PONG wrong',mode:'done',next_turn:'done'});
    assert.match(ack.instruction,/After final SENT reply only ✓ in chat; do not repeat your review/);
    assert.equal((await c('selftest')).status,good?'VERIFIED':'MISMATCH');
    await c('selftest');
    assert.equal(pair.events.filter(e=>e.kind==='verified').length,good?1:0);
    pause();await assert.rejects(c('selftest'),/PAIR_PAUSED/);start();
  }
});

test('doctor locates only active pair metadata, skipping preflights and recovering from disk',async t=>{
  const {pair,c,g,start,pause,ping,other,dir}=fixture(t);start();
  assert.equal((await c('doctor')).activeWork,undefined);
  const {roomUri}=await c('open',ping);
  const latest={roomUri,topic:ping.topic,currentRound:1,maxRounds:4,latestMode:'read_only',nextTurn:'peer'};
  const spy=t.mock.method(pair,'activeWork');
  assert.equal((await c('doctor',{includeContext:false})).activeWork,undefined);
  assert.equal(spy.mock.callCount(),0);
  assert.deepEqual((await g('doctor')).activeWork,{latestRoom:latest});
  await c('open',{...ping,topic:'another'});
  await g('read',{room_uri:roomUri});
  assert.deepEqual((await c('doctor')).activeWork.latestRoom,latest);
  await g('send',{room_uri:roomUri,expected_round:1,mode:'done',next_turn:'done',content:'private reply'});
  Object.assign(latest,{currentRound:2,latestMode:'done',nextTurn:'done'});
  assert.deepEqual((await c('doctor')).activeWork,{latestRoom:latest});
  pause();start();
  assert.deepEqual((await c('doctor')).activeWork,{latestRoom:latest});
  const messages=join(dir,pair.pair.key,'rooms',roomUri.split('/').at(-1),'messages');
  rmSync(join(messages,'000002.json'));
  writeFileSync(join(messages,'000002.json'),'invalid private content',{mode:0o600});
  assert.doesNotMatch(JSON.stringify(await c('doctor')),/private|PING/);
  pause();start(other);
  assert.equal((await g('doctor')).activeWork,undefined);
});

test('helper tools follow private registry or explicit overrides',t=>{
  const {dir}=fixture(t),path=join(dir,'groups.json');
  assert.equal(hasConfiguredHelpers(dir,{}),false);
  assert.equal(hasConfiguredHelpers(dir,{ENVOY_MCP_HELPERS:'1'}),true);
  const save=helpers=>writeFileSync(path,JSON.stringify({groups:[null,{helpers}]}),{mode:0o600});
  save({agy:[],codex:'wrong'});
  assert.equal(hasConfiguredHelpers(dir,{}),false);
  for(const role of ['codex','agy']){
    save({[role]:[randomUUID()]});
    assert.equal(hasConfiguredHelpers(dir,{}),true);
    assert.equal(hasConfiguredHelpers(dir,{ENVOY_MCP_HELPERS:'0'}),false);
  }
  chmodSync(path,0o644);
  assert.equal(hasConfiguredHelpers(dir,{}),false);
  chmodSync(path,0o600);
  writeFileSync(path,readFileSync(path,'utf8')+' '.repeat(512*1024));
  assert.equal(hasConfiguredHelpers(dir,{}),false);
  save({agy:['helper']});
  renameSync(path,path+'.bak');symlinkSync(path+'.bak',path);
  assert.equal(hasConfiguredHelpers(dir,{}),false);
});

test('roomLocator accepts valid R2 opener done closure and rejects non-done opener R2',async t=>{
  const {pair,c,start,pause,ping,dir}=fixture(t);start();
  const {roomUri}=await c('open',ping);
  const notify=t.mock.method(pair,'notify');
  const closed=await c('send',{room_uri:roomUri,expected_round:1,mode:'done',next_turn:'done',content:'withdrawn'});
  assert.equal(notify.mock.callCount(),0);
  assert.equal(closed.wake,undefined);
  assert.equal(closed.status,'SENT');
  assert.equal(closed.round,2);
  pause();start();
  assert.deepEqual((await c('doctor')).activeWork.latestRoom,{
    roomUri,topic:ping.topic,currentRound:2,maxRounds:4,latestMode:'done',nextTurn:'done'
  });

  const messages=join(dir,pair.pair.key,'rooms',roomUri.split('/').at(-1),'messages');
  const badPath=join(messages,'000002.json');
  const badRecord=JSON.parse(readFileSync(badPath,'utf8'));
  badRecord.text=badRecord.text.replace('mode:done | from:codex | next:done','mode:read_only | from:codex | next:peer');
  writeFileSync(badPath,JSON.stringify(badRecord),{mode:0o600});
  pause();start();
  assert.equal((await c('doctor')).activeWork,undefined);
});

test('heavy-chat slimHint is non-blocking and triggers only when a host is heavy with bloated context or inline text without file',async t=>{
  const {pair,c,g,start,dir}=fixture(t);start();
  const {handoff}=await import('./handoff.mjs');
  const {mkdirSync}=await import('node:fs');
  const outbox=join(dir,'outbox');
  mkdirSync(outbox,{mode:0o700});
  const light={unit:'tokens',value:100,level:'light'};
  const medium={unit:'steps',value:300,level:'medium'};
  const heavy={unit:'steps',value:1200,level:'heavy'};
  const coldLight={unit:'tokens',value:100,level:'light',cold:true};
  let hostLevels={codex:light,agy:light};
  pair.available=(role,id)=>({id,context:hostLevels[role]});
  const expected='Heavy chat: next time omit shared context fields and stage long (>1500 char) specs as read-only file attachments.';
  const ctx3={goal:'g',progress:'p',constraints:'c'};
  const ctx2={goal:'g',progress:'p'};

  // Light chat: never emits slimHint even with >=3 context fields or >1500 inline chars.
  const lightBloated=await handoff({topic:'light',content:'a'.repeat(1600),context:ctx3},a=>c(a.op,a));
  assert.equal(lightBloated.status,'OPENED');
  assert.equal(lightBloated.slimHint,undefined);

  // Medium or cold-only chat: never emits slimHint.
  hostLevels={codex:medium,agy:coldLight};
  const medBloated=await handoff({topic:'med',content:'a'.repeat(1600),context:ctx3},a=>c(a.op,a));
  assert.equal(medBloated.status,'OPENED');
  assert.equal(medBloated.slimHint,undefined);

  // Peer heavy (self light) + 3 context fields -> emits non-blocking slimHint.
  hostLevels={codex:light,agy:heavy};
  const heavyCtx=await handoff({topic:'hctx',content:'short',context:ctx3},a=>c(a.op,a));
  assert.equal(heavyCtx.status,'OPENED');
  assert.equal(heavyCtx.slimHint,expected);

  // Self heavy (peer light) + >1500 inline chars without file -> emits non-blocking slimHint.
  const heavyInline=await handoff({topic:'hinline',content:'q'.repeat(1501),context:ctx2},a=>g(a.op,a));
  assert.equal(heavyInline.status,'OPENED');
  assert.equal(heavyInline.slimHint,expected);

  // Heavy + <=1500 chars and <3 fields -> no slimHint.
  const heavyLean=await handoff({topic:'hlean',content:'q'.repeat(1500),context:ctx2},a=>g(a.op,a));
  assert.equal(heavyLean.status,'OPENED');
  assert.equal(heavyLean.slimHint,undefined);

  // Heavy + >1500 chars WITH file attachment and <3 fields -> no slimHint.
  const raw='long spec '.repeat(160);
  const tag=(await import('node:crypto')).createHash('sha256').update(Buffer.from(raw)).digest('hex').slice(0,16);
  const heavyFile=await handoff({topic:'hfile',content:'q'.repeat(1501)+'\n[Envoy file '+tag+' · use verified attachments only]',context:ctx2},
    a=>a.op==='open'?c('open',{...a,scope:pair.revision,file_data:Buffer.from(raw).toString('base64'),file_kind:'md'}):c(a.op,a));
  assert.equal(heavyFile.status,'OPENED');
  assert.equal(heavyFile.slimHint,undefined);

  // Standalone Pair without available adapter still detects heavy context via list().
  pair.available=undefined;
  pair.list=()=>({codex:[{id:pair.pair.codex,context:heavy}],agy:[{id:pair.pair.agy,context:light}]});
  const listHeavy=await handoff({topic:'listheavy',content:'short',context:ctx3},a=>c(a.op,a));
  assert.equal(listHeavy.status,'OPENED');
  assert.equal(listHeavy.slimHint,expected);
});

test('default preview keeps text turns quick and routes browser requests to bounded rooms',async t=>{
  const {handoff}=await import('./handoff.mjs');
  const {pair,start,c,g,sent}=fixture(t);start();
  const ask=content=>handoff({topic:'review',content,detail:'lean',if_busy:'wait',wait_reply_sec:5,
    pair_code:pair.revision.slice(-8),context:{goal:'g',progress:'p',constraints:'c',deliverable:'d'}},
    a=>a.op==='wait'?{status:'WAITING_FOR_PEER',room:{roomUri:a.room_uri}}:c(a.op,a));
  await ask('评审这段文字');
  assert.match(sent[0].text,/envoy_turn/);
  for(const request of ['http://127.0.0.1:3000','localhost:4000','http://[::1]:3000','请浏览器试玩','check the preview']){
    const room=await ask(request);
    assert.match(sent.at(-1).text,/envoy_read/);
    const result=await g('read',{room_uri:room.roomUri});
    assert.match(result.instruction,/only on explicit loopback HTTP URLs.*48773.*Never run shell commands or read local disk/);
    assert.equal(result.peerAccess.writesAllowed,false);
  }
});
