import {roles,brand,short,states,eventNames,outstanding,pending,attention,issues,partitionSidebarGroups,groupSidebarEntries,groupDelegationRelations,activeDelegationJobs,duration,unread,needsCollection,consultation,reviewAttention,reviewTiming,countOpen,lateOpen,sanitizeSummary,formatTime,formatSentTime,taskTiming,splitEndedItems,memberStatus,subagentLabel,isTaskStalled,ENDED_PREVIEW_LIMIT,formatInteger,analyticsMetrics,formatAnalyticsRoom,analyticsFootnote} from './ui.mjs';

export const $=s=>document.querySelector(s);
export function ensureNode(selector,create,mount){
  const existing=$(selector);
  if(existing)return existing;
  const node=create();
  if(mount)mount(node);
  return node;
}
export function el(selector,...children){
  const [tag,...classes]=selector.split('.');
  const node=document.createElement(tag);
  if(classes.length)node.className=classes.join(' ');
  for(const child of children){
    if(child==null||child===false)continue;
    if(child instanceof Node||typeof child!=='object')node.append(child);
    else for(const [k,v] of Object.entries(child))if(v!==false&&v!=null)node.setAttribute(k,v===true?'':String(v));
  }
  return node;
}
const paths={
  panel:'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM9 4v16',
  edit:'M11 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5M10 14l.8-3.4L18 3.4a1.84 1.84 0 0 1 2.6 2.6l-7.2 7.2L10 14Z',
  search:'M17 10.5a6.5 6.5 0 1 0-13 0 6.5 6.5 0 0 0 13 0ZM15.1 15.1 21 21',
  refresh:'M19 9a7.5 7.5 0 1 0 .1 5M19.5 4v5h-5',
  arrow:'m14 5 7 7-7 7M3 12h17',arrows:'m15 4 4.5 4.5H4.5M9 20l-4.5-4.5h15',
  plus:'M12 5v14M5 12h14',x:'m6 6 12 12M18 6 6 18',more:'M5 12h.01M12 12h.01M19 12h.01',
  play:'m7 4 13 8-13 8Z',pause:'M8 5v14M16 5v14',copy:'M9 9h11v11H9zM5 15H4V4h11v1',
  check:'m5 12 4 4L19 6',trash:'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  clock:'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0ZM12 7v5l3 2',
  inbox:'M3 13l3-8h12l3 8v6H3v-6Zm0 0h5a4 4 0 0 0 8 0h5',
  alert:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v6M12 17h.01',
  consult:'M16 20v-1a6 5 0 0 0-12 0v1M14 8a4 4 0 1 0-8 0 4 4 0 0 0 8 0ZM19 10v6m-3-3h6',
  link:'M9 15l6-6M8 9l-3 3a5 5 0 0 0 7 7l3-3M16 15l3-3a5 5 0 0 0-7-7l-3 3',
  back:'m15 5-7 7 7 7',sliders:'M4 7h5m4 0h7M4 17h9m4 0h3M9 5h4v4H9zM13 15h4v4h-4z',
  chevron:'m9 6 6 6-6 6'
};
export function icon(name){
  const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');
  svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
  svg.setAttribute('class','ico i-'+name);
  const p=document.createElementNS(ns,'path');p.setAttribute('d',paths[name]);svg.append(p);return svg;
}
export function brandIcon(name){
  const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');
  svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
  svg.setAttribute('class','brand-ico b-'+name);
  if(name==='feishu'){
    // Distinct rounded Feishu/Lark bird-wing emblem (clearly separate from Envoy's angular diamond).
    const parts=[
      ['M4.8 4.2c1.8-.3 5.7 1.4 8.2 4.3 1.2 1.4 1.8 2.8 1.4 4.1-.4 1.1-1.9 1.7-3.4 1.1C7.9 12.5 5.4 8.6 4.8 4.2Z','#00D6B9'],
      ['M20.2 8.7c-1.8 5.2-5.9 9.7-11.9 11-.8.2-1.7.1-2.2-.3-.5-.4-.6-1.1-.2-1.8 1.5-2.5 4.4-4.7 7.6-6.2 2.4-1.1 4.7-2 6.7-2.7Z','#3370FF'],
      ['M10.8 13.7c1.9-.9 3.7-1.6 5.2-2.2-1.3 2.3-3.4 4.4-6.2 5.9-.5.3-1-.1-.9-.7.2-1.2.9-2.4 1.9-3Z','#1456F0']
    ];
    for(const [d,fill] of parts){
      const p=document.createElementNS(ns,'path');
      p.setAttribute('d',d);p.setAttribute('fill',fill);svg.append(p);
    }
    return svg;
  }
  const p=document.createElementNS(ns,'path');
  p.setAttribute('fill','currentColor');
  p.setAttribute('d','M12 2.2a9.8 9.8 0 0 0-3.1 19.1c.49.09.67-.21.67-.47v-1.66c-2.72.59-3.29-1.15-3.29-1.15-.44-1.13-1.08-1.43-1.08-1.43-.89-.61.07-.6.07-.6.98.07 1.5 1.01 1.5 1.01.87 1.5 2.29 1.06 2.85.81.09-.63.34-1.06.62-1.31-2.17-.25-4.46-1.09-4.46-4.84 0-1.07.38-1.94 1.01-2.63-.1-.25-.44-1.25.1-2.6 0 0 .82-.26 2.69 1a9.4 9.4 0 0 1 4.9 0c1.87-1.26 2.69-1 2.69-1 .54 1.35.2 2.35.1 2.6.63.69 1.01 1.56 1.01 2.63 0 3.76-2.29 4.59-4.47 4.83.35.3.66.9.66 1.81v2.69c0 .26.18.57.68.47A9.8 9.8 0 0 0 12 2.2Z');
  svg.append(p);return svg;
}
export function btn(action,label,graphic,style='',meta={}){
  return el('button'+(style?'.'+style:''),{type:'button','data-do':action,...meta},graphic&&icon(graphic),label);
}
export function leadSwitch(g){
  const lead=g.lead??'codex';
  return el('div.lead-setting',
    el('div.lead-choice',{role:'group','aria-label':'主控端'},el('span','主控端'),
      ...roles.map(role=>btn('lead',brand[role],null,'',{'data-role':role,'aria-pressed':String(role===lead)}))),
    el('small',lead==='agy'?'Codex 交稿后静默收口，需修改时再唤醒。':'Antigravity 回复后，Codex 照常收取回执。'));
}
export const minor=(action,label,graphic,meta={})=>btn(action,'',graphic,'icon',{'aria-label':label,title:label,...meta});
export const dot=on=>el('span.dot'+(on?'.on':''),{'aria-hidden':'true'});
export const code=id=>el('code','#'+short(id));
const when=(v,now=Date.now())=>el('time',{title:new Date(v).toLocaleString('zh-CN'),datetime:new Date(v).toISOString()},formatTime(v,now));
const titleFor=(role,list,id)=>list[role].find(t=>t.id===id)?.title;
function badge(role){
  const tpl=$('#'+role+'-icon');
  const node=tpl?.content?.cloneNode(true);
  return el('span.badge.'+role,{'data-logo':role},node?.querySelector?.('img')?node:el('b',role==='codex'?'C':'A'));
}
export function navItem(g,selected,{indented=false}={}){
  const n=countOpen(g);
  return el('button.group'+(selected?'.selected':'')+(indented?'.is-delegate-child':''),{'data-do':'group','data-id':g.id,
    'aria-current':selected?'page':false,title:g.name+' · '+(g.active?'协作中':'已暂停')},
    issues(g)?icon('alert'):dot(g.active),el('span.truncate',g.name),n?el('span.counter',String(n)):null);
}
export function sidebar(groups,selected,restore,{pausedOpen=false,restoreDismissed=false,delegates=[]}={}){
  const countNode=$('#count');
  if(countNode)countNode.textContent=groups.length||'';
  const nav=$('#groups');
  if(nav){
    const {primary,paused,collapsible}=partitionSidebarGroups(groups);
    const nodes=groupSidebarEntries(primary,delegates).map(({group,indented})=>navItem(group,group.id===selected,{indented}));
    if(collapsible){
      const toggle=el('button.paused-toggle',{type:'button','data-do':'toggle-paused','aria-expanded':String(pausedOpen)},
        icon('chevron'),el('span','已暂停'),el('span.paused-count',String(paused.length)));
      const list=el('div.paused-list',{hidden:!pausedOpen},
        ...groupSidebarEntries(paused,delegates).map(({group,indented})=>navItem(group,group.id===selected,{indented})));
      nodes.push(el('div.paused-section'+(pausedOpen?'.open':''),toggle,list));
    }
    nav.replaceChildren(...nodes);
  }
  const bar=ensureNode('#restore',()=>el('div',{id:'restore',hidden:true}),node=>{
    const header=$('#header');
    if(header?.parentNode)header.after(node);
    else ($('#local')||$('#canvas')||document.body).prepend(node);
  });
  const show=restore.length>0&&!restoreDismissed;
  bar.hidden=!show;
  if(show)bar.replaceChildren(icon('clock'),el('span.restore-text',{title:'上次开启的 '+restore.length+' 个组合已暂停'},'上次开启的 '+restore.length+' 个组合已暂停'),
    el('div.restore-actions',btn('restore','恢复可用组合',null,'plain'),
      minor('dismiss-restore','忽略本次恢复提示','x',{'class':'icon restore-dismiss'})));
  else bar.replaceChildren();
}
export function accessLabel(peerAccess){
  const preview=!!peerAccess?.localPreview,repo=!!peerAccess?.localRepo;
  if(preview&&repo)return '本机预览 + 代码只读';
  if(preview)return '本机预览只读';
  if(repo)return '本地代码只读';
  return '';
}
export function relationPill(rel){
  const prefix=rel.direction==='out'?'可委派 →':'接收自 ←';
  return el('button.delegate-pill.'+(rel.direction==='out'?'is-out':'is-in'),
    {type:'button','data-do':'group','data-id':rel.id,title:'切换到「'+rel.name+'」','aria-label':prefix+' '+rel.name},
    el('span.delegate-pill-prefix',prefix),
    el('span.delegate-pill-name.truncate',rel.name));
}
export function top(g,draft,groups=[],delegates=[]){
  const head=ensureNode('#header',()=>el('div',{id:'header'}),node=>{
    ($('#local')||$('#canvas')||document.body).prepend(node);
  });
  if(draft){head.hidden=true;head.classList.remove('has-relations');head.replaceChildren();return}
  const title=g.name;
  const access=accessLabel(g.peerAccess);
  const relations=groupDelegationRelations(g.id,groups,delegates);
  head.hidden=false;
  head.classList.toggle('has-relations',relations.length>0);
  head.replaceChildren(
    el('div.heading',el('h1.truncate',{title},title),
      el('span.state',dot(g.active),g.active?'协作中':'已暂停'),
      access?el('button.accessbadge',{type:'button','data-do':'options',title:'点击调整本组对端只读权限'},access):null),
    el('div.actions',
      btn(g.active?'pause':'start',g.active?'暂停协作':'开始协作',g.active?'pause':'play',g.active?'secondary':'primary'),
      minor('options','组合设置','more',{'aria-haspopup':'dialog'})),
    ...(relations.length?[el('div.delegate-relations',...relations.map(relationPill))]:[])
  );
}
function helper(role,row,id,list,editing){
  return el('div.helper',{'data-locate':'member-'+id},icon('consult'),el('span.truncate',titleFor(role,list,id)||'对话不可用'),code(id),
    !editing&&row.active&&minor('copy-helper','复制请教指令','copy',{'data-role':role,'data-id':id}),
    minor('unlink','移除助手','x',{'data-role':role,'data-id':id}));
}
export function waterline(context){
  const levels={light:'轻量',medium:'中等',heavy:'偏重'};
  if(!context||!Object.hasOwn(levels,context.level))return null;
  const {level,cold,value,unit}=context;
  const title=Number.isSafeInteger(value)&&value>=0&&['steps','tokens'].includes(unit)?
    value.toLocaleString('zh-CN')+' '+unit:undefined;
  return el('span.waterline'+(cold||level==='heavy'?'.warm':''),{title},levels[level]+(cold?' · 已冷':''));
}
function member(row,role,list,editing,now){
  const id=row[role],meta={'data-role':role};
  const label=titleFor(role,list,id);
  const live=!editing&&row.active?memberStatus(row,role,now):null;
  const details=el('div.identity',el('div.truncate.thread',{title:label||''},id?label||'对话不可用':'选择主对话'),
    id?el('div.idline',code(id),waterline(list[role].find(t=>t.id===id)?.context),!label&&el('span.warning','需重新选择')):el('div.idline','从本机已有对话中选择'),
    live&&el('div.member-live.is-'+live.tone,live.tone==='warn'?icon('alert'):el('span.live-dot',{'aria-hidden':'true'}),el('span.truncate',{title:live.text},live.text)));
  const content=editing?el('button.pick',{'data-do':'pick',...meta,'aria-label':'选择 '+brand[role]+' 主对话'},
    details,icon(id?'edit':'arrow')):details;
  const helpers=row.helpers[role];
  return el('article.agent',{'data-locate':id&&'member-'+id},
    el('div.brand',badge(role),el('strong',brand[role]),el('span.role',!editing&&role==='agy'&&row.reverse?.enabled?
      el('span.enabled',{title:'本次协作中，AGY 可发起只读评审'},'可通知 Codex'):'主对话')),
    content,
    el('div.helpers',...helpers.map(key=>helper(role,row,key,list,editing))),
    el('div.memberfoot',btn('add','添加助手','plus','plain',{'aria-label':'为 '+brand[role]+' 添加助手',...meta,
      disabled:!id||helpers.length>=32}))
  );
}
export function members(row,list,editing,now=Date.now()){
  return el('div.members'+(editing?'.editing':''),member(row,'codex',list,editing,now),
    el('div.connector'+(row.active?'.on':''),{'aria-hidden':'true'},el('span',icon('arrows'))),
    member(row,'agy',list,editing,now));
}
function taskRow(item,group,{now=Date.now(),stalled=false}={}){
  const open=pending(item),warn=attention(item);
  const held=group.deferReturns&&item.state==='ready';
  const summary=sanitizeSummary(item.summary);
  const phaseLabel=stalled?'疑似停步，等待授权':subagentLabel(group,item)??(item.state==='ready'?'R'+(item.sent+1)+(held?' 已到，暂存中':' 回信已到，待认领'):states[item.state]||'状态待确认');
  const tone=warn||stalled?'warn':open?'progress':item.state==='finished'?'ok':'muted';
  const iconName=warn||stalled?'alert':item.state==='finished'?'check':open?'clock':'x';
  const sub=['第 '+item.sent+' 轮',formatSentTime(item.created,now),...taskTiming(item,{now,stalled:stalled?group.peerStalled:null})];
  const meta={'data-id':item.id};
  const titleNodes=item.state==='finished'
    ?[el('span.job-summary',{title:summary||states.finished},summary||states.finished)]
    :summary
      ?[el('span.job-summary',{title:summary},summary),el('span.job-phase.'+tone,phaseLabel)]
      :[el('span.job-summary',phaseLabel)];
  return el('div.row.job',{'data-locate':'task-'+item.id},
    el('span.stamp.'+tone,{title:item.state==='finished'?'已完成':phaseLabel},icon(iconName)),
    el('div.details',
      el('div.rowtitle',...titleNodes),
      el('small.job-meta',sub.join(' · '),' · ',el('code.job-id',{title:'任务编号 #'+short(item.id)},'#'+short(item.id)))),
    group.active&&item.readable&&btn('preview-reply','只读预览',null,'preview',meta),
    group.active&&(warn||item.state==='ready'&&!held)&&btn('copy-task','复制查收指令','copy','plain',meta),
    open&&minor('cancel-job','取消这项任务','x',meta));
}
function eventRow(e,now=Date.now()){
  const label=eventNames[e.kind]||'状态变更';
  return el('div.row.activity',el('span.bullet'),e.role&&el('span.actor',brand[e.role]),
    el('span',label),e.round&&el('span.round','第 '+e.round+' 轮'),when(e.time,now));
}
function receiptRow(item,review,now=Date.now()){
  const done=item.collectedAt,waiting=!item.arrived;
  const locator={'data-locate':'late-'+item.id};
  if(item.closed)return el('div.row.job',locator,el('span.stamp.muted',icon('x')),
    el('div.details',el('div.rowtitle',el('span.job-summary',eventNames[item.closed]||'评审结束')),
      el('small.job-meta',brand[item.role]+' 发起 · '+formatTime(item.created,now),' · ',el('code.job-id',{title:'编号 #'+short(item.id)},'#'+short(item.id))),
      review&&el('small.job-meta',reviewTiming(review))));
  const title=done?'已查收快速问答':waiting?'快速问答仍在等待':'回信已到，待查收';
  const label=brand[item.role]+' 发起 · 第 '+item.sent+' 轮 · '+formatTime(item.created,now);
  const prompt='复制 '+brand[item.role]+' 查收指令';
  const waitMs=item.arrived?Math.max(0,item.arrived-item.created):Math.max(0,now-item.created);
  const sub=review?reviewTiming(review):waiting?'已等待 '+duration(waitMs)+' · 无需重发，保留至 '+formatTime(item.expires,now):
    '回信耗时 '+duration(item.arrived-item.created)+(done?'':' · 保留至 '+formatTime(item.expires,now));
  return el('div.row.job',locator,el('span.stamp.'+(done?'ok':waiting?'progress':'warn'),icon(done?'check':waiting?'clock':'inbox')),
    el('div.details',el('div.rowtitle',el('span.job-summary',title)),
      el('small.job-meta',label,' · ',el('code.job-id',{title:'编号 #'+short(item.id)},'#'+short(item.id))),
      el('small.job-meta',sub)),
    !waiting&&!done&&btn('copy-receipt','复制查收指令','copy','plain',{'data-id':item.id,title:'复制后粘贴到 '+brand[item.role]+' 原主对话','aria-label':prompt}));
}
function analyticsRoomNode(room,now){
  const info=formatAnalyticsRoom(room,now);
  const titleNodes=[el('span.job-summary',{title:info.title},info.title)];
  if(!info.done)titleNodes.push(el('span.job-phase.progress',info.statusLabel));
  return el('div.row.job.analytics-room',
    el('span.stamp.'+(info.done?'ok':'progress'),{title:info.statusLabel,'aria-label':info.statusLabel},icon(info.done?'check':'clock')),
    el('div.details',
      el('div.rowtitle',...titleNodes),
      el('small.job-meta',info.metaText,
        info.hasSummary&&info.shortId?' · ':false,
        info.hasSummary&&info.shortId?el('code.job-id',{title:'房间编号 #'+info.shortId},'#'+info.shortId):false)),
    el('span.room-tokens',{title:info.tokensTitle},info.tokensLabel));
}
function analyticsView(analytics,{analyticsExpanded=false,now=Date.now()}={}){
  if(!analytics||(analytics.status==='loading'&&!analytics.data))
    return [el('div.empty.analytics-state',icon('clock'),el('strong','正在汇总本组数据…'),el('p','仅只读扫描本组房间记录与宿主日志'))];
  if(analytics.status==='error'&&!analytics.data)
    return [el('div.empty.analytics-state',icon('alert'),el('strong','暂时无法读取统计数据'),
      el('p',analytics.code==='BUSY'?'正在执行其他统计任务，请稍后重试。':'仅读取本机房间与宿主日志，不影响当前协作。'),
      btn('analytics-refresh','重试','refresh','secondary'))];
  const report=analytics.data;
  const out=[el('div.analytics-grid',...analyticsMetrics(report).map(card=>
    el('div.metric-card'+(card.muted?'.is-muted':''),
      el('span.metric-label',card.label),
      el('strong.metric-value',card.value),
      el('span.metric-sub',card.sub))))];
  if(!report.rooms?.length){
    out.push(el('div.empty.analytics-empty',icon('inbox'),el('strong','本组还没有跨窗协作记录'),
      el('p',report.skippedRooms>0?'已跳过 '+formatInteger(report.skippedRooms)+' 条无法核验的房间记录。':'发起跨窗评审后，传话量与耗时明细会显示在这里。')));
  }else{
    const {visible,hiddenCount,expandable}=splitEndedItems(report.rooms,analyticsExpanded,ENDED_PREVIEW_LIMIT);
    out.push(el('div.analytics-list',...visible.map(room=>analyticsRoomNode(room,now))));
    if(expandable){
      out.push(el('div.history-foot',
        btn('toggle-analytics-rooms',analyticsExpanded?'收起':'展开更早的 '+hiddenCount+' 条记录',null,'plain.history-toggle',
          {'aria-expanded':String(analyticsExpanded)})));
    }
  }
  out.push(el('p.analytics-footnote',analyticsFootnote(report)));
  return out;
}
export function delegationJobRow(item){
  const attrs=item.peerExists
    ?{type:'button','data-do':'group','data-id':item.peerId,title:'切换到「'+item.peerName+'」','aria-label':item.arrow+' '+item.peerName+' · '+item.stateLabel}
    :{type:'button',disabled:true};
  return el('button.delegation-row'+(item.tone==='warn'?'.is-warn':''),attrs,
    el('span.delegation-dir',
      el('span.delegation-arrow.'+(item.direction==='out'?'is-out':'is-in'),{'aria-hidden':'true'},item.arrow),
      el('span.delegation-peer.truncate',item.peerName)),
    el('span.job-phase.'+item.tone,item.stateLabel),
    item.elapsedLabel?el('span.delegation-elapsed',item.elapsedLabel):null);
}
export function timeline(g,list,tab,filter,{historyExpanded=false,analyticsExpanded=false,analytics=null,now=Date.now(),groups=[],delegationJobs=[]}={}){
  const current=outstanding(g);
  const review=g.reverse?.pending,lastReview=g.reverse?.last;
  const open=countOpen(g),late=filter?lateOpen(g):g.late??[];
  const isTasks=tab==='tasks',isEvents=tab==='events',isAnalytics=tab==='analytics';
  const activeDelegations=isTasks?activeDelegationJobs(g.id,groups,delegationJobs,now):[];
  const tabs=el('div.tabs',
    btn('tasks','任务队列',null,'tab',{'aria-pressed':String(isTasks)}),
    btn('events','活动记录',null,'tab',{'aria-pressed':String(isEvents)}),
    btn('analytics','数据概览',null,'tab',{'aria-pressed':String(isAnalytics)}));
  if(open)tabs.firstElementChild.append(el('span.counter',String(open)));
  const actions=el('div.bar',tabs);
  if(isTasks&&(g.queue.length||g.consults.length||late.length||lastReview||review||filter))
    actions.append(el('label.filter',el('input',{type:'checkbox',id:'outstanding',checked:filter}),'仅未完成'));
  if(isAnalytics){
    const isRefreshing=analytics?.status==='loading';
    actions.append(btn('analytics-refresh',isRefreshing?'刷新中…':'刷新统计','refresh','plain.analytics-refresh',{disabled:isRefreshing}));
  }
  const region=el('section.timeline',actions);
  if(isAnalytics){
    region.append(...analyticsView(analytics,{analyticsExpanded,now}));
    return region;
  }
  if(g.deferReturns){
    const n=current.filter(r=>r.state==='ready').length;
    region.append(el('div.deferred',icon('pause'),el('span',n?'已暂存 '+n+' 条后台回信':'后台回信将暂存在这里'),
      btn('resume-returns','恢复自动续接','play','plain')));
  }
  if(isEvents){
    const events=g.events;
    region.append(...events.map(e=>eventRow(e,now)));
    if(!events.length)region.append(el('p.quiet','本次启动还没有活动。'));
    return region;
  }
  if(activeDelegations.length){
    region.append(el('div.delegation-strip',{'aria-label':'在途委派与回执'},...activeDelegations.map(delegationJobRow)));
  }
  if(g.queueError)region.append(el('p.warning','暂时无法读取队列，请不要重复发送。'));
  const jobs=filter?current:g.queue;
  const consults=(filter?unread(g):g.consults.slice()).sort((a,b)=>Number(!!a.collectedAt)-Number(!!b.collectedAt)||b.created-a.created);
  if(review)region.append(el('div.row.job',{'data-locate':review.receipt&&'late-'+review.receipt},el('span.stamp.progress',icon('clock')),
    el('div.details',el('div.rowtitle',el('span.job-summary',review.claimedAt?'Codex 正在评审':'已排入 Codex 主对话')),
      el('small.job-meta','来自 Antigravity · 只读评审 · 已等待 '+duration(Math.max(0,now-review.created))+' · '+formatTime(review.expires,now)+' 前有效',
        review.receipt&&' · ',review.receipt&&el('code.job-id',{title:'编号 #'+short(review.receipt)},'#'+short(review.receipt)))),when(review.created,now)));
  const linked=item=>item?.receipt&&late.some(x=>x.id===item.receipt);
  const extra=late.filter(item=>item.id!==review?.receipt);
  const timing=item=>item.id===lastReview?.receipt?lastReview:null;
  region.append(...extra.filter(x=>!x.collectedAt&&!x.closed).map(item=>receiptRow(item,timing(item),now)));
  region.append(...current.map(row=>taskRow(row,g,{now,stalled:isTaskStalled(row,g)})));
  const renderConsult=item=>{
    const {label,times,tip}=consultation(item);
    const who=brand[item.role]+' · '+(titleFor(item.role,list,item.target)||short(item.target));
    return el('div.row.job',{'data-locate':item.receipt&&'note-'+item.receipt},el('span.stamp.'+(item.collectedAt?'ok':needsCollection(item)?'warn':'progress'),icon(item.collectedAt?'check':'consult')),
      el('div.details',el('div.rowtitle',el('span.job-summary',label)),
        el('small.job-meta.truncate',{title:who},who,item.receipt&&' · ',item.receipt&&el('code.job-id',{title:'编号 #'+short(item.receipt)},'#'+short(item.receipt))),
        (times||tip)&&el('small.job-meta',times||tip)),
      needsCollection(item)&&btn('copy-note','复制查收指令','copy','plain',
        {'data-id':item.receipt,'aria-label':'复制 '+brand[item.role]+' 助手查收指令',title:'复制后粘贴到 '+brand[item.role]+' 原主对话'}),
      when(item.created,now));
  };
  region.append(...consults.filter(item=>!item.collectedAt).map(renderConsult));
  if(!filter){
    const ended=[];
    for(const row of jobs.filter(j=>!pending(j)))
      ended.push({ts:row.changed||row.arrived||row.created||0,render:()=>taskRow(row,g,{now})});
    for(const item of consults.filter(c=>c.collectedAt))
      ended.push({ts:item.collectedAt||item.answeredAt||item.created||0,render:()=>renderConsult(item)});
    for(const item of extra.filter(x=>x.collectedAt||x.closed))
      ended.push({ts:item.collectedAt||item.arrived||item.created||0,render:()=>receiptRow(item,timing(item),now)});
    if(lastReview&&!linked(lastReview)){
      const warn=reviewAttention(g);
      ended.push({ts:lastReview.ended||lastReview.created||0,render:()=>el('div.row.job',el('span.stamp.'+(warn?'warn':lastReview.event==='review_done'?'ok':'muted'),
        icon(warn?'alert':lastReview.event==='review_done'?'check':'x')),
        el('div.details',el('div.rowtitle',el('span.job-summary',eventNames[lastReview.event]||'评审结束')),
          el('small.job-meta','来自 Antigravity · 只读评审'),el('small.job-meta',reviewTiming(lastReview))),
        when(lastReview.ended,now))});
    }
    ended.sort((a,b)=>b.ts-a.ts);
    const {visible,hiddenCount,expandable}=splitEndedItems(ended,historyExpanded,ENDED_PREVIEW_LIMIT);
    region.append(...visible.map(entry=>entry.render()));
    if(expandable){
      region.append(el('div.history-foot',
        btn('toggle-history',historyExpanded?'收起':'展开更早的 '+hiddenCount+' 条记录',null,'plain.history-toggle',
          {'aria-expanded':String(historyExpanded)})));
    }
  }
  if(!jobs.length&&!consults.length&&!late.length&&!g.queueError&&!review&&!activeDelegations.length&&(!lastReview||filter)){
    const empty=el('div.empty',icon(filter?'check':'inbox'),el('strong',filter?'任务已处理完':'暂无后台任务'));
    if(!filter)empty.append(el('p',g.active?'在 Codex 主对话发起后台评审，回信进度会显示在这里。':'开始协作后，在 Codex 主对话发起后台评审。'));
    region.append(empty);
  }
  return region;
}

export function approvalToast(data){
  if(data.status!=='REVOKED')return '已放行，已排队通知 Codex';
  return data.wasClaimed?'已撤回放行；若宿主已开始执行，请同步在宿主中断任务':'已撤回放行';
}
export function approvalRows(group,confirmation){
  if(!group?.active)return [];
  const {recentRoom:r,localApprovals:active=[]}=group;
  const label=(id,n)=>'房间 #'+id.slice(3,11)+' · 第 '+n+' 轮';
  const renewable=a=>a.state==='pending'&&a.roomId===r?.roomId&&a.approvedRound<r.round;
  const status=a=>a.state==='claimed'?'开发中':renewable(a)?'已陈旧，可按第 '+r.round+' 轮重新放行':
    a.stale?'已陈旧':'等待认领';
  const rows=active.map(a=>el('div.approval.granted',
    el('span','已放行本次本地开发 · '+label(a.roomId,a.approvedRound)+' · '+status(a)),
    btn('approval-revoke','撤回',null,'plain',{'data-id':a.id})));
  if(!r||active.some(a=>a.roomId===r.roomId&&!renewable(a)))return rows;
  if(!confirmation)rows.push(el('div.approval',btn('approval-open',active.some(renewable)?'按第 '+r.round+' 轮重新放行':'放行本次本地开发',null,'plain')));
  else{
    const input=el('input',{id:'approvalScope',maxlength:200,autocomplete:'off',placeholder:'范围备注（可选）','aria-label':'范围备注'});
    input.value=confirmation.scope;
    input.oninput=()=>{confirmation.scope=input.value};
    rows.push(el('div.approval.confirming',
      el('span',label(r.roomId,r.round)+' · 仅限本地改码与本地测试，严禁 push / merge / publish，单次有效，30 分钟过期'),
      input,btn('approval-cancel','取消',null,'plain'),btn('approval-confirm','确认放行',null,'secondary')));
  }
  return rows;
}
