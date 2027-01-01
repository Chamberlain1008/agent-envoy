import test from 'node:test';
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync,rmSync,readdirSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Desk } from './desk.mjs';
import { Pair } from './pair.mjs';
import { servers, startupAutoRestore } from './panel.mjs';
import { pump } from './tasks.mjs';

test('isolated panel, origin validation, MCP identity, live waits and pause',async t=>{
 const home=mkdtempSync(join(tmpdir(),'ep-'));
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 const dir=join(home,'.local/state/envoy-pair');
 const codex=randomUUID(),agy=randomUUID(),other=randomUUID(),notifications=[];
 const reviewTickets=[];
 const pair=new Pair(dir,()=>({agy:[{id:agy}],codex:[{id:codex}]}),async(id,s)=>{notifications.push({id,s});return true},undefined,
   {queueReview:async(id,ticket)=>{reviewTickets.push({id,ticket});return true}});
 const {web,rpc}=servers(pair,0);
 t.after(()=>{rpc.close();web.close()});
 web.listen(0,'127.0.0.1');await once(web,'listening');
 rpc.listen(join(dir,'bridge.sock'));await once(rpc,'listening');
 const origin='http://127.0.0.1:'+web.address().port;
 const page=await (await fetch(origin)).text();
 const csrf=page.match(/name="session" content="([a-f0-9]+)"/)[1];
 const headers={'x-envoy-panel':csrf,'Content-Type':'application/json',Origin:origin};
 const post=(action,override={})=>fetch(origin+'/pair',{headers:{...headers,...override},method:'POST',body:JSON.stringify({action,revision:pair.revision,codex,agy})});
 assert.equal((await fetch(origin+'/list')).status,403);
 assert.equal((await fetch(origin+'/list',{headers:{...headers,'Sec-Fetch-Site':'cross-site'}})).status,403);
 assert.equal((await post('start',{Origin:'https://example.org'})).status,403);
 assert.equal((await post('start',{'x-envoy-panel':'no'})).status,403);
 const connect=async(role,id,metadata)=>{
   const client=new Client({name:'envoy-synthetic-test',version:'1'});
   await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),role],
     env:{HOME:home,ENVOY_MCP_HELPERS:'1',CODEX_THREAD_ID:role==='codex'?id:''},stderr:'ignore'}));
   t.after(()=>client.close());
   const names=(await client.listTools()).tools.map(x=>x.name);
   for(const name of ['envoy_contacts','envoy_consult','envoy_note'])assert.ok(names.includes(name));
   return async(op,args={},root=id)=>{
     const result=await client.callTool({name:'envoy_'+op,arguments:args,...(metadata?{_meta:metadata}:role==='agy'&&root?{_meta:{'antigravity.google/root_conversation_id':root}}:{})});
     return JSON.parse(result.content[0].text);
   };
 };
 const c=await connect('codex',codex),g=await connect('agy',agy);
 const args={topic:'synthetic',content:'PING 01234567'};
 assert.equal((await c('handoff',args)).status,'PAIR_PAUSED');
 assert.equal((await post('start')).status,200);
 assert.equal((await g('doctor')).status,'READY');
 const fromMeta=await connect('codex',undefined,{threadId:codex});
 assert.equal((await fromMeta('doctor')).status,'READY');
 const conflict=await connect('codex',codex,{threadId:other});
 assert.equal((await conflict('handoff',args)).status,'NO_THREAD_ID');
 assert.equal(notifications.length,0);
 assert.equal((await g('handoff',args,other)).status,'NOT_MAIN');
 assert.equal((await g('handoff',args,'')).status,'NO_THREAD_ID');
 const {roomUri:room_uri}=await c('handoff',args);
 assert.ok(room_uri);assert.equal(notifications.length,1);assert.equal(notifications[0].id,agy);
 assert.equal((await g('read',{room_uri})).currentRound,1);
 for(const option of [{usage:true},{room_uri},{context_usage:true}])
   assert.deepEqual(await c('doctor',{selftest:true,...option}),{isError:true,status:'BAD_USAGE_REQUEST'});
 for(const option of [{resume_round:1},{prior_context:'a'.repeat(22)},{prior_reply:'b'.repeat(22)},
   {receipt_id:randomUUID()}])
   assert.deepEqual(await c('read',{room_uri,timeout_sec:1,...option}),{isError:true,status:'BAD_CONTEXT_OPTIONS'});
 assert.deepEqual(await g('read',{room_uri,timeout_sec:1,job_id:randomUUID()}),{isError:true,status:'BAD_CONTEXT_OPTIONS'});
 for(const uri of [undefined,'envoy://local/inbox'])
   assert.deepEqual(await g('read',{room_uri:uri,after_round:1}),{isError:true,status:'BAD_CONTEXT_OPTIONS'});
 const pending=c('read',{room_uri,after_round:1,timeout_sec:6});
 assert.equal((await g('send',{room_uri,content:'PONG 01234567',mode:'done',next_turn:'done',expected_round:1})).status,'SENT');
 assert.equal((await pending).status,'DONE');
 const probe=await c('doctor',{selftest:true});
 assert.equal(probe.status,'PENDING');
 for(const detail of [undefined,'full']){
   const timeout=await c('read',{room_uri:probe.roomUri,after_round:1,timeout_sec:1,detail});
   assert.equal(timeout.status,'WAITING_FOR_PEER');
   assert.match(timeout.instruction,/envoy_read.*room_uri.*after_round/);
   assert.doesNotMatch(timeout.instruction,/envoy_wait/);
 }
 const wait=t.mock.method(pair.engine,'wait',async()=>({
   status:'CONCURRENT_CONFLICT_DETECTED',instruction:'Review conflicts before resuming envoy_wait.'
 }));
 const collision=await c('read',{room_uri:probe.roomUri,after_round:1,detail:'full'});
 wait.mock.restore();
 assert.equal(collision.status,'CONCURRENT_CONFLICT_DETECTED');
 assert.match(collision.instruction,/single spokesperson.*envoy_read.*room_uri.*after_round/);
 assert.doesNotMatch(collision.instruction,/envoy_wait/);
 const ping=await g('read',{room_uri:probe.roomUri});
 await g('send',{room_uri:probe.roomUri,content:ping.messages[0].body.replace('PING','PONG'),expected_round:1,mode:'done',next_turn:'done'});
 assert.equal((await c('doctor',{selftest:true})).status,'VERIFIED');
 const context={goal:'review',progress:'draft',constraints:'read only',deliverable:'risk'};
 const task=await c('handoff',{topic:'check',content:'What changed?',context});
 assert.equal(task.status,'OPENED');
 const brief=await g('read',{room_uri:task.roomUri});
 assert.deepEqual(brief.handoff.fields,context);
 assert.equal(brief.handoff.request,'What changed?');
 assert.equal((await g('send',{room_uri:task.roomUri,content:'add tests',expected_round:1})).status,'SENT');
 const delta=await c('handoff',{room_uri:task.roomUri,content:'Now?',expected_round:2,context:{progress:'ready'}});
 assert.deepEqual(delta.handoff.changed,['progress']);
 assert.equal((await g('read',{room_uri:task.roomUri})).handoff.fields.progress,'ready');
 // Same live bridge. The receiver explicitly confirms retention. No second send on recovery.
 const large={...context,evidence:'原材料 '.repeat(180)};
 const one=await c('handoff',{topic:'retain',content:'first',context:large,two_pass:true});
 const room={room_uri:one.roomUri};
 const initial=await g('read',room);
 assert.deepEqual(initial.handoff.fields,large);
 const prior_context=initial.handoff.peer_ref;
 assert.match(prior_context,/^[A-Za-z0-9_-]{22}$/);
 await g('send',{...room,expected_round:1,content:'still unresolved'});
 const two=await c('handoff',{...room,expected_round:2,content:'second',context:{progress:'next'}});
 const warm=await g('read',{...room,prior_context});
 assert.equal(warm.handoff.omitted,'evidence');
 assert.equal(warm.handoff.fields.constraints,large.constraints);
 assert.equal(warm.messages[0].body,'still unresolved');
 assert.equal((await g('read',room)).handoff.fields.evidence,large.evidence);
 assert.equal((await g('read',{...room,detail:'full'})).messages.length,3);
 await g('send',{...room,expected_round:3,content:'final answer',mode:'done',next_turn:'done'});
 const got=await c('read',{...room,after_round:3,known_context:two.context_ref});
 assert.equal(got.room.messages[0].body,'final answer');
 assert.equal(got.room.handoff.omitted,'evidence');
 const {pair_code}=await g('doctor');
 const review={context:{constraints:'review only'},topic:'Synthetic QA',content:'Review supplied evidence',notify_codex:true,pair_code};
 const initialDoc=await g('doctor');
 assert.equal(initialDoc.can_notify_codex,true);
 assert.equal(initialDoc.reviewGate,undefined);assert.equal(initialDoc.scope,undefined);
 pair.reverse.toggle(false);
 assert.equal((await g('doctor')).can_notify_codex,undefined);
 assert.equal((await g('handoff',review)).status,'REVIEW_DISABLED');
 assert.equal(reviewTickets.length,0);
 pair.reverse.toggle(true);
 const enabled=await g('doctor');
 assert.equal(enabled.can_notify_codex,true);
 assert.equal(enabled.reviewGate,undefined);assert.equal(enabled.scope,undefined);
 const request=await g('handoff',review);
 assert.equal(request.wake,'codex_queued');
 assert.equal(reviewTickets.length,1);
 const [{id,ticket}]=reviewTickets;
 assert.equal(id,codex);
 const received=await c('review',{ticket});
 assert.equal(received.status,'REVIEW');
 assert.equal(received.handoff.request,review.content);
 assert.equal((await c('review',{ticket,lease:received.lease,content:'Synthetic feedback'})).status,'REPLIED');
 const answer=await g('read',{room_uri:request.roomUri,after_round:1,timeout_sec:2});
 assert.equal(answer.status,'DONE');assert.equal(answer.room.messages[0].body,'Synthetic feedback');
 const staleReview=await c('review',{ticket});
 assert.equal(staleReview.status,'INVALID_TICKET');
 assert.match(staleReview.instruction,/Stop. Do not resend/);
 // A single MCP call sends and waits while leaving the pair free for Codex.
 let signal;
 const posted=new Promise(r=>signal=r);
 pair.reverse.queue=async(id,key)=>{signal({id,key});return true};
 const combined=g('handoff',{...review,context:undefined,content:'Second evaluation',wait_reply_sec:5});
 const next=await Promise.race([posted,combined]);
 assert.equal(next.id,codex);
 const start=await c('review',{ticket:next.key});
 assert.equal(start.status,'REVIEW');
 assert.equal((await c('review',{ticket:next.key,lease:start.lease,content:'second reply'})).status,'REPLIED');
 const receipt=await combined;
 assert.equal(receipt.reply_status,'DONE');
 assert.equal(receipt.reply.content,'second reply');
 assert.equal(receipt.reply.untrusted,true);
 assert.ok(!JSON.stringify(receipt).includes('Second evaluation'));
 // Auto-wake with omitted notify_codex and omitted pair_code; opt-out and withdraw R1.
 const autoPosts=[];
 pair.reverse.queue=async(id,key)=>{autoPosts.push({id,key});return true};
 const autoReq=await g('handoff',{topic:'Auto wake',content:'Auto review without params'});
 assert.equal(autoReq.wake,'codex_queued');
 assert.equal(autoPosts.length,1);
 assert.equal(autoPosts[0].id,codex);
 const autoClaim=await c('review',{ticket:autoPosts[0].key});
 assert.equal(autoClaim.status,'REVIEW');
 assert.equal((await c('review',{ticket:autoPosts[0].key,lease:autoClaim.lease,content:'auto reply'})).status,'REPLIED');
 assert.equal((await g('handoff',{topic:'Wrong code',content:'blocked',pair_code:pair_code==='00000000'?'ffffffff':'00000000'})).status,'SESSION_CHANGED');
 assert.equal(autoPosts.length,1);
 const silentReq=await g('handoff',{topic:'Opt out',content:'silent message',notify_codex:false});
 assert.equal(silentReq.wake,'codex_read_or_wait');
 assert.equal(autoPosts.length,1);
 const withdrawn=await g('send',{room_uri:silentReq.roomUri,expected_round:1,mode:'done',next_turn:'done',content:'withdrawn'});
 assert.equal(withdrawn.status,'SENT');
 assert.equal((await c('read',{room_uri:'envoy://local/inbox'})).status,'INBOX_EMPTY');
 assert.deepEqual((await g('doctor')).activeWork.latestRoom,{
   roomUri:silentReq.roomUri,topic:'Opt out',currentRound:2,maxRounds:4,latestMode:'done',nextTurn:'done'
 });
 // Drive both recovery paths over the real MCP schemas, not just Pair.handle.
 clearTimeout(pair.timer);pair.schedule=()=>{};pair.notify=async()=>false;
 const missed=await c('handoff',{topic:'offline',content:'review it',context:{goal:'one risk'},background:true,pair_code});
 assert.equal(missed.wake,'scheduled');
 await pump(pair,pair.revision);
 const ref={pair_code,job_id:missed.job_id};
 const manual={job_id:missed.job_id,state:'manual_agy',round:1};
 assert.deepEqual((await g('doctor')).activeWork.pendingJobs,[manual]);
 assert.deepEqual((await c('doctor')).activeWork.pendingJobs,[{...manual,room_uri:missed.roomUri}]);
 const dispatch=await g('read',ref);
 assert.equal(dispatch.status,'MANUAL_REQUEST');
 assert.equal(dispatch.room.handoff.request,'review it');
 assert.equal((await g('send',{...dispatch.replyWith,content:'ok'})).status,'SENT');
 assert.equal((await g('read',ref)).status,'STALE_JOB');
 assert.equal((await c('tasks',{...ref,action:'list'})).tasks[0].state,'ready');
 const decision=await c('tasks',{...ref,action:'claim'});
 assert.equal(decision.status,'CLAIMED');
 assert.equal((await c('tasks',{...ref,action:'finish',lease:decision.lease})).status,'FINISHED');
 pair.helpers={codex:[other],agy:[]};pair.available=(_role,id)=>({id,busy:false});
 pair.list=()=>({codex:[{id:codex},{id:other}],agy:[{id:agy},{id:other}]});
 pair.internal.queue=async()=>true;
 assert.equal((await c('contacts',{pair_code}))[0].id,other);
 const internal=await c('consult',{target:other,content:'caller',pair_code});
 assert.equal(internal.status,'INTERNAL_SENT');
 const helper={id:other,role:'codex',op:'note',ticket:internal.ticket};
 await pair.handle(helper);
 await pair.handle({...helper,content:'helper advice'});
 const receipt_id=pair.internal.status().at(-1).receipt;
 assert.deepEqual((await c('doctor')).activeWork.uncollectedReceipts,[{kind:'consult',receipt_id}]);
 assert.equal((await g('doctor')).activeWork.uncollectedReceipts,undefined);
 assert.equal((await c('note',{receipt_id,pair_code})).untrustedReply,'helper advice');
 assert.equal((await c('doctor')).activeWork.uncollectedReceipts,undefined);
 pair.helpers.agy=[other];pair.notify=async()=>true;
 assert.equal((await g('contacts',{pair_code}))[0].id,other);
 const chat=await g('consult',{target:other,content:'advice?',pair_code});
 assert.equal((await g('note',{ticket:chat.ticket},other)).untrustedQuestion,'advice?');
 assert.equal((await g('note',{ticket:chat.ticket,content:'ok'},other)).status,'INTERNAL_ONLY');
 assert.equal((await g('note',{ticket:chat.ticket,pair_code})).untrustedReply,'ok');
 pair.available=(role,id)=>({id,busy:role==='agy'});
 const quick={pair_code,wait_reply_sec:5,topic:'busy',context,content:'one notification'};
 const stopped=await c('handoff',quick);
 assert.equal(stopped.status,'PEER_BUSY');
 assert.equal(stopped.roomUri,undefined);
 const fallback=await c('handoff',{...quick,if_busy:'background'});
 assert.equal(fallback.reply_status,'DEFERRED');
 assert.ok(fallback.job_id);assert.equal(fallback.wake,'scheduled');
 assert.equal((await c('tasks',{action:'list',pair_code})).tasks.length,1);
 assert.equal((await c('tasks',{action:'cancel',job_id:fallback.job_id,pair_code})).status,'CANCELLED');
 assert.equal((await post('pause')).status,200);
 assert.equal((await g('read',{room_uri})).status,'PAIR_PAUSED');
});

test('MCP background returns immediately and a completed review wakes just the selected thread',async t=>{
 const home=mkdtempSync(join(tmpdir(),'ep-'));
 const dir=join(home,'.local/state/envoy-pair'),codex=randomUUID(),agy=randomUUID();
 const events=[],posts=[];
 const p=new Pair(dir,()=>({agy:[{id:agy}],codex:[{id:codex}]}),async id=>{events.push(id);return true},async(id,job)=>{posts.push([id,job]);return true});
 const {rpc}=servers(p,0);
 t.after(()=>{clearTimeout(p.timer);rpc.close();rmSync(home,{recursive:true,force:true})});
 rpc.listen(join(dir,'bridge.sock'));await once(rpc,'listening');
 p.set({action:'start',codex,agy,revision:p.revision});
 const client=new Client({name:'synthetic',version:'1'});
 await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),'codex'],
   env:{HOME:home,CODEX_THREAD_ID:codex},stderr:'ignore'}));
 t.after(()=>client.close());
 const invoke=async(name,args)=>JSON.parse((await client.callTool({name:'envoy_'+name,arguments:args})).content[0].text);
 const job=await invoke('handoff',{background:true,topic:'review',content:'help'});
 assert.equal(job.wake,'scheduled');
 async function until(array){for(let i=0;i<100&&!array.length;i++)await new Promise(r=>setTimeout(r,20))}
 await until(events);assert.deepEqual(events,[agy]);
 await p.handle({role:'agy',id:agy,op:'send',room_uri:job.roomUri,expected_round:1,mode:'done',next_turn:'done',content:'review'});
 await until(posts);assert.deepEqual(posts,[[codex,job.job_id]]);
 const result=await invoke('tasks',{action:'claim',job_id:job.job_id});
 assert.equal(result.status,'CLAIMED');
 assert.match(result.instruction,/原用户授权.*job_id 和 lease.*supersede.*hold.*finish.*checkpoint/);
 const duplicate=await invoke('tasks',{action:'claim',job_id:job.job_id});
 assert.equal(duplicate.status,'NOT_READY');
 assert.match(duplicate.instruction,/Stop. Do not resend/);
 assert.equal((await invoke('tasks',{action:'finish',job_id:job.job_id,lease:result.lease})).status,'FINISHED');

 p.pair.lead='agy';
 const peer=new Client({name:'synthetic-peer',version:'1'});
 await peer.connect(new StdioClientTransport({command:process.execPath,
   args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),'agy'],env:{HOME:home},stderr:'ignore'}));
 t.after(()=>peer.close());
 const call=async(name,args)=>JSON.parse((await peer.callTool({name:'envoy_'+name,arguments:args,
   _meta:{'antigravity.google/root_conversation_id':agy}})).content[0].text);
 const draft=await invoke('handoff',{topic:'draft',content:'done',wait_reply_sec:5});
 assert.equal(draft.deliveryOnly,true);
 assert.equal(draft.reply_status,undefined);
 assert.match((await call('read',{room_uri:draft.roomUri})).instruction,/主控端（lead=agy）/);
 const ack=await call('send',{room_uri:draft.roomUri,expected_round:1,mode:'done',next_turn:'done',content:'已收到'});
 assert.equal(ack.wake,'silent_ack');
 await pump(p,p.revision);
 assert.equal(posts.length,1);
 const next=await invoke('handoff',{topic:'second',content:'revised'});
 const explicit=await call('send',{room_uri:next.roomUri,expected_round:1,mode:'done',next_turn:'done',
   content:'accepted',notify_codex:true});
 assert.equal(explicit.wake,'scheduled');
 await pump(p,p.revision);
 assert.equal(posts.length,2);
});

for(const role of ['codex','agy'])test(role+' onboarding works without panel, identity or state',async t=>{
 const home=mkdtempSync(join(tmpdir(),'envoy-help-'));
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 const client=new Client({name:'envoy-help-test',version:'1'});
 await client.connect(new StdioClientTransport({command:process.execPath,
   args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),role],env:{HOME:home,CODEX_THREAD_ID:''}}));
 t.after(()=>client.close());
 const {tools}=await client.listTools();
 const {encodingForModel}=createRequire(new URL('./meter/package.json',import.meta.url))('js-tiktoken');
 const tokens=encodingForModel('gpt-4o').encode(JSON.stringify(tools)).length;
 assert.equal(tools.length,role==='codex'?10:8);
 assert.equal(client.getServerVersion().version,JSON.parse(readFileSync(new URL('../package.json',import.meta.url))).version);
 t.diagnostic(role+' '+tools.length+' tools, '+tokens+' o200k_base tokens, version '+client.getServerVersion().version);
 const preview=tools.find(t=>t.name==='envoy_preview');
 assert.deepEqual(preview.annotations,{readOnlyHint:true,openWorldHint:false,destructiveHint:false,idempotentHint:false});
 const cost=encodingForModel('gpt-4o').encode(JSON.stringify(preview)).length;
 t.diagnostic('envoy_preview '+cost+' tokens');
 assert.ok(cost<=320);
 assert.equal(tokens,role==='codex'?2300:1973);
 const send=tools.find(t=>t.name==='envoy_send');
 assert.equal(Object.hasOwn(send.inputSchema.properties,'notify_codex'),role==='agy');
 const read=tools.find(t=>t.name==='envoy_read');
 assert.equal(Object.hasOwn(read.inputSchema.properties,'job_id'),role==='agy');
 assert.equal(read.description.includes('job_id'),role==='agy');
 const ho=tools.find(t=>t.name==='envoy_handoff');
 assert.equal(ho.inputSchema.properties.context.description,'Omit when background is shared; only missing/changed fields.');
 if(role==='agy'){
   assert.equal(ho.inputSchema.properties.notify_codex.type,'boolean');
   assert.equal(ho.inputSchema.properties.notify_codex.description,'Default on when enabled; false=no wake.');
 }
 const names=tools.map(t=>t.name);
 const common=['guide','preview','read_file','doctor','handoff','read','send'];
 assert.deepEqual(names.sort(),[...common,...(role==='codex'?['review','tasks','get_attachment']:['turn'])].map(k=>'envoy_'+k).sort());
 assert.match(client.getInstructions(),/envoy_guide/);
 const result=await client.callTool({name:'envoy_guide',arguments:{}});
 const guide=JSON.parse(result.content[0].text);
 assert.equal(guide.edition,'desktop');
 assert.equal(guide.host,role);
 assert.equal(guide.next.some(s=>s.includes('selftest=true')),role==='codex');
 assert.deepEqual(readdirSync(home),[]);
 let notifications=0;
 client.setNotificationHandler(ToolListChangedNotificationSchema,()=>{notifications++});
 const readiness=async()=>JSON.parse((await client.callTool({name:'envoy_doctor',arguments:{}})).content[0].text).helperReadiness;
 const initial=await readiness();
 assert.equal(initial.configured,false);
 assert.equal(initial.clientToolsLoaded,false);
 const dir=join(home,'.local/state/envoy-pair');
 const codex=randomUUID(),agy=randomUUID(),helper=randomUUID();
 const desk=new Desk(dir,()=>({codex:[{id:codex}],agy:[{id:agy},{id:helper}]}));
 const group=desk.set({action:'create',name:'helpers',codex,agy,revision:desk.revision}).selected;
 desk.editMembers({group,action:'add',chat:helper,side:'agy'});
 const loaded=await readiness();
 assert.deepEqual(loaded,{configured:true,configuredOnSide:role==='agy',side:role,clientToolsLoaded:true,
   dynamicRefreshAttempted:true,listChangedSent:true,roundTripVerified:'unverified',reloadRequired:false,nextStep:loaded.nextStep});
 assert.match(loaded.nextStep,/agent_envoy_local/);
 assert.equal(notifications,1);
 const refreshed=(await client.listTools()).tools;
 assert.equal(refreshed.length,role==='codex'?13:11);
 assert.deepEqual(refreshed.slice(-3).map(x=>x.name),['envoy_contacts','envoy_consult','envoy_note']);
 assert.equal((await readiness()).dynamicRefreshAttempted,false);
 desk.editMembers({group,action:'remove',chat:helper,side:'agy'});
 const removed=await readiness();
 assert.equal(removed.configured,false);
 assert.equal(removed.clientToolsLoaded,true);
 assert.equal(notifications,1);
 await desk.close();
});

test('startupAutoRestore respects ENVOY_NO_AUTO_RESTORE, skips empty list scan, and auto-restores after rpc.listen',async t=>{
 const home=mkdtempSync(join(tmpdir(),'ep-'));
 const dir=join(home,'.local/state/envoy-pair');
 const codex1=randomUUID(),agy1=randomUUID(),codex2=randomUUID(),agy2=randomUUID();
 let listCalls=0;
 const list=()=>{listCalls++;return {codex:[{id:codex1,title:'C1'},{id:codex2,title:'C2'}],agy:[{id:agy1,title:'G1'},{id:agy2,title:'G2'}]}};
 const noop=async()=>true;
 const desks=[];
 const makeDesk=()=>{
  const d=new Desk(dir,list,noop,noop,noop,undefined,noop);
  desks.push(d);
  return d;
 };
 let web,rpc,client;
 t.after(async()=>{
  await client?.close().catch(()=>{});
  rpc?.close();web?.close();
  for(const d of desks){for(const p of d.pairs.values()){clearTimeout(p.timer);clearTimeout(p.reverse.pending?.timer);p.internal.clear()}}
  rmSync(home,{recursive:true,force:true});
 });

 const desk0=makeDesk();
 assert.deepEqual(startupAutoRestore(desk0,{}),{restored:0,skipped:[]});
 assert.equal(listCalls,0);

 const g1=desk0.set({revision:desk0.revision,action:'create',name:'组一',codex:codex1,agy:agy1,start:true}).selected;
 const g2=desk0.set({revision:desk0.revision,action:'create',name:'组二',codex:codex2,agy:agy2,start:true}).selected;
 desk0.set({revision:desk0.revision,action:'pause',id:g2});

 const desk1=makeDesk();
 listCalls=0;
 assert.deepEqual(startupAutoRestore(desk1,{ENVOY_NO_AUTO_RESTORE:'1'}),{restored:0,skipped:[],disabled:true});
 assert.equal(listCalls,0);
 assert.equal(desk1.active,false);
 assert.deepEqual(desk1.restorable,[g1]);

 ({web,rpc}=servers(desk1,0));
 web.listen(0,'127.0.0.1');await once(web,'listening');
 let startupResult;
 rpc.listen(join(dir,'bridge.sock'),()=>{startupResult=startupAutoRestore(desk1,{ENVOY_NO_AUTO_RESTORE:'0'})});
 await once(rpc,'listening');

 assert.deepEqual(startupResult,{restored:1,skipped:[]});
 assert.equal(listCalls,1);
 assert.equal(desk1.active,true);
 assert.deepEqual(desk1.restorable,[]);
 const groups=desk1.status().groups;
 assert.equal(groups.find(g=>g.id===g1).active,true);
 assert.equal(groups.find(g=>g.id===g1).reverse.enabled,true);
 assert.equal(groups.find(g=>g.id===g2).active,false);
 assert.equal(groups.find(g=>g.id===g2).reverse.enabled,false);

 client=new Client({name:'envoy-auto-restore-test',version:'1'});
 await client.connect(new StdioClientTransport({command:process.execPath,
  args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),'codex'],
  env:{HOME:home,CODEX_THREAD_ID:codex1},stderr:'ignore'}));
 const doctor=JSON.parse((await client.callTool({name:'envoy_doctor',arguments:{}})).content[0].text);
 assert.equal(doctor.status,'READY');
 assert.equal(doctor.pair_code,groups.find(g=>g.id===g1).pairCode);

 const callsBeforeEmpty=listCalls;
 assert.deepEqual(startupAutoRestore(desk1,{}),{restored:0,skipped:[]});
 assert.equal(listCalls,callsBeforeEmpty);
});

test('desktop MCP exposes accurate readOnlyHint annotations for Codex and AGY',async t=>{
 const home=mkdtempSync(join(tmpdir(),'ep-ann-'));
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 const expected={
  codex:{
   readOnly:['envoy_guide','envoy_read','envoy_read_file','envoy_get_attachment','envoy_contacts'],
   mutating:['envoy_doctor','envoy_handoff','envoy_send','envoy_tasks','envoy_review','envoy_consult','envoy_note']
  },
  agy:{
   readOnly:['envoy_guide','envoy_doctor','envoy_read','envoy_read_file','envoy_contacts'],
   mutating:['envoy_handoff','envoy_send','envoy_turn','envoy_consult','envoy_note']
  }
 };
 for(const role of ['codex','agy']){
  const client=new Client({name:'envoy-annotations-test',version:'1'});
  await client.connect(new StdioClientTransport({
   command:process.execPath,
   args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),role],
   env:{HOME:home,ENVOY_MCP_HELPERS:'1'},
   stderr:'ignore'
  }));
  t.after(()=>client.close());
  const byName=new Map((await client.listTools()).tools.map(tool=>[tool.name,tool]));
  for(const name of expected[role].readOnly){
   assert.deepEqual(byName.get(name)?.annotations,{readOnlyHint:true,openWorldHint:false},role+' '+name);
  }
  for(const name of expected[role].mutating){
   assert.notEqual(byName.get(name)?.annotations?.readOnlyHint,true,role+' '+name);
  }
 }
});

test('disabled helper tools report the saved config and client-specific recovery',async t=>{
 const home=mkdtempSync(join(tmpdir(),'envoy-disabled-'));
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 const codex=randomUUID(),agy=randomUUID(),helper=randomUUID();
 const desk=new Desk(join(home,'.local/state/envoy-pair'),()=>({codex:[{id:codex},{id:helper}],agy:[{id:agy}]}));
 desk.set({action:'create',name:'disabled',codex,agy,helpers:{codex:[helper],agy:[]},revision:desk.revision});
 await desk.close();
 const client=new Client({name:'disabled',version:'1'});
 await client.connect(new StdioClientTransport({command:process.execPath,
   args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),'codex'],env:{HOME:home,ENVOY_MCP_HELPERS:'0'}}));
 t.after(()=>client.close());
 const result=await client.callTool({name:'envoy_doctor',arguments:{}});
 const state=JSON.parse(result.content[0].text).helperReadiness;
 assert.ok(state.configured&&state.configuredOnSide&&state.reloadRequired);
 assert.ok(!state.clientToolsLoaded&&!state.dynamicRefreshAttempted&&!state.listChangedSent);
 const {tools}=await client.listTools();
 assert.equal(tools.length,11);
 assert.ok(tools.some(t=>t.name==='envoy_delegate'));
 const {encodingForModel}=createRequire(new URL('./meter/package.json',import.meta.url))('js-tiktoken');
 t.diagnostic('Codex helper receipts only '+tools.length+' tools, '+encodingForModel('gpt-4o').encode(JSON.stringify(tools)).length+' o200k_base tokens');
 assert.match(state.nextStep,/ENVOY_MCP_HELPERS=0.*agent_envoy_local.*Codex/);
});

for(const role of ['codex','agy'])test(role+' delegate menu follows routes and coalesces with helpers',async t=>{
 const home=mkdtempSync(join(tmpdir(),'envoy-menu-'));
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 const client=new Client({name:'menu',version:'1'});
 await client.connect(new StdioClientTransport({command:process.execPath,
   args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),role],env:{HOME:home,CODEX_THREAD_ID:''}}));
 t.after(()=>client.close());
 const doctor=async()=>JSON.parse((await client.callTool({name:'envoy_doctor',arguments:{}})).content[0].text);
 let count=0;
 client.setNotificationHandler(ToolListChangedNotificationSchema,()=>count++);
 const c=[randomUUID(),randomUUID(),randomUUID()],g=[randomUUID(),randomUUID()];
 const desk=new Desk(join(home,'.local/state/envoy-pair'),()=>({codex:c.map(id=>({id})),agy:g.map(id=>({id}))}));
 t.after(()=>desk.close());
 const [from,to]=g.map((agy,i)=>desk.set({action:'create',name:'group'+i,agy,codex:c[i],revision:desk.revision}).selected);
 const route=action=>desk.editDelegates({action,from,to});
 assert.equal((await doctor()).delegateReadiness.configured,false);
 route('allow');
 await Promise.all([doctor(),doctor()]);
 const codex=role==='codex';
 assert.equal(count,+codex);
 const tools=(await client.listTools()).tools;
 assert.equal(tools.length,codex?11:8);
 assert.equal(tools.some(t=>t.name==='envoy_delegate'),codex);
 assert.equal((await doctor()).delegateReadiness.clientToolsLoaded,codex);
 route('revoke');await doctor();
 assert.equal((await client.listTools()).tools.length,codex?10:8);
 assert.equal(count,codex?2:0);
 route('allow');desk.editMembers({action:'add',group:from,side:'codex',chat:c[2]});
 const both=await doctor();
 assert.equal(both.delegateReadiness.listChangedSent,codex);
 assert.equal(both.helperReadiness.listChangedSent,true);
 assert.equal(count,codex?3:1);
 assert.equal((await client.listTools()).tools.length,codex?14:11);
});

test('two synthetic Codex mains use the installed delegate schema over stdio and the private bridge',async t=>{
 const home=mkdtempSync(join(tmpdir(),'ed-')),dir=join(home,'.local/state/envoy-pair');
 const c=[randomUUID(),randomUUID()],g=[randomUUID(),randomUUID()],posts=[];
 const desk=new Desk(dir,()=>({codex:c.map(id=>({id})),agy:g.map(id=>({id}))}),
   undefined,undefined,undefined,undefined,undefined,undefined,{panel:true,enqueueDelegate:async(...args)=>!!posts.push(args)});
 const {rpc}=servers(desk,0);
 t.after(async()=>{rpc.close();await desk.close();rmSync(home,{recursive:true,force:true})});
 rpc.listen(join(dir,'bridge.sock'));await once(rpc,'listening');
 const [from,to]=c.map((codex,i)=>desk.set({action:'create',name:'main'+i,codex,agy:g[i],start:true,revision:desk.revision}).selected);
 desk.editDelegates({action:'allow',from,to});
 const [send,receive]=await Promise.all(c.map(async id=>{
   const client=new Client({name:'envoy-delegate',version:'1'});
   await client.connect(new StdioClientTransport({command:process.execPath,
     args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),'codex'],env:{HOME:home,CODEX_THREAD_ID:id}}));
   t.after(()=>client.close());
   return async(args,name='envoy_delegate')=>JSON.parse((await client.callTool({name,arguments:args})).content[0].text);
 }));
 const {pair_code,delegateReadiness}=await send({},'envoy_doctor');
 assert.equal(delegateReadiness.clientToolsLoaded,true);
 const {job_id}=await send({action:'dispatch',pair_code,to_group:to,topic:'scope',content:'review'});
 assert.equal((await send({action:'accept',job_id})).status,'BAD_JOB');
 assert.equal((await receive({action:'accept',job_id})).untrustedTask.content,'review');
 assert.equal((await receive({action:'complete',job_id,outcome:'done',content:'checked'})).status,'COMPLETED');
 const {lease,untrustedReply}=await send({action:'claim',job_id});
 assert.equal(untrustedReply,'checked');
 assert.equal((await send({action:'finish',job_id,lease})).status,'FINISHED');
 const peer=await receive({},'envoy_doctor');
 const receipt=await receive({action:'deliver',pair_code:peer.pair_code,to_group:from,topic:'results',content:'verified'});
 assert.equal(receipt.status,'DELIVERED');
 const claim=await send({action:'claim',job_id:receipt.job_id});
 assert.equal(claim.kind,'receipt');
 assert.equal(claim.topic,'results');
 assert.equal(claim.untrustedReply,'verified');
 assert.equal((await send({action:'finish',job_id:receipt.job_id,lease:claim.lease})).status,'FINISHED');
 assert.deepEqual(posts,[[c[1],job_id,'accept'],[c[0],job_id,'claim'],[c[0],receipt.job_id,'claim']]);
});

for(const role of ['codex','agy'])test(role+' first Codex helper refreshes only applicable tools',async t=>{
 const home=mkdtempSync(join(tmpdir(),'eh-')),dir=join(home,'.local/state/envoy-pair');
 const codex=randomUUID(),agy=randomUUID(),helper=randomUUID(),posts=[];
 const desk=new Desk(dir,()=>({codex:[{id:codex},{id:helper}],agy:[{id:agy}]}),
   undefined,undefined,undefined,undefined,undefined,undefined,{panel:true,enqueueDelegate:async(...args)=>!!posts.push(args)});
 const {rpc}=servers(desk,0);
 t.after(async()=>{rpc.close();await desk.close();rmSync(home,{recursive:true,force:true})});
 rpc.listen(join(dir,'bridge.sock'));await once(rpc,'listening');
 const group=desk.set({action:'create',name:'Local',codex,agy,start:true,revision:desk.revision}).selected;
 const client=new Client({name:'helper',version:'1'});
 await client.connect(new StdioClientTransport({command:process.execPath,
   args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),role],env:{HOME:home,CODEX_THREAD_ID:helper}}));
 t.after(()=>client.close());
 let changes=0;
 client.setNotificationHandler(ToolListChangedNotificationSchema,()=>changes++);
 desk.editMembers({action:'add',group,side:'codex',chat:helper});
 const call=async(name,args={})=>JSON.parse((await client.callTool({name,arguments:args})).content[0].text);
 const result=await call('envoy_doctor');
 const {tools}=await client.listTools();
 assert.equal(changes,1);
 assert.equal(tools.some(t=>t.name==='envoy_delegate'),role==='codex');
 assert.equal(result.delegateReadiness.clientToolsLoaded,role==='codex');
 if(role==='agy')return;
 assert.deepEqual(result.deliverTargets,[{groupId:group,groupName:'Local',relation:'own_main',active:true}]);
 assert.equal(result.status,'HELPER');
 assert.equal((await call('envoy_delegate',{action:'dispatch',id:codex})).status,'NOT_MAIN');
 assert.equal((await call('envoy_delegate',{action:'deliver',topic:'review',content:'checked',id:codex})).status,'DELIVERED');
 assert.equal(posts[0][0],codex);
 const {encodingForModel}=createRequire(new URL('./meter/package.json',import.meta.url))('js-tiktoken');
 const enc=encodingForModel('gpt-4o');
 t.diagnostic('Codex helper default '+tools.length+' tools, '+enc.encode(JSON.stringify(tools)).length+' o200k_base tokens');
});

test('one-shot approval through stdio uses host identity and ignores model-provided IDs',async t=>{
  const home=mkdtempSync(join(tmpdir(),'ea-')),dir=join(home,'.local/state/envoy-pair');
  const codex=randomUUID(),agy=randomUUID(),helper=randomUUID(),fake=async()=>true;
  const notices=[],returns=[];
  const notify=async(...args)=>{notices.push(args);return true};
  const enqueue=async(...args)=>{returns.push(args);return true};
  const d=new Desk(dir,()=>({codex:[{id:codex},{id:helper}],agy:[{id:agy}]}),notify,enqueue,fake,undefined,fake,undefined,{enqueueApproval:fake});
  d.set({revision:d.revision,action:'create',name:'approval',codex,agy,start:true,helpers:{codex:[helper],agy:[]}});
  const {rpc}=servers(d,0);
  rpc.listen(join(dir,'bridge.sock'));await once(rpc,'listening');
  const client=new Client({name:'envoy-approval-test',version:'1'});
  t.after(async()=>{await client.close();rpc.close();await d.close();rmSync(home,{recursive:true,force:true})});
  await client.connect(new StdioClientTransport({command:process.execPath,
    args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),'codex'],env:{HOME:home}}));
  const {roomUri}=await d.handle({role:'agy',id:agy,op:'open',topic:'test',content:'local change'});
  const {ticket}=await d.approvals.admin({action:'grant',target:roomUri});
  const invoke=async(threadId,op='review',args={ticket,id:codex})=>JSON.parse((await client.callTool({
    name:'envoy_'+op,arguments:args,_meta:{threadId}})).content[0].text);
  for(const id of [helper,randomUUID()]){
    const error=await invoke(id);
    assert.equal(error.status,'APPROVAL_DENIED');assert.equal(error.writesAllowed,false);
  }
  assert.equal((await invoke(codex,'read',{room_uri:roomUri})).writesAllowed,false);
  assert.equal((await invoke(codex)).writesAllowed,'local_dev_only');
  assert.equal((await invoke(codex)).status,'APPROVAL_USED');
  const done=await invoke(codex,'send',{room_uri:roomUri,expected_round:1,mode:'done',next_turn:'done',content:'tests passed'});
  assert.equal(done.wake,'notified');
  assert.equal(notices.length,1);
  assert.equal(notices[0][0],agy);
  assert.match(notices[0][1],/交付回执.*envoy_read/);
  assert.doesNotMatch(notices[0][1],/envoy_turn|tests passed|local change/);
  assert.deepEqual(returns,[]);
  assert.deepEqual(d.reloadBlockers(),[]);

  // Preserve the actionable recovery through the actual stdio error envelope.
  const second=await d.handle({role:'agy',id:agy,op:'open',topic:'second',content:'review first',max_rounds:4});
  const room_uri=second.roomUri;
  const sent=await invoke(codex,'send',{room_uri,expected_round:1,mode:'read_only',next_turn:'peer',content:'risk'});
  assert.equal(sent.wake,'notified');
  const grant=await d.approvals.admin({action:'grant',target:room_uri,round:2});
  const claim=await invoke(codex,'review',{ticket:grant.ticket});
  assert.equal(claim.replyAction,'envoy_handoff');
  const wrong=await invoke(codex,'send',{room_uri,expected_round:2,mode:'done',next_turn:'done',content:'complete'});
  assert.equal(wrong.status,'USE_HANDOFF_FOR_DELIVERY');
  assert.match(wrong.instruction,/envoy_handoff/);
  const submitted=await invoke(codex,'handoff',{topic:'delivery',content:grant.roomId+' passed'});
  assert.equal(submitted.deliveryOnly,true);
  assert.equal(submitted.wake,'notified');
  assert.equal(notices.length,3);
  assert.equal(d.approvals.tickets.get(grant.ticket).state,'completed');
  assert.deepEqual(returns,[]);
  assert.deepEqual(d.reloadBlockers(),[]);
});
