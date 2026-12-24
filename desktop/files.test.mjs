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
