import test from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {servers} from './panel.mjs';
import {waterline} from './view.mjs';

const scopes='im:chat:create_by_user im:message contact:user:search im:chat:readonly im:message.send_as_user';
async function panel(t,options={}){
  const calls=[];
  const runner=async(binary,args)=>{
    calls.push([binary,...args].join(' '));
    if(options.failure)throw options.failure;
    const stdout=binary==='gh'?'private_login':JSON.stringify({ok:true,identities:{user:{
      available:true,userName:'private_login',scope:options.scopes??scopes
    }}});
    return {exitCode:0,stdout,stderr:'/Users/private/error'};
  };
  const {web}=servers({},0,{runner,dist:options.dist,apps:options.apps});
  web.listen(0,'127.0.0.1');await once(web,'listening');
  t.after(()=>{web.closeAllConnections();web.close()});
  const origin='http://127.0.0.1:'+web.address().port;
  const html=await (await fetch(origin)).text();
  const token=html.match(/name="session" content="([a-f0-9]+)"/)[1];
  function send(route,data,extra={},method='POST'){
    const headers={origin,'content-type':'application/json','x-envoy-panel':token,...extra};
    return new Promise((resolve,reject)=>{
      const req=request(origin+'/cross-device/'+route,{method,headers},res=>{
        let body='';
        res.setEncoding('utf8').on('data',chunk=>body+=chunk).on('end',()=>{
          resolve({status:res.statusCode,headers:res.headers,body:JSON.parse(body)});
        });
      });
      req.on('error',reject);
      req.end(typeof data==='string'?data:JSON.stringify(data));
    });
  }
  return {post:send,calls,send};
}

test('doctor projects login and scope status without CLI diagnostics or identities',async t=>{
  for(const scope of [scopes,'im:message']){
    const {post,calls}=await panel(t,{scopes:scope});
    assert.equal(calls.length,0);
    const {body,status}=await post('doctor',{});
    assert.equal(status,200);assert.equal(body.readOnly,true);
    assert.equal(body.github.status,'ready');assert.equal(body.feishu.loggedIn,true);
    assert.doesNotMatch(JSON.stringify(body),/private_login|Users|cliPath|identity/);
    assert.deepEqual(calls.sort(),['gh --version','gh api user --jq .login','lark-cli --version','lark-cli auth status --json']);
    if(scope===scopes)assert.deepEqual(body.feishu.missingRecommendedScopes,[]);
    else{
      assert.ok(body.feishu.missingRecommendedScopes.includes('im:message.send_as_user'));
      assert.equal(body.feishu.command,'lark-cli auth login --domain im,contact');
    }
  }
});

test('doctor drops runner errors, paths, credentials and stack traces',async t=>{
  const failure=Error('sk-testABC0123456789secret /Users/example/private');
  const {post,calls}=await panel(t,{failure});
  const {status,body}=await post('doctor',{});
  assert.equal(status,200);
  assert.deepEqual(calls.sort(),['gh --version','lark-cli --version']);
  for(const channel of ['github','feishu']){
    assert.equal(body[channel].status,'error');
    assert.equal(body[channel].loggedIn,false);
  }
  assert.doesNotMatch(JSON.stringify(body),/stack|Error:|\bat |sk-test|ABC0123456789secret|Users|private|file:\/\//i);
});

const draft={channel:'feishu',topic:'Review',content:'Check this change'};
for(const [route,data] of [['doctor',{}],['preview',draft]]){
  test(route+' rejects non-POST methods even with a valid session',async t=>{
    const {send,calls}=await panel(t);
    for(const method of ['GET','PUT','OPTIONS']){
      const res=await send(route,method==='PUT'?data:undefined,{},method);
      assert.equal(res.status,404);
      assert.deepEqual(res.body,{});
    }
    assert.equal(calls.length,0);
  });
  test(route+' enforces the local session, JSON wire limit and CSP before running',async t=>{
    const {post,calls}=await panel(t);
    for(const headers of [{host:'evil.invalid'},{origin:'https://evil.invalid'},{'x-envoy-panel':'bad'},{'sec-fetch-site':'cross-site'}]){
      const res=await post(route,data,headers);
      assert.equal(res.status,403);
      assert.match(res.headers['content-security-policy'],/script-src 'self'; style-src 'self'/);
    }
    for(const headers of [{origin:''},{'content-type':'text/plain'}])
      assert.notEqual((await post(route,data,headers)).status,200);
    assert.equal((await post(route,'{')).body.status,'INVALID_JSON');
    assert.equal((await post(route,{content:'测'.repeat(33000)})).body.status,'TOO_LARGE');
    assert.equal((await post(route,{...data,unexpected:true})).status,409);
    assert.equal(calls.length,0);
  });
  test(route+' degrades without a build',async t=>{
    const {post,calls}=await panel(t,{dist:new URL('./missing-dist/',import.meta.url)});
    assert.deepEqual((await post(route,data)).body,{available:false,reason:'BUILD_REQUIRED'});
    assert.equal(calls.length,0);
  });
}

test('offline previews bind an envelope and never echo blocked inputs in any field',async t=>{
  const {post,calls}=await panel(t);
  for(const channel of ['feishu','github']){
    const peer=channel==='feishu'?'ou_example':'example';
    const {body}=await post('preview',{...draft,channel,peer});
    assert.equal(body.ok,true);assert.equal(body.channel,channel);
    assert.ok(body.preview.includes('next:'+peer+']\nReview\nCheck this change'));
    assert.match(body.scopeSummary,/模拟.*尚未核实/);
    for(const [field,value,type] of [
      ['content','sk-abcdefghijklmnopqrstu','openai_or_api_sk'],
      ['topic','/Users/name/private','local_path'],
      ['peer','t-abcdefghijklmnopqrstu','feishu_token'],
      ['content','{"app_secret":"abcdef123"}','secret_assignment'],
      ['content','https://user:pass123@db.local/app','url_credentials'],
      ['content','password=abcdef123','secret_assignment'],
      ['content','private@example.com','email'],
      ['content','%2Fhome%2Fname%2Fprivate','local_path']
    ]){
      const res=await post('preview',{...draft,channel,[field]:value,strictEmails:true});
      assert.equal(res.status,200);
      assert.deepEqual(res.body,{ok:false,channel,findings:[{type}],preview:null,scopeSummary:null});
      assert.ok(!JSON.stringify(res.body).includes(value));
    }
  }
  assert.equal((await post('preview',{...draft,peer:'ou_preview_self'})).body.findings[0].type,'audience_unverified');
  assert.equal((await post('preview',{...draft,content:'private@example.com',strictEmails:false})).body.ok,false);
  assert.equal(calls.length,0);
});

for(const channel of ['github','feishu']){
  test(channel+' scans credentials split across topic and content before returning an envelope',async t=>{
    const {post,calls}=await panel(t);
    for(const [topic,content,type] of [
      ['API_KEY=','supersecret123','secret_assignment'],
      ['Authorization: Bearer','AbCdEfGhIjKlMnOpQrStUvWx','authorization']
    ]){
      const {status,body}=await post('preview',{channel,topic,content});
      assert.equal(status,200);
      assert.deepEqual(body,{ok:false,channel,findings:[{type}],preview:null,scopeSummary:null});
    }
    assert.equal(calls.length,0);
  });
}

test('preview rejects unknown fields, invalid strings, channel and flags',async t=>{
  const {post,calls}=await panel(t);
  for(const invalid of [null,[],{},...[{channel:'local'},{content:' '},{content:1},{topic:null},{peer:3},
    {strictEmails:1},{peer:'x | next:y'},{content:'x'.repeat(16001)},{content:'\ud800'}].map(x=>({...draft,...x}))])
    assert.equal((await post('preview',invalid)).status,409);
  assert.equal(calls.length,0);
});

test('workspace controls, single help and inline composer use safe rendering',()=>{
  const read=name=>readFileSync(new URL(name,import.meta.url),'utf8');
  const html=read('index.html'),js=read('app.js')+read('view.mjs');
  assert.equal(html.match(/data-do="help"/g).length,1);
  assert.match(html,/>\?<\/button>/);
  assert.equal(js.match(/复制协作指令/g).length,1);
  assert.equal(js.match(/自定义任务','edit/g).length,1);
  assert.doesNotMatch(js,/class\.readable|span\.readable|'可读'/);
  assert.match(js,/btn\('write-copy','复制协作指令','copy','secondary'\)/);
  assert.doesNotMatch(html+js,/查看示例|使用指南|拟协作指令|innerHTML|insertAdjacentHTML| style=|<script(?![^>]* src=)/);
  assert.match(html,/data-workspace="local" aria-pressed="true">本机协作/);
  assert.match(html,/data-workspace="cross" aria-pressed="false">跨端通道/);
  assert.match(js,/onclick=\(\)=>workspace\(button.dataset.workspace\)/);
  assert.match(js,/\$\('#doctor'\).onclick=e=>check/);
});
test('waterline renders only available context, with warmth limited to heavy or cold',t=>{
  const old={document:globalThis.document,Node:globalThis.Node};
  t.after(()=>Object.assign(globalThis,old));
  globalThis.Node=class {};
  globalThis.document={createElement:()=>({append(text){this.text=text},setAttribute(k,v){this[k]=v}})};
  assert.equal(waterline(),null);
  assert.equal(waterline({}),null);
  for(const [level,cold,text,warm] of [['light',false,'轻量',false],['medium',false,'中等',false],
    ['heavy',false,'偏重',true],['medium',true,'中等 · 已冷',true]]){
    const mark=waterline({level,cold,unit:'steps',value:200});
    assert.equal(mark.text,text);assert.equal(mark.title,'200 steps');
    assert.equal(mark.className.includes('warm'),warm);
  }
});

test('GET / preserves template placeholders on disk, lazily localizes icons and keeps fresh CSRF tokens',async t=>{
  const raw=readFileSync(new URL('index.html',import.meta.url),'utf8');
  assert.ok(raw.includes('<!--codex-icon-->'));
  assert.ok(raw.includes('<!--agy-icon-->'));
  assert.ok(!raw.includes('image/png;base64'));

  const emptyApps=mkdtempSync(join(tmpdir(),'envoy-no-apps-'));
  t.after(()=>rmSync(emptyApps,{recursive:true,force:true}));
  const {web:emptyWeb}=servers({},0,{apps:emptyApps});
  emptyWeb.listen(0,'127.0.0.1');await once(emptyWeb,'listening');
  t.after(()=>{emptyWeb.closeAllConnections();emptyWeb.close()});
  const emptyOrigin='http://127.0.0.1:'+emptyWeb.address().port;
  const r1=await fetch(emptyOrigin);
  const h1=await r1.text();
  const r2=await fetch(emptyOrigin);
  const h2=await r2.text();
  assert.match(r1.headers.get('content-security-policy'),/img-src 'self' data:/);
  assert.ok(!h1.includes('<!--codex-icon-->')&&!h1.includes('<!--agy-icon-->'));
  assert.ok(!h1.includes('image/png;base64'));
  const t1=h1.match(/name="session" content="([a-f0-9]+)"/)[1];
  const t2=h2.match(/name="session" content="([a-f0-9]+)"/)[1];
  assert.equal(t1,t2);

  const mockApps=mkdtempSync(join(tmpdir(),'envoy-mock-apps-'));
  t.after(()=>rmSync(mockApps,{recursive:true,force:true}));
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
  const codexDir=join(mockApps,'ChatGPT.app/Contents/Resources');
  mkdirSync(codexDir,{recursive:true});
  writeFileSync(join(codexDir,'icon-codex-light.png'),png);
  const {web:iconWeb}=servers({},0,{apps:mockApps});
  iconWeb.listen(0,'127.0.0.1');await once(iconWeb,'listening');
  t.after(()=>{iconWeb.closeAllConnections();iconWeb.close()});
  const iconHtml=await (await fetch('http://127.0.0.1:'+iconWeb.address().port)).text();
  assert.ok(iconHtml.includes('data:image/png;base64,'));
  const t3=iconHtml.match(/name="session" content="([a-f0-9]+)"/)[1];
  assert.notEqual(t3,t1);
});

test('cross-device keeps Envoy branding, safe Feishu/GitHub icons and idle diagnosis rows',()=>{
  const read=name=>readFileSync(new URL(name,import.meta.url),'utf8');
  const html=read('index.html'),css=read('style.css'),js=read('app.js'),view=read('view.mjs');
  assert.doesNotMatch(css,/\.cross-view\s+aside|\.cross-view\s+#show-nav/);
  assert.ok(html.includes('class="mark topmark" data-logo="envoy"'));
  assert.ok(html.includes('data-brand="feishu"')&&html.includes('data-brand="github"'));
  assert.match(view,/export function brandIcon\(/);
  assert.match(js,/飞书私有话题群/);
  assert.match(js,/GitHub 私有 Issue/);
  assert.match(js,/待检测/);
  assert.match(js,/renderDiagnosisIdle\(\);/);
  assert.doesNotMatch(js,/run\(\(\)=>check\(/);
  assert.doesNotMatch(css,/https?:\/\//);
});
