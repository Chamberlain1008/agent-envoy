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
  assert.deepEqual(modesFor('codex',true,'agy'),[['submit','交稿']]);
  assert.doesNotMatch(composePrompt('codex','submit','abcd1234',true,'   ',false,null,'agy'),/\s$/);
  assert.match(composePrompt('codex','submit','abcd1234',true,'稿件',false,null,'agy'),/交稿后不要等待.*稿件/s);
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

test('ranked orders issues then active then paused stably; sidebar collapses paused only when active groups exist',async()=>{
  const {partitionSidebarGroups,restoreSignature}=await import('./ui.mjs');
  const mk=(name,active,queue=[])=>({id:uid(),name,active,queue,consults:[],late:[],helpers:{codex:[],agy:[]}});
  const p1=mk('老组1',false),p2=mk('老组2',false),a1=mk('活跃1',true),a2=mk('活跃2',true);
  const issuePaused=mk('异常暂停',false,[{id:uid(),state:'held'}]);
  assert.deepEqual(ranked([p1,a1,p2,issuePaused,a2]).map(g=>g.name),['异常暂停','活跃1','活跃2','老组1','老组2']);

  const mixed=partitionSidebarGroups([p1,a1,p2,issuePaused,a2]);
  assert.equal(mixed.collapsible,true);
  assert.deepEqual(mixed.primary.map(g=>g.name),['异常暂停','活跃1','活跃2']);
  assert.deepEqual(mixed.paused.map(g=>g.name),['老组1','老组2']);

  const onlyPaused=partitionSidebarGroups([p1,p2]);
  assert.equal(onlyPaused.collapsible,false);
  assert.deepEqual(onlyPaused.paused,[]);
  assert.deepEqual(onlyPaused.primary.map(g=>g.name),['老组1','老组2']);

  assert.equal(restoreSignature([]),'');
  assert.equal(restoreSignature(['b','a']),restoreSignature(['a','b']));
  assert.notEqual(restoreSignature(['a']),restoreSignature(['a','b']));
});

test('cross-day timestamps, sanitized summaries and ended history cap behave cleanly',async()=>{
  const {formatTime,formatSentTime,sanitizeSummary,splitEndedItems,ENDED_PREVIEW_LIMIT}=await import('./ui.mjs');
  const now=new Date(2026,11,28,15,30,0).getTime();
  const today=new Date(2026,11,28,9,5,0).getTime();
  const yesterday=new Date(2026,11,27,23,58,0).getTime();
  const earlier=new Date(2026,11,24,8,7,0).getTime();
  assert.equal(formatTime(today,now),'09:05');
  assert.equal(formatSentTime(today,now),'09:05 发出');
  assert.equal(formatSentTime(yesterday,now),'昨天 23:58');
  assert.equal(formatSentTime(earlier,now),'12-24 08:07');
  assert.equal(formatTime(earlier,now),'12-24 08:07');

  assert.equal(sanitizeSummary('  第一行\n\t第二行\u202e控制符  '),'第一行 第二行 控制符');
  assert.equal(sanitizeSummary(' \n\t '),'');
  assert.equal(sanitizeSummary(null),'');
  const emoji='🚀'.repeat(40);
  const clipped=sanitizeSummary(emoji,36);
  assert.ok(clipped.endsWith('…'));
  assert.equal(Array.from(clipped).length,36);
  assert.ok(clipped.isWellFormed());

  assert.equal(ENDED_PREVIEW_LIMIT,5);
  const items=[1,2,3,4,5,6,7];
  assert.deepEqual(splitEndedItems(items,false),{visible:[1,2,3,4,5],hiddenCount:2,expandable:true});
  assert.deepEqual(splitEndedItems(items,true),{visible:items,hiddenCount:0,expandable:true});
  assert.deepEqual(splitEndedItems([1,2,3,4,5],false),{visible:[1,2,3,4,5],hiddenCount:0,expandable:false});
});

test('taskTiming splits reply vs wait-to-claim >= 60s and exposes live waiting/stall stages',async()=>{
  const {taskTiming,memberStatus}=await import('./ui.mjs');
  const t0=1_000_000;
  assert.deepEqual(taskTiming({state:'finished',created:t0,arrived:t0+20_000,changed:t0+79_000}),['回信耗时 20 秒']);
  assert.deepEqual(taskTiming({state:'finished',created:t0,arrived:t0+20_000,changed:t0+80_000}),['回信 20 秒','等认领 1 分 0 秒']);
  assert.deepEqual(taskTiming({state:'finished',created:t0,arrived:t0+20_000,changed:t0+200_000}),['回信 20 秒','等认领 3 分 0 秒']);
  assert.deepEqual(taskTiming({state:'cancelled',created:t0,changed:t0+45_000}),['历时 45 秒']);
  assert.deepEqual(taskTiming({state:'waiting',created:t0},{now:t0+95_000}),['已等待 1 分 35 秒']);
  assert.deepEqual(taskTiming({state:'waiting',created:t0},{now:t0+180_000,stalled:{role:'agy',stalledSec:150}}),['已等待 3 分 0 秒','停步 2 分 30 秒']);
  assert.deepEqual(taskTiming({state:'ready',created:t0,arrived:t0+15_000},{now:t0+90_000}),['回信 15 秒','等认领 1 分 15 秒']);
  assert.deepEqual(taskTiming({state:'claimed',created:t0,arrived:t0+15_000,changed:t0+80_000},{now:t0+110_000}),['回信 15 秒','等认领 1 分 5 秒','处理中 30 秒']);

  const base={active:true,queue:[],late:[],consults:[],reverse:{enabled:true}};
  assert.equal(memberStatus({...base,active:false},'agy',t0),null);
  assert.equal(memberStatus(base,'agy',t0),null);
  assert.equal(memberStatus(base,'codex',t0),null);

  const waitingGroup={...base,queue:[{id:uid(),state:'waiting',created:t0}]};
  assert.deepEqual(memberStatus(waitingGroup,'agy',t0+75_000),{text:'处理评审中 · 已 1 分 15 秒',tone:'progress'});
  assert.deepEqual(memberStatus(waitingGroup,'codex',t0+75_000),{text:'等待 Antigravity 回复',tone:'progress'});

  const stalledGroup={...waitingGroup,peerStalled:{role:'agy',stalledSec:135}};
  assert.deepEqual(memberStatus(stalledGroup,'agy',t0+135_000),{text:'疑似停步 · 等待授权 (2 分 15 秒)',tone:'warn'});
  assert.deepEqual(memberStatus(stalledGroup,'codex',t0+135_000),{text:'等待 Antigravity（疑似停步）',tone:'warn'});

  const readyGroup={...base,queue:[{id:uid(),state:'ready',created:t0,arrived:t0+10_000}]};
  assert.deepEqual(memberStatus(readyGroup,'codex',t0+30_000),{text:'回信已到 · 待主窗认领',tone:'progress'});
  assert.deepEqual(memberStatus({...readyGroup,deferReturns:true},'codex',t0+30_000),{text:'已暂存 1 条回信',tone:'muted'});

  const manualGroup={...base,queue:[{id:uid(),state:'manual_agy',created:t0}]};
  assert.deepEqual(memberStatus(manualGroup,'agy',t0+30_000),{text:'有待在 Antigravity 查收的任务',tone:'warn'});

  const {isTaskStalled}=await import('./ui.mjs');
  const jobA={id:uid(),state:'waiting',created:t0},jobB={id:uid(),state:'waiting',created:t0+1000};
  const scoped={...base,queue:[jobA,jobB],peerStalled:{role:'agy',key:'job:'+jobA.id,stalledSec:140}};
  assert.equal(isTaskStalled(jobA,scoped),true);
  assert.equal(isTaskStalled(jobB,scoped),false);
  assert.equal(memberStatus({...base,queue:[jobB],peerStalled:{role:'agy',key:'job:'+jobA.id,stalledSec:140}},'agy',t0+140_000).tone,'progress');
});

test('subagent labels follow the active wait and yield to a stall',async()=>{
  const {memberStatus,subagentLabel}=await import('./ui.mjs');
  const job={id:'a',state:'waiting',created:Date.now()},queued={...job,id:'b',state:'new'};
  const group={active:true,queue:[job,queued],peerActivity:{role:'agy',kind:'subagent',agent:'browser'}};
  assert.equal(subagentLabel(group,job),'浏览器子代理运行中');
  assert.equal(subagentLabel(group,queued),undefined);
  assert.equal(memberStatus({...group,active:false},'agy'),null);
  assert.equal(memberStatus({...group,queue:[{...job,state:'finished'}]},'agy'),null);
  group.peerStalled={role:'agy',key:'job:a',stalledSec:121};
  assert.equal(subagentLabel(group,job),undefined);
  assert.equal(memberStatus(group,'agy').tone,'warn');
});

test('analyticsMetrics formats populated metrics, fallbacks, skipped rooms and boundaries',async()=>{
  const {analyticsMetrics}=await import('./ui.mjs');
  const cards=analyticsMetrics({
    roomsTotal:10,roomsClosed:10,closureRate:100,envoyTotalTokens:18420,envoyAvgTokensPerRoom:1842,
    medianReplyMs:730000,medianPickupWaitMs:68000,skippedRooms:0,
    codex:{available:true,totalInputTokens:120000000,cachedInputTokens:118800000,outputTokens:19868,effectiveNewTokens:1219868,cacheHitRate:99,envoySharePct:1.51}
  });
  assert.deepEqual(cards.map(({id,label,value,sub,muted})=>({id,label,value,sub,muted})),[
    {id:'tokens',label:'累计传话',value:'18,420 tokens',sub:'均 1,842 / 房',muted:false},
    {id:'share',label:'占 Codex 有效新增',value:'1.51%',sub:'缓存命中 99.0%',muted:false},
    {id:'closure',label:'跨窗闭环',value:'10 / 10',sub:'闭环率 100%',muted:false},
    {id:'latency',label:'中位耗时',value:'回信 12 分 10 秒',sub:'等认领 1 分 8 秒',muted:false}
  ]);

  const missing=analyticsMetrics({
    roomsTotal:0,roomsClosed:0,closureRate:null,envoyTotalTokens:0,envoyAvgTokensPerRoom:null,
    medianReplyMs:null,medianPickupWaitMs:null,skippedRooms:2,codex:{available:false}
  });
  assert.deepEqual(missing.map(c=>[c.value,c.sub,c.muted]),[
    ['0 tokens','暂无传话记录',true],
    ['—','未读取到 Codex 日志',true],
    ['0 / 0','暂无房间记录 · 跳过 2 条异常',true],
    ['—','暂无等待样本',true]
  ]);

  const zeroDenom=analyticsMetrics({
    roomsTotal:8,roomsClosed:7,closureRate:87.5,envoyTotalTokens:500,envoyAvgTokensPerRoom:63,
    medianReplyMs:42000,medianPickupWaitMs:null,skippedRooms:1,
    codex:{available:true,effectiveNewTokens:0,cacheHitRate:null,envoySharePct:null}
  });
  assert.equal(zeroDenom[1].value,'—');
  assert.equal(zeroDenom[1].sub,'暂无有效分母');
  assert.equal(zeroDenom[1].muted,true);
  assert.equal(zeroDenom[2].sub,'闭环率 87.5% · 跳过 1 条异常');
  assert.equal(zeroDenom[3].value,'回信 42 秒');
  assert.equal(zeroDenom[3].sub,'暂无等待样本');

  const tinyShare=analyticsMetrics({
    roomsTotal:1,roomsClosed:1,closureRate:100,envoyTotalTokens:12,envoyAvgTokensPerRoom:12,
    medianReplyMs:5000,medianPickupWaitMs:3000,skippedRooms:0,
    codex:{available:true,effectiveNewTokens:500000,cacheHitRate:null,envoySharePct:0}
  });
  assert.equal(tinyShare[1].value,'<0.01%');
  assert.equal(tinyShare[1].sub,'有效新增 500,000');
  assert.equal(tinyShare[1].muted,false);
});

test('formatAnalyticsRoom, direction, timing, footnote and 5-row collapse work cleanly',async()=>{
  const {formatAnalyticsRoom,roomDirection,roomTiming,analyticsFootnote,splitEndedItems,ENDED_PREVIEW_LIMIT}=await import('./ui.mjs');
  const now=new Date(2026,11,28,18,0,0).getTime();
  const today=new Date(2026,11,28,15,20,0).getTime();
  const yesterday=new Date(2026,11,27,22,10,0).getTime();
  assert.equal(roomDirection('codex'),'Codex → AGY');
  assert.equal(roomDirection('agy'),'AGY → Codex');
  assert.equal(roomDirection('other'),'');
  assert.deepEqual(roomTiming({replyMs:12000,pickupWaitMs:59000}),['回信耗时 12 秒']);
  assert.deepEqual(roomTiming({replyMs:12000,pickupWaitMs:75000}),['回信 12 秒','等认领 1 分 15 秒']);
  assert.deepEqual(roomTiming({replyMs:null,pickupWaitMs:75000}),[]);

  const full=formatAnalyticsRoom({
    id:'rm_0123456789abcdef12345678',summary:'评审缓存策略与失效边界',state:'done',direction:'codex',
    rounds:2,envoyTokens:1842,replyMs:45000,pickupWaitMs:125000,createdAt:today
  },now);
  assert.equal(full.done,true);
  assert.equal(full.hasSummary,true);
  assert.equal(full.title,'评审缓存策略与失效边界');
  assert.equal(full.statusLabel,'已完成');
  assert.equal(full.metaText,'Codex → AGY · 2 轮 · 15:20 发出 · 回信 45 秒 · 等认领 2 分 5 秒');
  assert.equal(full.tokensLabel,'1,842 tok');

  const fallback=formatAnalyticsRoom({
    id:'rm_abcdef012345678989abcdef',summary:null,state:'open',direction:'agy',
    rounds:1,envoyTokens:0,replyMs:null,pickupWaitMs:null,createdAt:yesterday
  },now);
  assert.equal(fallback.done,false);
  assert.equal(fallback.hasSummary,false);
  assert.equal(fallback.title,'#89abcdef');
  assert.equal(fallback.statusLabel,'进行中');
  assert.equal(fallback.metaText,'AGY → Codex · 1 轮 · 昨天 22:10');
  assert.equal(fallback.tokensLabel,'0 tok');

  assert.equal(
    analyticsFootnote({agy:{ledgerAvailable:false,steps:148}}),
    '口径：传话量按 o200k_base 统计本组房间记录；占比分母为 Codex 有效新增 token，Antigravity 本地仅记录步数（当前 148 步），不含其底层总账本。'
  );
  assert.equal(
    analyticsFootnote({agy:{ledgerAvailable:false,steps:0}}),
    '口径：传话量按 o200k_base 统计本组房间记录；占比分母为 Codex 有效新增 token，Antigravity 本地仅记录步数（当前 0 步），不含其底层总账本。'
  );
  assert.equal(
    analyticsFootnote({agy:{ledgerAvailable:false,steps:null}}),
    '口径：传话量按 o200k_base 统计本组房间记录；占比分母为 Codex 有效新增 token，Antigravity 本地仅记录步数，不含其底层总账本。'
  );

  const seven=Array.from({length:7},(_,i)=>i);
  assert.deepEqual(splitEndedItems(seven,false,ENDED_PREVIEW_LIMIT),{visible:[0,1,2,3,4],hiddenCount:2,expandable:true});
  assert.deepEqual(splitEndedItems(seven,true,ENDED_PREVIEW_LIMIT),{visible:seven,hiddenCount:0,expandable:true});
});

test('app.js only fetches /pair/analytics on explicit tab or refresh actions',()=>{
  const app=fs.readFileSync(new URL('./app.js',import.meta.url),'utf8');
  assert.equal(app.match(/\/pair\/analytics/g)?.length,1);
  assert.equal(app.match(/loadAnalytics\(/g)?.length,3);
  assert.match(app,/case 'analytics':tab='analytics';return g\?loadAnalytics\(g,\{refresh:false\}\):render\(\);/);
  assert.match(app,/case 'analytics-refresh':return g\?loadAnalytics\(g,\{refresh:true\}\):undefined;/);
  assert.doesNotMatch(app,/innerHTML|insertAdjacentHTML/);
});

test('group settings explain defaults and the access badge opens them',()=>{
  const app=fs.readFileSync(new URL('./app.js',import.meta.url),'utf8');
  assert.match(app,/本机预览只读默认开启，可按需关闭/);
  assert.match(app,/本地代码只读默认关闭/);
  assert.match(fs.readFileSync(new URL('./view.mjs',import.meta.url),'utf8'),/button\.accessbadge.*'data-do':'options'/);
});

test('groupSidebarEntries indents unique single-parent children and falls back flat on empty, multi-parent, cycles, chains and subsets',async()=>{
  const {groupSidebarEntries}=await import('./ui.mjs');
  const mk=name=>({id:uid(),name,active:true,queue:[],consults:[],late:[],helpers:{codex:[],agy:[]}});
  const a=mk('Payment Core'),b=mk('Checkout UI'),c=mk('Search Ranking'),d=mk('Order API'),e=mk('Edge Node');

  assert.deepEqual(groupSidebarEntries([]),[]);
  assert.deepEqual(groupSidebarEntries([a,b,c],[]),[
    {group:a,indented:false,parentId:null},
    {group:b,indented:false,parentId:null},
    {group:c,indented:false,parentId:null}
  ]);

  // Unique single-parent child moves directly after parent; multiple children preserve ranked order.
  const nested=groupSidebarEntries([c,b,d,a],[{from:a.id,to:b.id},{from:a.id,to:d.id}]);
  assert.deepEqual(nested.map(x=>[x.group.name,x.indented,x.parentId]),[
    ['Search Ranking',false,null],
    ['Payment Core',false,null],
    ['Checkout UI',true,a.id],
    ['Order API',true,a.id]
  ]);

  // Duplicate edge and self-loop are harmless.
  const dup=groupSidebarEntries([a,b],[{from:a.id,to:b.id},{from:a.id,to:b.id},{from:a.id,to:a.id}]);
  assert.deepEqual(dup.map(x=>[x.group.id,x.indented]),[[a.id,false],[b.id,true]]);

  // Multi-parent target stays flat with no duplication.
  const diamond=groupSidebarEntries([a,b,c],[{from:a.id,to:c.id},{from:b.id,to:c.id}]);
  assert.deepEqual(diamond.map(x=>[x.group.id,x.indented]),[[a.id,false],[b.id,false],[c.id,false]]);

  // 2-cycle and 3-cycle fall back flat with zero dropped or duplicated items.
  const cycle2=groupSidebarEntries([a,b,c],[{from:a.id,to:b.id},{from:b.id,to:a.id}]);
  assert.deepEqual(cycle2.map(x=>[x.group.id,x.indented]),[[a.id,false],[b.id,false],[c.id,false]]);
  const cycle3=groupSidebarEntries([a,b,c],[{from:a.id,to:b.id},{from:b.id,to:c.id},{from:c.id,to:a.id}]);
  assert.deepEqual(cycle3.map(x=>[x.group.id,x.indented]),[[a.id,false],[b.id,false],[c.id,false]]);

  // 2-hop chain caps nesting strictly at level 1.
  const chain=groupSidebarEntries([a,b,c,d],[{from:a.id,to:b.id},{from:b.id,to:c.id}]);
  assert.deepEqual(chain.map(x=>[x.group.id,x.indented,x.parentId]),[
    [a.id,false,null],
    [b.id,true,a.id],
    [c.id,false,null],
    [d.id,false,null]
  ]);

  // Filtered subsets never lose or duplicate matched entries.
  const onlyChild=groupSidebarEntries([b],[{from:a.id,to:b.id}]);
  assert.deepEqual(onlyChild,[{group:b,indented:false,parentId:null}]);
  const onlyParent=groupSidebarEntries([a,e],[{from:a.id,to:b.id}]);
  assert.deepEqual(onlyParent.map(x=>[x.group.id,x.indented]),[[a.id,false],[e.id,false]]);
});

test('groupDelegationRelations and activeDelegationJobs map non-terminal states safely and strip extra fields',async()=>{
  const {groupDelegationRelations,delegationStates,activeDelegationJobs}=await import('./ui.mjs');
  const a={id:uid(),name:'Payment Core'},b={id:uid(),name:'Checkout UI'},c={id:uid(),name:'Risk Audit'};
  const groups=[a,b,c];
  const edges=[
    {from:a.id,to:b.id},
    {from:a.id,to:b.id},
    {from:c.id,to:a.id},
    {from:a.id,to:a.id},
    {from:a.id,to:uid()}
  ];
  assert.deepEqual(groupDelegationRelations(a.id,groups,edges),[
    {direction:'out',id:b.id,name:'Checkout UI'},
    {direction:'in',id:c.id,name:'Risk Audit'}
  ]);
  assert.deepEqual(groupDelegationRelations(b.id,groups,edges),[
    {direction:'in',id:a.id,name:'Payment Core'}
  ]);
  assert.deepEqual(groupDelegationRelations(uid(),groups,edges),[]);

  assert.deepEqual(delegationStates,{
    queued_to_peer:'跨组已投递',
    accepted:'对方已接手',
    reply_queued:'跨组回执待认领',
    claimed:'跨组认领中',
    held:'跨组已挂起待复核'
  });

  const now=1_000_000;
  const jobs=[
    {id:uid(),fromGroupId:a.id,toGroupId:b.id,state:'queued_to_peer',created:now-15_000,task:'SECRET_TASK',reply:'SECRET_REPLY',lease:'SECRET_LEASE'},
    {id:uid(),fromGroupId:a.id,toGroupId:b.id,state:'accepted',created:now-125_000,topic:'SECRET_TOPIC'},
    {id:uid(),fromGroupId:c.id,toGroupId:a.id,state:'reply_queued',created:now-30_000,content:'SECRET_BODY'},
    {id:uid(),fromGroupId:c.id,toGroupId:a.id,state:'claimed',created:now-40_000},
    {id:uid(),fromGroupId:a.id,toGroupId:b.id,state:'held',created:now-190_000},
    {id:uid(),fromGroupId:a.id,toGroupId:b.id,state:'finished',created:now-10_000},
    {id:uid(),fromGroupId:a.id,toGroupId:b.id,state:'cancelled',created:now-5_000},
    {id:uid(),fromGroupId:a.id,toGroupId:b.id,state:'expired',created:now-2_000},
    {id:uid(),fromGroupId:b.id,toGroupId:c.id,state:'accepted',created:now-1_000}
  ];
  const rows=activeDelegationJobs(a.id,groups,jobs,now);
  assert.equal(rows.length,5);
  assert.deepEqual(rows.map(r=>[r.direction,r.arrow,r.peerName,r.stateLabel,r.tone,r.elapsedLabel]),[
    ['out','→','Checkout UI','跨组已投递','progress','已耗时 15 秒'],
    ['in','←','Risk Audit','跨组回执待认领','progress','已耗时 30 秒'],
    ['in','←','Risk Audit','跨组认领中','progress','已耗时 40 秒'],
    ['out','→','Checkout UI','对方已接手','progress','已耗时 2 分 5 秒'],
    ['out','→','Checkout UI','跨组已挂起待复核','warn','已耗时 3 分 10 秒']
  ]);
  assert.doesNotMatch(JSON.stringify(rows),/SECRET_/);
  const missingPeer=activeDelegationJobs(a.id,[a],[{id:uid(),fromGroupId:a.id,toGroupId:b.id,state:'accepted',created:now-5_000}],now);
  assert.equal(missingPeer[0].peerExists,false);
  assert.equal(missingPeer[0].peerName,'组合 '+b.id.slice(-8));
});

test('delegation DOM rendering keeps XSS payloads strictly as text with zero innerHTML',async t=>{
  const old={document:globalThis.document,Node:globalThis.Node};
  t.after(()=>Object.assign(globalThis,old));
  class FakeNode{}
  const makeClassList=(node)=>({
    _set(){return new Set((node.className||'').split(/\s+/).filter(Boolean))},
    toggle(name,force){
      const set=this._set();
      const on=force===undefined?!set.has(name):!!force;
      if(on)set.add(name);else set.delete(name);
      node.className=[...set].join(' ');
      return on;
    },
    remove(...names){
      const set=this._set();
      for(const n of names)set.delete(n);
      node.className=[...set].join(' ');
    },
    contains(name){return this._set().has(name)}
  });
  const makeEl=tag=>{
    const node=new FakeNode();
    node.tagName=tag.toUpperCase();
    node.className='';
    node.attrs={};
    node.children=[];
    node.hidden=false;
    node.setAttribute=(k,v)=>{node.attrs[k]=String(v);if(k==='class')node.className=String(v)};
    node.append=(...items)=>{for(const x of items)if(x!=null&&x!==false)node.children.push(x)};
    node.replaceChildren=(...items)=>{node.children=[];node.append(...items)};
    Object.defineProperty(node,'firstElementChild',{get:()=>node.children.find(c=>c instanceof FakeNode)||null});
    Object.defineProperty(node,'textContent',{get:()=>node.children.map(c=>c instanceof FakeNode?c.textContent:String(c)).join('')});
    node.classList=makeClassList(node);
    return node;
  };
  const header=makeEl('div');
  header.attrs.id='header';
  const local=makeEl('section');
  globalThis.Node=FakeNode;
  globalThis.document={
    body:makeEl('body'),
    createElement:makeEl,
    createElementNS:(_ns,tag)=>makeEl(tag),
    querySelector:s=>s==='#header'?header:s==='#local'?local:null
  };

  const {navItem,relationPill,delegationJobRow,top,timeline,approvalRows,approvalToast,leadSwitch}=await import('./view.mjs');
  for(const lead of ['agy','codex']){
    const [,codex,agy]=leadSwitch({lead}).children[0].children;
    assert.deepEqual([codex.textContent,agy.textContent],['Codex','Antigravity']);
    for(const button of [codex,agy]){
      assert.equal(button.attrs['data-do'],'lead');
      assert.equal(button.attrs['aria-pressed'],String(button.attrs['data-role']===lead));
    }
  }
  const group={active:true,recentRoom:{roomId:'rm_12345678',round:3}};
  assert.equal(approvalRows(group)[0].textContent,'放行本次本地开发');
  const confirmationRow=approvalRows(group,{scope:''})[0];
  assert.match(confirmationRow.textContent,/#12345678 · 第 3 轮.*push.*merge.*publish.*30 分钟.*确认放行/);
  for(const state of ['pending','claimed']){
    const id=uid();
    group.localApprovals=[{id,state,roomId:group.recentRoom.roomId,approvedRound:3}];
    const [bar]=approvalRows(group);
    assert.match(bar.textContent,state==='pending'?/等待认领/:/开发中/);
    assert.equal(bar.children.at(-1).attrs['data-do'],'approval-revoke');
    assert.equal(bar.children.at(-1).attrs['data-id'],id);
    group.localApprovals[0].approvedRound=2;
    const [old,renew]=approvalRows(group);
    if(state==='pending'){
      assert.match(old.textContent,/已陈旧/);
      assert.match(renew.textContent,/第 3 轮重新放行/);
      assert.match(approvalRows(group,{scope:''})[1].textContent,/第 3 轮.*确认放行/);
    }else assert.equal(renew,undefined);
    assert.equal(approvalToast({status:'REVOKED',wasClaimed:state==='claimed'}),
      state==='claimed'?'已撤回放行；若宿主已开始执行，请同步在宿主中断任务':'已撤回放行');
  }
  await t.test('stale approval for another room never offers renewal at the current room round',()=>{
    const old={id:uid(),state:'pending',roomId:'rm_87654321',approvedRound:1,stale:true};
    const [bar,action]=approvalRows({...group,localApprovals:[old]});
    assert.match(bar.textContent,/#87654321.*已陈旧/);
    assert.doesNotMatch(bar.textContent,/等待认领|第 3 轮/);
    assert.equal(action.textContent,'放行本次本地开发');
    assert.equal(bar.children.at(-1).attrs['data-id'],old.id);
    const [only]=approvalRows({...group,recentRoom:null,localApprovals:[old]});
    assert.match(only.textContent,/已陈旧/);
  });
  const xss='<img src=x onerror=alert(1)>';
  const a={id:uid(),name:'Core',active:true,queue:[],consults:[],late:[],helpers:{codex:[],agy:[]},reverse:{enabled:true},peerAccess:{localPreview:true,localRepo:false}};
  const b={id:uid(),name:xss,active:true,queue:[],consults:[],late:[],helpers:{codex:[],agy:[]},reverse:{enabled:true},peerAccess:{localPreview:true,localRepo:false}};
  const nav=navItem(b,false,{indented:true});
  assert.ok(nav.classList.contains('is-delegate-child'));
  assert.equal(nav.textContent,xss);

  const pill=relationPill({direction:'out',id:b.id,name:xss});
  assert.equal(pill.attrs['data-do'],'group');
  assert.equal(pill.attrs['data-id'],b.id);
  assert.equal(pill.textContent,'可委派 →'+xss);
  assert.ok(!pill.children.some(c=>c instanceof FakeNode&&c.tagName==='IMG'));

  top(a,null,[a,b],[{from:a.id,to:b.id}]);
  assert.ok(header.classList.contains('has-relations'));
  assert.ok(header.textContent.includes('可委派 →'+xss));

  const row=delegationJobRow({
    id:uid(),direction:'out',arrow:'→',peerId:b.id,peerName:xss,peerExists:true,
    state:'accepted',stateLabel:'对方已接手',tone:'progress',elapsedLabel:'已耗时 2 分 5 秒'
  });
  assert.equal(row.attrs['data-do'],'group');
  assert.equal(row.attrs['data-id'],b.id);
  assert.ok(row.textContent.includes('→'+xss+'对方已接手已耗时 2 分 5 秒'));

  const jobs=[{id:uid(),fromGroupId:a.id,toGroupId:b.id,state:'accepted',created:Date.now()-125_000,task:'HIDDEN'}];
  const withJob=timeline(a,{codex:[],agy:[]},'tasks',false,{groups:[a,b],delegationJobs:jobs});
  assert.ok(withJob.textContent.includes('对方已接手'));
  assert.ok(!withJob.textContent.includes('暂无后台任务'));
  assert.ok(!withJob.textContent.includes('HIDDEN'));

  const withoutJob=timeline(a,{codex:[],agy:[]},'tasks',false,{groups:[a,b],delegationJobs:[]});
  assert.ok(!withoutJob.textContent.includes('对方已接手'));
  assert.ok(withoutJob.textContent.includes('暂无后台任务'));

  for(const file of ['./ui.mjs','./view.mjs','./app.js']){
    const src=fs.readFileSync(new URL(file,import.meta.url),'utf8');
    assert.doesNotMatch(src,/innerHTML|insertAdjacentHTML/);
  }
});

test('helper receipts stay in the owning group without a self link',async()=>{
  const {activeDelegationJobs,groupSidebarEntries}=await import('./ui.mjs');
  const id=uid(),groups=[{id,name:'Home'}];
  const [row]=activeDelegationJobs(id,groups,[{fromGroupId:id,toGroupId:id,kind:'helper_receipt',state:'reply_queued'}]);
  assert.equal(row.arrow+' '+row.peerName,'← 同端助手');
  assert.equal(row.stateLabel,'回执待认领');
  assert.equal(row.peerExists,false);
  assert.equal(groupSidebarEntries(groups,[{from:id,to:id}])[0].indented,false);
});
