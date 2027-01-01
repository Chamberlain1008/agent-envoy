import {states,roles,helperToast,brand,short,searchTargets,generatedName,choices,errors,outstanding,promptFor,composePrompt,modesFor,modeHint,promptTargetMatches,receiptPrompt,notePrompt,ranked,partitionSidebarGroups,restoreSignature,countOpen} from './ui.mjs';
import {leadSwitch,approvalRows,approvalToast,$,ensureNode,el,btn,minor,icon,brandIcon,code,navItem,sidebar,top,members,timeline,waterline} from './view.mjs';

const session=$('meta[name=session]').content;
const modal=ensureNode('#modal',()=>el('dialog',{id:'modal','aria-labelledby':'dialogTitle'}),node=>document.body.append(node));
const toastNode=()=>ensureNode('#toast',()=>el('div',{id:'toast',role:'status',hidden:true}),node=>document.body.append(node));
const noticeNode=()=>ensureNode('#notice',()=>el('div',{id:'notice',hidden:true,role:'alert'}),node=>{
  ($('#canvas')||document.body).prepend(node);
});
const composerNode=()=>ensureNode('#composer',()=>el('div',{id:'composer',hidden:true}),node=>{
  const history=$('#history');
  if(history?.parentNode)history.before(node);
  else ($('#local')||$('#canvas')||document.body).append(node);
});
const historyNode=()=>ensureNode('#history',()=>el('div',{id:'history'}),node=>{
  const boundary=$('.boundary');
  if(boundary?.parentNode)boundary.before(node);
  else ($('#local')||$('#canvas')||document.body).append(node);
});
const contentNode=()=>ensureNode('#content',()=>el('div',{id:'content','aria-live':'off'}),node=>{
  const composer=$('#composer'),history=$('#history');
  if(composer?.parentNode)composer.before(node);
  else if(history?.parentNode)history.before(node);
  else ($('#local')||$('#canvas')||document.body).append(node);
});
const tiny=matchMedia('(max-width: 760px)');
let state={groups:[],restorable:[],delegates:[],delegationJobs:[]},list={codex:[],agy:[]},selected=sessionStorage.getItem('envoy.selected'),
  draft,promptScope,refreshPrompt,tab='tasks',filter=false,busy=false,noticeTimer,watcher,reconnect,tag,epoch=0,online=false,
  pausedOpen=false,lastAutoExpanded=null,dismissedRestore='',historyExpanded=false,analyticsExpanded=false,
  analyticsCache=new Map(),analyticsSeq=0,analyticsAbort=null,knownSummaries=new Set();
const current=()=>state.groups.find(g=>g.id===selected);
const run=fn=>Promise.resolve().then(fn).catch(problem);
const item=r=>list[r].find(t=>t.id===(draft||current())[r]);
for(const node of document.querySelectorAll('[data-icon]'))node.prepend(icon(node.dataset.icon));
for(const node of document.querySelectorAll('[data-brand]'))node.prepend(brandIcon(node.dataset.brand));
if(localStorage.getItem('envoy.collapsed')==='yes')document.body.classList.add('collapsed');

function toast(msg){
  clearTimeout(noticeTimer);
  const node=toastNode();
  node.textContent=msg;node.hidden=false;
  noticeTimer=setTimeout(()=>{node.hidden=true},2600);
}
function notice(msg){
  const bar=noticeNode();bar.hidden=!msg;
  bar.replaceChildren(...(msg?[icon('alert'),el('span',msg),btn('refresh','刷新',null,'plain')]:[]));
}
function connection(on){
  online=on;
  const serverDot=$('.server .dot');
  if(serverDot)serverDot.classList.toggle('on',on);
  const statusNode=$('#connection');
  if(statusNode)statusNode.textContent=on?'本机服务在线':'连接已断开';
}
function problem(err){
  if(err?.name==='AbortError')return;
  const code=err?.message;
  if(code==='RELOAD_REQUIRED'){
    if(!draft&&!modal.open&&!busy&&!$('#composer textarea')?.value?.trim()&&!$('#message')?.value&&!$('#topic')?.value){location.reload();return}
    if(promptScope&&$('#composer textarea')?.value?.trim())expirePrompt();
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
      const missingIds=[];
      for(const g of result.data?.groups??[]){
        for(const j of g.queue??[])if(j.summary==null&&!knownSummaries.has(j.id))missingIds.push(j.id);
      }
      if(result.data&&(result.data.revision!==state.revision||missingIds.length)){
        await loadList();
        if(epoch!==version)return;
        for(const id of missingIds)knownSummaries.add(id);
      }
      if(epoch!==version)return;
      if(!online)notice('');
      connection(true);tag=result.tag;
      if(result.data){
        const prevRev=state.revision,nextData=result.data;
        if(JSON.stringify(nextData)!==JSON.stringify(state)||prevRev!==nextData.revision)use(nextData);
      }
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
  catalogRequest??=api('/list').then(({data})=>{
    list=data;
    for(const id of Object.keys(data.taskSummaries??{}))knownSummaries.add(id);
  }).finally(()=>{catalogRequest=null});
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

function renderVersion(ver,update){
  if(typeof ver!=='string'||!ver)return;
  const host=$('.topbar-right');
  const old=$('#app-version');
  if(!host&&!old)return;
  const label='v'+ver.replace(/^v/i,'');
  const version=update?.latestVersion;
  const key=JSON.stringify([label,update]);
  if(old?.dataset.release===key)return;
  $('#update-card')?.remove();
  const badge=el(update?'button.app-ver.update-badge':'span.app-ver',{id:'app-version'});
  badge.dataset.release=key;
  badge.textContent=label;
  if(old)old.replaceWith(badge);
  else host.prepend(badge);
  if(!update)return;
  badge.type='button';
  badge.setAttribute('popovertarget','update-card');
  const hint=el('span');
  hint.textContent='新版 v'+version;
  badge.append(hint);
  const card=el('section.update-card',{id:'update-card',popover:'auto','aria-labelledby':'update-title'});
  const title=el('strong',{id:'update-title'});
  title.textContent='Envoy v'+version;
  const detail=el('p');
  detail.textContent='在终端运行以下命令即可升级，已有配对会保留。';
  const command=el('code');
  command.textContent=update.upgradeCommand;
  const release=el('a',{href:update.releaseUrl,rel:'noopener noreferrer',target:'_blank'});
  release.textContent='查看发布说明 ↗';
  const button=el('button.primary',{type:'button'});
  button.textContent='复制升级命令';
  button.onclick=()=>run(()=>copy(command.textContent,'已复制升级命令','升级命令'));
  card.append(title,detail,command,el('div',release,button));
  document.body.append(card);
}
function analyticsKey(g){
  return g?g.id+':'+g.codex+':'+g.agy:'';
}
function analyticsStateFor(g){
  if(!g)return null;
  const entry=analyticsCache.get(g.id);
  return entry?.key===analyticsKey(g)?entry:null;
}
function cancelAnalytics(){
  analyticsSeq++;
  analyticsAbort?.abort();analyticsAbort=null;
  for(const [id,entry] of analyticsCache){
    if(entry.status==='loading'){
      if(entry.data)entry.status='ready';
      else analyticsCache.delete(id);
    }
  }
}
async function loadAnalytics(g,{refresh=false}={}){
  if(!g||draft)return;
  const key=analyticsKey(g),cached=analyticsStateFor(g);
  if(!refresh&&(cached?.status==='ready'||cached?.status==='loading')){render();return}
  analyticsAbort?.abort();
  const reqId=++analyticsSeq;
  const ctrl=new AbortController();
  analyticsAbort=ctrl;
  let timedOut=false;
  const timer=setTimeout(()=>{timedOut=true;ctrl.abort()},45000);
  analyticsCache.set(g.id,{key,status:'loading',data:refresh&&cached?.data?cached.data:null});
  render();
  try{
    const payload=refresh?{groupId:g.id,refresh:true}:{groupId:g.id};
    const {data}=await api('/pair/analytics',{payload,signal:ctrl.signal});
    if(reqId!==analyticsSeq||draft)return;
    const live=current();
    if(!live||live.id!==g.id||analyticsKey(live)!==key)return;
    analyticsCache.set(g.id,{key,status:'ready',data});
    if(tab==='analytics')render();
  }catch(err){
    if(err?.name==='AbortError'&&!timedOut)return;
    if(reqId!==analyticsSeq||draft)return;
    if(err?.message==='RELOAD_REQUIRED'){problem(err);return}
    const live=current();
    if(!live||live.id!==g.id||analyticsKey(live)!==key)return;
    analyticsCache.set(g.id,{key,status:'error',code:timedOut?'TIMEOUT':err?.message,data:null});
    if(tab==='analytics')render();
  }finally{
    clearTimeout(timer);
    if(analyticsAbort===ctrl)analyticsAbort=null;
  }
}
function use(data){
  if(data.version!==2)throw Error('RELOAD_REQUIRED');
  renderVersion(data.appVersion,data.update);
  for(const g of data.groups){
    if(g.name!=null)(list.groupNames??={})[g.id]=g.name;
    else g.name=list.groupNames?.[g.id]??'组合 '+short(g.id);
    for(const j of g.queue??[]){
      if(j.summary!=null){(list.taskSummaries??={})[j.id]=j.summary;knownSummaries.add(j.id)}
      else if(list.taskSummaries?.[j.id]!=null)j.summary=list.taskSummaries[j.id];
    }
  }
  if(modal.open&&modal.dataset.keep!=='1'&&state.revision!==data.revision){modal.close();toast('组合状态已变更，请重新核对')}
  if(knownSummaries.size>256){
    const activeIds=new Set();
    for(const g of data.groups)for(const j of g.queue??[])activeIds.add(j.id);
    knownSummaries=new Set([...knownSummaries].filter(id=>activeIds.has(id)));
  }
  const prevKey=analyticsKey(current());
  state={
    version:data.version,
    appVersion:data.appVersion,
    revision:data.revision,
    restorable:data.restorable,
    groups:data.groups,
    delegates:Array.isArray(data.delegates)?data.delegates:[],
    delegationJobs:Array.isArray(data.delegationJobs)?data.delegationJobs:[]
  };
  const sig=restoreSignature(state.restorable);
  if(dismissedRestore&&dismissedRestore!==sig)dismissedRestore='';
  const liveIds=new Set(data.groups.map(g=>g.id));
  for(const id of analyticsCache.keys())if(!liveIds.has(id))analyticsCache.delete(id);
  const prevSelected=selected;
  if(!current())selected=ranked(state.groups)[0]?.id;
  if(selected!==prevSelected||(tab==='analytics'&&prevKey&&analyticsKey(current())!==prevKey)){
    tab='tasks';filter=false;historyExpanded=false;analyticsExpanded=false;cancelAnalytics();
  }
  if(selected&&selected!==lastAutoExpanded&&partitionSidebarGroups(state.groups).paused.some(g=>g.id===selected)){
    pausedOpen=true;lastAutoExpanded=selected;
  }
  if(!state.groups.length&&!draft)compose();
  else render();
}
async function change(action,args={},message='',revision=state.revision){
  if(busy)return;
  busy=true;stopWatch();document.body.classList.add('saving');
  try{
    const {data}=await api(action==='peer_access'?'/pair/access':'/pair',{payload:{action,revision,...args}});
    if(data.selected){selected=data.selected;draft=null;tab='tasks';filter=false;historyExpanded=false;analyticsExpanded=false;cancelAnalytics()}
    modal.close();notice('');use(data);
    if(action==='restore_available')showRestored(data);
    else if(message)toast(message);
  }catch(e){
    if(e.message==='STALE_PANEL'){
      modal.close();
      const [res]=await Promise.all([api('/status'),loadList()]);use(res.data);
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
  cancelAnalytics();
  draft=g?{id:g.id,codex:g.codex,agy:g.agy,name:g.name,helpers:structuredClone(g.helpers)}:
    {name:'',helpers:{codex:[],agy:[]}};
  draft.revision=state.revision;
  $('#scroll').scrollTop=0;render();
}
function go(id,anchor){
  workspace('local');
  if(id&&!state.groups.some(g=>g.id===id)){modal.close();toast('这个组合已不可用，请重新搜索');return}
  if(draft&&(draft.name||draft.codex||draft.agy||draft.id)&&state.groups.length){
    return confirmDialog('放弃本次编辑？','这次修改还没有保存。','放弃修改',()=>{draft=null;go(id,anchor)});
  }
  modal.close();draft=null;cancelAnalytics();
  if(id&&id!==selected){historyExpanded=false;analyticsExpanded=false}
  if(id)selected=id;
  if(id&&partitionSidebarGroups(state.groups).paused.some(g=>g.id===id)){
    pausedOpen=true;lastAutoExpanded=id;
  }
  filter=false;tab='tasks';document.body.classList.remove('drawer');
  const scroller=$('#scroll');
  if(scroller)scroller.scrollTop=0;
  if(!id)return compose();
  render();
  if(!anchor)return;
  let target=[...document.querySelectorAll('#local [data-locate]')].find(x=>x.dataset.locate===anchor);
  if(!target&&!historyExpanded){
    historyExpanded=true;render();
    target=[...document.querySelectorAll('#local [data-locate]')].find(x=>x.dataset.locate===anchor);
  }
  if(!target){toast('已打开组合，这条记录已更新或不再显示');return}
  target.tabIndex=-1;target.focus({preventScroll:true});
  target.scrollIntoView({block:'center',inline:'nearest'});
  target.classList.add('located');
  setTimeout(()=>target.classList.remove('located'),2600);
}
let confirmation;
async function submitApproval(payload){
  if(busy)return;
  busy=true;stopWatch();document.body.classList.add('saving');
  try{
    const {data}=await api('/pair/approve',{payload,signal:AbortSignal.timeout(15000)});
    confirmation=null;notice('');
    if(data.status==='APPROVED_WAKE_FAILED')notice('已放行，唤醒未确认。请撤回后重新放行。');
    else toast(approvalToast(data));
  }finally{
    busy=false;document.body.classList.remove('saving');tag=null;watch();
  }
}
function render(){
  if(!state.revision)return;
  const g=current(),row=draft||g;
  const focus=document.activeElement,key=focus?.dataset?.do;
  const nameFocus=focus?.id==='groupName',cursor=focus?.selectionStart;
  const now=Date.now();
  if(g)sessionStorage.setItem('envoy.selected',g.id);
  const restoreDismissed=!!dismissedRestore&&dismissedRestore===restoreSignature(state.restorable);
  sidebar(state.groups,draft?null:selected,draft?[]:state.restorable,{pausedOpen,restoreDismissed,delegates:state.delegates});
  top(g,draft,state.groups,state.delegates);
  const content=contentNode();
  const panel=members(row,list,!!draft,now);
  if(confirmation&&(draft||!g?.active||confirmation.group!==g.id||confirmation.revision!==state.revision||
    confirmation.target!==g.recentRoom?.roomId||confirmation.round!==g.recentRoom?.round||
    g.localApprovals?.some(a=>a.roomId===confirmation.target&&(a.state!=='pending'||a.approvedRound>=confirmation.round))))confirmation=null;
  if(promptScope&&!promptTargetMatches(promptScope,draft?null:g))expirePrompt();
  if(!draft&&g.active&&!promptScope)writePrompt(g);
  else if(promptScope&&(promptScope.deferReturns!==g.deferReturns||
    !!promptScope.peerAccess?.localPreview!==!!g.peerAccess?.localPreview||
    !!promptScope.peerAccess?.localRepo!==!!g.peerAccess?.localRepo)){refreshPrompt(g);promptScope=g}
  historyNode().replaceChildren(...(draft?[]:[timeline(g,list,tab,filter,{historyExpanded,analyticsExpanded,analytics:g?analyticsStateFor(g):null,now,groups:state.groups,delegationJobs:state.delegationJobs})]));
  if(draft){
    const stale=draft.id&&draft.revision!==state.revision;
    const input=el('input',{id:'groupName',autocomplete:'off',maxlength:48,placeholder:generatedName(draft,list,state.groups)});
    input.value=draft.name;
    input.oninput=()=>{draft.name=input.value};
    const can=!stale&&roles.every(r=>item(r));
    content.replaceChildren(
      el('div.intro',el('h1',draft.id?'编辑组合':'新建组合'),
        el('p','各选一个 Codex 与 Antigravity 主对话完成配对，助手仅在同一端提供建议。')),
      panel,
      el('label.namefield',el('span','组合名称',el('small','留空将根据对话自动命名')),input),
      ...(!stale?[]:[el('p.warning','组合在其他窗口有变更，请取消后重新编辑。')]),
      el('div.footer',state.groups.length>0?btn('discard','取消',null,'plain'):stale&&btn('new','重新选择',null,'plain'),el('span.grow'),
        btn('save','仅保存',null,'secondary',{disabled:!can}),
        btn('save-start','保存并开始','play','primary',{disabled:!can})));
    if(nameFocus){input.focus();input.setSelectionRange(cursor,cursor)}
  }else{
    content.replaceChildren(panel,...approvalRows(g,confirmation));
    if(confirmation&&focus?.id==='approvalScope'){
      const input=$('#approvalScope');
      input.focus({preventScroll:true});input.setSelectionRange(cursor,cursor);
    }
    if(!g.active)content.prepend(el('div.sectionheading',el('h2','协作成员'),el('span.grow'),btn('edit','编辑组合','edit','plain')));
  }
  if(key&&!modal.open&&!focus.isConnected){
    const next=[...document.querySelectorAll('button[data-do]')].find(b=>b.dataset.do===key&&b.dataset.role===focus.dataset.role&&b.dataset.id===focus.dataset.id);
    next?.focus({preventScroll:true});
  }
}
function dialog(title,...children){
  const head=el('div.dtitle',el('h2',{id:'dialogTitle'},title),minor('close','关闭','x'));
  delete modal.dataset.keep;
  modal.onkeydown=null;
  modal.replaceChildren(head,el('div.warning',{id:'dialogError',role:'alert',hidden:true}),...children);
  if(!modal.open)modal.showModal();
  modal.querySelector('[autofocus]')?.focus();
}
async function previewReply(g,row){
  if(!g?.active||!row?.readable)return;
  const body=el('pre.reply-body','正在读取原房回信…');
  const note=el('p.explain','只读预览 · 不影响当前主窗任务');
  const meta=el('p.reply-meta');
  dialog('只读预览',note,meta,body);
  let data;
  try{({data}=await api('/pair/preview-reply',{payload:{groupId:g.id,jobId:row.id}}))}
  catch(error){
    if(!modal.open||!body.isConnected)return;
    body.textContent='无法核对原房回信，请关闭后刷新任务列表。';
    if(error.message==='RELOAD_REQUIRED')throw error;
    return;
  }
  if(!modal.open||!body.isConnected||current()?.pairCode!==g.pairCode)return;
  $('#dialogTitle').textContent=data.unclaimed?'只读预览 · 未认领进主任务':'只读预览 · '+states[data.state];
  meta.textContent='R'+data.round+' · '+new Date(data.arrived).toLocaleString()+' · '+states[data.state];
  if(data.round!==data.jobRound)note.textContent+=' · 当前显示原房最新回信，任务对应 R'+data.jobRound;
  body.textContent=data.body;
  const segments=Object.entries({notifyToReadMs:'通知到首读',readToReplyMs:'首读到写回',
    replyToQueueMs:'写回到入队',queueToClaimMs:'入队到领取',totalMs:'发出到领取'})
    .filter(([key])=>Number.isFinite(data.timing?.[key]))
    .map(([key,label])=>label+' '+data.timing[key]+' ms');
  if(segments.length)modal.append(el('details.reply-meta',el('summary','首轮耗时'),el('p',segments.join(' · '))));
}
function confirmDialog(title,text,yes,fn,danger=true){
  const submit=btn('confirm',yes,null,danger?'danger':'primary');
  submit.onclick=()=>run(fn);
  dialog(title,el('p.explain',text),el('div.footer',btn('close','取消',null,'secondary',{autofocus:true}),submit));
}
function options(g){
  const rename=btn('rename','重命名组合','edit','option');
  dialog('组合设置',el('div.menu',leadSwitch(g),rename,btn('edit','更换主对话','arrows','option',{disabled:g.active}),
    g.active&&btn(g.deferReturns?'resume-returns':'defer-returns',g.deferReturns?'恢复自动续接':'暂存后台回信',
      g.deferReturns?'play':'pause','option',{'aria-pressed':String(!!g.deferReturns)}),
    g.active&&btn('reverse',g.reverse?.enabled?'关闭 AGY 主动通知':'允许 AGY 通知 Codex','arrows','option',{'aria-pressed':String(!!g.reverse?.enabled)}),
    btn('toggle-preview',g.peerAccess?.localPreview?'关闭对端访问本机预览页':'允许对端访问本机预览页 (127.0.0.1)','link','option',{'aria-pressed':String(!!g.peerAccess?.localPreview)}),
    btn('toggle-repo',g.peerAccess?.localRepo?'关闭对端只读查本地代码':'允许对端只读查本地代码','sliders','option',{'aria-pressed':String(!!g.peerAccess?.localRepo)}),
    state.restorable.includes(g.id)&&btn('skip-restore','取消下次恢复','pause','option'),
    btn('remove','移除组合','trash','option.red',{disabled:g.active})),
    el('p.explain',(g.active?'暂存仅影响新到的后台回信，暂停或重启后重置。AGY 主动通知默认开启且记住关闭偏好。':'调整助手不影响记录。')+
      '本机预览只读默认开启，可按需关闭。仅限环回 HTTP，排除 Envoy 面板端口。本地代码只读默认关闭。禁止写入或读取密钥，换主对话后恢复默认设置。'),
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
        el('div.details',el('span.truncate',row.title),el('small',code(row.id),main&&waterline(row.context),sub&&el('span.truncate',sub))),
        row.selected&&icon('check'));
      b.onclick=()=>run(()=>{
        if(row.locked)return;
        if(main){draft[role]=row.id;modal.close();render();return}
        const helpers=structuredClone(group.helpers);
        helpers[role].push(row.id);
        return applyHelpers(helpers,group,revision,helperToast('已添加助手',state.groups,helpers));
      });
      return el('div.result',b,row.otherGroup&&minor('group','前往占用这个对话的组合','arrow',{'data-id':row.otherGroup}));
    }));
}

async function copy(text,success='已复制，粘贴到对应的主对话即可',label='协作指令'){
  try{await navigator.clipboard.writeText(text);toast(success)}
  catch{
    const area=el('textarea',{readonly:true,rows:6,'aria-label':label},text);
    dialog('手动复制',area,el('p.explain','浏览器没有授予剪贴板权限，请手动复制。'));
    area.select();
  }
}
function expirePrompt(){
  const box=composerNode();
  const input=box.querySelector('textarea');
  box.hidden=true;box.replaceChildren();promptScope=null;
  if(!input?.value.trim())return;
  const save=btn('save-question','仅复制问题','copy','primary');
  save.onclick=()=>run(()=>{modal.close();return copy(input.value,'已复制问题，请重新核对组合')});
  dialog('原协作指令已失效',el('label','保留原问题',input),el('div.footer',save));
  modal.dataset.keep='1';
}
function writePrompt(g){
  if(!g?.active)return;
  const enabled=!!g.reverse?.enabled;
  const input=el('textarea',{rows:3,maxlength:2000,placeholder:'请指出当前方案最重要的遗漏，给出具体理由和可执行的建议。',
    'aria-label':'评审问题',autocomplete:'off',spellcheck:'false'});
  const point=el('div.choices',{role:'group','aria-label':'发起端'});
  const modes=el('div.choices',{role:'group','aria-label':'协作方式'});
  const tip=el('p.modehint');
  const fallback=el('input',{type:'checkbox'});
  const fallbackRow=el('label.filter',fallback,'Antigravity 忙时转为后台评审');
  const preview=el('p.sample');
  const copyReady=btn('write-copy','复制协作指令','copy','secondary');
  const toggle=btn('custom','自定义任务','edit','plain',{'aria-expanded':'false','aria-controls':'custom'});
  const form=el('div.promptform',{id:'custom',hidden:true},
    el('span','从哪里发起'),point,modes,fallbackRow,tip,el('label','想请对方看什么',input),
    el('details',el('summary','预览完整指令'),preview));
  toggle.onclick=()=>{
    form.hidden=!form.hidden;
    toggle.setAttribute('aria-expanded',String(!form.hidden));
    update();
    if(!form.hidden)input.focus();
  };
  let role=g.lead??'codex',mode=modesFor(role,enabled)[0][0];
  const update=(group=current())=>{
    const choices=(items,selected,pick)=>items.map(([key,label])=>{
      const b=el('button',{type:'button','aria-pressed':String(key===selected)},label);
      b.onclick=()=>{pick(key);update()};
      return b;
    });
    const focus=[point,modes].find(line=>line.contains(document.activeElement));
    point.replaceChildren(...choices(roles.map(k=>[k,brand[k]]),role,k=>{
      role=k;mode=modesFor(role,enabled,g.lead)[0][0];
    }));
    modes.replaceChildren(...choices(modesFor(role,enabled,g.lead),mode,k=>mode=k));
    if(focus)focus.querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
    fallbackRow.hidden=role!=='codex'||mode!=='quick';
    if(fallbackRow.hidden)fallback.checked=false;
    const hint=fallback.checked?(group?.deferReturns?
      '对方忙时先排队，回信暂存在本组，恢复自动续接后再处理。':
      '对方空闲时最多等 40 秒，忙时只排队一次，回信后自动续接。'):modeHint[mode];
    tip.textContent=(mode==='background'&&group?.deferReturns?
      '本组正在暂存回信。收到后，点「恢复自动续接」再处理。':hint)+(role==='agy'&&!enabled?' 如需快速问答，请先在组合设置中允许 AGY 通知 Codex。':'');
    preview.textContent=composePrompt(role,mode,g.pairCode,enabled,input.value,fallback.checked,group?.peerAccess,g.lead);
    copyReady.title='粘贴到 '+brand[form.hidden?g.lead??'codex':role]+' 主对话';
  };
  fallback.onchange=()=>update();
  input.oninput=()=>{preview.textContent=composePrompt(role,mode,g.pairCode,enabled,input.value,fallback.checked,current()?.peerAccess,g.lead)};
  copyReady.onclick=()=>run(()=>{
    const live=current();
    if(!promptTargetMatches(g,live))return expirePrompt();
    const target=form.hidden?g.lead??'codex':role;
    const text=form.hidden?promptFor(target,null,null,live.pairCode,live.reverse?.enabled,live.peerAccess):preview.textContent;
    return copy(text,'已复制，请粘贴到 '+brand[target]+' 主对话');
  });
  update();
  const box=composerNode();
  box.replaceChildren(form,el('div.actions',toggle,copyReady));
  box.hidden=false;promptScope=g;refreshPrompt=update;
}
function help(){
  dialog('协作速查',el('div.guide',
    el('p','1　各选一个 Codex 和 Antigravity 主对话，保存并开始。'),
    el('p','2　把默认指令粘贴到本组主控端。'),
    el('p','3　展开「自定义任务」可切换发起端、方式和问题。')));
}
function saveDraft(start){
  const d=draft;
  const data={name:d.name.trim()||generatedName(d,list,state.groups),codex:d.codex,agy:d.agy,helpers:d.helpers,start};
  if(d.id)data.id=d.id;
  const revision=d.id?d.revision:state.revision;
  const submit=()=>change(d.id?'update':'create',data,helperToast(start?'协作已开始':'已保存组合',state.groups,d.helpers),revision);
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
    case 'approval-open':
      confirmation={action:'grant',revision:rev,group:g.id,target:g.recentRoom.roomId,round:g.recentRoom.round,scope:''};
      render();$('#approvalScope')?.focus();return;
    case 'approval-cancel':confirmation=null;render();return;
    case 'approval-confirm':return confirmation&&submitApproval(confirmation);
    case 'approval-revoke':return submitApproval({action:'revoke',revision:rev,group:g.id,target:id});
    case 'toggle':
      if(tiny.matches)document.body.classList.toggle('drawer');
      else localStorage.setItem('envoy.collapsed',document.body.classList.toggle('collapsed')?'yes':'no');
      return;
    case 'close':modal.close();return;
    case 'refresh':return refresh().then(()=>toast('已刷新本机对话'));
    case 'help':return help();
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
      const toggle=()=>change('reverse',{id:g.id,enabled},enabled?'已允许 AGY 通知 Codex':'已关闭 AGY 主动通知（已记住本组偏好）',rev);
      if(!enabled&&g.reverse?.pending)
        return confirmDialog('关闭 AGY 主动通知？','正在等待的评审会失效，已发出的通知无法撤回。','关闭通知',toggle,false);
      return toggle();
    }
    case 'lead':
      if(!roles.includes(role)||role===(g.lead??'codex'))return;
      return change('peer_access',{id:g.id,lead:role},'主控端已切换为 '+brand[role],rev);
    case 'toggle-preview':
    case 'toggle-repo':{
      const isPreview=action==='toggle-preview';
      const next=isPreview?!g.peerAccess?.localPreview:!g.peerAccess?.localRepo;
      const payload=isPreview?{localPreview:next}:{localRepo:next};
      const toastMsg=isPreview?(next?'已允许对端访问本机预览页':'已关闭对端访问本机预览页'):(next?'已允许对端只读查本地代码':'已关闭对端查看本地代码');
      return change('peer_access',{id:g.id,...payload},toastMsg,rev);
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
    case 'dismiss-restore':dismissedRestore=restoreSignature(state.restorable);return render();
    case 'toggle-paused':pausedOpen=!pausedOpen;return render();
    case 'toggle-history':historyExpanded=!historyExpanded;return render();
    case 'skip-restore':return change('skip_restore',{id:g.id},'组合将保持暂停');
    case 'tasks':case 'events':cancelAnalytics();tab=action;return render();
    case 'analytics':tab='analytics';return g?loadAnalytics(g,{refresh:false}):render();
    case 'analytics-refresh':return g?loadAnalytics(g,{refresh:true}):undefined;
    case 'toggle-analytics-rooms':analyticsExpanded=!analyticsExpanded;return render();
    case 'copy-helper':return copy(promptFor(role,null,id,g.pairCode,g.reverse?.enabled),'已复制，粘贴到 '+brand[role]+' 主对话即可');
    case 'copy-receipt':{
      const item=g.late?.find(x=>x.id===id);
      if(!item||item.collectedAt)throw Error('STALE_JOB');
      return copy(receiptPrompt(g,id),'已复制，请粘贴到 '+brand[item.role]+' 原主对话');
    }
    case 'copy-note':{
      const text=notePrompt(g,id),source=g.consults.find(c=>c.receipt===id);
      return copy(text,'已复制，请粘贴到 '+brand[source.role]+' 原主对话');
    }
    case 'preview-reply':return previewReply(g,row);
    case 'copy-task':if(row&&g.active)return copy(promptFor(null,row,null,g.pairCode,g.reverse?.enabled,g.peerAccess),'已复制，请粘贴到 '+(row.state==='manual_agy'?'Antigravity':'Codex')+' 主对话');return;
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
  if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'&&!modal.open&&(!$('#cross')||$('#cross').hidden)){
    e.preventDefault();searchGroups();
  }
});
modal.addEventListener('close',()=>{if(!modal.open){delete modal.dataset.keep;modal.onkeydown=null;modal.replaceChildren()}});
modal.addEventListener('click',e=>{
  if(e.target!==modal||busy)return;
  const r=modal.getBoundingClientRect();
  if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)modal.close();
});
tiny.addEventListener('change',()=>document.body.classList.remove('drawer'));

function workspace(name){
  const target=$('#'+name);
  if(!target)return;
  for(const button of document.querySelectorAll('[data-workspace]')){
    const active=button.dataset.workspace===name;
    button.setAttribute('aria-pressed',String(active));
    const pane=$('#'+button.dataset.workspace);
    if(pane)pane.hidden=!active;
  }
  document.body.classList.remove('drawer');
  document.body.classList.toggle('cross-view',name==='cross');
  const scroller=$('#scroll');
  if(scroller)scroller.scrollTop=0;
}
for(const button of document.querySelectorAll('[data-workspace]'))
  button.onclick=()=>workspace(button.dataset.workspace);

const topic=$('#topic'),message=$('#message'),report=$('#report'),doctor=$('#doctor'),previewBtn=$('#preview'),diagnosisBox=$('#diagnosis');
let channel='feishu',version=0;
function invalidate(){
  version++;report?.replaceChildren();
  if(previewBtn)previewBtn.disabled=!message?.value.trim();
}
if(topic&&message&&report&&doctor&&previewBtn&&diagnosisBox){
  topic.oninput=message.oninput=invalidate;
  for(const button of document.querySelectorAll('[data-channel]')){
    button.onclick=()=>{
      channel=button.dataset.channel;
      for(const item of document.querySelectorAll('[data-channel]'))
        item.setAttribute('aria-pressed',String(item===button));
      invalidate();
    };
  }
  const channels=[
    {key:'feishu',title:'飞书私有话题群',idleHint:'点击「检测环境」只读检查 lark-cli 登录与推荐权限'},
    {key:'github',title:'GitHub 私有 Issue',idleHint:'点击「检测环境」只读检查 gh 登录与环境状态'}
  ];
  function channelHead(title,label,tone){
    return el('div.check-head',el('strong',title),el('span.pill.'+tone,label));
  }
  function renderDiagnosisState(label,tone,hint){
    diagnosisBox.replaceChildren(...channels.map(ch=>
      el('div.check',el('span.channel-badge.'+ch.key,brandIcon(ch.key)),
        el('div.details',channelHead(ch.title,label,tone),el('small',hint||ch.idleHint)))));
  }
  function renderDiagnosisIdle(){
    renderDiagnosisState('待检测','idle');
  }
  function diagnosis(ch,result){
    const {status,missingRecommendedScopes,scopeSummary,command}=result;
    const labels={ready:missingRecommendedScopes.length?'已登录 · 待补权限':'已就绪',
      not_installed:'未安装',not_logged_in:'需登录',error:'检测失败'};
    const tone=status==='ready'&&!missingRecommendedScopes.length?'ok':'warn';
    const details=el('div.details',channelHead(ch.title,labels[status]||'检测失败',tone),
      el('small',scopeSummary),missingRecommendedScopes.length>0&&el('p.scope-list',missingRecommendedScopes.join('、')));
    const row=el('div.check',el('span.channel-badge.'+ch.key,brandIcon(ch.key)),details);
    if(command){
      const button=el('button.secondary',{type:'button',title:command},icon('copy'),'复制命令');
      button.onclick=()=>run(()=>copy(command,'已复制命令','修复命令'));
      details.append(el('code.cmd',command));row.append(button);
    }
    return row;
  }
  async function check(button,output,payload,show){
    const id=version;
    const isDoctor=button.id==='doctor';
    const current=()=>isDoctor||id===version;
    button.disabled=true;
    if(isDoctor)renderDiagnosisState('检测中…','checking','正在只读检查本机环境状态');
    else output.replaceChildren(el('p.checking-note','正在离线扫描…'));
    try{
      const {data}=await api('/cross-device/'+button.id,{payload,signal:AbortSignal.timeout(35000)});
      if(!current())return;
      if(data.available===false){
        if(isDoctor)renderDiagnosisState('待构建','warn','缺少编译产物，请先运行 npm run build。');
        else output.replaceChildren(el('div.sample.blocked',el('div.result-head',icon('alert'),el('strong','缺少编译产物')),el('p','请先运行 npm run build。')));
      }else output.replaceChildren(...show(data));
    }catch(e){
      if(current()){
        const msg=e.message==='RELOAD_REQUIRED'?'服务已重启，请刷新页面。':'检测未完成，请核对输入或稍后重试。';
        if(isDoctor)renderDiagnosisState('检测失败','warn',msg);
        else output.replaceChildren(el('div.sample.blocked',el('div.result-head',icon('alert'),el('strong','检测未完成')),el('p',msg)));
      }
    }finally{if(current())button.disabled=false}
  }
  renderDiagnosisIdle();
  $('#doctor').onclick=e=>check(e.currentTarget,diagnosisBox,{},data=>
    channels.map(ch=>diagnosis(ch,data[ch.key]))
  );
  previewBtn.onclick=e=>check(e.currentTarget,report,{channel,topic:topic.value,content:message.value},data=>[
    data.ok?el('div.sample.passed',el('div.result-head',icon('check'),el('strong','预检通过')),el('p.envelope',data.preview),el('small',data.scopeSummary)):
      el('div.sample.blocked',el('div.result-head',icon('alert'),el('strong','已拦截')),el('p','命中规则：'+data.findings.map(f=>f.type).join('、')))
  ]);
}

setInterval(()=>{
  if(document.hidden||draft||modal.open||busy)return;
  const g=current();
  if(!g?.active||!countOpen(g))return;
  if($('#history')?.contains(document.activeElement))return;
  render();
},15000);

run(refresh);
