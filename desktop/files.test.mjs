import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync,symlinkSync,mkdirSync,writeFileSync,chmodSync,linkSync} from 'node:fs';

import {once} from 'node:events';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {fileURLToPath} from 'node:url';
import {Files,loadFile,fileMax,missingFile,checkFile} from './files.mjs';

import {Desk} from './desk.mjs';
import {Pair} from './pair.mjs';
import {servers} from './panel.mjs';

test('private outbox only, strict type and complete secret scan',async t=>{
 const base=mkdtempSync(join(tmpdir(),'envoy-file-')),box=join(base,'outbox');
 t.after(()=>rmSync(base,{recursive:true,force:true}));
 mkdirSync(box,{mode:0o700});
 const path=join(box,'a.md');
 const write=b=>writeFileSync(path,b,{mode:0o600});
 for(const file of ['../a.md','x.pdf','.env.txt','x.md/other.txt'])await assert.rejects(loadFile(base,file));
 for(const b of ['',Buffer.alloc(fileMax+1),Buffer.from([255]),'binary\0','api_key=abcdefg','/Users/local/sample','xyz\nBearer abcdefghi']){
   write(b);await assert.rejects(loadFile(base,'a.md'));
 }
 write('safe');chmodSync(path,0o644);await assert.rejects(loadFile(base,'a.md'));
 chmodSync(path,0o600);symlinkSync(path,join(box,'s.md'));await assert.rejects(loadFile(base,'s.md'));
 linkSync(path,join(box,'h.md'));await assert.rejects(loadFile(base,'a.md'));
});
test('expiry and capacity release',t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1});
 const files=new Files(),out={roomUri:'demo',round:1};
 files.bind({bytes:Buffer.from('x'),meta:{sha256:'demo'}},out,'codex');
 const q={room_uri:'demo',attachment_id:out.attachments[0].id,sha256:'demo'};
 assert.equal(files.read(q).text,'x');
 t.mock.timers.setTime(1800001);
 assert.throws(()=>files.read(q),/FILE_UNAVAILABLE/);assert.equal(files.list('demo').length,0);
 files.clear();
});
test('real MCP file version, boundaries, room, roles, warnings and no implicit disk access',async t=>{
 const home=mkdtempSync(join(tmpdir(),'ei-'));
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 const dir=join(home,'.local/state/envoy-pair'),outbox=join(dir,'outbox');
 mkdirSync(outbox,{recursive:true,mode:0o700});
 const codex=randomUUID(),agy=randomUUID(),notices=[];
 const pair=new Pair(dir,()=>({agy:[{id:agy}],codex:[{id:codex}]}),async(_,msg)=>{notices.push(msg);return true});
 const {rpc}=servers(pair,0);
 t.after(()=>rpc.close());rpc.listen(join(dir,'bridge.sock'));await once(rpc,'listening');
 pair.set({action:'start',revision:pair.revision,codex,agy});
 async function connect(role){
   const client=new Client({name:'fixture',version:'1'});
   await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),role],
     env:{HOME:home,CODEX_THREAD_ID:role==='codex'?codex:''},stderr:'ignore'}));
   t.after(()=>client.close());
   return async(op,args,root=agy)=>{
     const response=await client.callTool({name:'envoy_'+op,arguments:args,...(role==='agy'?{_meta:{'antigravity.google/root_conversation_id':root}}:{})});
     return {...JSON.parse(response.content[0].text),blocks:response.content};
   };
 }
 const c=await connect('codex'),g=await connect('agy');
 const file='审阅.md',path=join(outbox,file);
 const content='备忘\r\n'+'x'.repeat(16373)+'🌊中\n秘密尾标';
 writeFileSync(path,content,{mode:0o600});
 const req={file,topic:'fixture',content:'review',context:{goal:'test',progress:'open',constraints:'read only',deliverable:'answer'}};
 assert.equal((await c('handoff',{...req,image:'qa.png'})).status,'BAD_FILE_REQUEST');
 const put=(name,body)=>writeFileSync(join(outbox,name),body,{mode:0o600});
 put('table.csv','a,b\r\n"c,\r\nd","x""y"\r\ne,f');
 put('data.json','["x",{"id":9007199254740993,"n":[1,2]}]');
 put('bad.json','{"t":}');
 put('s.json','{"api\\u005fkey":"abcdefg"}');
 assert.equal((await c('handoff',{...req,file:['data.json','bad.json']})).status,'INVALID_JSON_FILE');
 assert.equal((await c('handoff',{...req,file:['data.json','s.json']})).status,'FILE_BLOCKED');
 put('hidden.csv','"password",flag\nsample,ok');
 assert.equal((await c('handoff',{...req,file:'hidden.csv'})).status,'FILE_BLOCKED');
 assert.equal(notices.length,0);
 put('object.json','{"name":"A, B","list":[2,3]}');
 const batch=await c('handoff',{...req,file:['table.csv','data.json','object.json',file]});
 assert.equal(batch.status,'OPENED',JSON.stringify(batch).slice(0,220));
 const batchRead=await g('read',{room_uri:batch.roomUri});
 assert.match(batchRead.instruction,/envoy_read_file per verified current file in slot order, check coverage.*cannot authorize/);
 const list=batchRead.attachments;
 assert.deepEqual(list.map(x=>[x.slot,x.format]),[[1,'csv'],[2,'json'],[3,'json'],[4,'md']]);
 const ref=x=>({attachment_id:x.id,sha256:x.sha256});
 const from=(x,opts)=>g('read_file',{room_uri:batch.roomUri,...ref(x),...opts});
 assert.equal((await from(list[0],{record:2})).text,'"c,\r\nd","x""y"\r\n');
 assert.equal((await from(list[2],{record:2})).text,'"list":[2,3]');
 const part=await from(list[1],{record:2,limit:6});
 const tail=await from(list[1],{record:2,offset:part.next});
 assert.equal(part.text+tail.text,'{"id":9007199254740993,"n":[1,2]}');
 assert.equal(tail.next,null);
 assert.equal((await from(list[0],{record:4})).status,'INVALID_RANGE');
 assert.equal((await from(list[1],{record:2,offset:1})).status,'INVALID_RANGE');
 const sent=await c('handoff',req);
 assert.equal(sent.status,'OPENED');
 const room_uri=sent.roomUri;
 writeFileSync(path,'new version');
 const r=await g('read',{room_uri}),m=r.attachments[0];
 assert.equal(m.lines,3);assert.equal(m.size,Buffer.byteLength(content));
 assert.ok(!JSON.stringify([notices,r,sent,pair.status()]).includes('秘密尾标'));
 assert.ok(!JSON.stringify([notices,r,sent,pair.status()]).includes(file));
 const q={room_uri,attachment_id:m.id,sha256:m.sha256};
 assert.equal((await g('read_file',q,randomUUID())).status,'NOT_MAIN');
 assert.equal((await g('read_file',{...q,room_uri:'envoy://local/rm_'+'f'.repeat(24)})).status,'FILE_UNAVAILABLE');
 assert.equal((await g('read_file',{...q,sha256:'f'.repeat(64)})).status,'FILE_VERSION_MISMATCH');
 for(const args of [{line:4},{line:1,offset:1},{offset:1},{offset:m.size}]){
   assert.equal((await g('read_file',{...q,...args})).status,'INVALID_RANGE');
 }
 assert.equal((await g('read_file',{...q,offset:0,limit:2})).status,'LIMIT_TOO_SMALL');
 const a=await g('read_file',q);
 assert.equal(a.next,16381);assert.equal(a.partial,true);
 const b=await g('read_file',{...q,offset:a.next});
 assert.equal(b.next,null);assert.equal(b.start,a.end);assert.equal(a.text+b.text,content);
 assert.equal((await g('read_file',{...q,line:3})).text,'秘密尾标');
 await g('send',{room_uri,expected_round:1,content:'checked'});
 const updated=await c('handoff',{file,room_uri,expected_round:2,content:'next'});
 assert.notEqual(updated.attachments[0].sha256,m.sha256);
 const report=await c('doctor',{usage:true,room_uri});
 assert.equal(report.taskUsage.throughRound,3);
 assert.ok(report.taskUsage.timing.fileBytes>m.size);
 assert.ok(report.taskUsage.timing.failedCalls>=6);
 assert.ok(!JSON.stringify(report).includes('秘密尾标'));
 const diff=await g('read_file',{room_uri,...ref(updated.attachments[0]),prior:ref(m)});
 assert.deepEqual([diff.status,diff.start,diff.end,diff.oldEnd],['FILE_CHANGE',0,11,m.size]);
 assert.equal((await g('read_file',{room_uri,...ref(updated.attachments[0]),prior:ref(list[0])})).status,'FILE_UNAVAILABLE');
 assert.equal((await g('read_file',q)).text,a.text);
 pair.pause();pair.set({action:'start',revision:pair.revision,codex,agy});
 assert.equal((await g('read_file',q)).status,'FILE_UNAVAILABLE');
 assert.match((await g('read',{room_uri})).attachmentWarning,/File unavailable/);
});

test('file version tags must match the exact manifest and uploads are exclusive',()=>{
 const msg={accepted:true,authorId:'codex',header:{round:1},body:'[Envoy file abcdefab01234567 · use verified attachments only]'};
 const m={kind:'file',from:'codex',round:1,sha256:'abcdefab01234567'+'c'.repeat(48)};
 assert.equal(missingFile({messages:[msg]},[m]),false);
 for(const change of [{kind:'image'},{sha256:'0'.repeat(64)},{round:3},{from:'agy'}])
   assert.equal(missingFile({messages:[msg]},[{...m,...change}]),true);
 assert.throws(()=>checkFile({op:'open',file_data:'YQ==',file_kind:'md',upload:'YQ=='}),/INVALID_FILE/);
});

test('version ranges preserve UTF-8 boundaries and distinguish deletion from an empty change',()=>{
 const files=new Files(),out={roomUri:'test',round:0};
 const save=s=>{
   out.round++;
   files.bind({bytes:Buffer.from(s),meta:{kind:'file',format:'txt',sha256:'hash'+out.round}},out,'codex');
   const r=out.attachments[0];
   return {attachment_id:r.id,sha256:r.sha256};
 };
 const a=save('甲行尾'),b=save('甲街尾'),c=save('甲尾'),d=save('甲尾');
 const compare=(prior,current)=>files.read({room_uri:'test',...current,prior});
 const bounds=r=>[r.start,r.oldEnd,r.end];
 assert.deepEqual(bounds(compare(a,b)),[3,6,6]);
 assert.deepEqual(bounds(compare(b,c)),[3,6,3]);
 assert.deepEqual(bounds(compare(c,d)),[6,6,6]);
 assert.throws(()=>compare(d,b),/FILE_VERSION_MISMATCH/);
 files.clear();
});

test('AGY reverse review supports single and multi-file read-only slicing with zero leaks, blocks bad files and image mix, and warns on expiry',async t=>{
 const home=mkdtempSync(join(tmpdir(),'erf-'));
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 const dir=join(home,'.local/state/envoy-pair'),outbox=join(dir,'outbox');
 mkdirSync(outbox,{recursive:true,mode:0o700});
 const codex=randomUUID(),agy=randomUUID(),posts=[];
 const list=()=>({codex:[{id:codex,title:'C'}],agy:[{id:agy,title:'G'}]});
 const desk=new Desk(dir,list,async()=>true,async()=>true,async()=>true,undefined,async(id,ticket)=>{
   posts.push({id,ticket});return true;
 });
 const {rpc}=servers(desk,0);
 t.after(()=>{
   for(const p of desk.pairs.values()){clearTimeout(p.timer);clearTimeout(p.reverse.pending?.timer);p.internal.clear()}
   rpc.close();
 });
 rpc.listen(join(dir,'bridge.sock'));await once(rpc,'listening');
 const gid=desk.set({revision:desk.revision,action:'create',name:'Review',codex,agy,start:true}).selected;
 const pair=desk.pairs.get(gid);
 async function connect(role){
   const client=new Client({name:'fixture',version:'1'});
   await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),role],
     env:{HOME:home,CODEX_THREAD_ID:role==='codex'?codex:''},stderr:'ignore'}));
   t.after(()=>client.close());
   return async(op,args)=>JSON.parse((await client.callTool({name:'envoy_'+op,arguments:args,
     ...(role==='agy'?{_meta:{'antigravity.google/root_conversation_id':agy}}:{})})).content[0].text);
 }
 const c=await connect('codex'),g=await connect('agy');
 const put=(name,body)=>writeFileSync(join(outbox,name),body,{mode:0o600});
 const secretFile='secret.txt';
 put(secretFile,'api_key=abcdefg');
 assert.equal((await g('handoff',{file:secretFile,topic:'bad',content:'review',notify_codex:true})).status,'FILE_BLOCKED');
 assert.equal(posts.length,0);
 put('ok.md','synthetic-single-body');
 assert.equal((await g('handoff',{file:'ok.md',image:'qa.png',topic:'mix',content:'review',notify_codex:true})).status,'BAD_FILE_REQUEST');
 assert.equal((await g('handoff',{file:'ok.md',image:'qa.png',topic:'mix2',content:'review'})).status,'BAD_FILE_REQUEST');
 assert.equal(posts.length,0);

 const singleName='audit-note.md';
 const singleBody='line-one\n'+'a'.repeat(16380)+'🌊\nsynthetic-tail-token';
 put(singleName,singleBody);
 const single=await g('handoff',{file:singleName,topic:'single',content:'check file',context:{goal:'verify'}});
 assert.equal(single.wake,'codex_queued');
 assert.equal(posts.length,1);
 assert.equal(posts[0].id,codex);
 const statusSingle=JSON.stringify([desk.status(),posts]);
 assert.ok(!statusSingle.includes(singleName)&&!statusSingle.includes('synthetic-tail-token'));
 const rev1=await c('review',{ticket:posts[0].ticket});
 assert.equal(rev1.status,'REVIEW');
 assert.equal(rev1.attachments.length,1);
 assert.equal(rev1.attachmentWarning,undefined);
 assert.match(rev1.instruction,/envoy_read_file.*envoy_get_attachment/);
 const m1=rev1.attachments[0];
 const q1={room_uri:single.roomUri,attachment_id:m1.id,sha256:m1.sha256};
 const sliceA=await c('read_file',q1);
 assert.equal(sliceA.partial,true);
 const sliceB=await c('read_file',{...q1,offset:sliceA.next});
 assert.equal(sliceB.next,null);
 assert.equal(sliceA.text+sliceB.text,singleBody);
 assert.equal((await c('read_file',{...q1,line:3})).text,'synthetic-tail-token');
 assert.equal((await c('review',{ticket:posts[0].ticket,lease:rev1.lease,content:'single checked'})).status,'REPLIED');

 put('rows.csv','h1,h2\nr1,"v1-synthetic"\nr2,v2');
 put('items.json','["alpha",{"key":"beta-synthetic"}]');
 const batchName='batch-note.md';
 put(batchName,'batch-md-synthetic');
 const batch=await g('handoff',{file:['rows.csv','items.json',batchName],topic:'batch',content:'check batch',context:{goal:'verify batch'}});
 assert.equal(batch.wake,'codex_queued');
 assert.equal(posts.length,2);
 const statusBatch=JSON.stringify([desk.status(),posts]);
 for(const hidden of ['rows.csv','items.json',batchName,'v1-synthetic','beta-synthetic','batch-md-synthetic'])
   assert.ok(!statusBatch.includes(hidden));
 const rev2=await c('review',{ticket:posts[1].ticket});
 assert.equal(rev2.status,'REVIEW');
 assert.deepEqual(rev2.attachments.map(x=>[x.slot,x.format]),[[1,'csv'],[2,'json'],[3,'md']]);
 const readSlot=(i,extra={})=>c('read_file',{room_uri:batch.roomUri,attachment_id:rev2.attachments[i].id,sha256:rev2.attachments[i].sha256,...extra});
 assert.equal((await readSlot(0,{record:2})).text,'r1,"v1-synthetic"\n');
 assert.equal((await readSlot(1,{record:2})).text,'{"key":"beta-synthetic"}');
 assert.equal((await readSlot(2)).text,'batch-md-synthetic');
 assert.equal((await c('review',{ticket:posts[1].ticket,lease:rev2.lease,content:'batch checked'})).status,'REPLIED');

 const expireName='expiring.md';
 put(expireName,'temporary-body');
 const expiring=await g('handoff',{file:expireName,topic:'expire',content:'check expiry'});
 assert.equal(expiring.wake,'codex_queued');
 assert.equal(posts.length,3);
 const expId=expiring.attachments[0].id,expSha=expiring.attachments[0].sha256;
 pair.files.clear();
 const rev3=await c('review',{ticket:posts[2].ticket});
 assert.equal(rev3.status,'REVIEW');
 assert.deepEqual(rev3.attachments,[]);
 assert.match(rev3.attachmentWarning,/File unavailable/);
 assert.equal((await c('read_file',{room_uri:expiring.roomUri,attachment_id:expId,sha256:expSha})).status,'FILE_UNAVAILABLE');
 assert.equal((await c('review',{ticket:posts[2].ticket,lease:rev3.lease,content:'held: expired'})).status,'REPLIED');
});

test('multi-round AGY reverse review attaches staged file on R3 delta follow-up and passes previousReply',async t=>{
 const home=mkdtempSync(join(tmpdir(),'erf-mr-'));
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 const dir=join(home,'.local/state/envoy-pair'),outbox=join(dir,'outbox');
 mkdirSync(outbox,{recursive:true,mode:0o700});
 const codex=randomUUID(),agy=randomUUID(),posts=[];
 const list=()=>({codex:[{id:codex,title:'C'}],agy:[{id:agy,title:'G'}]});
 const desk=new Desk(dir,list,async()=>true,async()=>true,async()=>true,undefined,async(id,ticket)=>{
   posts.push({id,ticket});return true;
 });
 const {rpc}=servers(desk,0);
 t.after(()=>{
   for(const p of desk.pairs.values()){clearTimeout(p.timer);clearTimeout(p.reverse.pending?.timer);for(const q of p.reverse.backlog??[])clearTimeout(q.timer);p.internal.clear()}
   rpc.close();
 });
 rpc.listen(join(dir,'bridge.sock'));await once(rpc,'listening');
 desk.set({revision:desk.revision,action:'create',name:'MultiReview',codex,agy,start:true});
 async function connect(role){
   const client=new Client({name:'fixture',version:'1'});
   await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),role],
     env:{HOME:home,CODEX_THREAD_ID:role==='codex'?codex:''},stderr:'ignore'}));
   t.after(()=>client.close());
   return async(op,args)=>JSON.parse((await client.callTool({name:'envoy_'+op,arguments:args,
     ...(role==='agy'?{_meta:{'antigravity.google/root_conversation_id':agy}}:{})})).content[0].text);
 }
 const c=await connect('codex'),g=await connect('agy');
 const r1=await g('handoff',{topic:'mr',max_rounds:4,content:'r1 question',context:{goal:'verify multi',progress:'v1'}});
 assert.equal(r1.wake,'codex_queued');
 assert.equal(posts.length,1);
 const rev1=await c('review',{ticket:posts[0].ticket});
 assert.equal(rev1.round,1);assert.equal(rev1.maxRounds,4);assert.equal(rev1.previousReply,undefined);
 assert.equal((await c('review',{ticket:posts[0].ticket,lease:rev1.lease,content:'r2 feedback'})).status,'REPLIED');

 writeFileSync(join(outbox,'delta.md'),'delta-synthetic-line-1\ndelta-synthetic-tail',{mode:0o600});
 const r3=await g('handoff',{room_uri:r1.roomUri,expected_round:2,content:'r3 delta question',context:{progress:'v2'},file:'delta.md'});
 assert.equal(r3.wake,'codex_queued');
 assert.equal(r3.round,3);
 assert.equal(posts.length,2);
 const rev3=await c('review',{ticket:posts[1].ticket});
 assert.equal(rev3.round,3);assert.equal(rev3.maxRounds,4);
 assert.equal(rev3.previousReply,'r2 feedback');
 assert.deepEqual(rev3.handoff.fields,{goal:'verify multi',progress:'v2'});
 assert.equal(rev3.attachments.length,1);
 const att=rev3.attachments[0];
 assert.equal(att.round,3);
 const sliced=await c('read_file',{room_uri:r1.roomUri,attachment_id:att.id,sha256:att.sha256,line:2});
 assert.equal(sliced.text,'delta-synthetic-tail');
 assert.equal((await c('review',{ticket:posts[1].ticket,lease:rev3.lease,content:'r4 closed'})).status,'REPLIED');
 const final=await g('read',{room_uri:r1.roomUri});
 assert.equal(final.currentRound,4);assert.equal(final.latestMode,'done');assert.equal(final.nextTurn,'done');
});
