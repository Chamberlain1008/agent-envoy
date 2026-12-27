import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {checkForUpdate,compareSemver,isNewerVersion,updateNotice} from './update-check.mjs';

const url='https://github.com/Chamberlain1008/agent-envoy/releases/tag/v0.2.11';
const release={tag_name:'v0.2.11',html_url:url,author:'ignored'};
const ttl=12*60*60*1000;
function fixture(t){
  const stateDir=mkdtempSync(join(tmpdir(),'envoy-update-'));
  t.after(()=>rmSync(stateDir,{recursive:true,force:true}));
  const calls=[];
  const fetcher=async(...args)=>{calls.push(args);return Response.json(release)};
  const run=opts=>checkForUpdate({currentVersion:'0.2.10',stateDir,env:{},now:1,fetcher,...opts});
  return {run,calls,file:join(stateDir,'update-check.json')};
}
test('stable release ordering compares all three components numerically',()=>{
  assert.equal(compareSemver('v0.2.10','0.2.9'),1);
  assert.equal(compareSemver('0.2.10','v0.2.10'),0);
  assert.equal(compareSemver('0.99.99','1.0.0'),-1);
  assert.ok(isNewerVersion('1.10.0','1.9.99'));
  assert.equal(isNewerVersion('1.0.0-rc','0.9.0'),false);
});
test('fixed anonymous request, private minimal cache and exact twelve hour expiry',async t=>{
  const {run,calls,file}=fixture(t);
  const expected={latestVersion:'0.2.11',releaseUrl:url,checkedAt:1};
  assert.deepEqual(await run(),expected);
  assert.deepEqual(JSON.parse(readFileSync(file)),expected);
  assert.equal(statSync(file).mode&0o777,0o600);
  assert.deepEqual(await run({now:()=>ttl}),expected);
  assert.equal(calls.length,1);
  const [endpoint,init]=calls[0];
  assert.equal(endpoint,'https://api.github.com/repos/Chamberlain1008/agent-envoy/releases/latest');
  assert.equal(init.redirect,'error');
  assert.equal(init.credentials,'omit');
  assert.deepEqual(init.headers,{Accept:'application/vnd.github+json','User-Agent':'agent-envoy/0.2.10'});
  await run({now:ttl+1});
  assert.equal(calls.length,2);
});
test('opt out, invalid releases, oversize bodies and unsafe cached links fail closed',async t=>{
  const {run,calls,file}=fixture(t);
  assert.equal(await run({env:{ENVOY_NO_UPDATE_CHECK:'1'}}),null);
  assert.equal(calls.length,0);
  for(const tag_name of ['v1.2','2.3.4-beta',' 1.2.3',123,null])
    assert.equal(await run({fetcher:async()=>Response.json({...release,tag_name})}),null);
  for(const html_url of ['javascript:alert(1)',url.replace('github.com','github.com.invalid'),url.replace('tag/v0.2.11','..')]){
    assert.equal(await run({fetcher:async()=>Response.json({...release,html_url})}),null);
    assert.equal(updateNotice('1.0.0',{latestVersion:'2.0.0',releaseUrl:html_url}),null);
  }
  assert.equal(await run({fetcher:async()=>Response.json({...release,body:'a'.repeat(65536)})}),null);
  writeFileSync(file,JSON.stringify({checkedAt:1,releaseUrl:'javascript:alert(1)',latestVersion:'9.9.9'}));
  assert.equal(await run({fetcher:async()=>new Response('bad')}),null);
});
test('timeout aborts a stalled request, offline and rate limits fall back silently',async t=>{
  const {run}=fixture(t);
  const cached=await run();
  for(const fetcher of [async()=>{throw Error('offline')},async()=>new Response('',{status:429})])
    assert.deepEqual(await run({ttlMs:0,fetcher}),cached);
  let signal;
  const pending=run({ttlMs:0,fetcher:(_,opts)=>{signal=opts.signal;return new Promise(()=>{})}});
  assert.deepEqual(await pending,cached);
  assert.equal(signal.aborted,true);
});
