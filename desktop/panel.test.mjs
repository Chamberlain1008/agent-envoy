import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID as uuid} from 'node:crypto';
import {once} from 'node:events';
import {request as httpRequest} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {Desk} from './desk.mjs';
import {servers,supervise,RELOAD_EXIT_CODE,refreshUpdate} from './panel.mjs';
import {call} from './client.mjs';

async function setup(t,options){
  const dir=mkdtempSync(join(tmpdir(),'envoy-pan-'));
  const cards=()=>Array.from({length:6},(_,i)=>({title:'example '+i,id:uuid(),busy:false}));
  const codex=cards(),agy=cards();
  const posts=[];
  const fake=async(...args)=>{posts.push(args);return true};
  const d=new Desk(dir,()=>({codex,agy}),fake,fake,fake,undefined,fake);
  const {web,rpc}=servers(d,0,options),path=join(dir,'panel.sock');
  web.listen(0,'127.0.0.1');await once(web,'listening');
  rpc.listen(path);await once(rpc,'listening');
  t.after(()=>{
    web.closeAllConnections();web.close();rpc.close();
    for(const p of d.pairs.values()){clearTimeout(p.timer);clearTimeout(p.reverse.pending?.timer);p.internal.clear()}
    rmSync(dir,{recursive:true,force:true});
  });
  const origin='http://127.0.0.1:'+web.address().port;
  const page=await (await fetch(origin)).text();
  const headers={'x-envoy-panel':page.match(/name="session" content="([a-f0-9]+)"/)[1],'Content-Type':'application/json',Origin:origin};
  const post=(args,options={})=>fetch(origin+'/pair',{headers:{...headers,...options},method:'POST',
    body:JSON.stringify({revision:d.revision,...args})});
  const get=(tag,signal)=>fetch(origin+'/status',{headers:tag?{...headers,'If-None-Match':tag}:headers,signal});
  const make=i=>({action:'create',codex:codex[i].id,agy:agy[i].id,name:'组合 '+i,start:true});
  const c=(i,args)=>call('codex',codex[i].id,args,path),g=(i,args)=>call('agy',agy[i].id,args,path);
  return {path,d,c,g,post,get,make,origin,headers,codex,agy,posts};
}
test('status wait is event-driven, closes on disconnect, atomic snapshots, stale second tab blocked',async t=>{
  const {d,post,get,make,origin,headers}=await setup(t);
  const response=await get(),initial=await response.json(),tag=response.headers.get('etag');
  assert.equal(initial.groups.length,0);
  for(const asset of ['app.js','ui.mjs','view.mjs','style.css']){
    const res=await fetch(origin+'/'+asset);
    assert.equal(res.status,200);assert.match(res.headers.get('content-type'),asset.endsWith('.css')?/css/:/javascript/);
    assert.ok((await res.text()).length>500);
  }
  assert.equal((await fetch(origin+'/status')).status,403);
  assert.equal((await post(make(0),{Origin:'https://foreign.invalid'})).status,403);
  assert.equal((await fetch(origin+'/list',{headers: {...headers,'X-Envoy-Panel':'bad'}})).status,403);
  const next=get(tag,AbortSignal.timeout(3000));
  const created=await (await post(make(0))).json(),other=await next;
  assert.notEqual(other.headers.get('etag'),tag);
  const refresh=await other.json();
  assert.equal(refresh.groups[0].active,true);assert.equal(refresh.revision,created.revision);
  const stale=await post({...make(1),revision:initial.revision});
  assert.equal(stale.status,409);assert.equal((await stale.json()).status,'STALE_PANEL');
  assert.equal((await post({...make(1),codex:make(0).codex})).status,409);
  assert.equal((await post({action:'open',content:'no web messages'})).status,409);
  assert.equal(d.listeners.size,0);
  const ctrl=new AbortController(),idle=get(other.headers.get('etag'),ctrl.signal);
  for(let i=0;i<120&&d.listeners.size===0;i++)await new Promise(r=>setTimeout(r,5));
  assert.equal(d.listeners.size,1);
  ctrl.abort();await assert.rejects(idle,/abort/i);
  for(let i=0;i<120&&d.listeners.size;i++)await new Promise(r=>setTimeout(r,5));
  assert.equal(d.listeners.size,0);
});
test('two paired clients: compact default requested, audit view intact, isolated and redacted metadata',async t=>{
  const {post,get,make,c,g,codex,agy,posts,d}=await setup(t);
  for(const i of [0,1])assert.equal((await post({...make(i),helpers:{agy:[agy[i+2].id],codex:[codex[i+2].id]}})).status,200);
  assert.equal((await c(2,{op:'doctor'})).status,'HELPER');
  assert.equal((await c(3,{op:'open',content:'no',topic:'bad'})).status,'NOT_MAIN');
  const req={op:'handoff',content:'isolated question',topic:'sample',context:{goal:'review',constraints:'read only',progress:'v1',deliverable:'risks',evidence:'private example'}};
  const pair=await Promise.all([c(0,req),c(1,req)]);
  assert.equal(pair[0].wake,'notified');assert.equal(pair[1].wake,'notified');
  const room_uri=pair[0].roomUri;
  assert.ok((await g(1,{op:'read',room_uri})).isError);
  const a=await g(0,{op:'read',room_uri,detail:'compact'});
  assert.equal(a.handoff.fields.evidence,'private example');assert.equal(a.messages.length,0);
  assert.equal((await g(0,{op:'read',room_uri,detail:'full'})).messages.length,1);
  const watch=c(0,{op:'wait',room_uri,detail:'compact',after_round:1,timeout_sec:5});
  await g(0,{op:'send',room_uri,expected_round:1,mode:'done',next_turn:'done',content:'a reply'});
  const r=await watch;
  assert.equal(r.status,'DONE');assert.equal(r.room.detail,'compact');assert.equal(r.room.messages.at(-1).body,'a reply');
  const {ticket}=await c(1,{op:'consult',target:codex[3].id,content:'no transport echo'});
  assert.equal((await c(2,{op:'note',ticket})).status,'INVALID_TICKET');
  assert.equal((await c(3,{op:'note',ticket})).untrustedQuestion,'no transport echo');
  assert.equal((await c(3,{op:'note',ticket,content:'reply once'})).status,'INTERNAL_ONLY');
  const web=await (await get()).text();
  for(const word of [ticket,room_uri,'no transport echo','private example','isolated question','reply once','a reply',d.registry.groups[0].key])
    assert.ok(!web.includes(word));
  assert.equal(posts.length,3);assert.equal(posts[2][0],codex[3].id);
  assert.deepEqual((await c(0,{op:'health'})).hosts.sort(),['agy','codex']);
  assert.ok(!JSON.stringify(posts).includes('private example'));
});

test('idle conditional heartbeat has no payload, silent changes cannot return stale data',async t=>{
  const {d,get,post,make}=await setup(t);
  const {panelStatus}=await import('./panel.mjs');
  const response=await get(),tag=response.headers.get('etag');
  await response.text();
  const idle=()=>new Promise(resolve=>{
    const res={setHeader(){},writeHead(n){this.status=n},once(){},off(){},end(body){resolve([this.status,body])}};
    panelStatus({headers:{'if-none-match':tag}},res,d,3);
  });
  assert.deepEqual(await idle(),[304,undefined]);
  await (await post(make(0))).text();
  const [code,body]=await idle();
  assert.equal(code,200);assert.equal(JSON.parse(body).groups.length,1);
  assert.equal(d.listeners.size,0);
});

test('panel switches only its selected group, reports progress and never exposes request data',async t=>{
  const {d,post,get,make,c,g,posts}=await setup(t);
  for(const i of [0,1])await post(make(i));
  const [{id,pairCode},{id:otherId}]=d.status().groups,rev=d.revision;
  assert.deepEqual((await (await get()).json()).groups.map(x=>x.reverse.enabled),[true,true]);
  const disableOther={action:'reverse',id:otherId,enabled:false};
  assert.equal((await post(disableOther,{Origin:'https://foreign.invalid'})).status,403);
  assert.equal((await post(disableOther)).status,200);
  assert.equal((await post({...disableOther,revision:rev})).status,409);
  const state=await get(),tag=state.headers.get('etag');
  assert.deepEqual((await state.json()).groups.map(x=>x.reverse.enabled),[true,false]);
  const open=await g(0,{op:'handoff',notify_codex:true,pair_code:pairCode,topic:'private',content:'scoped subject',
    context:{goal:'goal',progress:'progress',constraints:'limits',deliverable:'result'}});
  const ticket=posts[0][1];
  const receipt=await c(0,{op:'review',ticket});
  const display=await (await get(tag)).text();
  for(const item of [ticket,receipt.lease,open.roomUri,'scoped subject','private',d.pairs.get(id).reverse.gate])
    assert.ok(!display.includes(item));
  assert.ok(JSON.parse(display).groups[0].reverse.pending.claimedAt);
  const toggle={action:'reverse',id,enabled:false};
  assert.equal((await post(toggle)).status,200);
  assert.equal((await c(0,{op:'review',ticket,lease:receipt.lease,content:'late'})).status,'INVALID_TICKET');
  assert.equal((await post({action:'pause',id})).status,200);
  assert.equal((await post(toggle)).status,409);
  assert.equal((await post({action:'pause',id:otherId})).status,200);
  assert.equal((await post({action:'start',id:otherId})).status,200);
  assert.equal(d.status().groups.find(x=>x.id===otherId).reverse.enabled,false);
  assert.equal((await post({action:'reverse',id:otherId,enabled:true})).status,200);
  assert.equal(d.status().groups.find(x=>x.id===otherId).reverse.enabled,true);
});

test('one-call internal helper uses a scoped short ID, receives only own answer and blocks ambiguous codes',async t=>{
  const {d,post,make,c,g,posts,codex,agy}=await setup(t);
  const saved=await (await post({...make(0),helpers:{codex:[codex[2].id],agy:[agy[2].id]}})).json();
  const group=saved.groups[0],p=d.pairs.get(group.id);
  for(const [call,cards] of [[c,codex],[g,agy]]){
    const ask={op:'consult',helper_code:cards[2].id.slice(-8),content:'ask once',wait_reply_sec:5,pair_code:group.pairCode};
    assert.equal((await call(0,{...ask,pair_code:undefined})).status,'INVALID_COLLEAGUE');
    assert.equal((await call(0,{...ask,target:cards[2].id})).status,'INVALID_COLLEAGUE');
    assert.equal((await call(0,{...ask,wait_reply_sec:500})).status,'BAD_WAIT');
    assert.equal((await call(0,{...ask,helper_code:cards[3].id.slice(-8)})).status,'INVALID_COLLEAGUE');
    let posted;
    const notified=new Promise(r=>posted=r);
    const signal=()=>{posted();return true};
    p.notify=signal;p.internal.queue=signal;
    const recv=call(0,ask);
    assert.equal(await Promise.race([notified,recv]),undefined);
    const [contact]=await call(0,{op:'contacts'});
    const [{ticket}]=contact.pending;
    assert.equal((await call(2,{op:'note',ticket})).untrustedQuestion,ask.content);
    assert.equal((await call(2,{op:'note',ticket,content:'internal reply'})).status,'INTERNAL_ONLY');
    const got=await recv;
    assert.equal(got.status,'REPLIED');assert.equal(got.untrustedReply,'internal reply');
    assert.ok(!JSON.stringify(got).includes(ticket));
    assert.equal((await call(0,{op:'contacts'}))[0].pending,undefined);
  }
  assert.equal(posts.length,0);
  const both=[codex[2].id,codex[1].id.slice(0,-8)+codex[2].id.slice(-8)];
  p.helpers.codex=both;
  assert.equal((await c(0,{op:'consult',helper_code:both[0].slice(-8),content:'ambiguous',pair_code:group.pairCode})).status,'INVALID_COLLEAGUE');
});

test('late replies over RPC: timeout, exact per-group recovery, no new notifications, restart and read invalidation',async t=>{
  const {d,c,g,post,get,make,posts,codex}=await setup(t);
  for(const i of [0,1])await post({...make(i),helpers:{codex:[codex[i+2].id],agy:[]}});
  const {id,pairCode:pair_code}=d.status().groups[0];
  const p=d.pairs.get(id);
  // Keep exercising manual late receipts when promotion fails.
  t.mock.method(p.ensureTasks(),'promote',()=>{throw Error('QUEUE_IO')});
  const base={op:'handoff',pair_code,topic:'hidden subject',max_rounds:2,wait_reply_sec:5,
    context:{goal:'hidden purpose',progress:'first',constraints:'only read',deliverable:'advice'}};
  const one=await c(0,{...base,content:'first private question'});
  assert.equal(one.reply_status,'WAITING');assert.ok(one.receipt_id);
  // Simulate a second elapsed wait to exercise reverse ordering without another timer.
  const slow=p.engine.wait;
  p.engine.wait=async a=>({status:'WAITING_FOR_PEER',waitedForRoundAfter:a.afterRound,room:await p.engine.read(a.roomUri,a)});
  const two=await c(0,{...base,content:'second private question'});p.engine.wait=slow;
  assert.ok(two.receipt_id);assert.notEqual(one.receipt_id,two.receipt_id);
  const args={op:'read',receipt_id:one.receipt_id,pair_code};
  assert.equal((await c(0,args)).status,'WAITING');
  assert.equal((await c(1,{...args,pair_code:d.status().groups[1].pairCode})).status,'INVALID_RECEIPT');
  assert.equal((await g(0,args)).status,'INVALID_RECEIPT');
  assert.equal((await c(2,args)).status,'NOT_MAIN');
  assert.equal((await c(0,{...args,room_uri:two.roomUri})).status,'INVALID_RECEIPT');
  assert.equal((await c(0,{...args,pair_code:undefined})).status,'INVALID_RECEIPT');
  const answer=(task,content)=>g(0,{op:'send',room_uri:task.roomUri,content,expected_round:1,mode:'done',next_turn:'done'});
  await answer(two,'later advice two');
  assert.equal((await c(0,args)).status,'WAITING');
  await answer(one,'later advice one');
  const display=JSON.stringify(await (await get()).json());
  for(const hidden of ['hidden purpose','hidden subject','private question','later advice',one.roomUri,two.roomUri])
    assert.ok(!display.includes(hidden));
  const {late}=JSON.parse(display).groups[0];
  assert.equal(late.length,2);
  for(const row of late)assert.ok(row.arrived&&!row.collectedAt);
  const result=await c(0,args);
  assert.equal(result.status,'RECEIVED');assert.equal(result.handoff.request,'first private question');
  assert.equal(result.reply.content,'later advice one');assert.equal(result.reply.untrusted,true);
  assert.equal(result.roomUri,one.roomUri);assert.equal(result.currentRound,2);
  assert.equal(JSON.stringify(result).includes('later advice two'),false);
  assert.equal((await c(0,args)).reply.content,'later advice one');
  assert.equal(d.status().groups[0].late.filter(r=>r.collectedAt).length,1);
  await c(0,{op:'read',room_uri:two.roomUri});
  assert.equal(d.status().groups[0].late.filter(r=>r.collectedAt).length,2);
  assert.equal(posts.length,2);
  await post({action:'pause',id});await post({action:'start',id});
  assert.equal((await c(0,args)).status,'SESSION_CHANGED');
  assert.equal((await c(0,{...args,pair_code:d.status().groups[0].pairCode})).status,'INVALID_RECEIPT');
  assert.deepEqual(d.status().groups[0].late,[]);
});

async function openTwo(t,slowFinalize=false){
 const {d,c,g,post,make,agy,posts}=await setup(t);
 assert.equal((await post(make(0))).status,200);
 const p=[...d.pairs.values()][0];
 assert.equal((await c(0,{op:'doctor',usage:true})).quickJoinMs,600);
 const options={op:'handoff',detail:'lean',pair_code:p.revision.slice(-8),if_busy:'wait',wait_reply_sec:5};
 const context={progress:'限定'.repeat(70),goal:'full',constraints:'no edits',deliverable:'feedback',evidence:'保留之前的异议'.repeat(128)};
 const first=c(0,{...options,two_pass:true,topic:'offline',content:'question 1',context});
 for(let i=0;i<100&&!p.turns.waiters.size;i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(posts.length,1);
 const ticket=posts[0][1].match(/ticket=([\w-]+\.1)/)[1];
 const turn=(args={})=>g(0,{op:'turn',detail:'lean',ticket,...args});
 const a=await turn();
 assert.deepEqual(a.fields,context);
 agy[0].busy=true;
 if(slowFinalize){
   const send=p.engine.send.bind(p.engine);
   p.engine.send=async args=>{
     const result=await send(args);
     if(args.expectedRound===1)await new Promise(resolve=>setTimeout(resolve,80));
     return result;
   };
 }
 const ack=turn({content:'不同意，保留旧版。'});
 const reply=await first;
 assert.equal(reply.reply?.content,'不同意，保留旧版。');
 const second=()=>c(0,{...options,room_uri:reply.roomUri,expected_round:2,content:'question 2',context:{constraints:'no edits!'}});
 return {p,first:reply,ack,second,ticket,turn,posts,context,agy};
}
test('quick second handoff via live reply only, same room, no new host wake, exact cold recovery',async t=>{
 const {p,first,ack,second,ticket,turn,posts,context}=await openTwo(t);
 assert.equal(p.busy,false);
 const follow=second();
 const sent=await ack;
 assert.equal(sent.nextTicket,ticket.slice(0,-1)+'3');
 const read=(a={})=>turn({ticket:sent.nextTicket,...a});
 assert.equal((await read({content:'blind'})).status,'INVALID_TICKET');
 const hot=await read({kept:sent.kept});
 assert.equal(hot.fields.constraints,'no edits!');
 assert.equal(hot.omittedProgress,true);
 assert.equal(hot.request,'question 2');
 const cold=await read();
 assert.deepEqual(cold.turns[0].changes,context);
 assert.equal(cold.turns[1].body,first.reply.content);
 assert.deepEqual(cold.turns[2].changes,{constraints:'no edits!'});
 assert.equal((await read({content:'final'})).status,'SENT');
 const out=await follow;
 assert.equal(out.delivery,'same_call');assert.equal(out.reply.content,'final');
 assert.equal(out.roomUri,first.roomUri);
 assert.equal(posts.length,1);assert.equal(p.counts.joinedTurns,1);
 assert.equal(p.turns.slot,undefined);
 assert.equal(p.turns.pending.size,0);
 assert.equal(p.turns.waiters.size,0);
});
test('a visible first reply waits for its own write lock, not for the join window',async t=>{
 const {p,ack,posts}=await openTwo(t,true);
 assert.equal(p.busy,false);
 assert.ok(p.turns.slot);
 assert.equal(p.turns.writing,undefined);
 p.pause();
 assert.equal((await ack).nextTicket,undefined);
 assert.equal(posts.length,1);
});
test('a delayed followup uses one normal idle notification, including after an expired window',async t=>{
 const {p,ack,second,turn,posts,agy}=await openTwo(t);
 const sent=await ack;
 assert.equal(sent.nextTicket,undefined);
 assert.equal(p.counts.joinFallbacks,1);
 agy[0].busy=false;
 const follow=second();
 for(let i=0;i<100&&posts.length===1;i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(posts.length,2);
 const ticket=posts[1][1].match(/ticket=([\w-]+\.3)/)[1];
 assert.equal((await turn({ticket,kept:sent.kept})).request,'question 2');
 assert.equal((await turn({ticket,content:'normal'})).status,'SENT');
 assert.equal((await follow).reply.content,'normal');
});
test('pause cancels a live join and clears the pending reference',async t=>{
 const {p,ack}=await openTwo(t);
 assert.ok(p.turns.slot);
 p.pause();
 assert.equal((await ack).nextTicket,undefined);
 assert.equal(p.turns.slot,undefined);
 assert.equal(p.turns.waiters.size,0);
});

test('AGY auto-wake over RPC omits notify_codex and pair_code, blocks withdrawal while reserved, and withdraws when opted out',async t=>{
 const {d,post,get,make,c,g,posts}=await setup(t);
 await post(make(0));
 await post(make(1));
 const [{id,pairCode},{id:otherId}]=d.status().groups;
 await post({action:'reverse',id:otherId,enabled:false});

 const auto=await g(0,{op:'handoff',topic:'rpc auto',content:'private auto body',
   context:{goal:'g',progress:'p',constraints:'c',deliverable:'d'}});
 assert.equal(auto.wake,'codex_queued');
 assert.equal(posts.length,1);
 const statusJson=await (await get()).text();
 for(const hidden of [posts[0][1],auto.roomUri,'private auto body','rpc auto'])assert.ok(!statusJson.includes(hidden));
 assert.equal((await g(0,{op:'send',room_uri:auto.roomUri,expected_round:1,mode:'done',next_turn:'done',content:'withdraw'})).status,'REVIEW_RESERVED');
 const claim=await c(0,{op:'review',ticket:posts[0][1]});
 assert.equal((await c(0,{op:'review',ticket:posts[0][1],lease:claim.lease,content:'ok'})).status,'REPLIED');

 assert.equal(posts[1][0],make(0).agy);
 assert.match(posts[1][1],/交付回执.*envoy_read/);
 assert.doesNotMatch(posts[1][1],/envoy_turn|private auto body/);
 assert.match((await g(0,{op:'read',room_uri:auto.roomUri})).instruction,/无需再回复原房/);
 const silent=await g(0,{op:'handoff',topic:'rpc silent',content:'silent body',notify_codex:false});
 assert.equal(silent.wake,'codex_read_or_wait');
 assert.equal(posts.length,2);
 assert.equal((await g(0,{op:'send',room_uri:silent.roomUri,expected_round:1,mode:'done',next_turn:'done',content:'withdrawn'})).status,'SENT');
 assert.deepEqual((await g(0,{op:'doctor'})).activeWork.latestRoom,{
   roomUri:silent.roomUri,topic:'rpc silent',currentRound:2,maxRounds:4,latestMode:'done',nextTurn:'done'
 });

 assert.equal((await g(1,{op:'handoff',topic:'disabled auto',content:'stay silent'})).wake,'codex_read_or_wait');
 assert.equal((await g(1,{op:'handoff',topic:'disabled explicit',content:'blocked',notify_codex:true})).status,'REVIEW_DISABLED');
 assert.equal((await g(0,{op:'handoff',topic:'bad code',content:'blocked',pair_code:pairCode==='00000000'?'ffffffff':'00000000'})).status,'SESSION_CHANGED');
 assert.equal(posts.length,2);
});

test('reply preview requires a same-origin panel POST and the exact group job, never collects or posts',async t=>{
  const {d,post,get,make,origin,headers,c,g,posts}=await setup(t);
  const groupId=(await (await post({...make(0),name:'private-label'})).json()).selected;
  const other=(await (await post(make(1))).json()).selected;
  const pair=d.pairs.get(groupId);
  pair.schedule=()=>{};
  const j=await c(0,{op:'handoff',topic:'private-topic',content:'private-brief',checkpoint:'123abcd',background:true});
  const url=origin+'/pair/preview-reply',data={groupId,jobId:j.job_id};
  const request=(body=data,extra={})=>fetch(url,{method:'POST',headers:{...headers,'Sec-Fetch-Site':'same-origin',...extra},body:JSON.stringify(body)});
  assert.equal((await request()).status,409);
  const body='<img onerror=alert(1)> private-answer';
  await g(0,{op:'send',room_uri:j.roomUri,expected_round:1,mode:'done',next_turn:'done',content:body});
  const snapshot=await (await get()).text();
  assert.doesNotMatch(snapshot,/private-|example 0|123abcd|envoy:\/\/|lease|checkpoint/);
  assert.equal(JSON.parse(snapshot).groups[0].queue[0].readable,true);
  const listRes=await (await fetch(origin+'/list',{headers})).json();
  assert.equal(listRes.taskSummaries[j.job_id],'private-topic');
  assert.ok(!JSON.stringify(listRes.taskSummaries).includes('private-brief'));
  assert.ok(!JSON.stringify(listRes.taskSummaries).includes('private-answer'));
  const before=pair.tasks.rows(),count=posts.length;
  assert.equal((await fetch(url,{headers})).status,403);
  const wrongHost=httpRequest(url,{method:'POST',headers:{...headers,'Sec-Fetch-Site':'same-origin',Host:'localhost'}});
  wrongHost.end(JSON.stringify(data));
  const [denied]=await once(wrongHost,'response');denied.resume();
  assert.equal(denied.statusCode,403);
  for(const extra of [{'Sec-Fetch-Site':'none'},{'Sec-Fetch-Site':'cross-site'},{Origin:'null'},{'x-envoy-panel':'bad'},{'Content-Type':'text/plain'}])
    assert.equal((await request(data,extra)).status,403);
  assert.equal((await fetch(url,{method:'POST',headers,body:JSON.stringify(data)})).status,403);
  for(const bad of [{...data,groupId:other},{...data,roomUri:j.roomUri},{...data,jobId:uuid()}])
    assert.equal((await request(bad)).status,409);
  assert.equal((await (await request({padding:'x'.repeat(513)})).json()).status,'TOO_LARGE');
  const res=await request();
  assert.equal(res.status,200);
  assert.match(res.headers.get('content-security-policy'),/default-src 'none'/);
  assert.equal(res.headers.get('cache-control'),'no-store');
  const result=await res.json();
  assert.equal(result.body,body);assert.equal(result.state,'ready');assert.equal(result.round,2);
  assert.equal(result.unclaimed,true);assert.equal(result.timing.claimedAt,null);
  assert.doesNotMatch(JSON.stringify(result),/private-(topic|brief)|123abcd|lease|checkpoint/);
  assert.deepEqual(pair.tasks.rows(),before);assert.equal(posts.length,count);
  const read=pair.engine.read.bind(pair.engine);
  pair.engine.read=async(...args)=>{const room=await read(...args);pair.pause();return room};
  assert.equal((await request()).status,409);
  assert.equal((await request()).status,409);
});

function admin(socketPath,op,force){
  return new Promise((resolve,reject)=>{
    const req=httpRequest({socketPath,path:'/admin',method:'POST'},res=>{
      let body='';
      res.on('data',chunk=>body+=chunk);
      res.on('end',()=>resolve([res.statusCode,JSON.parse(body)]));
    });
    req.on('error',reject);
    req.end(JSON.stringify({op,force}));
  });
}

test('reload is private to supervised admin sockets',async t=>{
  const {origin,headers,get,path}=await setup(t);
  const publicStatus=await (await get()).json();
  assert.ok(!('pid' in publicStatus)&&!('supervised' in publicStatus));
  const denied=await fetch(origin+'/admin',{method:'POST',headers,body:JSON.stringify({op:'reload'})});
  assert.equal(denied.status,404);
  const [code,error]=await admin(path,'reload');
  assert.equal(code,409);
  assert.equal(error.status,'NOT_SUPERVISED');
  assert.match(error.message,/Antigravity once/);
  assert.equal((await admin(path,'status'))[1].supervised,false);
});

for(const kind of ['tasks','files','images','delegate'])test('reload protects '+kind+' without exposing private state',async t=>{
  const {promise,resolve}=Promise.withResolvers();
  const {path,d,post,make,c}=await setup(t,{onReload:resolve});
  const create=async i=>(await (await post(make(i))).json()).selected;
  const from=await create(0),to=await create(1),p=d.pairs.get(to);
  p.schedule=()=>{};
  const secret={topic:'private-topic',content:'private-body'};
  if(kind==='tasks')assert.ok((await c(1,{op:'handoff',...secret,background:true})).job_id);
  else if(kind==='delegate'){
    d.enqueueDelegate=async()=>true;
    d.editDelegates({action:'allow',from,to});
    assert.equal((await c(0,{op:'delegate',action:'dispatch',to_group:to,...secret,
      pair_code:d.pairs.get(from).revision.slice(-8)})).status,'DELEGATED');
  }else p[kind].bind({bytes:Buffer.from(secret.content),meta:{},tag:secret.topic},{roomUri:'private-room'},'codex');
  const status=async()=>(await admin(path,'status'))[1],before=await status();
  for(const force of [undefined,'true']){
    const [code,error]=await admin(path,'reload',force);
    assert.equal(code,409);
    assert.equal(error.status,'RELOAD_BLOCKED');
    assert.deepEqual(error.blockers,before.groups.filter(g=>kind==='delegate'||g.id===to)
      .map(g=>({groupId:g.id,groupName:g.name,kinds:[kind]})));
    assert.doesNotMatch(JSON.stringify(error),/private-|pairCode|job_id|lease/);
    const after=await status();
    assert.equal(after.pid,before.pid);
    assert.deepEqual(after.groups.map(g=>g.pairCode),before.groups.map(g=>g.pairCode));
  }
  assert.equal((await admin(path,'reload',true))[1].status,'RELOADING');
  await promise;
  assert.equal(p.active,false);
});

test('reload observes session deadlines without sweeping or closing anything',async t=>{
  const {d,post,make}=await setup(t);
  await post(make(0));
  const [p]=d.pairs.values(),expires=Date.now()+60000;
  p.reverse.backlog.push({expires:0});
  p.preview.current={closed:true};
  assert.deepEqual(d.reloadBlockers(),[]);
  assert.equal(p.reverse.backlog.length,1);
  p.reverse.backlog[0].writing=true;
  p.preview.current.closed=false;
  p.receipts.entries.set('private',{expires});
  p.internal.tickets.set('private',{until:expires});
  p.turns.pending.set('private',{until:performance.now()+60000});
  assert.deepEqual(d.reloadBlockers()[0].kinds,['late','reverse','turn','consult','preview']);
  p.preview.current=undefined;
});

test('reload rejects busy writes, then drains active pairs after acknowledging',async t=>{
  const {promise,resolve}=Promise.withResolvers();
  const {path,d,post,make}=await setup(t,{onReload:resolve});
  await post(make(0));
  const [pair]=d.pairs.values();
  pair.busy=true;
  assert.equal((await admin(path,'reload'))[1].status,'BUSY');
  pair.busy=false;
  const [code,result]=await admin(path,'reload');
  assert.equal(code,200);
  assert.equal(result.status,'RELOADING');
  assert.equal(result.pid,process.pid);
  await promise;
  assert.equal(pair.active,false);
  assert.equal(d.registry.recent.length,1);
});

test('supervisor stops after six consecutive reload exits and passes through failures',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'panel-loop-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const script=join(dir,'worker.mjs'),log=join(dir,'runs');
  writeFileSync(script,`import fs from 'node:fs';
    fs.appendFileSync(process.argv[2],'x');
    process.exit(Number(process.argv[3]));`);
  assert.equal(RELOAD_EXIT_CODE,75);
  assert.equal(await supervise(script,[log,'75']),1);
  assert.equal(readFileSync(log,'utf8'),'xxxxxx');
  assert.equal(await supervise(script,[log,'42']),42);
  assert.equal(readFileSync(log,'utf8'),'xxxxxxx');
});

test('status wakes on newer release only and remains available offline',async t=>{
  const {d,get,path}=await setup(t);
  const initial=await get(),tag=initial.headers.get('etag');
  const {appVersion,update}=await initial.json();
  assert.equal(update,null);
  const releaseUrl='https://github.com/Chamberlain1008/agent-envoy/releases/tag/v9.0.0';
  const refresh=fetcher=>refreshUpdate(d,join(path,'..'),{env:{},ttlMs:0,fetcher});
  await refresh(async()=>{throw Error('offline')});
  assert.equal((await (await get()).json()).update,null);
  for(const tag_name of [appVersion,'v0.0.1','v9.0.0']){
    await refresh(async()=>Response.json({tag_name,html_url:releaseUrl}));
    if(tag_name!=='v9.0.0')assert.equal((await (await get()).json()).update,null);
  }
  const data=await (await get(tag,AbortSignal.timeout(2000))).json();
  assert.deepEqual(data.update,{latestVersion:'9.0.0',releaseUrl,
    upgradeCommand:'npx -y github:Chamberlain1008/agent-envoy desktop upgrade --yes'});
});

test('analytics uses preview security gates, strict input and read-only group scope',async t=>{
  const {d,post,get,make,origin,headers,c,g,posts}=await setup(t,{analyticsHome:join(tmpdir(),uuid())});
  const groupId=(await (await post(make(0))).json()).selected;
  const other=(await (await post(make(1))).json()).selected;
  const url=origin+'/pair/analytics',data={groupId};
  const request=(body=data,extra={})=>fetch(url,{method:'POST',headers:{...headers,'Sec-Fetch-Site':'same-origin',...extra},body:JSON.stringify(body)});
  for(const extra of [{Origin:'null'},{Origin:'https://invalid.example'},{'x-envoy-panel':'bad'},
    {'Sec-Fetch-Site':'none'},{'Content-Type':'text/plain'}])assert.equal((await request(data,extra)).status,403);
  assert.equal((await fetch(url,{headers})).status,403);
  assert.equal((await fetch(url,{method:'POST',headers,body:'{}'})).status,403);
  for(const bad of [null,{},[],{groupId:'../'},{groupId:uuid()},{...data,refresh:1},{...data,path:'x'}])
    assert.equal((await request(bad)).status,409);
  const p=d.pairs.get(groupId);
  p.schedule=()=>{};
  const j=await c(0,{op:'handoff',topic:'analytics-topic',content:'private-brief',background:true});
  await g(0,{op:'send',room_uri:j.roomUri,expected_round:1,mode:'done',next_turn:'done',content:'private-answer'});
  const before=p.tasks.rows(),count=posts.length;
  const res=await request({...data,refresh:true});
  assert.equal(res.status,200);assert.equal(res.headers.get('cache-control'),'no-store');
  const raw=await res.text();
  assert.doesNotMatch(raw,/private-|envoy:\/\/|lease|checkpoint/);
  const report=JSON.parse(raw);
  assert.equal(report.roomsClosed,1);assert.equal(report.rooms[0].summary,'analytics-topic');
  assert.equal((await (await request({groupId:other})).json()).roomsTotal,0);
  assert.deepEqual(p.tasks.rows(),before);assert.equal(posts.length,count);
  assert.doesNotMatch(await (await get()).text(),/analytics-topic|envoyTotalTokens/);
  assert.doesNotMatch(await (await fetch(origin+'/list',{headers})).text(),/envoyTotalTokens/);
});

test('approval POST requires same-origin headers, session and reviewed round',async t=>{
  const {d,g,c,get,post,make,origin,headers}=await setup(t);
  let ticket;
  d.approvals.wake=async(_,value)=>{ticket=value;return true};
  const {selected:group}=await (await post(make(0))).json();
  const {roomUri:target}=await g(0,{op:'open',topic:'test',content:'private'});
  const payload={action:'grant',group,revision:d.revision,target,round:1};
  const submit=(h,body=payload)=>fetch(origin+'/pair/approve',{headers:h,method:'POST',body:JSON.stringify(body)});
  const valid={...headers,'sec-fetch-site':'same-origin'};
  for(const h of [headers,{...valid,Origin:'https://example.com'},{...valid,'x-envoy-panel':''},{...valid,Origin:''}])
    assert.equal((await submit(h)).status,403);
  assert.equal(d.approvals.tickets.size,0);
  const out=await (await submit(valid)).json();
  assert.equal(out.status,'APPROVED');
  assert.ok(ticket&&out.id!==ticket);
  assert.ok(!('ticket' in out));
  const before=await (await get()).text();
  assert.ok(!before.includes(ticket)&&before.includes(out.id));
  assert.equal((await c(0,{op:'review',ticket:out.id})).writesAllowed,false);
  assert.equal((await c(0,{op:'review',ticket})).status,'APPROVED_LOCAL_DEV');
  assert.ok(!(await (await get()).text()).includes(ticket));
  const revoked=await (await submit(valid,{...payload,action:'revoke',target:out.id})).json();
  assert.equal(revoked.status,'REVOKED');
  assert.equal(revoked.wasClaimed,true);
});

test('lead changes require a current same-origin request and keep both live sessions',async t=>{
  const {d,c,g,get,post,make,origin,headers}=await setup(t);
  const {selected:id}=await (await post(make(0))).json();
  await post(make(1));
  const before=d.status().groups.map(x=>x.pairCode);
  const payload={revision:d.revision,id,lead:'agy'};
  const submit=(body,h={})=>fetch(origin+'/pair/access',{method:'POST',body:JSON.stringify(body),
    headers:{...headers,'sec-fetch-site':'same-origin',...h}});
  for(const h of [{Origin:'https://example.com'},{'x-envoy-panel':''},{'sec-fetch-site':'cross-site'}])
    assert.equal((await submit(payload,h)).status,403);
  assert.equal((await post({...payload,action:'peer_access'})).status,403);
  for(const lead of [null,'AGY',1,'peer'])assert.equal((await (await submit({...payload,lead})).json()).status,'BAD_LEAD');
  assert.equal((await submit(payload)).status,200);
  assert.equal((await submit(payload)).status,409);
  const groups=(await (await get()).json()).groups;
  assert.deepEqual(groups.map(x=>x.lead),['agy','codex']);
  assert.deepEqual(groups.map(x=>x.pairCode),before);
  assert.equal((await g(0,{op:'doctor'})).seatRole,'lead');
  assert.equal((await c(0,{op:'doctor'})).seatRole,'peer');
});
