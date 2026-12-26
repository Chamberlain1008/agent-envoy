import test from 'node:test';
import assert from 'node:assert/strict';
import {helperToast,choices,generatedName,ranked,duration,promptFor,searchTargets} from './ui.mjs';
import {randomUUID as uid} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {catalog,available,classifyContext} from './catalog.mjs';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function sample(){
  const entries=()=>Array.from({length:7},(_,i)=>({id:uid(),title:['首条','同名','同名','新对话','x'.repeat(70),'🍀'.repeat(35),'其他'][i]}));
  const list={codex:entries(),agy:entries()};
  const groups=[0,1].map(i=>({name:'组 '+i,id:uid(),codex:list.codex[i].id,agy:list.agy[i].id,active:i===0,
    helpers:{codex:[list.codex[2+i].id],agy:[list.agy[2+i].id]},queue:[]}));
  return {groups,list};
}
test('picker marks paused and current assignments, permits only changes inside this draft',()=>{
  const {groups,list}=sample(),d=structuredClone(groups[0]);
  const rows=choices(groups,d,list,'codex','main');
  assert.equal(rows.length,7);
  assert.equal(rows[0].id,d.codex);assert.ok(rows[0].selected&&!rows[0].locked);
  assert.deepEqual(rows.filter(x=>x.locked).map(x=>x.reason),['组 1 · 主对话','本组 · 助手','组 1 · 助手']);
  assert.ok(choices(groups,d,list,'agy','helper').find(x=>x.id===d.agy).locked);
  assert.equal(choices(groups,d,list,'codex','main','同名').length,2);
  assert.equal(choices(groups,d,list,'codex','main',d.codex.slice(-8).toUpperCase())[0].id,d.codex);
  d.codex=list.codex[4].id;
  assert.ok(!choices(groups,d,list,'codex','helper').find(x=>x.id===groups[0].codex).locked);
});
test('automatic names are bounded, handle emoji and avoid duplicates; alerts do not reorder stored profiles',()=>{
  const {groups,list}=sample(),d=structuredClone(groups[0]);
  groups[1].name='首条';
  assert.equal(generatedName(d,list,groups),'首条 2');
  d.agy=list.agy[5].id;d.codex=list.codex[5].id;
  const name=generatedName(d,list,groups);
  assert.ok(name.length<=48&&name.isWellFormed());
  groups[1].queue.push({state:'held',id:uid()});
  assert.equal(ranked(groups)[0],groups[1]);
  assert.equal(groups[0].name,'组 0');
  assert.equal(duration(71000),'1 分 11 秒');
  assert.ok(promptFor('codex',groups[1].queue[0],null,'face0020').includes('等我确认'));
});
test('context bands, cold threshold and absent metrics',()=>{
  const now=1700000000000;
  for(const [role,unit,values] of [['agy','steps',[199,200,999,1000]],['codex','tokens',[499999,500000,4999999,5000000]]]){
    values.forEach((value,i)=>assert.deepEqual(classifyContext(role,{[unit]:value,updatedAt:NaN},now),
      {unit,value,level:['light','medium','medium','heavy'][i]}));
    for(const value of [undefined,null,-1,1.5,NaN,Infinity,'1'])assert.equal(classifyContext(role,{[unit]:value}),undefined);
    for(const age of [900000,900001]){
      const updatedAt=now-age;
      assert.deepEqual(classifyContext(role,{[unit]:0,updatedAt},now),
        {unit,value:0,level:'light',updatedAt,cold:age>900000});
    }
  }
  assert.equal(classifyContext('agy'),undefined);
  assert.equal(classifyContext('other',{steps:1}),undefined);
});
test('context normalizes host timestamps and omits ambiguous units and invalid clocks',()=>{
  const now=1700000000000;
  const base={unit:'steps',value:1,level:'light'};
  const classify=(updatedAt,time=now)=>classifyContext('agy',{steps:1,updatedAt},time);
  for(const raw of [1700000000,1700000000000,1700000000000000,1700000000000.9,
    ' 2023-11-14T23:13:20.000123456+0100 ','2023-11-14 22:13:20Z'])
    assert.deepEqual(classify(raw),{...base,cold:false,updatedAt:now});
  for(const raw of [1,5,0,-1,1e9-1,1e10,1e12-1,1e14,1e15-1,Number.MAX_SAFE_INTEGER+1,NaN,Infinity,
    '1','1700000000','2026-12-24 15:06:55','0001-01-01 00:00:00+00:00'])
    assert.deepEqual(classify(raw),base);
  assert.deepEqual(classify(now,NaN),base);
});
test('host checks omit titles on lookup, exclude child, archived and killed chats',t=>{
  const home=fs.mkdtempSync(join(tmpdir(),'catalog-check-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  for(const path of ['.codex','.gemini/antigravity'])fs.mkdirSync(join(home,path),{recursive:true});
  const c=new DatabaseSync(join(home,'.codex/state_5.sqlite'));
  c.exec('CREATE TABLE threads(id TEXT,name TEXT,attached_thread_parent_id TEXT,archived INT,source TEXT,updated_at INT)');
  const ids=Array.from({length:9},()=>uid());
  for(const [i,id] of ids.entries())c.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?)').run(id,'name\nwith\u202ewhitespace',i===3?ids[0]:null,+(i===4),i===5?'subagent':'cli',i);
  c.close();
  const a=new DatabaseSync(join(home,'.gemini/antigravity/conversation_summaries.db'));
  a.exec('CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,not_fully_idle INT,status TEXT,nesting_depth INT,killed INT,last_modified_time INT); CREATE TABLE conversations_fts(conversation_id TEXT,archived INT)');
  for(const [i,id] of ids.entries())a.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?)').run(id,'test',+(i===2),i===1?'RUNNING':'CASCADE_RUN_STATUS_IDLE',+(i===3),+(i===4),i);
  a.prepare('INSERT INTO conversations_fts VALUES(?,1)').run(ids[5]);a.close();
  const list=catalog(home);
  for(const role of ['codex','agy']){
    assert.equal(list[role].length,6);
    for(const [i,id] of ids.entries()){
      const row=available(role,id,home);
      if([3,4,5].includes(i))assert.equal(row,undefined);
      else assert.deepEqual(row,{id,busy:role==='agy'&&[1,2].includes(i)});
    }
  }
  assert.equal(available('codex','invalid',home),undefined);
  assert.ok(list.codex[0].title==='name with whitespace');
  t.mock.method(Date,'now',()=>Date.UTC(2026,11,25));
  for(const [role,path,table,stamp,count,unit,value] of [
    ['codex','.codex/state_5.sqlite','threads','updated_at','tokens_used','tokens',5000000],
    ['agy','.gemini/antigravity/conversation_summaries.db','conversation_summaries','last_modified_time','step_count','steps',1000]
  ]){
    const db=new DatabaseSync(join(home,path));
    try{
      db.exec('ALTER TABLE '+table+' DROP COLUMN '+stamp);
      assert.ok(!('context' in catalog(home)[role][0]));
      db.exec('ALTER TABLE '+table+' ADD COLUMN '+count+' INTEGER DEFAULT '+value);
      const expected={unit,value,level:'heavy'};
      assert.deepEqual(available(role,ids[0],home).context,expected);
      const updatedAt=role==='agy'?Date.UTC(2026,11,24,15,6,55,964):1700000000000;
      if(role==='agy'){
        db.exec('ALTER TABLE conversation_summaries ADD COLUMN last_modified_time TEXT');
        const update=db.prepare('UPDATE conversation_summaries SET last_modified_time=? WHERE conversation_id=?');
        update.run('2026-12-24 15:06:55.964343+00:00',ids[0]);
        update.run('0001-01-01 00:00:00+00:00',ids[1]);
        update.run('1',ids[2]);
        for(const id of ids.slice(1,3))assert.deepEqual(available(role,id,home).context,expected);
      }else db.exec('ALTER TABLE threads ADD COLUMN updated_at INTEGER DEFAULT 1700000000');
      const context={...expected,cold:true,updatedAt};
      assert.deepEqual(catalog(home)[role][0].context,context);
      assert.deepEqual(available(role,ids[0],home).context,context);
    }finally{db.close()}
  }
});

test('assistant receipt display distinguishes notification, read, answer and collection; copy targets same ticket',async()=>{
  const {consultation,unread,issues,notePrompt}=await import('./ui.mjs');
  const item={target:uid(),role:'agy',receipt:uid(),expires:802000,created:202000};
  const g={active:true,pairCode:'2f342901',consults:[item],queue:[]};
  assert.match(consultation(item).label,/尚未读取/);
  assert.match(consultation(item).tip,/确认/);
  item.readAt=262000;
  assert.match(consultation(item).times,/1 分/);
  item.answeredAt=297000;item.answered=true;
  assert.match(consultation(item).times,/35 秒/);
  assert.ok(issues(g));assert.equal(unread(g).length,1);
  const text=notePrompt(g,item.receipt);
  assert.match(text,/pair_code=2f342901/);
  assert.match(text,/envoy_note/);assert.ok(text.includes('receipt_id='+item.receipt));assert.ok(!text.includes('envoy_consult'));
  item.collectedAt=303000;
  assert.ok(!issues(g));assert.equal(unread(g).length,0);
  assert.match(consultation(item).label,/已查收/);
});

test('only active opt-in AGY prompts include reverse review, never helper or recovery prompts',()=>{
  const c='00abc123';
  assert.match(promptFor('agy',null,null,c,true),/pair_code=00abc123.*notify_codex=true.*wait_reply_sec=40/);
  for(const prompt of [promptFor('agy',null,null,c),promptFor('codex',null,null,c,true),
    promptFor('agy',null,uid(),c,true),promptFor('agy',null,null,undefined,true)])
    assert.doesNotMatch(prompt,/notify_codex/);
});

test('prompt editor exposes only supported routes, uses explicit modes and scoped helper IDs',async()=>{
  const none={codex:[],agy:[]};
  for(const message of ['已保存组合','协作已开始','已添加助手']){
    assert.equal(helperToast(message,[],none),message);
    for(const role of ['codex','agy']){
      const helpers={...none,[role]:[uid()]};
      assert.equal(helperToast(message,[{helpers:none}],helpers),message+'（首次启用请重载一次两端 MCP）');
      assert.equal(helperToast(message,[{helpers:none},{helpers}],helpers),message);
    }
  }
  const {modesFor,composePrompt,eventNames}=await import('./ui.mjs');
  assert.equal(eventNames.review_waiting,'AGY 评审已排队，等待 Codex 空闲');
  assert.deepEqual(modesFor('agy',false).map(x=>x[0]),['message']);
  assert.deepEqual(modesFor('agy',true).map(x=>x[0]),['quick','twice','message']);
  assert.throws(()=>composePrompt('agy','quick','abcd1234',false),/SESSION_CHANGED/);
  assert.throws(()=>composePrompt('codex','quick',undefined,false),/SESSION_CHANGED/);
  const text=composePrompt('codex','quick','abcd1234',true,'我的问题');
  assert.match(text,/wait_reply_sec=40/);assert.doesNotMatch(text,/background=true|notify_codex/);
  assert.match(text,/envoy_handoff.*pair_code=abcd1234.*不匹配即停.*Gemini.*只读评审.*已共享背景默认不传 context.*长文案改用 file 只读切片.*获准的产物片段或行号.*只调用一次.*超时保留原房间，不重发/);
  assert.ok(text.endsWith('我的问题'));
  assert.match(composePrompt('codex','background','abcd1234',false),/background=true/);
  assert.match(composePrompt('codex','twice','abcd1234',false),/two_pass=true.*expected_round=2/);
  const agyTwice=composePrompt('agy','twice','abcd1234',true,'追问');
  assert.match(agyTwice,/wait_reply_sec=40.*max_rounds=4.*expected_round=2.*仅提交改动字段/);
  assert.doesNotMatch(agyTwice,/if_busy|two_pass/);
  assert.ok(agyTwice.endsWith('追问'));
  assert.match(composePrompt('agy','message','abcd1234',true),/notify_codex=false/);
  assert.doesNotMatch(composePrompt('agy','message','abcd1234',false),/notify_codex/);
  const helper=uid(),quick=promptFor('agy',null,helper,'abcd1234');
  assert.ok(quick.includes('helper_code='+helper.slice(-8))&&!quick.includes(helper));
  assert.doesNotMatch(quick,/envoy_contacts|envoy_handoff|notify_codex/);
});

test('keep the local question across unrelated edits, never switch its target or authority',async()=>{
  const {promptTargetMatches}=await import('./ui.mjs');
  const g={...sample().groups[0],pairCode:'cafe1234',reverse:{enabled:true}};
  assert.ok(promptTargetMatches(g,{...g,name:'updated',helpers:{codex:[],agy:[]}}));
  for(const change of [{active:false},{pairCode:'dead1234'},{id:uid()},{codex:uid()},{agy:uid()},{reverse:{enabled:false}}])
    assert.ok(!promptTargetMatches(g,{...g,...change}));
  assert.ok(!promptTargetMatches(g,undefined));
});
test('show elapsed time to claim separately from answering; no inferred times before a claim',async()=>{
  const {reviewTiming}=await import('./ui.mjs');
  const item={created:1000,ended:27000,event:'review_done'};
  assert.equal(reviewTiming(item),'26 秒');
  assert.equal(reviewTiming({...item,claimedAt:19000}),'共 26 秒 · 等待认领 18 秒 · 认领至回复 8 秒');
  assert.equal(reviewTiming({...item,claimedAt:28000}),'26 秒');
  assert.match(reviewTiming({...item,claimedAt:12000,event:'review_invalid'}),/认领至结束/);
});

test('late reply count is per question, not per stage; clipboard locator stays scoped and contains no material',async()=>{
  const {countOpen,receiptPrompt,issues}=await import('./ui.mjs');
  const id=uid(),row={id,role:'agy',sent:1,created:1000};
  const g={...sample().groups[0],pairCode:'aa00bb11',reverse:{pending:{receipt:id}},late:[row]};
  assert.equal(countOpen(g),1);assert.ok(!issues(g));
  assert.throws(()=>receiptPrompt(g,id),/STALE_JOB/);
  g.reverse={last:{event:'review_done',receipt:id}};row.arrived=10000;
  assert.equal(countOpen(g),1);assert.ok(issues(g));
  const message=receiptPrompt(g,id);
  assert.ok(message.includes('receipt_id='+id)&&message.includes('pair_code=aa00bb11'));
  assert.doesNotMatch(message,/envoy:\/\/|ticket|lease|envoy_send|envoy_handoff/);
  assert.throws(()=>receiptPrompt(g,uid()),/STALE_JOB/);
  row.collectedAt=12000;
  assert.equal(countOpen(g),0);assert.ok(!issues(g));
});

test('assistant and manual notification recovery prompts bind one live entry without exposing another chat',async()=>{
  const {notePrompt}=await import('./ui.mjs');
  const receipt=uid(),job={state:'manual_agy',id:uid()},pairCode='aabb0033';
  const g={active:true,pairCode,consults:[{role:'agy',receipt,answered:true}]};
  const note=notePrompt(g,receipt);
  assert.ok(note.includes('receipt_id='+receipt)&&note.includes('pair_code='+pairCode));
  assert.doesNotMatch(note,/envoy_contacts|envoy_handoff|envoy_consult/);
  const manual=promptFor('agy',job,null,pairCode);
  assert.ok(manual.includes('job_id='+job.id));assert.match(manual,/MANUAL_REQUEST/);
  assert.doesNotMatch(manual,/收件箱|envoy:\/\//);
  for(const state of ['manual','ready']){
    const recover=promptFor(null,{...job,state},null,pairCode);
    assert.match(recover,/action=claim.*pair_code=aabb0033.*job_id=/);
    assert.match(recover,/CLAIMED.*lease.*finish.*hold/);
  }
  assert.match(promptFor(null,{...job,state:'held'},null,pairCode),/action=list/);
  assert.throws(()=>promptFor(null,{...job,state:'finished'},null,pairCode),/STALE_JOB/);
  assert.throws(()=>notePrompt(g,uid()),/STALE_JOB/);g.active=false;
  assert.throws(()=>notePrompt(g,receipt),/STALE_JOB/);
});

test('only an opted-in Codex quick prompt can ask for automatic deferral while AGY is busy',async()=>{
  const {composePrompt}=await import('./ui.mjs');
  const q=['codex','quick','cafe0123',true,'一句问题'];
  assert.doesNotMatch(composePrompt(...q),/if_busy|DEFERRED/);
  assert.match(composePrompt(...q,true),/wait_reply_sec=40.*if_busy="background".*DEFERRED/);
  assert.ok(composePrompt(...q,true).endsWith('一句问题'));
  for(const [role,mode] of [['agy','quick'],['agy','twice'],['codex','twice'],['codex','background']])
    assert.throws(()=>composePrompt(role,mode,'cafe0123',true,'',true),/BAD_BUSY_POLICY/);
});

test('find assigned members by name, role and copied ID, including paused groups and duplicate titles',()=>{
  const {groups,list}=sample();
  const find=q=>searchTargets(groups,list,q);
  const helper=groups[1].helpers.agy[0];
  assert.deepEqual(find('新对话').map(s=>s.label),['Codex 助手','Antigravity 助手']);
  assert.equal(find('同名').length,4);
  assert.equal(find('  AGY 助手  ').length,2);
  assert.equal(find('  组 １ ')[0].group,groups[1].id);
  assert.equal(find('＃'+helper.slice(-8).toUpperCase())[0].anchor,'member-'+helper);
  assert.equal(find(helper)[0].group,groups[1].id);
  assert.deepEqual(find(list.agy[5].id),[]);
  assert.deepEqual(find(''),groups.map(g=>({group:g.id})));
  assert.equal(choices(groups,groups[0],list,'agy','helper','#'+helper.slice(-8))[0].reason,'组 1 · 助手');
  list.agy=[];
  assert.equal(find(helper)[0].title,'');
});
test('search only visible task locators, preserving the complete destination when short IDs coincide',()=>{
  const {groups,list}=sample();
  const a=groups[0],b=groups[1],suffix='adbe8b71',job=uid().slice(0,-8)+suffix,late=uid().slice(0,-8)+suffix;
  const note=uid(),ticket=uid();
  a.queue=[{id:job,state:'finished',body:'DO NOT SEARCH',ticket}];
  b.late=[{id:late,arrived:1}];
  b.consults=[{receipt:note,ticket,answered:true}];
  const find=q=>searchTargets(groups,list,q);
  const collisions=find('#'+suffix);
  assert.deepEqual(collisions.map(x=>x.anchor),['late-'+late,'task-'+job]);
  assert.equal(find(job)[0].group,a.id);
  assert.equal(find(late)[0].group,b.id);
  assert.equal(find('#'+note)[0].anchor,'note-'+note);
  assert.deepEqual(find(ticket),[]);
  assert.deepEqual(find('DO NOT SEARCH'),[]);
  assert(!JSON.stringify(collisions).includes(ticket));
  assert(!JSON.stringify(collisions).includes('DO NOT SEARCH'));
  assert.equal(find('ad').length,0);
  assert.equal(find('')[0].group,b.id);
});

test('obsolete jobs expose read-only status instructions',()=>{
  const id='12345678-1234-4123-8123-123456789abc';
  const text=promptFor(null,{id,state:'superseded'},null,'abcd1234');
  assert.match(text,/action=list/);assert.match(text,/已被新版替代/);
  assert.doesNotMatch(text,/action=claim/);
});

test('peerAccess augments main and manual_agy prompts only when enabled and never alters helper prompts',async()=>{
  const {composePrompt,eventNames}=await import('./ui.mjs');
  const helper=uid(),manual={id:uid(),state:'manual_agy'};
  const baseCompose=composePrompt('codex','background','abcd1234',true,'问题');
  assert.equal(composePrompt('codex','background','abcd1234',true,'问题',false,{localPreview:false,localRepo:false}),baseCompose);
  assert.match(composePrompt('codex','background','abcd1234',true,'问题',false,{localPreview:true}),/本机环回预览.*不含 Envoy 面板端口/);
  assert.match(composePrompt('codex','background','abcd1234',true,'问题',false,{localRepo:true}),/只读代码核查.*\.env/);
  assert.match(composePrompt('codex','background','abcd1234',true,'问题',false,{localPreview:true,localRepo:true}),/本机环回预览.*与.*只读代码核查/);

  const baseManual=promptFor('agy',manual,null,'abcd1234',false);
  assert.match(baseManual,/不要搜索其他房间、执行操作或转发。/);
  assert.equal(promptFor('agy',manual,null,'abcd1234',false,{localPreview:false,localRepo:false}),baseManual);
  const previewManual=promptFor('agy',manual,null,'abcd1234',false,{localPreview:true});
  assert.match(previewManual,/MANUAL_REQUEST.*本机环回预览/);
  assert.match(previewManual,/不要搜索其他房间、修改文件或转发。/);

  const baseHelper=promptFor('agy',null,helper,'abcd1234',true);
  assert.equal(promptFor('agy',null,helper,'abcd1234',true,{localPreview:true,localRepo:true}),baseHelper);
  assert.equal(eventNames.preview_enabled,'已允许对端访问本机预览页');
  assert.equal(eventNames.preview_disabled,'已关闭对端访问本机预览页');
  assert.equal(eventNames.repo_enabled,'已允许对端只读查本地代码');
  assert.equal(eventNames.repo_disabled,'已关闭对端查看本地代码');
});
