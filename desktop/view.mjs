import {roles,brand,short,states,eventNames,outstanding,pending,attention,issues,ranked,duration,unread,needsCollection,consultation,reviewAttention,reviewTiming,countOpen,lateOpen} from './ui.mjs';

export const $=s=>document.querySelector(s);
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
  back:'m15 5-7 7 7 7',sliders:'M4 7h5m4 0h7M4 17h9m4 0h3M9 5h4v4H9zM13 15h4v4h-4z'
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
export const minor=(action,label,graphic,meta={})=>btn(action,'',graphic,'icon',{'aria-label':label,title:label,...meta});
export const dot=on=>el('span.dot'+(on?'.on':''),{'aria-hidden':'true'});
export const code=id=>el('code','#'+short(id));
const time=v=>new Date(v).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
const when=v=>el('time',{title:new Date(v).toLocaleString('zh-CN'),datetime:new Date(v).toISOString()},time(v));
const titleFor=(role,list,id)=>list[role].find(t=>t.id===id)?.title;
function badge(role){
  const node=$('#'+role+'-icon').content.cloneNode(true);
  return el('span.badge.'+role,{'data-logo':role},node.querySelector('img')?node:el('b',role==='codex'?'C':'A'));
}
export function navItem(g,selected){
  const n=countOpen(g);
  return el('button.group'+(selected?'.selected':''),{'data-do':'group','data-id':g.id,
    'aria-current':selected?'page':false,title:g.name+' · '+(g.active?'协作中':'已暂停')},
    issues(g)?icon('alert'):dot(g.active),el('span.truncate',g.name),n?el('span.counter',String(n)):null);
}
export function sidebar(groups,selected,restore){
  $('#count').textContent=groups.length||'';
  $('#groups').replaceChildren(...ranked(groups).map(g=>navItem(g,g.id===selected)));
  const bar=$('#restore');
  bar.hidden=!restore.length;
  if(restore.length)bar.replaceChildren(icon('clock'),el('span','上次开启的 '+restore.length+' 个组合已暂停'),
    btn('restore','恢复可用组合',null,'plain'));
}
export function accessLabel(peerAccess){
  const preview=!!peerAccess?.localPreview,repo=!!peerAccess?.localRepo;
  if(preview&&repo)return '本机预览 + 代码只读';
  if(preview)return '本机预览只读';
  if(repo)return '本地代码只读';
  return '';
}
export function top(g,draft){
  const head=$('#header');
  if(draft){head.hidden=true;head.replaceChildren();return}
  const title=g.name;
  const access=accessLabel(g.peerAccess);
  head.hidden=false;
  head.replaceChildren(
    el('div.heading',el('h1.truncate',{title},title),
      el('span.state',dot(g.active),g.active?'协作中':'已暂停'),
      access?el('button.accessbadge',{type:'button','data-do':'options',title:'点击调整本组对端只读权限'},access):null),
    el('div.actions',
      btn(g.active?'pause':'start',g.active?'暂停协作':'开始协作',g.active?'pause':'play',g.active?'secondary':'primary'),
      minor('options','组合设置','more',{'aria-haspopup':'dialog'}))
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
function member(row,role,list,editing){
  const id=row[role],meta={'data-role':role};
  const label=titleFor(role,list,id);
  const details=el('div.identity',el('div.truncate.thread',{title:label||''},id?label||'对话不可用':'选择主对话'),
    id?el('div.idline',code(id),waterline(list[role].find(t=>t.id===id)?.context),!label&&el('span.warning','需重新选择')):el('div.idline','从本机已有对话中选择'));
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
export function members(row,list,editing){
  return el('div.members'+(editing?'.editing':''),member(row,'codex',list,editing),
    el('div.connector'+(row.active?'.on':''),{'aria-hidden':'true'},el('span',icon('arrows'))),
    member(row,'agy',list,editing));
}
function taskRow(item,group){
  const open=pending(item),warn=attention(item);
  const iconName=warn?'alert':item.state==='finished'?'check':open?'clock':'x';
  const sub=['第 '+item.sent+' 轮',time(item.created)+' 发出'];
  if(item.arrived)sub.push('回信耗时 '+duration(item.arrived-item.created));
  if(!open)sub.push('共 '+duration(item.changed-item.created));
  const held=group.deferReturns&&item.state==='ready';
  const meta={'data-id':item.id};
  return el('div.row.job',{'data-locate':'task-'+item.id},
    el('span.stamp.'+(warn?'warn':open?'progress':item.state==='finished'?'ok':'muted'),icon(iconName)),
    el('div.details',el('div.rowtitle',item.state==='ready'?'R'+(item.sent+1)+(held?' 已到，暂存中':' 已到，待入队'):states[item.state]||'状态待确认',
      group.active&&item.readable&&el('span.readable','可读'),code(item.id)),
      el('small',sub.join(' · '))),
    group.active&&item.readable&&btn('preview-reply','只读预览',null,'preview',meta),
    group.active&&(warn||item.state==='ready'&&!held)&&btn('copy-task','复制查收指令','copy','plain',meta),
    open&&minor('cancel-job','取消这项任务','x',meta));
}
function eventRow(e){
  const label=eventNames[e.kind]||'状态变更';
  return el('div.row.activity',el('span.bullet'),e.role&&el('span.actor',brand[e.role]),
    el('span',label),e.round&&el('span.round','第 '+e.round+' 轮'),when(e.time));
}
function receiptRow(item,review){
  const done=item.collectedAt,waiting=!item.arrived;
  const locator={'data-locate':'late-'+item.id};
  if(item.closed)return el('div.row.job',locator,el('span.stamp.muted',icon('x')),
    el('div.details',el('div.rowtitle',eventNames[item.closed]||'评审结束',code(item.id)),
    el('small',brand[item.role]+' 发起 · '+time(item.created)),review&&el('small',reviewTiming(review))));
  const title=done?'已查收快速问答':waiting?'快速问答仍在等待':'回信已到，待查收';
  const label=brand[item.role]+' 发起 · 第 '+item.sent+' 轮 · '+time(item.created);
  const prompt='复制 '+brand[item.role]+' 查收指令';
  const sub=review?reviewTiming(review):waiting?'无需重发，查收入口保留至 '+time(item.expires):
    '回信耗时 '+duration(item.arrived-item.created)+(done?'':' · 查收入口保留至 '+time(item.expires));
  return el('div.row.job',locator,el('span.stamp.'+(done?'ok':waiting?'progress':'warn'),icon(done?'check':waiting?'clock':'inbox')),
    el('div.details',el('div.rowtitle',title,code(item.id)),el('small',label),el('small',sub)),
    !waiting&&!done&&btn('copy-receipt','复制查收指令','copy','plain',{'data-id':item.id,title:'复制后粘贴到 '+brand[item.role]+' 原主对话','aria-label':prompt}));
}
export function timeline(g,list,tab,filter){
  const current=outstanding(g);
  const review=g.reverse?.pending,lastReview=g.reverse?.last;
  const open=countOpen(g),late=filter?lateOpen(g):g.late??[];
  const task=tab==='tasks';
  const tabs=el('div.tabs',
    btn('tasks','任务队列',null,'tab',{'aria-pressed':String(task)}),
    btn('events','活动记录',null,'tab',{'aria-pressed':String(!task)}));
  if(open)tabs.firstElementChild.append(el('span.counter',String(open)));
  const actions=el('div.bar',tabs);
  if(task&&(g.queue.length||g.consults.length||late.length||lastReview||review||filter))
    actions.append(el('label.filter',el('input',{type:'checkbox',id:'outstanding',checked:filter}),'仅未完成'));
  const region=el('section.timeline',actions);
  if(g.deferReturns){
    const n=current.filter(r=>r.state==='ready').length;
    region.append(el('div.deferred',icon('pause'),el('span',n?'已暂存 '+n+' 条后台回信':'后台回信将暂存在这里'),
      btn('resume-returns','恢复自动续接','play','plain')));
  }
  if(!task){
    const events=g.events;
    region.append(...events.map(eventRow));
    if(!events.length)region.append(el('p.quiet','本次启动还没有活动。'));
    return region;
  }
  if(g.queueError)region.append(el('p.warning','暂时无法读取队列，请不要重复发送。'));
  const jobs=filter?current:g.queue;
  const consults=(filter?unread(g):g.consults.slice()).sort((a,b)=>Number(!!a.collectedAt)-Number(!!b.collectedAt)||b.created-a.created);
  if(review)region.append(el('div.row.job',{'data-locate':review.receipt&&'late-'+review.receipt},el('span.stamp.progress',icon('clock')),
    el('div.details',el('div.rowtitle',review.claimedAt?'Codex 正在评审':'已排入 Codex 主对话',review.receipt&&code(review.receipt)),
      el('small','来自 Antigravity · 只读评审 · '+time(review.expires)+' 前有效')),when(review.created)));
  const linked=item=>item?.receipt&&late.some(x=>x.id===item.receipt);
  const extra=late.filter(item=>item.id!==review?.receipt);
  const timing=item=>item.id===lastReview?.receipt?lastReview:null;
  region.append(...extra.filter(x=>!x.collectedAt&&!x.closed).map(item=>receiptRow(item,timing(item))));
  region.append(...current.map(row=>taskRow(row,g)));
  for(const item of consults){
    const {label,times,tip}=consultation(item);
    const who=brand[item.role]+' · '+(titleFor(item.role,list,item.target)||short(item.target));
    region.append(el('div.row.job',{'data-locate':item.receipt&&'note-'+item.receipt},el('span.stamp.'+(item.collectedAt?'ok':needsCollection(item)?'warn':'progress'),icon(item.collectedAt?'check':'consult')),
      el('div.details',el('div.rowtitle',label,item.receipt&&code(item.receipt)),el('small.truncate',{title:who},who),
        (times||tip)&&el('small',times||tip)),
      needsCollection(item)&&btn('copy-note','复制查收指令','copy','plain',
        {'data-id':item.receipt,'aria-label':'复制 '+brand[item.role]+' 助手查收指令',title:'复制后粘贴到 '+brand[item.role]+' 原主对话'}),
      when(item.created)));
  }
  region.append(...jobs.filter(j=>!pending(j)).map(row=>taskRow(row,g)));
  region.append(...extra.filter(x=>x.collectedAt||x.closed).map(item=>receiptRow(item,timing(item))));
  if(lastReview&&!filter&&!linked(lastReview)){
    const warn=reviewAttention(g);
    region.append(el('div.row.job',el('span.stamp.'+(warn?'warn':lastReview.event==='review_done'?'ok':'muted'),
      icon(warn?'alert':lastReview.event==='review_done'?'check':'x')),
      el('div.details',el('div.rowtitle',eventNames[lastReview.event]||'评审结束'),
        el('small','来自 Antigravity · 只读评审'),el('small',reviewTiming(lastReview))),
      when(lastReview.ended)));
  }
  if(!jobs.length&&!consults.length&&!late.length&&!g.queueError&&!review&&(!lastReview||filter)){
    const empty=el('div.empty',icon(filter?'check':'inbox'),el('strong',filter?'任务已处理完':'暂无后台任务'));
    if(!filter)empty.append(el('p',g.active?'在 Codex 主对话发起后台评审，回信进度会显示在这里。':'开始协作后，在 Codex 主对话发起后台评审。'));
    region.append(empty);
  }
  return region;
}
