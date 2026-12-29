import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createAnalytics} from './analytics.mjs';
import {RoomStats,countBodies} from './room-stats.mjs';

const mkdir=p=>fs.mkdirSync(p,{recursive:true,mode:0o700});
const write=(p,v)=>fs.writeFileSync(p,JSON.stringify(v),{mode:0o600});
const base=1700000000000,iso=n=>new Date(base+n).toISOString();
function fixture(t){
  const dir=fs.mkdtempSync(join(tmpdir(),'analytics-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const [key,groupId,codex,agy]=Array.from({length:4},()=>randomUUID());
  const root=join(dir,key,'rooms'),roomStats=new RoomStats();
  const pair={dir,roomStats,pair:{key,codex,agy}};
  const run=createAnalytics({pairs:new Map([[groupId,pair]])},dir);
  function add(i,topic='Topic',n=2,withdraw=false){
    const roomId='rm_'+i.toString(16).padStart(24,'0'),path=join(root,roomId);
    mkdir(join(path,'messages'));
    write(join(path,'room.json'),{version:1,roomId,opener:'codex',expectedPeer:'agy',topic,createdAt:iso(i)});
    for(let seq=1;seq<=n;seq++){
      const authorId=seq%2||withdraw?'codex':'agy',done=seq===n&&n>1;
      const text='[ENVOY | R'+seq+'/4 | mode:'+(done?'done':'read_only')+' | from:'+authorId+' | next:'+(done?'done':'peer')+']\nsecret正文';
      write(join(path,'messages','00000'+seq+'.json'),{seq,authorId,text,createdAt:iso(i*seq)});
    }
    return {path,uri:'envoy://local/'+roomId};
  }
  return {dir,key,codex,agy,pair,root,add,run:(refresh=false)=>run({groupId,refresh})};
}

test('aggregate all bodies, first peer reply and valid pickup times, only latest 20 summaries',async t=>{
  const f=fixture(t);
  for(let i=1;i<=20;i++)f.add(i);
  const {uri}=f.add(21,'A\n\u200b'+'字'.repeat(50),4);
  f.pair.roomStats.wrote({roomUri:uri,round:1},'codex');
  f.pair.roomStats.mark(uri,'claimedAt',base+42+40);
  f.add(22,join(f.dir,'private-path'),1);f.add(23,['secret',randomUUID()].join('='),2,true);
  // A finished job with R2 may still have a protocol turn available.
  const second=join(f.root,'rm_'+'1'.padStart(24,'0'),'messages/000002.json');
  const reply=JSON.parse(fs.readFileSync(second));
  reply.text=reply.text.replace('mode:done','mode:read_only').replace('next:done','next:peer');
  write(second,reply);
  const dbPath=join(f.dir,'tasks-'+f.key+'.sqlite'),db=new DatabaseSync(dbPath);
  db.exec('CREATE TABLE jobs(room,sent,arrived,changed,state)');
  db.prepare("INSERT INTO jobs VALUES(?,1,?,?,'finished')").run('envoy://local/rm_'+('1'.padStart(24,'0')),base+2,base+22);
  db.close();fs.chmodSync(dbPath,0o600);
  const r=await f.run();
  const {total}=await countBodies([{accepted:true,header:{round:1},body:'secret正文'}]);
  assert.equal(r.roomsTotal,23);assert.equal(r.roomsClosed,22);assert.equal(r.closureRate,95.7);
  assert.equal(r.envoyTotalTokens,total*47);assert.equal(r.envoyAvgTokensPerRoom,Math.round(total*47/23));
  assert.equal(r.medianReplyMs,11);assert.equal(r.medianPickupWaitMs,30);
  assert.equal(r.rooms.length,20);assert.equal(r.rooms[0].createdAt,base+23);
  assert.equal(r.rooms[0].summary,null);assert.equal(r.rooms[1].summary,null);
  assert.equal(r.rooms[0].replyMs,null);assert.equal(r.rooms[1].state,'open');
  assert.equal([...r.rooms[2].summary].length,36);assert.match(r.rooms[2].summary,/^A 字+…$/);
  assert.equal(r.rooms[2].envoyTokens,4*total);
  assert.deepEqual(Object.keys(r.rooms[0]).sort(),'createdAt direction envoyTokens id pickupWaitMs replyMs rounds state summary'.split(' '));
  assert.doesNotMatch(JSON.stringify(r),/secret|正文|private|\u200b|envoy:\/\//);
  assert.deepEqual(r.codex,{available:false});assert.deepEqual(r.agy,{ledgerAvailable:false,steps:null});
  f.pair.pair.key=randomUUID();
  const empty=await f.run();
  assert.equal(empty.roomsTotal,0);assert.equal(empty.closureRate,null);assert.equal(empty.medianReplyMs,null);
});

const line=i=>JSON.stringify({type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{
  input_tokens:i,cached_input_tokens:100,output_tokens:11,reasoning_output_tokens:5}}}})+'\n';
const meta=id=>JSON.stringify({type:'session_meta',payload:{id}})+'\n';
function codexLog(f,name){
  const root=join(f.dir,'.codex'),folder=join(root,'sessions','2026');
  mkdir(folder);
  const log=join(folder,name??'rollout-'+f.codex+'.jsonl');
  const db=new DatabaseSync(join(root,'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id,rollout_path)');
  db.prepare('INSERT INTO threads VALUES(?,?)').run(f.codex,log);db.close();
  return log;
}

test('historical filenames require a matching session header before reading usage',async t=>{
  const f=fixture(t),log=codexLog(f,'historical.jsonl');
  f.add(1);
  fs.writeFileSync(log,meta(f.codex)+line(300),{mode:0o600});
  const a=await f.run();
  assert.equal(a.codex.effectiveNewTokens,211);
  assert.equal(a.codex.cacheHitRate,33.3);
  assert.equal(a.codex.envoySharePct,Number((100*a.envoyTotalTokens/211).toFixed(2)));
  for(const header of ['',meta(randomUUID()),meta(undefined),'x'.repeat(2200000)+'\n']){
    fs.writeFileSync(log,header+line(300));
    assert.deepEqual((await f.run(true)).codex,{available:false});
  }
});

test('read 0644 Codex logs, respect TTL, force refresh and reject unsafe logs',async t=>{
  const f=fixture(t),log=codexLog(f);
  const agy=join(f.dir,'.gemini/antigravity');mkdir(agy);
  const catalog=new DatabaseSync(join(agy,'conversation_summaries.db'));
  catalog.exec('CREATE TABLE conversation_summaries(conversation_id,not_fully_idle,status,killed,step_count); CREATE TABLE conversations_fts(conversation_id,archived)');
  catalog.prepare("INSERT INTO conversation_summaries VALUES(?,0,'CASCADE_RUN_STATUS_IDLE',0,13)").run(f.agy);catalog.close();
  fs.writeFileSync(log,meta(f.codex)+line(120)+'x'.repeat(2200000)+'\n'+line(300)+'{partial',{mode:0o600});
  fs.chmodSync(log,0o644);
  f.add(1);
  const a=await f.run();
  assert.deepEqual(a.codex,{available:true,totalInputTokens:300,cachedInputTokens:100,outputTokens:11,
    reasoningOutputTokens:5,effectiveNewTokens:211,cacheHitRate:33.3,envoySharePct:Number((100*a.envoyTotalTokens/211).toFixed(2))});
  assert.deepEqual(a.agy,{ledgerAvailable:false,steps:13});
  fs.writeFileSync(log,line(500));
  assert.equal((await f.run()).codex.totalInputTokens,300);
  const now=Date.now();
  t.mock.method(Date,'now',()=>now+31000);
  assert.equal((await f.run()).codex.totalInputTokens,500);
  fs.writeFileSync(log,line(600));
  assert.equal((await f.run(true)).codex.totalInputTokens,600);
  fs.chmodSync(log,0o666);
  assert.deepEqual((await f.run(true)).codex,{available:false});
  fs.chmodSync(log,0o600);fs.renameSync(log,log+'.real');fs.symlinkSync(log+'.real',log);
  assert.deepEqual((await f.run(true)).codex,{available:false});
  fs.unlinkSync(log);
  assert.deepEqual((await f.run(true)).codex,{available:false});
});

test('reject a mismatched multi-block session header before reading the tail',async t=>{
  const f=fixture(t),log=codexLog(f);
  fs.writeFileSync(log,' '.repeat(300000)+meta(randomUUID())+line(500),{mode:0o600});
  assert.deepEqual((await f.run()).codex,{available:false});
});

test('read the newest valid cumulative count across blocks in a sparse 2 GiB log',async t=>{
  const f=fixture(t),log=codexLog(f);
  fs.writeFileSync(log,meta(f.codex)+line(120),{mode:0o600});
  fs.truncateSync(log,2**31);
  fs.appendFileSync(log,'\n'+line(300)+' '.repeat(300000)+line(500)+
    'x'.repeat(2200000)+'\n'+line(-1)+'{partial');
  const start=performance.now();
  assert.equal((await f.run()).codex.totalInputTokens,500);
  t.diagnostic('Sparse log including worker startup: '+Math.round(performance.now()-start)+' ms');
});

test('ignore a partial line at the 64 MiB scan boundary and counts before it',async t=>{
  const f=fixture(t),log=codexLog(f);
  fs.writeFileSync(log,meta(f.codex)+line(120)+'invalid'+line(300),{mode:0o600});
  fs.truncateSync(log,fs.statSync(log).size-line(300).length+64*1024*1024);
  assert.deepEqual((await f.run()).codex,{available:false});
});

test('reject unsafe directory chain, linked room, metadata and message',async t=>{
  const f=fixture(t);
  for(const path of [f.add(1).path,join(f.add(2).path,'room.json'),join(f.add(3).path,'messages/000001.json'),join(f.add(4).path,'messages')]){
    fs.renameSync(path,path+'.outside');fs.symlinkSync(path+'.outside',path);
  }
  fs.chmodSync(f.add(5).path,0o755);
  f.add(6);
  fs.chmodSync(join(f.add(7).path,'room.json'),0o644);
  const result=await f.run();
  assert.equal(result.roomsTotal,1);assert.equal(result.skippedRooms,6);
  fs.chmodSync(f.root,0o755);
  await assert.rejects(f.run(true),/UNAVAILABLE/);
  fs.chmodSync(f.root,0o700);
  const baseDir=join(f.dir,f.key);
  fs.renameSync(baseDir,baseDir+'.real');fs.symlinkSync(baseDir+'.real',baseDir);
  await assert.rejects(f.run(true),/UNAVAILABLE/);
});
