import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {manager,freePort,panelPort} from './manage.mjs';
import {configure} from './config.mjs';
import {verifyBundle} from './integrity.mjs';

const yes=()=>true;
const c='# user comment\n[settings]\nvalue="escaped"\n';
const a='{"keep":"{}", "mcpServers": { "original": {"args":["}"]} }}';
function fixture(t,opts={}){
  const root=fs.mkdtempSync(join(process.platform==='darwin'?'/private/tmp':tmpdir(),'ei-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const home=join(root,'fake user');
  fs.mkdirSync(home);
  const base=join(root,'build');
  fs.mkdirSync(join(base,'payload/desktop'),{recursive:true});
  for(const f of ['deployment.mjs','index.html'])fs.copyFileSync(join('desktop',f),join(base,'payload/desktop',f));
  const m=manager(home,base,{available:async()=>true,...opts});
  for(const [i,v] of [c,a].entries()){
    fs.mkdirSync(join(m.targets[i],'..'),{recursive:true});
    fs.writeFileSync(m.targets[i],v,{mode:0o600});
  }
  return {...m,home,base};
}
const read=p=>fs.existsSync(p)?fs.readFileSync(p,'utf8'):null;
test('configuration merge preserves original bytes, handles empty hosts, rejects collisions',()=>{
  const [toml,json]=configure([c,a,null],'/path with spaces');
  assert.ok(toml.startsWith(c));
  assert.ok(json.endsWith('"original": {"args":["}"]} }}'));
  assert.equal(JSON.parse(json).mcpServers.agent_envoy_local.args[1],'agy');
  assert.equal(configure([null,null,null],'/test').length,3);
  for(const v of [[toml,a,null],[c,json,null],[c,a,'{}'],[c,'{"x":1,"x":2}',null],['[bad',a,null]])
    assert.throws(()=>configure(v,'/test'));
});
test('cancel, install, no-op, repeat uninstall, application state preserved',async t=>{
  const m=fixture(t);
  assert.equal(await m.install(()=>false),'CANCELLED');
  assert.equal(m.state(),null);
  assert.equal(await m.install(yes),'INSTALLED');
  assert.equal(m.inspect(),'INSTALLED');
  assert.equal(await m.install(()=>{throw Error('should not confirm')}),'UNCHANGED');
  assert.equal(fs.statSync(m.store).mode&0o777,0o700);
  assert.equal(await m.remove(yes),'REMOVED');
  assert.deepEqual(m.targets.map(read),[c,a,null]);
  assert.equal(m.inspect(),'NEW');
  assert.equal(await m.remove(yes),'ABSENT');
  assert.equal(await m.install(yes),'INSTALLED');
});
for(const step of ['runtime',0,1,2,'commit'])test('failure after '+step+' restores exact original',async t=>{
  const m=fixture(t,{checkpoint:i=>{if(step===i)throw Error('ENOSPC')}});
  await assert.rejects(m.install(yes),/ENOSPC/);
  assert.deepEqual(m.targets.map(read),[c,a,null]);
  assert.equal(m.inspect(),'NEW');
});
test('concurrent user edit preserved, drift leaves installation disabled',async t=>{
  const m=fixture(t,{checkpoint:i=>{if(i===0)fs.appendFileSync(m.targets[0],'# hand edit')}});
  await assert.rejects(m.install(yes),/MANUAL_RESTORE_0/);
  assert.ok(read(m.targets[0]).endsWith('# hand edit'));
  assert.equal(read(join(m.dest,'READY')),null);
  assert.equal(m.inspect(),'RECOVERY_REQUIRED');
  fs.writeFileSync(m.targets[0],c);
  assert.equal(await m.remove(yes,true),'RECOVERED');
});
test('symlink, occupied port and drift while prompting are rejected',async t=>{
  const m=fixture(t,{available:async()=>false});
  await assert.rejects(m.install(yes),/PORT_BUSY/);
  const n=fixture(t);
  await assert.rejects(n.install(()=>{fs.appendFileSync(n.targets[0],'# edit');return true}),/CONFIG_CHANGED/);
  fs.renameSync(n.targets[1],n.targets[1]+'.bak');
  fs.symlinkSync(n.targets[1]+'.bak',n.targets[1]);
  assert.throws(()=>n.inspect(),/UNSAFE_FILE/);
});
test('uninstall preserves edits, disabled copy and user data',async t=>{
  const m=fixture(t);await m.install(yes);
  fs.writeFileSync(m.targets[1],'{"changed":true}');
  await assert.rejects(m.remove(yes),/MANUAL_RESTORE_1/);
  assert.equal(read(m.targets[1]),'{"changed":true}');
  assert.equal(read(join(m.dest,'READY')),m.state().id);
  assert.ok(read(m.targets[2])&&read(m.targets[0]).includes('agent_envoy_local'));
});
test('compiled payload is independent, startup gated and app icons local', {skip:!process.env.ENVOY_TEST_BUNDLE},async t=>{
  const base=process.env.ENVOY_TEST_BUNDLE;
  verifyBundle(base);
  assert.equal(read(join(base,'payload/desktop/preview.mjs')),read('desktop/preview.mjs'));
  const {home}=fixture(t);
  const m=manager(home,base,{available:async()=>true});
  await m.install(yes);
  const run=()=>spawnSync(process.execPath,['--input-type=module','-e',
    "import {committed} from './desktop/deployment.mjs';import './desktop/panel.mjs';console.log(committed())"],
    {cwd:m.dest,encoding:'utf8',env:{HOME:home}});
  assert.equal(run().stdout.trim(),'true');
  assert.equal(read(join(m.dest,'SKILL.md')),read('SKILL.md'));
  assert.ok(read(join(m.dest,'dist/guide.js')));
  assert.equal(read(join(m.dest,'desktop/analytics.mjs')),read('desktop/analytics.mjs'));
  const page=read(join(m.dest,'desktop/index.html'));
  assert.match(page,/data:image\/svg/);
  assert.ok(!read(join(base,'payload/desktop/index.html')).includes('image/png;base64'));
  const flag=join(m.dest,'READY'),id=read(flag);
  fs.unlinkSync(flag);assert.equal(run().stdout.trim(),'false');fs.writeFileSync(flag,id);
  assert.equal(await m.remove(yes),'REMOVED');
});
test('abrupt process exit leaves a recoverable journal, no stale exclusive lock',async t=>{
  const m=fixture(t);
  const script="import {manager} from './desktop/installer/manage.mjs';const [h,b]=process.argv.slice(1);await manager(h,b,{available:async()=>true,checkpoint:i=>{if(i===1)process.exit(71)}}).install(()=>true)";
  const p=spawnSync(process.execPath,['--input-type=module','-e',script,m.home,m.base]);
  assert.equal(p.status,71);
  assert.equal(m.inspect(),'RECOVERY_REQUIRED');
  assert.equal(read(join(m.dest,'READY')),null);
  assert.equal(await m.remove(yes,true),'RECOVERED');
  assert.deepEqual(m.targets.map(read),[c,a,null]);
});
test('unrelated settings, new MCP and comments survive uninstall without false drift',async t=>{
  const m=fixture(t);
  await m.install(yes);
  fs.appendFileSync(m.targets[0],'# later\n[mcp_servers.extra]\ncommand = "x"\n');
  const conf=JSON.parse(read(m.targets[1])),entry=conf.mcpServers.agent_envoy_local;
  delete conf.mcpServers.agent_envoy_local;
  conf.mcpServers.later={command:'new'};
  fs.writeFileSync(m.targets[1],JSON.stringify({...conf,mcpServers:{...conf.mcpServers,agent_envoy_local:entry}},null,2));
  fs.writeFileSync(join(m.dest,'.DS_Store'),'ignored');
  assert.equal(m.inspect(),'INSTALLED');
  await m.remove(yes);
  assert.ok(read(m.targets[0]).includes('# later\n[mcp_servers.extra]'));
  assert.ok(!read(m.targets[0]).includes('agent_envoy_local'));
  assert.deepEqual(JSON.parse(read(m.targets[1])),conf);
});
test('invalid or public lock is not mistaken for concurrent installer',async t=>{
  const m=fixture(t);
  fs.mkdirSync(m.store,{mode:0o700,recursive:true});
  const file=join(m.store,'lock.sqlite');
  fs.writeFileSync(file,'not sqlite',{mode:0o600});
  await assert.rejects(m.install(yes),/INVALID_LOCK_DB/);
  fs.chmodSync(file,0o644);
  await assert.rejects(m.install(yes),/UNSAFE_LOCK/);
});
test('recovery after interrupted detach preserves unrelated edits',async t=>{
  let interrupt=true;
  const m=fixture(t,{checkpoint:x=>{if(x==='undo-2'&&interrupt)throw Error('INTERRUPTED')}});
  await m.install(yes);
  fs.appendFileSync(m.targets[0],'# hand edit\n');
  await assert.rejects(m.remove(yes),/INTERRUPTED/);
  interrupt=false;
  assert.equal(await m.remove(yes,true),'RECOVERED');
  assert.ok(read(m.targets[0]).endsWith('# hand edit\n'));
  assert.equal(read(m.targets[1]),a);
});
test('multiline TOML args and comments do not force manual removal',async t=>{
  const m=fixture(t);await m.install(yes);
  const p=m.targets[0];
  fs.writeFileSync(p,read(p).replace(/args = (\[.*\])/,(_,v)=>'args = '+JSON.stringify(JSON.parse(v),null,2)+' # retained')+'# later\n[more]\nx = 3\n');
  assert.equal(m.inspect(),'INSTALLED');
  assert.equal(await m.remove(yes),'REMOVED');
  assert.ok(read(p).includes('# retained\n# later\n[more]'));
});
test('separate volumes blocked before install',async t=>{
  const m=fixture(t);
  fs.mkdirSync(m.store,{recursive:true,mode:0o700});
  const lstat=fs.lstatSync;
  t.mock.method(fs,'lstatSync',function(p,...args){
    const s=lstat(p,...args);
    if(p===m.store)s.dev+=1;
    return s;
  });
  await assert.rejects(m.install(yes),/DIFFERENT_VOLUMES/);
  assert.equal(m.state(),null);
  assert.deepEqual(m.targets.map(read),[c,a,null]);
});
test('panelPort validates ENVOY_PANEL_PORT and freePort(0) probes ephemerally',async()=>{
  assert.equal(panelPort({}),48773);
  assert.equal(panelPort({ENVOY_PANEL_PORT:''}),48773);
  assert.equal(panelPort({ENVOY_PANEL_PORT:'0'}),0);
  assert.equal(panelPort({ENVOY_PANEL_PORT:'49000'}),49000);
  for(const bad of ['abc','-1','65536','48773.5',' 80']){
    assert.throws(()=>panelPort({ENVOY_PANEL_PORT:bad}),/INVALID_PORT/);
  }
  await assert.rejects(freePort(-1),/INVALID_PORT/);
  assert.equal(await freePort(0),true);
});
test('built CLI in a fresh temporary home: verify, install, doctor, duplicate install, uninstall',
  {skip:!process.env.ENVOY_TEST_BUNDLE},async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {home}=fixture(t),root=process.env.ENVOY_TEST_BUNDLE;
  fs.mkdirSync(join(home,'.gemini/antigravity/bin'),{recursive:true});
  fs.writeFileSync(join(home,'.gemini/antigravity/bin/agentapi'),'#!/bin/sh\nexit 1\n',{mode:0o700});
  const fixtureDb=(name,sql)=>{
    const db=new DatabaseSync(join(home,name));try{db.exec(sql)}finally{db.close()}
  };
  fixtureDb('.codex/state_5.sqlite',`CREATE TABLE threads(id,name,archived,source,attached_thread_parent_id,updated_at);
    INSERT INTO threads VALUES('00000000-aaaa-aaaa-aaaa-000000000001','example',0,'cli',NULL,0)`);
  fixtureDb('.gemini/antigravity/conversation_summaries.db',`CREATE TABLE conversation_summaries(conversation_id,title,not_fully_idle,status,nesting_depth,killed,last_modified_time);
    CREATE TABLE conversations_fts(conversation_id,archived);
    INSERT INTO conversation_summaries VALUES('00000000-aaaa-aaaa-aaaa-000000000002','example',0,'CASCADE_RUN_STATUS_IDLE',0,0,0)`);
  // The developer panel owns 48773. Use ENVOY_PANEL_PORT=0 for this fixture's bind probe.
  const command=(...args)=>spawnSync(join(root,'envoy-desktop'),args,{encoding:'utf8',
    env:{HOME:home,PATH:process.env.PATH,ENVOY_PANEL_PORT:'0'}});
  const noYes=command('install');
  assert.notEqual(noYes.status,0);
  assert.match(noYes.stderr,/CONFIRMATION_REQUIRED/);
  const badFlag=command('doctor','--yes');
  assert.notEqual(badFlag.status,0);
  assert.match(badFlag.stderr,/USAGE/);
  for(const [args,expect] of [[['verify'],'校验通过'],[['doctor'],'NEW'],[['install','--yes'],'INSTALLED'],[['doctor'],'INSTALLED'],[['install','--yes'],'同版不改写'],[['uninstall','--yes'],'REMOVED']]){
    const r=command(...args);assert.equal(r.status,0,r.stderr+r.stdout);assert.ok(r.stdout.includes(expect),r.stdout);
  }
  assert.equal(read(join(home,'.codex/config.toml')),c);
  assert.equal(read(join(home,'.gemini/config/mcp_config.json')),a);
});

test('installed socket accepts both matching tools and rejects a legacy process', {skip:!process.env.ENVOY_TEST_BUNDLE},async t=>{
  const {pathToFileURL}=await import('node:url');
  const {once}=await import('node:events');
  const {home}=fixture(t);
  const m=manager(home,process.env.ENVOY_TEST_BUNDLE,{available:async()=>true});
  await m.install(yes);
  const load=name=>import(pathToFileURL(join(m.dest,'desktop',name+'.mjs')));
  const {Pair}=await load('pair'),{servers}=await load('panel'),{call}=await load('client');
  const legacy=await import('../client.mjs');
  const codex='00000000-aaaa-aaaa-aaaa-000000000001',agy='00000000-aaaa-aaaa-aaaa-000000000002';
  const pair=new Pair(join(home,'mock-pair'),()=>({codex:[{id:codex}],agy:[{id:agy}]}),async()=>true);
  const {rpc}=servers(pair,0),path=join(home,'session.sock');
  rpc.listen(path);await once(rpc,'listening');
  try{
    const c=args=>call('codex',codex,args,path),g=args=>call('agy',agy,args,path);
    assert.equal((await c({op:'doctor'})).status,'PAIR_PAUSED');
    pair.set({action:'start',revision:pair.revision,codex,agy});
    assert.equal((await legacy.call('codex',codex,{op:'doctor'},path)).status,'RELOAD_REQUIRED');
    const {roomUri:room_uri}=await c({op:'selftest'});
    const ping=(await g({op:'read',room_uri})).messages[0].body;
    await g({op:'send',room_uri,content:ping.replace('PING','PONG'),expected_round:1,mode:'done',next_turn:'done'});
    assert.equal((await c({op:'selftest'})).status,'VERIFIED');
    const status=await c({op:'health'});
    assert.deepEqual(await (await load('client')).panelHealth(path),status);
    assert.deepEqual(status.hosts.sort(),['agy','codex']);
    assert.equal(status.verified,true);
    assert.ok(!JSON.stringify(status).includes(ping));
    fs.unlinkSync(join(m.dest,'READY'));
    assert.equal((await c({op:'doctor'})).status,'INSTALL_INCOMPLETE');
  }finally{rpc.close()}
});
