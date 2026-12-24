import {roles,brand,short,searchTargets,generatedName,choices,errors,outstanding,promptFor,composePrompt,modesFor,modeHint,promptTargetMatches,receiptPrompt,notePrompt} from './ui.mjs';
import {$,el,btn,minor,icon,code,navItem,sidebar,top,members,timeline} from './view.mjs';

const session=$('meta[name=session]').content,modal=$('#modal');
const tiny=matchMedia('(max-width: 760px)');
let state={groups:[],restorable:[]},list={codex:[],agy:[]},selected=sessionStorage.getItem('envoy.selected'),
  draft,promptScope,refreshPrompt,tab='tasks',filter=false,busy=false,noticeTimer,watcher,reconnect,tag,epoch=0,online=false;
const current=()=>state.groups.find(g=>g.id===selected);
const run=fn=>Promise.resolve().then(fn).catch(problem);
const item=r=>list[r].find(t=>t.id===(draft||current())[r]);
for(const node of document.querySelectorAll('[data-icon]'))node.prepend(icon(node.dataset.icon));
if(localStorage.getItem('envoy.collapsed')==='yes')document.body.classList.add('collapsed');

function toast(msg){
  clearTimeout(noticeTimer);
  $('#toast').textContent=msg;$('#toast').hidden=false;
  noticeTimer=setTimeout(()=>{$('#toast').hidden=true},2600);
}
function notice(msg){
  const bar=$('#notice');bar.hidden=!msg;
  bar.replaceChildren(...(msg?[icon('alert'),el('span',msg),btn('refresh','刷新',null,'plain')]:[]));
}
function connection(on){
  online=on;
  $('.server .dot').classList.toggle('on',on);
  $('#connection').textContent=on?'本机服务在线':'连接已断开';
}
function problem(err){
  if(err?.name==='AbortError')return;
  const code=err?.message;
  if(code==='RELOAD_REQUIRED'){
    if(!draft&&!modal.open&&!busy){location.reload();return}
    if(modal.open&&promptScope)expirePrompt();
    notice('本机服务已重启。当前改动还没有保存，请核对后刷新页面。');
    return;
  }
  const localError=err instanceof ReferenceError||err instanceof RangeError||err instanceof SyntaxError;
  const message=errors[code]||(localError?'页面未能显示最新内容，请刷新后再查看。':'操作结果还未确认，请刷新核对，不要重复提交。');
  if(modal.open){
    const error=$('#dialogError');
    if(error){error.textContent=message;error.hidden=false}
  }else notice(message);
  if(!errors[code]&&!localError)connection(false);
}
async function api(route,{payload,signal,etag}={}){
  const headers={'x-envoy-panel':session};
  if(payload)headers['Content-Type']='application/json';
  if(etag)headers['If-None-Match']=etag;
  const res=await fetch(route,{method:payload?'POST':'GET',headers,signal:signal||AbortSignal.timeout(8000),
    cache:'no-store',body:payload?JSON.stringify(payload):undefined});
  if(res.status===403)throw Error('RELOAD_REQUIRED');
  if(res.status===304)return {tag:res.headers.get('etag')||etag};
  const data=await res.json();
  if(!res.ok||data.isError)throw Error(data.status||'OFFLINE');
  return {data,tag:res.headers.get('etag')};
}
function stopWatch(){
  epoch++;watcher?.abort();clearTimeout(reconnect);
}
function watch(){
  stopWatch();
  if(busy||document.hidden)return;
  const version=epoch;
  const activeRequest=watcher=new AbortController();
  run(async()=>{
    let delay=0;
    const timeout=setTimeout(()=>activeRequest.abort(),34000);
    try{
      const result=await api('/status',{signal:activeRequest.signal,etag:tag});
      if(epoch!==version)return;
      if(!online)notice('');
      connection(true);tag=result.tag;
      if(result.data&&JSON.stringify(result.data)!==JSON.stringify(state))use(result.data);
    }catch(e){
      if(epoch!==version)return;
      problem(e);delay=3500;tag=null;
      if(e.message==='RELOAD_REQUIRED')delay=-1;
    }finally{
      clearTimeout(timeout);
      if(epoch===version&&delay>=0)reconnect=setTimeout(watch,delay);
    }
  });
}
let catalogRequest;
async function loadList(){
  catalogRequest??=api('/list').then(({data})=>{list=data}).finally(()=>{catalogRequest=null});
  return catalogRequest;
}
async function refresh(){
  if(busy)return;
  stopWatch();tag=null;
  const rev=epoch;
  try{
    const [s,ls]=await Promise.allSettled([api('/status'),loadList()]);
    if(rev!==epoch)return;
    if(s.status==='rejected')throw s.reason;
    tag=s.value.tag;connection(true);notice('');use(s.value.data);
    if(ls.status==='rejected')throw ls.reason;
  }finally{if(rev===epoch)watch()}
}
document.addEventListener('visibilitychange',()=>{if(document.hidden)stopWatch();else run(refresh)});
window.addEventListener('pageshow',e=>{if(e.persisted)run(refresh)});
window.addEventListener('pagehide',stopWatch);

function use(data){
  if(data.version!==2)throw Error('RELOAD_REQUIRED');
  if(modal.open&&state.revision!==data.revision){
    if(promptScope){
      const next=data.groups.find(g=>g.id===selected);
      if(!promptTargetMatches(promptScope,next))expirePrompt();
      else if(current()?.deferReturns!==next.deferReturns)refreshPrompt?.(next);
    }else{modal.close();toast('组合状态已变更，请重新核对')}
  }
  state={version:data.version,revision:data.revision,restorable:data.restorable,groups:data.groups};
  if(!current())selected=state.groups[0]?.id;
  if(!state.groups.length&&!draft)compose();
  else render();
}
async function change(action,args={},message='',revision=state.revision){
  if(busy)return;
  busy=true;stopWatch();document.body.classList.add('saving');
  try{
    const {data}=await api('/pair',{payload:{action,revision,...args}});
    if(data.selected){selected=data.selected;draft=null;tab='tasks';filter=false}
    modal.close();notice('');use(data);
    if(action==='restore_available')showRestored(data);
    else if(message)toast(message);
  }catch(e){
    if(e.message==='STALE_PANEL'){
      modal.close();
      const res=await api('/status');use(res.data);
    }
    throw e;
  }finally{
    busy=false;document.body.classList.remove('saving');tag=null;watch();
  }
}
function showRestored(data){
  if(!data.skipped?.length){toast('已恢复 '+data.restored+' 个组合');return}
  const list=el('div.results');
  for(const entry of data.skipped){
    const group=state.groups.find(g=>g.id===entry.id);
    if(!group)continue;
    const reason=entry.missing.map(r=>brand[r]).join(' 和 ')+' 主对话不在列表中';
    list.append(el('button.chat',{'data-do':'group','data-id':group.id},
      el('div.details',el('span.truncate',group.name),el('small',reason)),icon('arrow')));
  }
  dialog('已恢复 '+data.restored+' 个组合，'+data.skipped.length+' 个仍暂停',
    el('p.explain','可以打开下列组合检查主对话，或在组合设置中取消下次恢复。'),list);
}
function compose(g){
  draft=g?{id:g.id,codex:g.codex,agy:g.agy,name:g.name,helpers:structuredClone(g.helpers)}:
    {name:'',helpers:{codex:[],agy:[]}};
  draft.revision=state.revision;
  $('#scroll').scrollTop=0;render();
}
function go(id,anchor){
  if(id&&!state.groups.some(g=>g.id===id)){modal.close();toast('这个组合已不可用，请重新搜索');return}
  if(draft&&(draft.name||draft.codex||draft.agy||draft.id)&&state.groups.length){
    return confirmDialog('放弃本次编辑？','这次修改还没有保存。','放弃修改',()=>{draft=null;go(id,anchor)});
  }
  modal.close();draft=null;
  if(id)selected=id;
  filter=false;tab='tasks';document.body.classList.remove('drawer');
  $('#scroll').scrollTop=0;
  if(!id)return compose();
  render();
  if(!anchor)return;
  const target=[...document.querySelectorAll('#content [data-locate]')].find(x=>x.dataset.locate===anchor);
  if(!target){toast('已打开组合，这条记录已更新或不再显示');return}
  target.tabIndex=-1;target.focus({preventScroll:true});
  target.scrollIntoView({block:'center',inline:'nearest'});
  target.classList.add('located');
  setTimeout(()=>target.classList.remove('located'),2600);
}
function render(){
  if(!state.revision)return;
  const g=current(),row=draft||g;
  const focus=document.activeElement,key=focus?.dataset?.do;
  const nameFocus=focus?.id==='groupName',cursor=focus?.selectionStart;
  if(g)sessionStorage.setItem('envoy.selected',g.id);
  sidebar(state.groups,draft?null:selected,draft?[]:state.restorable);
  top(g,draft);
  const content=$('#content');
  const panel=members(row,list,!!draft);
  if(draft){
    const stale=draft.id&&draft.revision!==state.revision;
    const input=el('input',{id:'groupName',autocomplete:'off',maxlength:48,placeholder:generatedName(draft,list,state.groups)});
    input.value=draft.name;
    input.oninput=()=>{draft.name=input.value};
    const can=!stale&&roles.every(r=>item(r));
    content.replaceChildren(
      el('div.intro',el('h2',draft.id?'调整协作成员':'选择两个主对话'),
        el('p','每个组合连接一个 Codex 对话和一个 Antigravity 对话。助手只在同一端提供意见。')),
      panel,
      el('label.namefield',el('span','组合名称',el('small','留空将根据对话自动命名')),input),
      ...(!stale?[]:[el('p.warning','组合在其他窗口有变更，请取消后重新编辑。')]),
      el('div.footer',state.groups.length>0?btn('discard','取消',null,'plain'):stale&&btn('new','重新选择',null,'plain'),el('span.grow'),
        btn('save','仅保存',null,'secondary',{disabled:!can}),
        btn('save-start','保存并开始','play','primary',{disabled:!can})));
    if(nameFocus){input.focus();input.setSelectionRange(cursor,cursor)}
  }else{
    content.replaceChildren(
      el('div.sectionheading',el('h2','协作成员'),minor('help','查看协作方式','help'),el('span.grow'),
        g.active?btn('write','拟协作指令','edit','plain',{'aria-haspopup':'dialog'}):btn('edit','编辑组合','edit','plain')),
      panel,timeline(g,list,tab,filter));
  }
  if(key&&!modal.open&&!focus.isConnected){
    const next=[...document.querySelectorAll('button[data-do]')].find(b=>b.dataset.do===key&&b.dataset.role===focus.dataset.role&&b.dataset.id===focus.dataset.id);
    next?.focus({preventScroll:true});
  }
}
function dialog(title,...children){
  const head=el('div.dtitle',el('h2',{id:'dialogTitle'},title),minor('close','关闭','x'));
  modal.onkeydown=null;promptScope=null;refreshPrompt=null;
  modal.replaceChildren(head,el('div.warning',{id:'dialogError',role:'alert',hidden:true}),...children);
  if(!modal.open)modal.showModal();
  modal.querySelector('[autofocus]')?.focus();
}
function confirmDialog(title,text,yes,fn,danger=true){
  const submit=btn('confirm',yes,null,danger?'danger':'primary');
  submit.onclick=()=>run(fn);
  dialog(title,el('p.explain',text),el('div.footer',btn('close','取消',null,'secondary',{autofocus:true}),submit));
}
function options(g){
  const rename=btn('rename','重命名组合','edit','option');
  dialog('组合设置',el('div.menu',rename,btn('edit','更换主对话','arrows','option',{disabled:g.active}),
    g.active&&btn(g.deferReturns?'resume-returns':'defer-returns',g.deferReturns?'恢复自动续接':'暂存后台回信',
      g.deferReturns?'play':'pause','option',{'aria-pressed':String(!!g.deferReturns)}),
    g.active&&btn('reverse',g.reverse?.enabled?'关闭 AGY 主动通知':'允许 AGY 通知 Codex','arrows','option',{'aria-pressed':String(!!g.reverse?.enabled)}),
    state.restorable.includes(g.id)&&btn('skip-restore','取消下次恢复','pause','option'),
    btn('remove','移除组合','trash','option.red',{disabled:g.active})),
    el('p.explain',g.active?'暂存只影响本组新到的后台回信。已送达的通知无法撤回。AGY 主动评审由独立开关控制。暂停或重启会重置这两项设置。':'调整助手不影响主对话的协作记录。'),
    g.active&&g.verified&&el('div.verified',icon('check'),'本次协作已通过往返自测'));
}
function rename(g){
  const input=el('input',{autocomplete:'off',maxlength:48,autofocus:true,'aria-label':'组合名称'});
  const save=btn('rename-save','保存',null,'primary');
  input.value=g.name;
  save.onclick=()=>run(()=>change('rename',{id:g.id,name:input.value},'已重命名'));
  input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)save.click()};
  dialog('重命名组合',input,el('div.footer',btn('close','取消',null,'secondary'),save));
  input.select();
}
function searchBox(title,build,placeholder='搜索名称或短编号'){
  const input=el('input',{type:'search',autocomplete:'off',placeholder,'aria-label':title,autofocus:true});
  const results=el('div.results');
  const update=()=>{
    const rows=build(input.value.trim());
    results.replaceChildren(...(rows.length?rows:[el('p.quiet','没有找到匹配项')]));
    results.scrollTop=0;
  };
  input.oninput=update;
  dialog(title,el('div.search',icon('search'),input),results);
  update();
  modal.onkeydown=e=>{
    if(e.isComposing)return;
    const choices=[input,...results.querySelectorAll('button:not([disabled])')];
    const idx=choices.indexOf(document.activeElement);
    if(e.key==='Enter'&&idx===0){
      e.preventDefault();results.querySelector('button.chat:not([disabled]),button.group')?.click();
    }
    if(['ArrowDown','ArrowUp'].includes(e.key)&&idx>=0){
      e.preventDefault();
      choices[(idx+(e.key==='ArrowDown'?1:-1)+choices.length)%choices.length]?.focus();
    }
  };
}
function searchGroups(){
  searchBox('搜索组合',q=>{
    const groups=new Map(state.groups.map(g=>[g.id,g]));
    const found=searchTargets(state.groups,list,q);
    const visible=found.slice(0,80).map(hit=>{
      const g=groups.get(hit.group);
      if(!hit.anchor)return navItem(g,g.id===selected);
      const label=hit.title?hit.label+' · '+hit.title:hit.label;
      return el('button.chat.match',{'data-do':'group','data-id':g.id,'data-anchor':hit.anchor,title:label},
        el('div.details',el('span.truncate',g.name),el('small',code(hit.id),el('span.truncate',label))),icon('arrow'));
    });
    if(found.length>visible.length)visible.push(el('p.limit','已显示前 80 项，请输入更完整的名称或编号'));
    return visible;
  },'组合、主对话、助手或任务编号');
}
function applyHelpers(helpers,g,revision,msg){
  if(draft){draft.helpers=helpers;modal.close();render();return}
  return change('helpers',{id:g.id,helpers},msg,revision);
}
async function choose(role,kind){
  const group=draft||current(),revision=state.revision;
  if(!group)return;
  await loadList();
  if((draft||current())?.id!==group.id||revision!==state.revision||!!draft!==Object.hasOwn(group,'revision'))return;
  const main=kind==='main';
  searchBox('选择 '+brand[role]+(main?' 主对话':' 助手'),q=>
    choices(state.groups,group,list,role,kind,q).map(row=>{
      const sub=row.reason||[row.selected?'当前主对话':'',row.busy?'正在处理任务':''].filter(Boolean).join(' · ');
      const b=el('button.chat',{disabled:row.locked,title:row.title},
        el('div.details',el('span.truncate',row.title),el('small',code(row.id),sub&&el('span.truncate',sub))),
        row.selected&&icon('check'));
      b.onclick=()=>run(()=>{
        if(row.locked)return;
        if(main){draft[role]=row.id;modal.close();render();return}
        const helpers=structuredClone(group.helpers);
        helpers[role].push(row.id);
        return applyHelpers(helpers,group,revision,'已添加助手');
      });
      return el('div.result',b,row.otherGroup&&minor('group','前往占用这个对话的组合','arrow',{'data-id':row.otherGroup}));
    }));
}

async function copy(text,success='已复制，粘贴到对应的主对话即可'){
  try{await navigator.clipboard.writeText(text);toast(success)}
  catch{
    const area=el('textarea',{readonly:true,rows:6,'aria-label':'协作指令'},text);
    dialog('复制协作指令',area,el('p.explain','浏览器没有授予剪贴板权限，请手动复制。'));
    area.select();
  }
}
function expirePrompt(){
  // Never silently rebind a question to a different pairing. Keep just the
  // editable question in the dialog until the user has had time to save it.
  if(promptScope?.expired)return;
  const input=modal.querySelector('textarea');
  if(!input)return;
  const save=btn('save-question','仅复制问题','copy','primary');
  save.disabled=!input.value.trim();
  input.oninput=()=>{save.disabled=!input.value.trim()};
  save.onclick=()=>run(()=>{modal.close();return copy(input.value,'已复制问题，请核对组合后重新拟指令')});
  dialog('协作状态已变化',
    el('div.promptform',el('p.explain','请先保留问题，重新核对组合后再拟指令。旧指令已失效。'),el('label','你的问题',input)),
    el('div.footer',btn('close','关闭',null,'plain'),save));
  promptScope={expired:true};
}
function writePrompt(g){
  if(!g?.active)return;
  const enabled=!!g.reverse?.enabled;
  const input=el('textarea',{rows:3,autofocus:true,maxlength:2000,placeholder:'请指出当前方案最重要的遗漏，给出具体理由和可执行的建议。',
    'aria-label':'评审问题',autocomplete:'off',spellcheck:'false'});
  const point=el('div.choices',{role:'group','aria-label':'发起端'});
  const modes=el('div.choices',{role:'group','aria-label':'协作方式'});
  const tip=el('p.modehint');
  const fallback=el('input',{type:'checkbox'});
  const fallbackRow=el('label.filter',fallback,'Antigravity 忙时转为后台评审');
  const preview=el('p.sample');
  const copyReady=btn('write-copy','复制指令','copy','primary');
  let role='codex',mode='background';
  const update=(group=current())=>{
    const choices=(items,selected,pick)=>items.map(([key,label])=>{
      const b=el('button',{type:'button','aria-pressed':String(key===selected)},label);
      b.onclick=()=>{pick(key);update()};
      return b;
    });
    const focus=[point,modes].find(line=>line.contains(document.activeElement));
    point.replaceChildren(...choices(roles.map(k=>[k,brand[k]]),role,k=>{
      role=k;mode=modesFor(role,enabled)[0][0];
    }));
    modes.replaceChildren(...choices(modesFor(role,enabled),mode,k=>mode=k));
    if(focus)focus.querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
    fallbackRow.hidden=role!=='codex'||mode!=='quick';
    if(fallbackRow.hidden)fallback.checked=false;
    const hint=fallback.checked?(group?.deferReturns?
      '对方忙时先排队，回信暂存在本组，恢复自动续接后再处理。':
      '对方空闲时最多等 40 秒，忙时只排队一次，回信后自动续接。'):modeHint[mode];
    tip.textContent=(mode==='background'&&group?.deferReturns?
      '本组正在暂存回信。收到后，点「恢复自动续接」再处理。':hint)+(role==='agy'&&!enabled?' 如需快速问答，请先在组合设置中允许 AGY 通知 Codex。':'');
    preview.textContent=composePrompt(role,mode,g.pairCode,enabled,input.value,fallback.checked);
    copyReady.lastChild.textContent='复制到 '+brand[role]+' 使用';
  };
  fallback.onchange=()=>update();
  input.oninput=()=>{preview.textContent=composePrompt(role,mode,g.pairCode,enabled,input.value,fallback.checked)};
  copyReady.onclick=()=>run(()=>{
    if(!promptTargetMatches(g,current()))return expirePrompt();
    const text=preview.textContent;
    modal.close();return copy(text,'已复制，请粘贴到 '+brand[role]+' 主对话');
  });
  update();
  dialog('拟协作指令',el('div.promptform',
    el('span','从哪里发起'),point,modes,fallbackRow,tip,el('label','想请对方看什么',input),
    el('details',el('summary','预览完整指令'),preview),
    el('small','此处只生成指令，不会发给模型或保存到面板。请勿填写敏感信息。')),
    el('div.footer',btn('close','取消',null,'plain'),copyReady));
  promptScope=g;refreshPrompt=update;
}
function help(example=false){
  const intro=el('div.guide',
    el('h3','1　选定主对话'),el('p','每组各选一个 Codex 和 Antigravity 对话。主对话和助手都只能属于一组，暂停时仍保留。按 ⌘ K 搜索对话名称或任务编号，可直接定位。'),
    el('h3','2　在主对话发起协作'),el('p','点「开始协作」后回到对应对话。由主对话整理必要的目标、限制、进展和证据，不会自动分享完整聊天。'),
    el('h3','3　临时专注手头的事'),el('p','在组合设置里点「暂存后台回信」。新到的回信等你恢复自动续接后按顺序送到 Codex，已入队的通知不会撤回。'),
    el('h3','4　按需请教助手'),el('p','点击「添加助手」选择同端对话。明确要求后，助手只读一次问题并回信，不直接跨端。请教凭单十分钟后过期，暂停会清空。'));
  const exampleBox=el('div.guide',
    el('h3','让 Gemini 后台评审'),el('p.sample',promptFor('codex',null,null,draft?undefined:current()?.pairCode)),
    el('h3','我想马上看到结果'),el('p','点「拟协作指令」选择快速问答，复制后粘贴到主对话。一次工具调用最多等 40 秒，超时可以稍后查收。'),
    el('h3','从 Antigravity 发起'),el('p','在组合设置开启「允许 AGY 通知 Codex」，复制 Antigravity 卡片里的指令，请 Codex 做一次只读评审。关闭时，Codex 需主动查收。'));
  const note=el('p.explain',example?'后台评审在对方回信后排入原 Codex 对话，实际执行顺序由桌面端决定。':'关闭网页不会暂停。重启服务后需要手动恢复。消息保存在本机，宿主可能使用云端模型，请勿传递隐私或密钥。');
  dialog(example?'协作示例':'使用指南',example?exampleBox:intro,note,el('div.footer',example?btn('copy-example','复制后台评审指令','copy','primary'):btn('example','查看示例','arrow','primary.reverse')));
}
function saveDraft(start){
  const d=draft;
  const data={name:d.name.trim()||generatedName(d,list,state.groups),codex:d.codex,agy:d.agy,helpers:d.helpers,start};
  if(d.id)data.id=d.id;
  const revision=d.id?d.revision:state.revision;
  const submit=()=>change(d.id?'update':'create',data,start?'协作已开始':'已保存组合',revision);
  const old=state.groups.find(g=>g.id===d.id);
  if(old&&roles.some(r=>old[r]!==d[r]))
    return confirmDialog('确认更换主对话？','新搭档将从独立的空白记录开始。原房间不会转交，原对话也不会被删除。','更换主对话',submit,false);
  return submit();
}
function perform(button){
  const {do:action,role,id}=button.dataset;
  const g=current(),rev=state.revision;
  const row=g?.queue.find(t=>t.id===id);
  switch(action){
    case 'toggle':
      if(tiny.matches)document.body.classList.toggle('drawer');
      else localStorage.setItem('envoy.collapsed',document.body.classList.toggle('collapsed')?'yes':'no');
      return;
    case 'close':modal.close();return;
    case 'refresh':return refresh().then(()=>toast('已刷新本机对话'));
    case 'help':return help();
    case 'write':return writePrompt(g);
    case 'example':return help(true);
    case 'copy-example':modal.close();return copy(promptFor('codex',null,null,draft?undefined:g?.pairCode));
    case 'search':return searchGroups();
    case 'group':return go(id,button.dataset.anchor);
    case 'new':return go();
    case 'pick':return choose(role,'main');
    case 'add':return choose(role,'helper');
    case 'unlink':{
      const helpers=structuredClone((draft||g).helpers);
      helpers[role]=helpers[role].filter(x=>x!==id);
      const remove=()=>applyHelpers(helpers,g,rev,'已移除助手');
      if(!draft&&g.consults.some(c=>c.target===id&&!c.collectedAt))
        return confirmDialog('移除正在协作的助手？','当前请教将失效，已发出的通知无法撤回。','移除助手',remove);
      return remove();
    }
    case 'edit':modal.close();return compose(g);
    case 'discard':draft=null;return render();
    case 'save':case 'save-start':return saveDraft(action==='save-start');
    case 'options':return options(g);
    case 'defer-returns':case 'resume-returns':{
      const enabled=action==='defer-returns';
      return change('defer_returns',{id:g.id,enabled},enabled?'本组新到的后台回信将暂存，已入队的通知仍会送达':'已恢复自动续接',rev);
    }
    case 'reverse':{
      const enabled=!g.reverse?.enabled;
      const toggle=()=>change('reverse',{id:g.id,enabled},enabled?'已开启。可复制 Antigravity 协作指令。':'已关闭 AGY 主动通知',rev);
      if(!enabled&&g.reverse?.pending)
        return confirmDialog('关闭 AGY 主动通知？','正在等待的评审会失效，已发出的通知无法撤回。','关闭通知',toggle,false);
      return toggle();
    }
    case 'rename':return rename(g);
    case 'remove':
      if(outstanding(g).length)return dialog('仍有后台任务',el('p.explain',errors.UNFINISHED_TASKS));
      return confirmDialog('移除「'+g.name+'」？','将释放本组的对话。旧的协作记录不会移到新组合，也不会删除两端对话。','移除组合',()=>change('remove',{id:g.id},'已移除组合',rev));
    case 'pause':{
      const pause=()=>change('pause',{id:g.id},'已暂停此组合',rev);
      if(g.reverse?.pending||g.consults.some(c=>!c.collectedAt)||g.late?.some(r=>!r.collectedAt&&!r.closed)||g.deferReturns)return confirmDialog('暂停此组合？','临时查收入口、同端请教和 AGY 评审将失效。后台任务保留，重新开始后恢复自动续接。已发出的通知无法撤回。','暂停协作',pause,false);
      return pause();
    }
    case 'start':return change('start',{id:g.id},'协作已开始');
    case 'restore':return change('restore_available');
    case 'skip-restore':return change('skip_restore',{id:g.id},'组合将保持暂停');
    case 'tasks':case 'events':tab=action;return render();
    case 'copy':case 'copy-helper':return copy(promptFor(role,null,id,g.pairCode,g.reverse?.enabled),role==='agy'&&!id&&!g.reverse?.enabled?'已复制。请让 Codex 等待收件箱或稍后主动查收。':'已复制，粘贴到 '+brand[role]+' 主对话即可');
    case 'copy-receipt':{
      const item=g.late?.find(x=>x.id===id);
      if(!item||item.collectedAt)throw Error('STALE_JOB');
      return copy(receiptPrompt(g,id),'已复制，请粘贴到 '+brand[item.role]+' 原主对话');
    }
    case 'copy-note':{
      const text=notePrompt(g,id),source=g.consults.find(c=>c.receipt===id);
      return copy(text,'已复制，请粘贴到 '+brand[source.role]+' 原主对话');
    }
    case 'copy-task':if(row&&g.active)return copy(promptFor(null,row,null,g.pairCode),'已复制，请粘贴到 '+(row.state==='manual_agy'?'Antigravity':'Codex')+' 主对话');return;
    case 'cancel-job':
      if(row)return confirmDialog('取消任务 #'+short(id)+'？','该任务不再投递。已送达的通知和已经开始的工作无法撤回。','取消任务',()=>change('cancel',{id:g.id,job_id:id,state:row.state,changed:row.changed},'已取消本机任务',rev));
      return;
  }
}
document.addEventListener('click',e=>{
  const b=e.target.closest('button[data-do]');
  if(b&&!b.disabled&&!busy)run(()=>perform(b));
});
document.addEventListener('change',e=>{
  if(e.target.id==='outstanding'){filter=e.target.checked;render();$('#outstanding')?.focus({preventScroll:true})}
});
document.addEventListener('keydown',e=>{
  if(e.key==='Escape')document.body.classList.remove('drawer');
  if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'&&!modal.open){
    e.preventDefault();searchGroups();
  }
});
modal.addEventListener('close',()=>{if(!modal.open){promptScope=null;refreshPrompt=null;modal.onkeydown=null;modal.replaceChildren()}});
modal.addEventListener('click',e=>{
  if(e.target!==modal||busy)return;
  const r=modal.getBoundingClientRect();
  if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)modal.close();
});
tiny.addEventListener('change',()=>document.body.classList.remove('drawer'));
run(refresh);
