import {Approvals} from './approvals.mjs';
import {delegate,deliverTargets,delegationJobs,invalidateDelegates,pendingDelegates} from './delegates.mjs';
import {randomUUID} from 'node:crypto';
import {PACKAGE_VERSION} from '../dist/server.js';
import {normalizePeerAccess} from './access.mjs';
import {Pair} from './pair.mjs';
import {pendingJobs} from './tasks.mjs';
import {Registry,editDelegates,memberGroup,planMembers,configuration,ensure,membership,roles,validateProfiles,validateSelection,validId} from './profiles.mjs';

const absent=(profile,list)=>roles.filter(role=>!list[role]?.some(x=>x.id===profile[role]));
const ready=(profile,list)=>ensure(!absent(profile,list).length,'STALE_CHAT');

function pendingSession(p,blockers,now,observeExpiry){
  const reviews=[p.reverse.pending,...p.reverse.backlog].filter(Boolean);
  const expired=t=>!t.writing&&t.expires<=now;
  // Expiry also closes a matching unanswered receipt, never an arrived reply.
  const closesOnExpiry=r=>observeExpiry&&!r.arrived&&reviews.some(t=>
    expired(t)&&t.room&&t.room===r.room&&(t.round??1)===r.sent);
  if([...p.receipts.entries.values()].some(t=>!t.job&&!t.closed&&!t.collectedAt&&t.expires>now&&!closesOnExpiry(t)))blockers.push('late');
  if(reviews.some(t=>!expired(t)))blockers.push('reverse');
  if(p.turns.slot||p.turns.waiters.size||[...p.turns.pending.values()].some(t=>t.until>performance.now()))blockers.push('turn');
  if([...p.internal.tickets.values()].some(t=>!t.collectedAt&&t.until>now))blockers.push('consult');
}

// A single authority for ALL membership changes. The web API has no message
// operation, and /call never accepts a pairing ID as a routing instruction.
export class Desk{
  revision=randomUUID();
  change=0;
  listeners=new Set();
  changed(){
    this.change++;
    for(const wake of this.listeners)wake();
  }
  pairs=new Map();
  constructor(dir,list,notify,enqueue,queueConsult,available,queueReview,alert,options){
    this.registry=new Registry(dir,options);
    this.enqueueDelegate=options?.enqueueDelegate;
    try{
      if(options?.panel)invalidateDelegates(dir,this.registry.groups,this.registry.recent,this.registry.delegates);
    }catch(e){this.registry.releasePanelLock();throw e}
    this.approvals=new Approvals(this,options?.enqueueApproval);
    this.list=list;
    this.make=binding=>{
      const pair=new Pair(dir,list,notify,enqueue,{binding,queueConsult,queueReview,alert});
      pair.panelPort=()=>this.panelPort?.();
      pair.approvals=this.approvals;
      pair.available=available;
      pair.onChange=()=>this.changed();
      return pair;
    };
    for(const g of this.registry.groups)this.pairs.set(g.id,this.make(g));
  }
  get busy(){return [...this.pairs.values()].some(p=>p.busy||p.pumping)}
  reloadBlockers(){
    const {groups,dir}=this.registry,now=Date.now(),blocked=[];
    const pending=pendingDelegates(dir,now);
    const helpers=new Set(pending.filter(j=>j.fromGroupId===j.toGroupId).map(j=>j.fromGroupId));
    const delegated=new Set(pending.filter(j=>j.fromGroupId!==j.toGroupId).flatMap(j=>[j.fromGroupId,j.toGroupId]));
    for(const g of groups){
      const p=this.pairs.get(g.id),kinds=[];
      if(p.active){
        if(p.queueFailure||pendingJobs(dir,g.key))kinds.push('tasks');
        if(this.approvals.active(g.id).some(a=>a.state==='pending'&&!a.stale))kinds.push('local_dev_approval');
        pendingSession(p,kinds,now,true);
        if(p.files.hasLive(now))kinds.push('files');
        if(p.images.hasLive(now))kinds.push('images');
        if(p.preview.busy||(p.preview.current&&!p.preview.current.closed))kinds.push('preview');
      }
      if(helpers.has(g.id))kinds.push('helper_receipt');
      if(delegated.has(g.id))kinds.push('delegate');
      if(kinds.length)blocked.push({groupId:g.id,groupName:g.name,kinds});
    }
    return blocked;
  }
  close(){
    const closing=[...this.pairs.values()].map(p=>p.preview.close());
    this.listeners.clear();
    for(const p of this.pairs.values()){
      p.onChange=undefined;
      if(p.active)p.pause();
    }
    this.registry.releasePanelLock();
    return Promise.all(closing);
  }
  get active(){return [...this.pairs.values()].some(p=>p.active)}
  get restorable(){return this.registry.recent.filter(id=>!this.pairs.get(id)?.active)}
  diagnostics(){
    const active=[...this.pairs.values()].filter(p=>p.active);
    const verified=active.filter(p=>p.probe?.verified).length;
    return {status:'ONLINE',active:!!active.length,activeCount:active.length,verifiedCount:verified,
      verified:active.length>0&&verified===active.length,hosts:[...new Set(active.flatMap(p=>[...p.hosts]))]};
  }
  status({labels=true}={}){
    return {delegates:this.registry.delegates,delegationJobs:delegationJobs(this.registry.dir),version:2,appVersion:PACKAGE_VERSION,update:this.update??null,revision:this.revision,restorable:this.restorable,groups:this.registry.groups.map(g=>{
      const p=this.pairs.get(g.id);
      let queue=[],queueError=!!p.queueFailure;
      try{queue=p.tasks?.snapshot({summaries:labels})??[]}catch{queueError=true}
      const late=p.receipts.status();
      const rawStall=p.active?p.stall.status():null;
      const child=p.active&&!rawStall&&!queueError?p.childActivity:null;
      const peerActivity=child&&(p.tasks?.jobIdForStallKey(child.key)||p.receipts.receiptIdForStallKey(child.key))
        ?{role:'agy',kind:'subagent',agent:child.agent==='browser'?'browser':'subagent'}:null;
      let peerStalled=null;
      if(rawStall){
        const jobId=p.tasks?.jobIdForStallKey(rawStall.key)??null;
        const lateId=jobId?null:p.receipts.receiptIdForStallKey(rawStall.key);
        const publicKey=jobId?'job:'+jobId:lateId?'late:'+lateId:null;
        if(publicKey)peerStalled={role:rawStall.role,key:publicKey,stalledSec:rawStall.stalledSec};
      }
      return {id:g.id,lead:g.lead??'codex',...(labels?{name:g.name}:{}),codex:g.codex,agy:g.agy,helpers:g.helpers,active:p.active,deferReturns:p.deferReturns,peerAccess:normalizePeerAccess(g),pairCode:p.active?p.revision.slice(-8):undefined,
        ...(p.active?{recentRoom:p.recentRoom(),localApprovals:this.approvals.summaries(g.id)}:{}),
        events:p.events,queue,queueError,queueFailure:p.queueFailure,consults:p.internal.status(),late,reverse:p.reverse.status(),verified:!!p.probe?.verified,
        ...(peerActivity?{peerActivity}:{}),...(peerStalled?{peerStalled}:{})};
    })};
  }
  taskSummaries(){
    const out={};
    for(const g of this.registry.groups){
      const p=this.pairs.get(g.id);
      try{
        for(const row of p?.tasks?.snapshot({summaries:true})??[]){
          if(row.summary)out[row.id]=row.summary;
        }
      }catch{}
    }
    return out;
  }
  previewReply(data){
    ensure(data&&validId(data.groupId)&&validId(data.jobId)&&Object.keys(data).length===2,'BAD_JOB');
    const pair=this.pairs.get(data.groupId);
    ensure(pair?.active,'PAIR_PAUSED');
    return pair.previewReply(data.jobId);
  }
  autoRestore(){
    const items=this.restorable;
    if(!items.length)return {restored:0,skipped:[]};
    let list;
    try{list=this.list()}catch{return {restored:0,skipped:[],error:'UNAVAILABLE'}}
    if(!roles.every(role=>Array.isArray(list?.[role])))return {restored:0,skipped:[],error:'UNAVAILABLE'};
    const prepared=[],skipped=[];
    for(const id of items){
      const pair=this.pairs.get(id);
      if(!pair||pair.active)continue;
      if(pair.queueFailure){skipped.push({id,missing:[],error:pair.queueFailure});continue}
      const missing=absent(pair.pair,list);
      if(missing.length){skipped.push({id,missing});continue}
      try{prepared.push([pair,pair.prepare()])}
      catch{skipped.push({id,missing:[],error:'PREPARE_FAILED'})}
    }
    if(prepared.length){
      this.revision=randomUUID();
      for(const [pair,config] of prepared)pair.activate(config);
    }
    return {restored:prepared.length,skipped};
  }
  // Synchronous from selection through activation. No client can interleave a
  // handoff or a second edit between the idle check and the registry rename.
  editDelegates(a){
    const result=editDelegates(this.registry,a);
    if(result.applied){this.revision=randomUUID();this.changed()}
    return result;
  }
  editMembers(a){
    const {groups,recent,dir}=this.registry;
    const g=memberGroup(groups,a.group),p=this.pairs.get(g.id);
    const {entry,next,remember,result}=planMembers(this.registry,a,this.list,p.active,p.available);
    if(!result.changed)return result;
    const {blockers}=result;
    ensure(!p.queueFailure,'QUEUE_UNAVAILABLE');
    if(pendingJobs(dir,g.key))blockers.push('tasks');
    // expire() can record events and wake the queue. Preview only observes deadlines.
    if(!result.dryRun)p.reverse.expire();
    if(p.busy||p.pumping||p.reverse.pumping||p.preview.busy||p.pendingWake)blockers.push('BUSY');
    pendingSession(p,blockers,Date.now(),result.dryRun);
    if(blockers.length)return {...result,error:blockers.includes('BUSY')?'BUSY':'UNFINISHED_TASKS'};
    if(result.dryRun)return result;

    // Keep the old session intact until all fallible preparation, persistence
    // and activation steps have succeeded. Helper edits keep the same session.
    const replacement=result.keyRotated?this.make(entry):null;
    ensure(!replacement?.queueFailure,'QUEUE_UNAVAILABLE');
    const prepared=result.activeAfter?replacement?.prepare():null;
    try{
      this.registry.commit(next,remember);
      if(prepared)replacement.activate(prepared);
    }catch(error){
      if(replacement?.active)replacement.pause();
      if(this.registry.groups===next)this.registry.commit(groups,recent);
      throw error;
    }
    if(p.active&&(replacement||!result.activeAfter))p.pause();
    if(replacement)this.pairs.set(g.id,replacement);
    else{
      p.pair=entry;p.helpers=entry.helpers;
      p.internal.sweep();p.record('helpers');
    }
    this.revision=randomUUID();
    this.changed();
    return result;
  }
  set(a){
    ensure(a&&a.revision===this.revision,'STALE_PANEL');
    const {groups,recent}=this.registry;
    const g=groups.find(row=>row.id===a.id);
    const p=this.pairs.get(a.id);
    ensure(!p?.queueFailure,'QUEUE_UNAVAILABLE');
    const remember=new Set(recent);
    const save=next=>{
      this.registry.commit(next,[...remember]);
      this.revision=randomUUID();this.changed();
    };
    if(a.action==='create'||a.action==='update'){
      ensure(a.action==='create'?a.id===undefined:!!g,'BAD_GROUP');
      ensure(!p?.active,'PAUSE_FIRST');
      ensure(a.start===undefined||typeof a.start==='boolean','BAD_ACTION');
      const entry=configuration(a,g);
      const next=g?groups.map(row=>row===g?entry:row):[...groups,entry];
      validateProfiles(next);
      const list=this.list();
      validateSelection(entry,list,g);
      const replace=g&&g.key!==entry.key;
      if(replace){
        ensure(!p.pumping&&!p.busy,'BUSY');
        ensure(!p.tasks?.rows().length,'UNFINISHED_TASKS');
        remember.delete(g.id);
      }
      if(a.start)ready(entry,list);
      const pair=g&&!replace?p:this.make(entry);
      const prepared=a.start?pair.prepare():null;
      if(prepared)remember.add(entry.id);
      save(next);
      pair.pair=entry;pair.helpers=entry.helpers;
      this.pairs.set(entry.id,pair);
      if(prepared)pair.activate(prepared);
      return {...this.status(),selected:entry.id};
    }
    if(a.action==='restore'||a.action==='restore_available'){
      const items=this.restorable;
      ensure(items.length>0,'NOTHING_TO_RESTORE');
      const list=this.list();
      // A failed catalog read or storage error is never a partial success.
      ensure(roles.every(role=>Array.isArray(list[role])),'UNAVAILABLE');
      const prepared=[],skipped=[];
      for(const id of items){
        const pair=this.pairs.get(id),missing=absent(pair.pair,list);
        if(pair.queueFailure){
          ensure(a.action==='restore_available','QUEUE_UNAVAILABLE');
          skipped.push({id,missing:[],error:pair.queueFailure});continue;
        }
        if(missing.length){
          ensure(a.action==='restore_available','STALE_CHAT');
          skipped.push({id,missing});
          continue;
        }
        prepared.push([pair,pair.prepare()]);
      }
      if(prepared.length)save(groups);
      for(const [pair,config] of prepared)pair.activate(config);
      return {...this.status(),restored:prepared.length,skipped};
    }
    ensure(g&&p,'BAD_GROUP');
    switch(a.action){
      case 'start':{
        ensure(!p.active,'PAUSE_FIRST');
        ready(g,this.list());
        const prep=p.prepare();
        remember.add(g.id);save(groups);p.activate(prep);
        break;
      }
      case 'defer_returns':
        ensure(p.active,'PAIR_PAUSED');
        ensure(typeof a.enabled==='boolean','BAD_ACTION');
        // Changing this during a slow room read is safe. The pump rechecks
        // immediately before reserving the native notification. Never recall
        // or repeat a notification that has already reached the native queue.
        p.deferReturns=a.enabled;
        this.revision=randomUUID();
        p.record(a.enabled?'returns_deferred':'returns_resumed','codex');
        p.schedule();break;
      case 'reverse':{
        ensure(p.active,'PAIR_PAUSED');
        ensure(!p.busy,'BUSY');
        ensure(typeof a.enabled==='boolean','BAD_ACTION');
        ensure(!a.enabled||typeof p.reverse.queue==='function','REVIEW_UNAVAILABLE');
        const entry={...g};
        if(!a.enabled)entry.reverse=false;else delete entry.reverse;
        const next=groups.map(row=>row===g?entry:row);
        save(next);
        p.pair=entry;
        p.reverse.toggle(a.enabled);
        break;
      }
      case 'peer_access':{
        ensure(a.lead!==undefined||a.localPreview!==undefined||a.localRepo!==undefined,'BAD_ACTION');
        ensure(a.localPreview===undefined||typeof a.localPreview==='boolean','BAD_ACTION');
        ensure(a.localRepo===undefined||typeof a.localRepo==='boolean','BAD_ACTION');
        ensure(!p.busy,'BUSY');
        const {localPreview:prevPreview,localRepo:prevRepo}=normalizePeerAccess(g);
        const nextPreview=a.localPreview!==undefined?a.localPreview:prevPreview;
        const nextRepo=a.localRepo!==undefined?a.localRepo:prevRepo;
        ensure(a.lead===undefined||roles.includes(a.lead),'BAD_LEAD');
        const entry={...g,lead:a.lead??g.lead,localPreview:nextPreview};
        if(nextRepo)entry.localRepo=true;else delete entry.localRepo;
        const next=groups.map(row=>row===g?entry:row);
        save(next);
        p.pair=entry;
        if(!nextPreview)p.preview.close();
        if(nextPreview!==prevPreview)p.record(nextPreview?'preview_enabled':'preview_disabled');
        if(nextRepo!==prevRepo)p.record(nextRepo?'repo_enabled':'repo_disabled');
        if(p.active&&((prevPreview&&!nextPreview)||(prevRepo&&!nextRepo))){
          if(p.reverse.backlog.length)p.reverse.revokeBacklog();
          if(p.reverse.pending&&!p.reverse.pending.claimedAt)p.reverse.finish('review_revoked');
        }
        break;
      }
      case 'skip_restore':
        ensure(!p.active&&remember.delete(g.id),'NOTHING_TO_RESTORE');
        save(groups);break;
      case 'pause':
        ensure(p.active,'PAIR_PAUSED');
        ensure(!p.busy,'BUSY');
        remember.delete(g.id);save(groups);p.pause();break;
      case 'remove':
        ensure(!p.active,'PAUSE_FIRST');
        ensure(!p.pumping&&!p.busy,'BUSY');
        ensure(!p.tasks?.rows().length,'UNFINISHED_TASKS');
        remember.delete(g.id);save(groups.filter(row=>row!==g));this.pairs.delete(g.id);
        break;
      case 'rename':
      case 'helpers':{
        const rename=a.action==='rename';
        ensure(rename||!p.busy,'BUSY');
        const entry=rename?{...g,name:typeof a.name==='string'?a.name.trim():''}:
          {...g,helpers:{codex:a.helpers?.codex,agy:a.helpers?.agy}};
        const next=groups.map(row=>row===g?entry:row);
        validateProfiles(next);
        if(!rename)validateSelection(entry,this.list(),g);
        save(next);
        p.pair=entry;p.helpers=entry.helpers;
        if(!rename){p.internal.sweep();p.record('helpers')}
        break;
      }
      case 'cancel':{
        ensure(!p.busy&&validId(a.job_id),'BUSY');
        const item=p.tasks?.rows().find(r=>r.id===a.job_id);
        ensure(item&&item.state===a.state&&item.changed===a.changed,'STALE_JOB');
        ensure(p.tasks.move(item,'cancelled'),'STALE_JOB');
        p.receipts.settle(item.id,'CANCELLED');
        this.revision=randomUUID();p.record('cancelled','codex');p.schedule();break;
      }
      default:throw Error('BAD_ACTION');
    }
    return this.status();
  }
  async handle(request,signal){
    const {id,role,op}=request;
    const group=membership(this.registry.groups,role,id);
    const pair=this.pairs.get(group?.id);
    if(op==='review'&&this.approvals.tickets.has(request.ticket))return this.approvals.claim(pair,request);
    if(!pair){
      if(op==='doctor')return {status:!validId(id)?'NO_THREAD_ID':'NOT_MAIN',role};
      throw Error(op==='note'?'INVALID_TICKET':'NOT_MAIN');
    }
    const rev=pair.revision;
    if(op==='delegate'){
      try{return await delegate(this,group,request,name=>memberGroup(this.registry.groups,name),this.enqueueDelegate)}
      finally{if(request.action!=='list')this.changed()}
    }
    const result=await pair.handle(request,signal);
    if(op==='doctor'&&role==='codex'&&pair.revision===rev&&(id===group.codex||group.helpers.codex.includes(id)))
      result.deliverTargets=deliverTargets(this,group,id);
    if(pair.active&&pair.revision===rev&&id===group[role]&&!result.isError)pair.hosts.add(role);
    return result;
  }
}
