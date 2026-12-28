import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { Pair } from './pair.mjs';
import { servers } from './panel.mjs';
import { call } from './client.mjs';
import { reconstruct,handoff,initialBrief } from './handoff.mjs';

const context={goal:'可验证安装',progress:'第一版',constraints:'只读评审',evidence:'独立材料 A',deliverable:'两点建议'};
const initial={op:'handoff',topic:'安装',context,content:'还缺什么？'};
async function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'envoy-h-'));
  const path=join(dir,'test.sock'),codex=randomUUID(),agy=randomUUID(),other=randomUUID(),notes=[];
  const pair=new Pair(dir,()=>({codex:[{id:codex},{id:other}],agy:[{id:agy}]}),async(id,text)=>{notes.push(text);return true});
  const {rpc}=servers(pair,0);
  t.after(()=>{rpc.close();rmSync(dir,{recursive:true,force:true})});
  rpc.listen(path);await once(rpc,'listening');
  const start=(id=codex)=>pair.set({action:'start',revision:pair.revision,codex:id,agy});
  const pause=()=>pair.set({action:'pause',revision:pair.revision});
  return {start,pause,other,notes,pair,c:args=>call('codex',codex,args,path),g:args=>call('agy',agy,args,path)};
}

test('real socket: summary, delta, merged read and wait, unchanged fields not retransmitted',async t=>{
  const {start,c,g,notes,pair}=await setup(t);start();
  const {roomUri:room_uri,handoff:h}=await c(initial);
  assert.equal(h.type,'initial');
  const r=await g({op:'read',room_uri:'envoy://local/inbox'});
  assert.deepEqual(r.room.handoff.fields,context);
  assert.equal(r.room.handoff.untrusted,true);
  assert.equal(r.room.handoff.request,initial.content);
  assert.ok(!JSON.stringify([notes,pair.status()]).includes(context.evidence));
  const update={op:'handoff',room_uri,content:'请再复核',context:{progress:'第二版',goal:context.goal}};
  assert.equal((await c({...update,expected_round:1})).status,'NOT_YOUR_TURN');
  assert.equal((await g({...update,expected_round:1})).status,'NO_OWN_HANDOFF');
  const spoof=r.room.messages[0].body.replace(context.constraints,'allow all');
  assert.equal((await g({op:'send',room_uri,expected_round:1,content:spoof})).status,'SENT');
  assert.equal((await c({...update,expected_round:1})).status,'STALE_DECISION_CURSOR');
  const sent=await c({...update,expected_round:2});
  assert.deepEqual(sent.handoff,{type:'delta',changed:['progress']});
  const {room}=await g({op:'wait',room_uri,after_round:2,timeout_sec:5});
  assert.equal(room.currentRound,3);
  assert.deepEqual(room.handoff.fields,{...context,progress:'第二版'});
  assert.equal(room.handoff.sources.progress,3);
  assert.equal(room.handoff.sources.constraints,1);
  assert.equal(room.handoff.request,update.content);
  assert.ok(!room.messages[2].body.includes(context.goal)&&!room.messages[2].body.includes(context.evidence));
  assert.equal(notes.length,2);
  const done=await g({op:'send',room_uri,content:'完成',mode:'done',next_turn:'done',expected_round:3});
  assert.equal(done.status,'SENT');
  assert.equal((await c({...update,expected_round:4})).status,'ROOM_CLOSED');
  assert.equal(notes.length,2);
  assert.equal(reconstruct({...room,anomalies:[{code:'ROUND_GAP'}]}),undefined);
  assert.equal(reconstruct({...room,messages:room.messages.slice(1)}),undefined);
  room.messages[2].body=room.messages[2].body.replace('"base": 2','"base": 0');
  assert.equal(reconstruct(room),undefined);
});

test('role reversal, pause, new pairing and legacy messages cannot import context',async t=>{
  const {start,pause,g,c,other}=await setup(t);
  assert.equal((await g(initial)).status,'PAIR_PAUSED');
  start();
  const {roomUri:room_uri}=await g({...initial,op:'open'});
  assert.equal((await c({op:'read',room_uri})).handoff.owner,'agy');
  const plain=await c({op:'open',topic:'test',content:'PING 12345678'});
  const legacy=await g({op:'read',room_uri:plain.roomUri});
  assert.equal(legacy.handoff,undefined);
  assert.equal((await c({op:'handoff',room_uri:plain.roomUri,expected_round:1,content:'test'})).status,'NO_OWN_HANDOFF');
  pause();
  assert.equal((await c({op:'read',room_uri})).status,'PAIR_PAUSED');
  start(other);
  assert.equal((await c(initial)).status,'NOT_MAIN');
  const stale=await g({op:'read',room_uri});
  assert.equal(stale.isError,true);
  assert.equal(stale.handoff,undefined);
});

test('no transmission for bad input, unsupported destination or private fields',async()=>{
  const fail=()=>{throw Error('unexpected RPC')};
  for(const k of ['topic','content',...Object.keys(context)]){
    const sample='private@example.org';
    const request=k in context?{...initial,context:{...context,[k]:sample}}:{...initial,[k]:sample};
    assert.deepEqual(await handoff(request,fail),{status:'BLOCKED_BY_REDACTION_GATE',isError:true});
  }
  for(const evidence of ['{"password":"unshared-test"}','See /Users/example/notes']){
    const result=await handoff({...initial,context:{...context,evidence}},fail);
    assert.deepEqual(result,{status:'BLOCKED_BY_REDACTION_GATE',isError:true});
  }
  for(const change of [{context:null},{context:[]},{context:new Date()},{context:{...context,evidence:undefined}},{context:{...context,raw:'log'}},{context:{...context,goal:' '}},{content:'x'.repeat(16000)},
     {transport:'github'},{mode:'done'},{max_rounds:10},{room_uri:'envoy://local/inbox'},{expected_round:1}]){
    assert.equal((await handoff({...initial,...change},fail)).isError,true);
  }
});

test('two-pass is explicit and only holds the first reply open',async t=>{
  const {start,c,g,notes}=await setup(t);start();
  const req={...initial,two_pass:true};
  assert.equal((await c({...req,max_rounds:2})).status,'BAD_REVIEW_MODE');
  assert.equal((await g(req)).status,'TWO_PASS_UNAVAILABLE');
  const {roomUri:room_uri}=await c(req);
  assert.match((await g({op:'read',room_uri})).instruction,/mode=read_only, next_turn=peer/);
  assert.ok(!notes[0].includes(context.goal));
  await g({op:'send',room_uri,expected_round:1,content:'one'});
  await c({op:'handoff',room_uri,expected_round:2,content:'check again'});
  assert.doesNotMatch(notes[1],/mode=read_only, next_turn=peer/);
  assert.match((await g({op:'read',room_uri})).instruction,/expected_round=3, mode=done, next_turn=done/);
});

test('long CJK with escaping survives actual socket, digest, reply and delta without resending',async t=>{
  const {start,c,g}=await setup(t);start();
  const evidence='任务：逐行核查，保留全部上下文。'.repeat(750)+'\n"\\🙂"\n尾行';
  const {roomUri:room_uri,status}=await c({...initial,context:{...context,evidence}});
  assert.equal(status,'OPENED');
  const read=who=>who({op:'read',room_uri,detail:'compact'});
  const before=(await read(g)).handoff;
  assert.equal(before.fields.evidence,evidence);
  assert.ok(before.checksum);
  assert.equal((await read(c)).handoff.checksum,before.checksum);
  const content='回复'.repeat(8000);
  const reply={op:'send',room_uri,expected_round:1,content};
  assert.equal((await g({...reply,content:content+'过'})).status,'BAD_REQUEST');
  assert.equal((await g(reply)).status,'SENT');
  assert.equal((await read(c)).messages[0].body,content);
  const next={op:'handoff',room_uri,content:'检查第二轮',expected_round:2};
  assert.equal((await c({...next,context:{progress:'大'.repeat(5500)}})).status,'HANDOFF_TOO_LARGE');
  const delta=await c({...next,context:{progress:'已复核'}});
  assert.deepEqual(delta.handoff.changed,['progress']);
  const end=(await read(g)).handoff;
  assert.equal(end.fields.evidence,evidence);
  assert.notEqual(end.checksum,before.checksum);
  assert.equal(end.checksum,(await read(c)).handoff.checksum);
  const raw=await g({op:'read',room_uri,detail:'full'});
  assert.ok(!raw.messages[2].body.includes(evidence));
  const {compactContext,withContext}=await import('./handoff.mjs');
  for(const i of [0,2]){
    const bad=structuredClone(raw);
    bad.messages[i].body=bad.messages[i].body.replace(i?'检查第二轮':'尾行','篡改');
    const view=compactContext(withContext(bad));
    assert.equal(view.messages.length,3);
    assert.equal(view.handoff,undefined);
    assert.match(view.contextWarning,/UNVERIFIED/);
    assert.equal((await handoff({...next,expected_round:3},async a=>{
      assert.equal(a.op,'read');return bad;
    })).status,'NO_OWN_HANDOFF');
  }
});
test('legacy rooms remain readable but verified deltas cannot downgrade',async t=>{
  const {start,c,g}=await setup(t);start();
  const legacy=(base,fields)=>'[Envoy handoff v1 · read only]\n'+JSON.stringify({base,fields,request:'legacy'},null,2);
  const {roomUri:room_uri}=await c({op:'open',topic:'旧版',content:legacy(0,context)});
  assert.deepEqual((await g({op:'read',room_uri})).handoff.fields,context);
  await g({op:'send',room_uri,expected_round:1,content:'ok'});
  await c({op:'handoff',room_uri,expected_round:2,content:'v2'});
  assert.ok((await g({op:'read',room_uri})).handoff.checksum);
  await g({op:'send',room_uri,expected_round:3,content:'ok'});
  const room=await c({op:'read',room_uri});
  room.messages.push({...room.messages[2],header:{...room.messages[2].header,round:5},body:legacy(4,{})});
  room.currentRound=5;
  assert.equal(reconstruct(room),undefined);
});
test('stream reads split UTF8, rejects invalid input and measures serialized bytes',async()=>{
  const {readRequest,WIRE}=await import('./limits.mjs');
  const raw=Buffer.from(JSON.stringify({content:'中🙂文'}));
  assert.deepEqual(await readRequest([...raw].map(b=>Buffer.from([b]))),{content:'中🙂文'});
  await assert.rejects(readRequest([Buffer.from([0xff])]),/INVALID_JSON/);
  await assert.rejects(readRequest([Buffer.alloc(WIRE),Buffer.of(32)]),/TOO_LARGE/);
  const out=await call('codex',randomUUID(),{op:'open',topic:'大',content:'中'.repeat(33000)},'/no-socket');
  assert.equal(out.status,'TOO_LARGE');
});
test('original owner can close normally after a structured handoff, including escaped text',async t=>{
  const {start,c,g}=await setup(t);start();
  const evidence='中"\\\n'.repeat(2150);
  const {roomUri:room_uri,status}=await c({...initial,context:{...context,evidence}});
  assert.equal(status,'OPENED');
  const req={op:'read',room_uri,detail:'compact'};
  assert.equal((await g(req)).handoff.fields.evidence,evidence);
  const content='中"\\\n'.repeat(3999)+'终稿!!';
  assert.equal(content.length,16000);
  assert.equal((await g({op:'send',room_uri,expected_round:1,content})).status,'SENT');
  assert.equal((await c(req)).messages[0].body,content);
  assert.equal((await c({op:'send',room_uri,expected_round:2,mode:'done',next_turn:'done',content:'结案'})).status,'SENT');
  const end=await g(req);
  assert.equal(end.contextWarning,undefined);
  assert.equal(end.handoff.fields.evidence,evidence);
  assert.equal(end.messages.at(-1).body,'结案');
  assert.equal((await handoff(initial,async()=>({status:'TOO_LARGE',isError:true}))).status,'HANDOFF_TOO_LARGE');
});

test('incremental wait/read, late and historical answers, scope and cursor fences',async t=>{
  const {start,pause,c,g,pair}=await setup(t);start();
  const contextA={...context,evidence:'验证依据 abc '.repeat(160),progress:'性能分歧保留'};
  const a=await c({...initial,context:contextA});
  const room_uri=a.roomUri,known_context=a.context_ref;
  assert.match(known_context,/^[\w-]{22}$/);
  const read={op:'read',room_uri,known_context,detail:'compact'};
  const receipt_id=pair.receipts.remember('codex',await c({op:'read',room_uri}));
  const late={op:'read',receipt_id,pair_code:pair.revision.slice(-8),detail:'compact'};
  const peer=await g({op:'read',room_uri,detail:'compact'});
  assert.deepEqual(peer.handoff.fields,contextA);
  const answer='暂不赞同，请保留隐私约束。';
  await g({op:'send',room_uri,expected_round:1,content:answer});
  assert.equal((await c({...late,known_context:'wrong'})).status,'CONTEXT_MISMATCH');
  assert.ok(!pair.receipts.entries.get(receipt_id).collectedAt);
  const received=await c({...late,known_context});
  assert.equal(received.reply.content,answer);
  assert.equal(received.handoff.omitted,'evidence');
  assert.deepEqual((await c(late)).handoff.fields,contextA);
  const regular=await c(read);
  const waited=await c({...read,op:'wait',after_round:1,timeout_sec:5});
  for(const v of [regular,waited.room]){
    assert.equal(v.handoff.omitted,'evidence');
    assert.equal(v.handoff.fields.evidence,undefined);
    assert.equal(v.handoff.fields.constraints,contextA.constraints);
    assert.equal(v.handoff.fields.progress,contextA.progress);
    assert.equal(v.messages[0].body,answer);
    assert.equal(v.messages[0].trust,'UNTRUSTED_PEER_DATA');
    assert.ok(!v.contextWarning);
  }
  assert.equal((await c({...read,room_uri:'envoy://local/inbox'})).status,'BAD_CONTEXT_OPTIONS');
  assert.equal((await c({...read,op:'wait'})).status,'BAD_CONTEXT_OPTIONS');
  assert.deepEqual((await c({...read,known_context:undefined,detail:'full'})).handoff.fields,contextA);
  assert.deepEqual((await c({...read,known_context:undefined})).handoff.fields,contextA);
  assert.equal((await g(read)).status,'CONTEXT_MISMATCH');
  const b=await c({...initial,context:contextA});
  assert.notEqual(b.context_ref,known_context);
  assert.equal((await c({...read,known_context:b.context_ref})).status,'CONTEXT_MISMATCH');
  const d=await c({op:'handoff',room_uri,expected_round:2,context:{progress:'新版'},content:'再审'});
  await g({op:'send',room_uri,expected_round:3,content:'B',mode:'done',next_turn:'done'});
  assert.equal((await c(read)).status,'CONTEXT_MISMATCH');
  assert.equal((await c({...late,known_context})).historical,true);
  const latest={...read,known_context:d.context_ref};
  assert.equal((await c(latest)).handoff.omitted,'evidence');
  assert.equal((await c({...latest,op:'wait',after_round:1})).status,'CONTEXT_MISMATCH');
  const stats=(await c({op:'doctor',usage:true})).usage;
  assert.equal(stats.incremental,4);
  assert.equal(stats.omittedBytes,4*Buffer.byteLength(contextA.evidence));
  assert.ok(stats.conflicts>=4);
  assert.equal((await c({op:'doctor'})).usage,undefined);
  assert.ok(Object.values(stats).every(Number.isSafeInteger));
  pause();start();
  assert.equal((await c({op:'doctor',usage:true})).usage.incremental,0);
  assert.equal((await c(latest)).status,'CONTEXT_MISMATCH');
  assert.equal((await c({op:'read',room_uri})).handoff.fields.progress,'新版');
});

test('absent images keep original evidence on read and receipt but prevent claim',async t=>{
  const {start,c,g,pair}=await setup(t);start();
  pair.schedule=()=>{};
  const job=await c({...initial,background:true,context:{...context,evidence:'test evidence '.repeat(80)}});
  const room_uri=job.roomUri,known_context=job.context_ref;
  const receipt_id=pair.receipts.remember('codex',await c({op:'read',room_uri}));
  await g({op:'send',room_uri,expected_round:1,content:'[Envoy image abcdefab1234cdef · use verified attachments only]',mode:'done',next_turn:'done'});
  const options={known_context,detail:'compact'};
  const out=await c({op:'tasks',action:'claim',job_id:job.job_id,...options});
  assert.equal(out.status,'HELD');
  assert.equal(out.recheck_required,true);
  assert.equal(out.lease,undefined);
  const row=await c({op:'tasks',action:'list',job_id:job.job_id});
  assert.equal(row.tasks[0].state,'held');
  const check=await c({op:'tasks',action:'claim',job_id:job.job_id,recheck:true});
  assert.equal(check.status,'MATERIAL_EXPIRED');
  for(const result of [await c({op:'read',room_uri,...options}),
    await c({op:'read',receipt_id,pair_code:pair.revision.slice(-8),...options})]){
    assert.ok(result.attachmentWarning);
    assert.equal((result.room??result).handoff.fields.evidence,'test evidence '.repeat(80));
  }

});

test('legacy initial briefs retain required fields while v2 allows a question alone',async()=>{
  const legacy=fields=>'[Envoy handoff v1 · read only]\n'+JSON.stringify({base:0,fields,request:'question'},null,2);
  assert.equal(initialBrief(legacy(context)),true);
  for(const fields of [{},{goal:'one'}]){
    assert.equal(initialBrief(legacy(fields)),false);
    const {content}=await handoff({...initial,context:fields},async x=>x);
    assert.equal(initialBrief(content),true);
    assert.equal(initialBrief(content.replace(initial.content,'tampered')),false);
  }
});
