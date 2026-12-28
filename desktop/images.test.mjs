import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync,symlinkSync,mkdirSync,writeFileSync} from 'node:fs';
import {crc32,deflateSync} from 'node:zlib';
import {once} from 'node:events';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {fileURLToPath} from 'node:url';
import {Images,raster,checkUpload} from './images.mjs';
import {call} from './client.mjs';
import {loadImage} from './image-source.mjs';
import {Pair} from './pair.mjs';
import {servers} from './panel.mjs';

function chunk(tag,data){
 const buf=Buffer.alloc(data.length+12);
 buf.writeUInt32BE(data.length);buf.write(tag,4);data.copy(buf,8);
 buf.writeUInt32BE(crc32(buf.subarray(4,-4)),buf.length-4);
 return buf;
}
function sample(width=240,height=240){
 const noise=width*height<100_000; // Keep large fixtures compressible under the PNG byte cap.
 const header=Buffer.alloc(13);
 header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;header[9]=2;
 const rows=Array.from({length:height},()=>noise?Buffer.concat([Buffer.of(0),randomBytes(3*width)]):Buffer.alloc(1+3*width));
 return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
   chunk('tEXt',Buffer.from('Comment\0synthetic-private')),chunk('IDAT',deflateSync(Buffer.concat(rows))),chunk('IEND',Buffer.alloc(0))]);
}
test('full_res needs an image before any RPC',async()=>{
 for(const full_res of ['true',1,null])
   assert.deepEqual(await call('codex',randomUUID(),{op:'send',content:'check',image:'valid.png',full_res},'/invalid'),
     {isError:true,status:'BAD_IMAGE_REQUEST'});
 for(const image of [undefined,null,'',' ',[],[''],['valid.png',''],['valid.png','  '],['valid.png',1]])
   assert.deepEqual(await call('codex',randomUUID(),{op:'send',content:'check',image,full_res:true},'/invalid'),
     {isError:true,status:'BAD_IMAGE_REQUEST'});
});
test('scaled PNG IHDR preserves aspect ratio and never enlarges',{skip:process.platform!=='darwin'},async t=>{
 const dir=mkdtempSync(join(tmpdir(),'ei-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 mkdirSync(join(dir,'outbox'),{mode:0o700});
 writeFileSync(join(dir,'outbox','large.png'),sample(1200,2400));
 const size=async options=>{
   const {width,height}=raster(Buffer.from(await loadImage(dir,'large.png',options),'base64'));
   return [width,height];
 };
 assert.deepEqual(await size(),[800,1600]);
 assert.deepEqual(await size({fullRes:'true'}),[800,1600]);
 assert.deepEqual(await size({fullRes:true}),[1200,2400]);
 assert.deepEqual(await size({maxEdge:800}),[400,800]);
 for(const maxEdge of [0,-1,1.5,Infinity,NaN,'800',null])await assert.rejects(size({maxEdge}),/INVALID_MAX_EDGE/);
 writeFileSync(join(dir,'outbox','large.png'),sample(320,160));
 assert.deepEqual(await size(),[320,160]);
});
test('strip metadata, bound text and pixel storage, expire and revoke',t=>{
 t.mock.timers.enable({apis:['Date','setTimeout']});
 const png=sample(),store=new Images(),a={upload:png.toString('base64'),scope:'test'};
 assert.equal(raster(png).bytes.includes('synthetic-private'),false);
 assert.throws(()=>raster(png.subarray(0,-3)),/INVALID_IMAGE/);
 assert.throws(()=>checkUpload({...a,op:'send',content:'x'.repeat(100000)}),/TOO_LARGE/);
 assert.throws(()=>store.prepare({...a,scope:null},'send'),/SESSION_CHANGED/);
 assert.throws(()=>store.prepare({...a,upload:a.upload+'!'},'open'),/INVALID_IMAGE/);
 assert.throws(()=>store.prepare(a,'read'),/INVALID_IMAGE/);
 const out={roomUri:'r',round:1};
 for(let i=0;i<16;i++)store.bind(store.prepare(a,'open'),out,'codex');
 assert.throws(()=>store.prepare(a,'send'),/IMAGE_CAPACITY/);
 const {id}=out.attachments[0];
 assert.equal(store.read('r',id).status,'IMAGE');
 assert.throws(()=>new Images().read('r',id),/ATTACHMENT_UNAVAILABLE/);
 t.mock.timers.setTime(1800001);
 assert.ok(store.prepare(a,'open'));
 assert.throws(()=>store.read('r',id),/ATTACHMENT_UNAVAILABLE/);
 assert.equal(store.list('r').length,0);
});
test('MCP local image handoff, native image response, reply, identity and session fences',{skip:process.platform!=='darwin'},async t=>{
 const home=mkdtempSync(join(tmpdir(),'ei-'));
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 const dir=join(home,'.local/state/envoy-pair'),outbox=join(dir,'outbox');
 mkdirSync(outbox,{recursive:true,mode:0o700});
 const image='qa.png';
 writeFileSync(join(outbox,image),sample());
 symlinkSync(join(outbox,image),join(outbox,'alias.png'));
 await assert.rejects(loadImage(dir,'../qa.png'),/INVALID_IMAGE_NAME/);
 await assert.rejects(loadImage(dir,'alias.png'));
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
 const req={image,topic:'fixture',content:'check',context:{goal:'test',progress:'done',constraints:'read only',deliverable:'color'}};
 assert.equal((await c('handoff',{...req,image:'alias.png'})).status,'INVALID_IMAGE');
 assert.equal((await c('handoff',{...req,pair_code:'ffffffff'===pair.revision.slice(-8)?'00000000':'ffffffff'})).status,'SESSION_CHANGED');
 assert.equal(notices.length,0);
 const context=t.mock.method(pair,'doctorContext');
 writeFileSync(join(outbox,'before.png'),sample(1800,900));
 writeFileSync(join(outbox,'after.png'),sample(1000,2000));
 const batch=await c('handoff',{...req,image:['before.png','after.png'],full_res:true,pair_code:pair.revision.slice(-8)});
 assert.equal(batch.status,'OPENED',JSON.stringify(batch).slice(0,200));
 const pairRead=await g('read',{room_uri:batch.roomUri});
 assert.equal(context.mock.callCount(),0);
 assert.deepEqual(pairRead.attachments.map(x=>[x.slot,x.width,x.height]),[[1,1800,900],[2,1000,2000]]);
 assert.equal(pairRead.attachmentWarning,undefined);
 for(const x of pairRead.attachments)assert.equal((await g('read_file',{room_uri:batch.roomUri,attachment_id:x.id})).status,'IMAGE');
 assert.equal((await c('handoff',{...req,image:[image,'alias.png']})).status,'INVALID_IMAGE');
 assert.equal(notices.length,1);
 const sent=await c('handoff',req);
 assert.equal(sent.status,'OPENED',JSON.stringify(sent).slice(0,230));
 const room_uri=sent.roomUri;
 assert.match(pairRead.instruction,/envoy_read_file without sha256.*slot order.*Report if invisible/);
 const read=await g('read',{room_uri});
 assert.equal(read.detail,'compact');
 assert.deepEqual(read.attachments,sent.attachments);
 assert.ok(!JSON.stringify(read).includes(image)&&JSON.stringify(read).length<8000);
 const get={room_uri,attachment_id:read.attachments[0].id};
 for(const option of [{line:1},{offset:0},{limit:1},{record:1},{prior:{attachment_id:get.attachment_id,sha256:'a'.repeat(64)}}]){
   const bad=await g('read_file',{...get,...option});
   assert.equal(bad.isError,true);
   assert.equal(bad.status,'BAD_CONTEXT_OPTIONS');
 }
 const got=await g('read_file',get);
 assert.equal(got.blocks[1].type,'image');
 assert.equal(got.blocks[1].mimeType,'image/png');
 const bytes=Buffer.from(got.blocks[1].data,'base64');
 assert.ok(bytes.length>96*1024&&!bytes.includes('synthetic-private'));
 assert.equal(raster(bytes).width,240);
 assert.equal((await g('read_file',get,randomUUID())).status,'NOT_MAIN');
 assert.equal((await g('read_file',{...get,room_uri:'envoy://local/rm_'+'f'.repeat(24)})).status,'ATTACHMENT_UNAVAILABLE');
 writeFileSync(join(outbox,'wide.png'),sample(2400,1200));
 const reply=await g('send',{room_uri,image:'wide.png',full_res:true,expected_round:1,mode:'done',next_turn:'done',content:'checked'});
 assert.equal(reply.status,'SENT');
 const later=await c('read',{room_uri});
 assert.equal(later.attachments.length,2);
 assert.equal(later.attachments[1].width,2400);
 assert.equal((await c('get_attachment',{room_uri,attachment_id:later.attachments[1].id})).status,'IMAGE');
 pair.pause();
 assert.equal((await g('read_file',get)).status,'PAIR_PAUSED');
 pair.set({action:'start',revision:pair.revision,codex,agy});
 assert.equal((await g('read_file',get)).status,'ATTACHMENT_UNAVAILABLE');
 assert.match((await g('read',{room_uri})).attachmentWarning,/expired/);
 pair.pause();
});
test('phone JPEG orientation applied before removing metadata',{skip:process.platform!=='darwin'},async t=>{
 const {execFileSync}=await import('node:child_process');
 const {readFileSync}=await import('node:fs');
 const dir=mkdtempSync(join(tmpdir(),'ei-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 mkdirSync(join(dir,'outbox'),{mode:0o700});
 const png=join(dir,'input.png'),jpg=join(dir,'sample.jpg');
 writeFileSync(png,sample());
 const exif=Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000','hex');
 for(const [width,height,expected] of [[120,60,[60,120]],[2400,1200,[800,1600]]]){
   execFileSync('/usr/bin/sips',['-z',String(height),String(width),'-s','format','jpeg',png,'--out',jpg]);
   const raw=readFileSync(jpg);
   writeFileSync(join(dir,'outbox','phone.jpg'),Buffer.concat([raw.subarray(0,2),exif,raw.subarray(2)]));
   const converted=raster(Buffer.from(await loadImage(dir,'phone.jpg'),'base64'));
   assert.deepEqual([converted.width,converted.height],expected);
 }
});
