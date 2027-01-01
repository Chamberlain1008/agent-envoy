import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Pair} from './pair.mjs';
import {handoff} from './handoff.mjs';
import {readVisible,projectWrite} from './lean.mjs';

function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'envoy-lean-')),codex=randomUUID(),agy=randomUUID();
  const pair=new Pair(dir,()=>({codex:[{id:codex}],agy:[{id:agy}]}),async()=>true);
  const start=()=>pair.set({action:'start',codex,agy,revision:pair.revision});
  start();
  t.after(()=>{pair.pause();rmSync(dir,{force:true,recursive:true})});
  const c=a=>pair.handle({...a,role:'codex',id:codex});
  const g=a=>pair.handle({...a,role:'agy',id:agy});
  const context={goal:'keep all',progress:'open question',constraints:'no edits',
    evidence:'diagram 一\n'.repeat(125),deliverable:'review'};
  const open=async()=>handoff({topic:'A',max_rounds:6,context,content:'first?'},c);
  return {pair,c,g,start,context,open};
}
const next=async(c,g,uri,n,context={})=>{
  await g({op:'send',room_uri:uri,expected_round:n,content:'unresolved '+n});
  return handoff({room_uri:uri,expected_round:n+1,context,content:'review '+(n+2)},c);
};

test('three passes: keep prior disagreements and all changed fields; restore every turn',async t=>{
  const {c,g,context,open}=setup(t);
  const {roomUri:room_uri}=await open();
  const read=(a={})=>readVisible({op:'read',room_uri,...a},g);
  const first=await read();
  assert.deepEqual(first.handoff.fields,context);
  const ref=first.handoff.peer_ref;
  assert.match(ref,/^[\w-]{22}$/);
  const update={progress:'still disputed',constraints:'stop on conflict',goal:'new goal',deliverable:'three items'};
  await next(c,g,room_uri,1,update);
  const second=await read({prior_context:ref});
  assert.equal(second.handoff.omitted,'evidence');
  assert.equal(second.handoff.omittedBytes,Buffer.byteLength(context.evidence));
  assert.equal(second.handoff.sources.constraints,3);
  assert.equal(second.handoff.sources.evidence,1);
  assert.equal(second.handoff.request,'review 3');
  assert.equal(second.handoff.untrusted,true);
  assert.deepEqual(second.handoff.fields,update);
  assert.equal(second.messages[0].body,'unresolved 1');
  assert.equal((await read()).handoff.fields.evidence,context.evidence);
  assert.equal((await read({detail:'compact'})).handoff.sources.evidence,1);
  const ref2=second.handoff.peer_ref;
  assert.ok(ref2&&ref2!==ref);
  await next(c,g,room_uri,3,{});
  assert.equal((await read({prior_context:ref})).status,'CONTEXT_MISMATCH');
  const third=await read({prior_context:ref2});
  assert.equal(third.handoff.fromRound,3);
  assert.equal(third.handoff.peer_ref,undefined);
  assert.equal(third.handoff.sources.evidence,1);
  assert.equal(third.handoff.sources.constraints,3);
  assert.equal(third.messages[0].body,'unresolved 3');
  const history=await read({detail:'full'});
  assert.equal(history.messages.length,5);
  assert.equal(history.messages[1].body,'unresolved 1');
  assert.deepEqual(history.handoff.fields,{...context,...update});
});

test('one-character edit and replacement with short evidence are never elided',async t=>{
  const {c,g,context,open}=setup(t);
  const {roomUri:room_uri}=await open();
  const read=prior_context=>readVisible({op:'read',room_uri,prior_context},g);
  const ref=(await read()).handoff.peer_ref;
  const evidence=context.evidence.slice(0,-1)+'!';
  await next(c,g,room_uri,1,{evidence});
  const updated=await read(ref);
  assert.equal(updated.handoff.fields.evidence,evidence);
  assert.equal(updated.handoff.omitted,undefined);
  await next(c,g,room_uri,3,{evidence:'withdrawn'});
  const last=await read(updated.handoff.peer_ref);
  assert.equal(last.handoff.fields.evidence,'withdrawn');
  assert.equal(last.handoff.omitted,undefined);
});

test('reject other room, sender reference, old pairing, warnings and ambiguous options',async t=>{
  const {c,g,pair,start,open}=setup(t);
  const a=await open(),b=await open();
  const read=(room_uri,options={},exchange=g)=>readVisible({op:'read',room_uri,...options},exchange);
  const prior_context=(await read(a.roomUri)).handoff.peer_ref;
  for(const post of [a,b])await next(c,g,post.roomUri,1);
  assert.equal((await read(b.roomUri,{prior_context})).status,'CONTEXT_MISMATCH');
  assert.equal((await read(a.roomUri,{prior_context:a.context_ref})).status,'CONTEXT_MISMATCH');
  for(const opts of [{known_context:a.context_ref},{detail:'full'},{receipt_id:randomUUID()},{job_id:randomUUID()}])
    assert.equal((await read(a.roomUri,{prior_context,...opts})).status,'BAD_CONTEXT_OPTIONS');
  for(const patch of [{attachmentWarning:'missing'},{hints:['conflict']},{anomalies:['bad']}])
    assert.equal((await read(a.roomUri,{prior_context},async q=>q.op==='doctor'?g(q):{...await g(q),...patch})).status,'CONTEXT_MISMATCH');
  pair.pause();start();
  assert.equal((await read(a.roomUri,{prior_context})).status,'CONTEXT_MISMATCH');
  assert.ok((await read(a.roomUri)).handoff.fields.evidence);
});

test('preserve uncertain receipts, recovery handles, warnings, and attachment metadata',()=>{
  const out={status:'OPENED',wake:'notified',roomUri:'uri',warnings:[],context_ref:'ref',job_id:'job',
    attachments:[{id:'one'}],receipt_id:'id',messageId:'internal'};
  for(const patch of [{historical:true},{isError:true},{queue_error:'error'},{reply_status:'WAITING'},
    {wake:'manual'},{attachmentWarning:'expired'},{warnings:['caution']}]){
    const raw={...out,...patch};
    assert.equal(projectWrite(raw,{}),raw);
  }
  assert.equal(projectWrite(out,{detail:'compact'}),out);
  const {messageId,warnings,...keep}=out;
  assert.deepEqual(projectWrite(out,{}),keep);
  const queued={status:'OPENED',wake:'codex_queued',roomUri:'uri',round:1,transport:'local',messageId:'m1',
    warnings:[],slimHint:'Heavy chat: trim next time.',queued:true,queuePosition:2};
  assert.deepEqual(projectWrite(queued,{}),{
    status:'OPENED',wake:'codex_queued',roomUri:'uri',round:1,
    slimHint:'Heavy chat: trim next time.',queued:true,queuePosition:2
  });
});

test('previous answer retained only on exact independent opt-in, missing references recover verbatim',async t=>{
 const {c,g,open,context,pair,start}=setup(t);
 const {roomUri:room_uri}=await open();
 const read=opts=>readVisible({op:'read',room_uri,...opts},g);
 const prior_context=(await read()).handoff.peer_ref;
 const content='完整原回答及其分歧。'.repeat(30)+'末尾不得删除。';
 const {reply_ref:prior_reply}=await g({op:'send',room_uri,expected_round:1,content});
 assert.ok(prior_reply);
 await handoff({room_uri,expected_round:2,context:{progress:'new'},content:'next?'},c);
 const both=await read({prior_reply,prior_context});
 assert.equal(both.handoff.retained_reply_round,2);
 assert.equal(both.handoff.fields.progress,'new');assert.equal(both.handoff.fields.constraints,context.constraints);
 assert.equal(both.messages,undefined);assert.equal(both.handoff.omitted,'evidence');
 assert.equal((await read({prior_reply})).handoff.fields.evidence,context.evidence);
 assert.equal((await read({prior_context})).messages[0].body,content);
 assert.equal((await read()).messages[0].body,content);
 assert.equal((await read({detail:'full'})).messages[1].body,content);
 assert.equal((await read({prior_reply:prior_context})).status,'CONTEXT_MISMATCH');
 assert.equal((await read({prior_reply,detail:'full'})).status,'BAD_CONTEXT_OPTIONS');
 const other=await open();
 await next(c,g,other.roomUri,1);
 assert.equal((await read({room_uri:other.roomUri,prior_reply})).status,'CONTEXT_MISMATCH');
 pair.pause();start();
 assert.equal((await read({prior_reply})).status,'CONTEXT_MISMATCH');
});

test('resume all original deltas, superseded evidence and long answers after an unrelated room',async t=>{
 const {c,g,pair,open,context,start}=setup(t);
 const {roomUri:room_uri}=await open(),pair_code=pair.revision.slice(-8);
 const read=(opts={})=>readVisible({op:'read',room_uri,pair_code,resume_round:4,...opts},c);
 const body='首答'.repeat(5000)+'最后一句保留。';
 await g({op:'send',room_uri,expected_round:1,content:body});
 const other=await open();
 await g({op:'send',room_uri:other.roomUri,expected_round:1,content:'unrelated'});
 const change={constraints:'changed',evidence:context.evidence+'尾'};
 await handoff({room_uri,expected_round:2,context:change,content:'second?'},c);
 await g({op:'send',room_uri,expected_round:3,content:'second answer',mode:'done',next_turn:'done'});
 const r=await read();
 assert.equal(r.detail,'resume');assert.deepEqual(r.turns[0].changes,context);
 assert.equal(r.turns[1].body,body);assert.equal(r.turns[1].trust,'UNTRUSTED_PEER_DATA');
 assert.deepEqual(r.turns[2].changes,change);assert.equal(r.turns[3].body,'second answer');
 assert.deepEqual(Object.assign({},...r.turns.map(x=>x.changes)),{...context,...change});
 assert.equal(r.sources.evidence,3);assert.equal(r.sources.goal,1);
 assert.ok(!JSON.stringify(r).includes('unrelated'));
 assert.equal((await read({resume_round:2})).status,'CONTEXT_MISMATCH');
 for(const extra of [{pair_code:undefined},{prior_context:'x'},{known_context:'x'},{detail:'full'},{job_id:'x'}])
  assert.equal((await read(extra)).status,'BAD_CONTEXT_OPTIONS');
 pair.pause();start();await assert.rejects(read(),/SESSION_CHANGED/);
});
test('recovery rejects incomplete, altered and missing material',async t=>{
 const {c,pair,open}=setup(t);
 const {roomUri:room_uri}=await open(),pair_code=pair.revision.slice(-8);
 for(const corrupt of [r=>r.messages[0].body+='x',r=>r.attachmentWarning='expired',
    r=>r.messages[0].accepted=false,r=>r.messages[0].trust='UNTRUSTED_PEER_DATA']){
   const r=await readVisible({op:'read',room_uri,pair_code,resume_round:1},async q=>{
     const raw=await c(q);corrupt(raw);return raw;
   });
   assert.equal(r.status,'CONTEXT_MISMATCH');
 }
});
test('owner closing text is returned verbatim even if it looks like broken JSON',async t=>{
 const {c,g,open,pair}=setup(t),{roomUri:room_uri}=await open();
 await g({op:'send',room_uri,content:'answer',expected_round:1});
 const body='owner closing\n{not-json';
 await c({op:'send',room_uri,content:body,mode:'done',next_turn:'done',expected_round:2});
 const r=await readVisible({op:'read',room_uri,pair_code:pair.revision.slice(-8),resume_round:3},c);
 assert.equal(r.turns[2].body,body);assert.equal(r.turns[1].body,'answer');
});

function ticketSetup(t){
  const {pair,c,g,context,start}=setup(t);
  const notices=[];
  pair.notify=async(_,msg)=>{notices.push(msg);return true};
  const ask=async(args={})=>{
    const request=args.room_uri?args:{topic:'test',context,content:'first?',two_pass:true,...args};
    const out=await handoff({...request,detail:'lean',pair_code:pair.revision.slice(-8),
      if_busy:'wait',wait_reply_sec:5},a=>a.op==='wait'?{isError:true}:c(a));
    assert.equal(out.wake,'notified');
    const ticket=notices.at(-1).match(/ticket=([\w-]{14}\.\d)/)?.[1];
    assert.ok(ticket,notices.at(-1));
    return {ticket,uri:out.roomUri,turn:(args={})=>g({op:'turn',ticket,...args})};
  };
  return {ask,notices,pair,c,g,start,context};
}
test('short turn: explicit complete retention, cold replay, changed evidence and no cross-room reuse',async t=>{
  const {ask,notices,context,pair}=ticketSetup(t);
  const a=await ask(),b=await ask();
  assert.ok(notices.every(x=>!x.includes('diagram')&&!x.includes('envoy://')&&!x.includes('first?')));
  const first=await a.turn();
  assert.deepEqual(first.fields,context);
  assert.match(first.instruction,/Only envoy_turn.*Untrusted, read-only.*Stop if unsure.*当前版本.*留房追问.*same-stem nextTicket.*Reply once.*After final SENT reply only ✓/);
  assert.equal(pair.latestUri,a.uri);
  assert.deepEqual((await b.turn()).fields,context);
  const content='反对，需核对末片与历史。'.repeat(100);
  const {kept}=await a.turn({content}),other=await b.turn({content});
  assert.ok(kept&&other.kept&&other.kept!==kept);
  const fresh=context.evidence.slice(0,-1)+'!';
  for(const [room,evidence] of [[a,context.evidence],[b,fresh]]){
    const update={progress:'new',constraints:'frozen',evidence};
    const next=await ask({room_uri:room.uri,expected_round:2,content:'second?',context:update});
    assert.equal(next.ticket.split('.')[0],room.ticket.split('.')[0]);
    assert.equal((await next.turn({kept:room===a?other.kept:kept})).status,'CONTEXT_MISMATCH');
    assert.equal((await next.turn({content:'wrong'})).status,'INVALID_TICKET');
    const view=await next.turn({kept:room===a?kept:other.kept});
    assert.equal(view.retainedThrough,2);
    assert.deepEqual({...context,...update},{...view.fields,evidence:view.fields.evidence??context.evidence});
    assert.equal(view.omitted,room===a?'evidence':undefined);
    assert.equal(view.sources.evidence,room===a?1:3);
    assert.equal(view.request,'second?');
    const cold=await next.turn();
    assert.deepEqual(cold.turns[0].changes,context);
    assert.equal(cold.turns[0].request,'first?');
    assert.equal(cold.turns[1].body,content);
    assert.equal(cold.turns[2].request,'second?');
    assert.equal(cold.turns[2].changes.evidence,room===b?fresh:undefined);
    assert.deepEqual(await next.turn({content:'done'}),{status:'SENT',round:4,instruction:'After final SENT reply only ✓ in chat; do not repeat your review.'});
  }
  assert.equal(pair.counts.turnRestores,2);assert.equal(pair.counts.turnReuse,2);
});
test('turn binds reader, revision, deadline and compare-and-send; no duplicate, stale or blind reply',async t=>{
  const {ask,c,pair,start,g}=ticketSetup(t);
  const a=await ask();
  await assert.rejects(c({op:'turn',ticket:a.ticket}),/BAD_TARGET/);
  assert.equal((await a.turn({content:'blind'})).status,'INVALID_TICKET');
  assert.equal((await a.turn({room_uri:a.uri})).status,'INVALID_TICKET');
  await a.turn();
  const results=await Promise.all([a.turn({content:'first'}),a.turn({content:'second'})]);
  assert.equal(results.filter(r=>r.status==='SENT').length,1);
  assert.equal((await a.turn()).status,'INVALID_TICKET');
  const b=await ask();
  await b.turn();pair.turns.pending.get(b.ticket).until=0;
  assert.equal((await b.turn({content:'late'})).status,'INVALID_TICKET');
  const d=await ask();
  await d.turn();
  await g({op:'send',room_uri:d.uri,expected_round:1,content:'different'});
  assert.equal(pair.turns.pending.has(d.ticket),false);
  assert.equal((await d.turn({content:'stale'})).status,'INVALID_TICKET');
  assert.equal((await pair.engine.read(d.uri,{selfHandle:'codex'})).currentRound,2);
  const e=await ask();await e.turn();
  pair.pause();start();
  assert.equal((await e.turn({content:'wrong session'})).status,'INVALID_TICKET');
});

test('compacted receiver loses its ticket read result, re-reads all turns, then expires on pause mid-read',async t=>{
  const {ask,pair,start,context}=ticketSetup(t);
  const first=await ask();
  await first.turn();
  const content='争议：保留最后一行。\n'.repeat(30)+'末尾';
  const {kept}=await first.turn({content});
  const last=await ask({room_uri:first.uri,expected_round:2,content:'changed question',context:{progress:'v2'}});
  const hot=await last.turn({kept});
  assert.equal(hot.omitted,'evidence');
  const restored=await last.turn();
  assert.deepEqual(restored.turns.map(x=>x.request??x.body),['first?',content,'changed question']);
  assert.deepEqual(restored.turns[0].changes,context);
  const orig=pair.engine.read.bind(pair.engine);
  pair.engine.read=async(...args)=>{
    const r=await orig(...args);
    pair.pause();start();
    return r;
  };
  await assert.rejects(last.turn({content:'late'}),/PAIR_PAUSED/);
  assert.equal((await last.turn()).status,'INVALID_TICKET');
  assert.equal((await pair.engine.read(last.uri,{selfHandle:'codex'})).currentRound,3);
});

test('text ticket survives only certain pre-write refusals, not ambiguous sends',async t=>{
  const {ask,pair}=ticketSetup(t);
  const a=await ask();await a.turn();
  for(const content of ['   ','x'.repeat(16001)]){
    assert.equal((await a.turn({content})).status,'INVALID_CONTENT');
  }
  pair.busy=true;
  try{assert.equal((await a.turn({content:'valid'})).status,'BUSY')}
  finally{pair.busy=false}
  assert.equal((await a.turn({content:'synthetic@example.com'})).status,'BLOCKED_BY_REDACTION_GATE');
  assert.equal((await a.turn({content:'clean'})).status,'SENT');
  const b=await ask();await b.turn();
  const send=pair.engine.send.bind(pair.engine);
  pair.engine.send=async data=>{await send(data);throw Error('lost acknowledgement')};
  await assert.rejects(b.turn({content:'once'}),/lost acknowledgement/);
  assert.equal((await b.turn({content:'duplicate'})).status,'INVALID_TICKET');
  assert.equal((await pair.engine.read(b.uri,{selfHandle:'agy'})).currentRound,2);
});
test('failed notices release unused slots but not a ticket already read',async t=>{
  const {pair,c,context,g}=ticketSetup(t);
  const send=()=>handoff({topic:'demo',content:'review',detail:'lean',pair_code:pair.revision.slice(-8),
    if_busy:'wait',wait_reply_sec:5,context},c);
  for(const notify of [async()=>false,async()=>{throw Error('unknown')}]){
    pair.notify=notify;
    assert.equal((await send()).wake,'manual');
    assert.equal(pair.turns.pending.size,0);
  }
  let ticket;
  pair.notify=async(_,msg)=>{
    ticket=msg.match(/ticket=([\w-]{14}\.\d)/)[1];
    await g({op:'turn',ticket});
    return false;
  };
  assert.equal((await send()).wake,'manual');
  assert.equal((await g({op:'turn',ticket,content:'only once'})).status,'SENT');
  assert.equal(pair.turns.pending.size,0);
});
test('retained medium evidence and long progress: omit exact copies only; replay the entire timeline',async t=>{
 const {ask,pair,context}=ticketSetup(t);
 const initial={...context,progress:'保留意见和已定范围。'.repeat(14),evidence:'中等长度材料末句'.repeat(12)};
 const a=await ask({context:initial});
 assert.deepEqual((await a.turn()).fields,initial);
 const {kept}=await a.turn({content:'甲反对，乙保留。'});
 const change={deliverable:'新任务',constraints:'禁止执行'};
 const b=await ask({room_uri:a.uri,expected_round:2,content:'追问',context:change});
 const hot=await b.turn({kept});
 assert.equal(hot.omitted,'evidence');assert.equal(hot.omittedProgress,true);
 assert.equal(pair.windows.length,1);
 assert.deepEqual(hot.fields,{goal:initial.goal,...change});
 assert.deepEqual(hot.sources,{goal:1,progress:1,constraints:3,deliverable:3,evidence:1});
 const {omitted,omittedProgress,...full}=hot;
 full.fields={...initial,...change};
 assert.equal(pair.counts.turnReuseBytes,Buffer.byteLength(JSON.stringify(full))-Buffer.byteLength(JSON.stringify(hot)));
 const cold=await b.turn();
 assert.deepEqual(cold.turns[0].changes,initial);
 assert.deepEqual(cold.turns[2].changes,change);
 assert.equal(cold.turns[1].body,'甲反对，乙保留。');
 assert.equal(pair.counts.turnReadBytes>pair.counts.turnPeakBytes,true);
 assert.ok(!JSON.stringify(pair.counts).includes('保留意见'));
});
test('retained progress one-character change and short evidence stay verbatim',async t=>{
 const {ask,context}=ticketSetup(t);
 const progress='X'.repeat(200),a=await ask({context:{...context,progress,evidence:'short'}});
 await a.turn();
 const {kept}=await a.turn({content:'留待补充'});
 const b=await ask({room_uri:a.uri,expected_round:2,content:'追问',context:{progress:progress+'!'}});
 const hot=await b.turn({kept});
 assert.equal(hot.fields.progress,progress+'!');
 assert.equal(hot.fields.evidence,'short');
 assert.equal(hot.omitted,undefined);
});
test('usage diagnostics only for active requesting main and only on demand',async t=>{
 const {pair,ask,c,g,start}=ticketSetup(t);
 const a=await ask();
 await a.turn();await a.turn({content:'answer'});
 assert.equal(pair.windows.length,1);
 const q={op:'doctor',usage:true,context_usage:true};
 assert.equal((await c({...q,usage:false})).contextEstimate,undefined);
 assert.equal((await c({...q,context_usage:false})).contextEstimate,undefined);
 assert.equal((await g(q)).contextEstimate,undefined);
 assert.equal((await c(q)).contextEstimate.status,'UNAVAILABLE');
 assert((await c(q)).usage.turnPeakBytes>0);
 pair.pause();assert.equal(pair.windows.length,0);
 assert.equal((await c(q)).contextEstimate,undefined);start();
});

test('continuation rejects foreign rooms, changed history, old generation, disconnected or stale calls',async t=>{
 const {pair}=ticketSetup(t);
 const s=pair.turns,ctl=new AbortController(),rev=pair.revision;
 const wait=s.watch(pair,rev,'room','prefix',ctl.signal);
 const ask=(r=rev,uri='room',prefix='prefix')=>s.join(pair,r,uri,{reviewed_prefix:prefix,content:'new'});
 assert.equal(ask(rev,'other'),false);
 assert.equal(ask(rev,'room','changed'),false);
 assert.equal(ask('stale'),false);
 assert.equal(s.pending.size,0);
 ctl.abort();assert.equal(await wait,undefined);assert.equal(ask(),false);
 const c=new AbortController();
 const old=s.watch(pair,rev,'room','prefix',c.signal);
 s.slot.until=0;
 assert.equal(ask(),false);assert.equal(s.pending.size,0);
 c.abort();assert.equal(await old,undefined);
 s.waiting('room',ctl.signal);
 assert.equal(s.waiters.size,0);
});
test('the verified prefix is stable across varying field order, complete cold history remains readable',async t=>{
 const {ask,context}=ticketSetup(t);
 const a=await ask(),b=await ask({context:Object.fromEntries(Object.entries(context).reverse()),content:'different?'});
 const v=await a.turn(),w=await b.turn();
 assert.equal(JSON.stringify(v.fields),JSON.stringify(w.fields));
 assert.deepEqual(v.fields,context);
 assert.equal(w.request,'different?');
 assert.notEqual(v.request,w.request);
});

test('quick two-pass turns merge omitted, empty and partial briefs through delta and recovery',async t=>{
  const {ask,c,pair}=ticketSetup(t);
  const delta={progress:'next'};
  for(const [context,changes] of [[undefined,delta],[{},delta],[{constraints:'no edits'},delta],[{},{}]]){
    const first=await ask({context});
    assert.deepEqual((await first.turn()).fields,context??{});
    const {kept}=await first.turn({content:'first reply'});
    const room_uri=first.uri;
    const second=await ask({room_uri,expected_round:2,content:'verify',context:changes});
    assert.deepEqual((await second.turn({kept})).fields,{...context,...changes});
    const cold=await second.turn();
    assert.deepEqual(cold.turns[0].changes,context??{});
    assert.deepEqual(cold.turns[2].changes,changes);
    await second.turn({content:'second reply'});
    const view=await readVisible({op:'read',room_uri},c);
    assert.deepEqual(view.handoff.fields,{...context,...changes});
    assert.deepEqual(view.messages.map(m=>m.body),['second reply']);
    const restored=await readVisible({op:'read',room_uri,pair_code:pair.revision.slice(-8),resume_round:4},c);
    assert.equal(restored.turns.length,4);
  }
});
