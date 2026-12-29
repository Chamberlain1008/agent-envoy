import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {allowedPreview} from './preview.mjs';
import {Pair} from './pair.mjs';
import {Desk} from './desk.mjs';
import {servers} from './panel.mjs';

test('literal loopback HTTP authority and denied ports',()=>{
  for(const host of ['127.0.0.1','localhost','[::1]'])assert.ok(allowedPreview('http://'+host+':3000/'));
  for(const url of ['https://example.com','file:///tmp/index','javascript:alert(1)','data:text/html,a','chrome://version',
    ...['example.com','192.168.0.1','10.1.1.1','172.31.1.1','169.254.0.1','0.0.0.0','user:pw@localhost','@localhost',
      '127.1','2130706433','localhost:0','localhost:65536','127.0.0.1:48773','localhost:48123'].map(x=>'http://'+x+'/')])
    assert.equal(allowedPreview(url,48123),false,url);
  const old={...process.env};
  try{
    process.env.ENVOY_DENIED_PORTS='45678, 45679';
    process.env.ENVOY_PANEL_PORT='45680';
    for(const n of [45678,45679,45680])assert.equal(allowedPreview('http://[::1]:'+n,48123),false);
  }finally{
    for(const key of ['ENVOY_DENIED_PORTS','ENVOY_PANEL_PORT'])if(old[key]===undefined)delete process.env[key];else process.env[key]=old[key];
  }
});
function fixture(t,localPreview){
  const home=mkdtempSync(join(tmpdir(),'ep-')),dir=join(home,'.local/state/envoy-pair');
  const binding={codex:randomUUID(),agy:randomUUID(),key:randomUUID(),localPreview};
  const pair=new Pair(dir,()=>({}),()=>{},undefined,{binding});
  const call=args=>pair.handle({op:'preview',role:'agy',id:binding.agy,...args});
  t.after(async()=>{await pair.preview.close();rmSync(home,{recursive:true,force:true})});
  return {pair,call,home,dir,binding};
}
test('pause and opt-out prevent launch even for an authorized main',async t=>{
  const {pair,call}=fixture(t,false);
  const open={action:'open',url:'http://localhost:3000'};
  assert.equal((await call(open)).status,'PAIR_PAUSED');
  pair.activate(pair.prepare());
  assert.deepEqual(await call(open),{status:'PREVIEW_DISABLED',isError:true});
  assert.equal(pair.preview.current,undefined);
  pair.pause();
});
function cleaned({child,dir}){
  assert.throws(()=>process.kill(child.pid,0),{code:'ESRCH'});
  assert.ok(!existsSync(dir));
}
test('real Chrome, isolated stdio and socket, network filter, input, mobile and cleanup',async t=>{
  const {pair,call,home,dir,binding}=fixture(t,true);
  pair.activate(pair.prepare());
  const {web,rpc}=servers(pair,0);
  const requests=[];
  const site=createServer((req,res)=>{
    requests.push(req.url);
    if(req.url==='/redirect')return res.writeHead(302,{Location:'http://127.0.0.1:48773/'}).end();
    if(req.url==='/trap')return res.writeHead(302,{Location:'http://127.0.0.1:'+web.address().port+'/trap'}).end();
    res.setHeader('Content-Type','text/html');
    res.end(`<meta name="viewport" content="width=device-width"><title>Fixture</title>
      <button onclick="this.innerText='clicked'">Go</button>
      <input oninput="document.title=this.value"><div id="result"></div>
      <canvas style="position:absolute;left:0;top:100px" onclick="result.textContent+='canvas'"></canvas>
      <script>
        addEventListener('keydown',e=>result.textContent+=e.code);
        console.error('fixture error');
        fetch('https://example.com').catch(()=>{});
        new WebSocket('ws://127.0.0.1:${web.address().port}/trap');
        const ctx=document.querySelector('canvas').getContext('2d');
        const pixels=ctx.createImageData(300,150);
        for(let i=0;i<pixels.data.length;i++)pixels.data[i]=i%4===3?255:Math.random()*256;
        ctx.putImageData(pixels,0,0);
        fetch('/redirect').catch(()=>{});
        fetch('/trap').catch(()=>{});
        fetch('/write',{method:'POST'}).catch(()=>{});
        setTimeout(()=>{throw new Error('page failure')},20);
      </script>`);
  });
  t.after(()=>{for(const h of [web,rpc,site]){h.close();h.closeAllConnections()}});
  let hits=0;
  web.on('request',()=>hits++);
  web.on('upgrade',(_,socket)=>{hits++;socket.destroy()});
  for(const server of [web,site]){server.listen(0,'127.0.0.1');await once(server,'listening')}
  rpc.listen(join(dir,'bridge.sock'));await once(rpc,'listening');
  const client=new Client({name:'preview-test',version:'1'});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('mcp.mjs',import.meta.url)),'codex'],
    env:{HOME:home,CODEX_THREAD_ID:binding.codex},stderr:'ignore'}));
  t.after(()=>client.close());
  const url='http://127.0.0.1:'+site.address().port+'/';
  assert.equal((await call({action:'open',url:'http://localhost:'+web.address().port})).status,'INVALID_PREVIEW');
  const open=await client.callTool({name:'envoy_preview',arguments:{action:'open',url}});
  const data=JSON.parse(open.content[0].text);
  assert.equal(data.status,'OK',JSON.stringify(data));
  assert.equal(open.content[1].type,'image');
  assert.ok(open.content[1].data.length>96*1024);
  assert.equal(open.content[1].mimeType,'image/png');
  assert.equal(Buffer.from(open.content[1].data,'base64').toString('ascii',1,4),'PNG');
  assert.ok(data.untrusted&&data.blockedRequests>=4);
  assert.ok(requests.includes('/redirect')&&requests.includes('/trap')&&!requests.includes('/write'));
  assert.equal(hits,0);
  assert.ok(data.consoleErrors.includes('fixture error'));
  assert.match(data.pageErrors.join(' '),/page failure/);
  const session=pair.preview.current;
  assert.equal(statSync(session.dir).mode&0o777,0o700);
  const act=args=>call({action:'act',screenshot:false,wait_ms:100,...args});
  const clicked=await act({click:data.elements.find(e=>e.tag==='button').ref});
  assert.match(clicked.textExcerpt,/clicked/);
  assert.equal(clicked.image,undefined);
  assert.match((await act({x:50,y:120,key:'p'})).textExcerpt,/canvasKeyP/);
  assert.equal((await act({click:'input',type:'typed'})).title,'typed');
  const mobile=await call({action:'viewport',width:390,height:844,mobile:true});
  assert.deepEqual(mobile.viewport,{width:390,height:844,mobile:true});
  const png=Buffer.from(mobile.image.data,'base64');
  assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[390,844]);
  const shot=await call({action:'snapshot',screenshot:false});
  assert.equal(shot.status,'OK');
  assert.equal(shot.image,undefined);
  const pending=act({key:'Escape'});
  assert.equal((await call({action:'snapshot'})).status,'PREVIEW_BUSY');
  await pending;
  await call({action:'close'});cleaned(session);
  assert.equal((await call({action:'open',url,screenshot:false})).status,'OK');
  const second=pair.preview.current;
  assert.notEqual(second.dir,session.dir);
  await pair.pause();cleaned(second);
});

test('two launches reserve capacity immediately, access downgrade and Desk shutdown cancel startup',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ep-'));
  const chats=()=>Array.from({length:3},()=>({id:randomUUID(),title:'fixture'}));
  const codex=chats(),agy=chats();
  const desk=new Desk(dir,()=>({codex,agy}),()=>{});
  t.after(async()=>{await desk.close();rmSync(dir,{recursive:true,force:true})});
  const groups=codex.map(({id},i)=>desk.set({revision:desk.revision,action:'create',start:true,
    name:'Test '+i,codex:id,agy:agy[i].id}).selected);
  const open=i=>desk.handle({role:'codex',id:codex[i].id,op:'preview',action:'open',url:'http://localhost:3000/'});
  const pending=[open(0),open(1)];
  const sessions=groups.slice(0,2).map(id=>desk.pairs.get(id).preview.current);
  assert.equal((await open(2)).status,'PREVIEW_BUSY');
  desk.set({revision:desk.revision,action:'peer_access',id:groups[0],localPreview:false});
  assert.equal((await open(0)).status,'PREVIEW_DISABLED');
  await sessions[0].closed;
  cleaned(sessions[0]);
  await desk.close();
  cleaned(sessions[1]);
  for(const result of await Promise.all(pending))assert.ok(result.isError);
});
