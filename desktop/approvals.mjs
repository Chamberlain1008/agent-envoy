import {randomUUID} from 'node:crypto';
import {safe} from './handoff.mjs';
import {enqueueApproval} from './codex-queue.mjs';
import {ensure,memberGroup} from './profiles.mjs';

const live=a=>a.state==='pending'||a.state==='claimed';
const summary=({id,groupId,roomId,approvedRound,state,grantedAt,expiresAt,stale})=>
  ({id,groupId,roomId,approvedRound,state,grantedAt,expiresAt,...(stale?{stale:true}:{})});
const denied=status=>({status,isError:true,writesAllowed:false});
const terminal={completed:'APPROVAL_USED',claimed:'APPROVAL_USED',expired:'APPROVAL_EXPIRED',revoked:'APPROVAL_REVOKED'};
const localId=value=>{
  ensure(typeof value==='string'&&/^(?:envoy:\/\/local\/)?rm_[a-f0-9]{24}$/.test(value),'ROOM_NOT_FOUND');
  return value.split('/').at(-1);
};
function validateScope(value=''){
  ensure(typeof value==='string'&&value.isWellFormed()&&[...value].length<=200&&!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)&&
    !/\b(?:password|passwd|secret|api[_ -]?key|token|cookie|authorization|private[_ -]?key)\b|密钥|密码|令牌/i.test(value)&&safe(value),'CHECK_CONTENT');
  return value.trim();
}
function validRoom(room,uri){
  return room?.roomUri===uri&&room.selfIdentity==='codex'&&room.transport==='local'&&
    !room.anomalies.length&&room.currentRound>0&&room.messages.length===room.currentRound&&room.messages.every(m=>m.accepted);
}
const closed=r=>r.platformClosed||r.latestMode==='done'||r.nextTurn==='done'||r.currentRound>=r.maxRounds;

// Terminal entries are replay markers only. No ticket or scope enters the room store.
export class Approvals{
  tickets=new Map();
  ended=new Set();
  constructor(desk,wake=enqueueApproval){this.desk=desk;this.wake=wake}
  end(a,state){
    clearTimeout(a.timer);
    delete a.timer;delete a.scope;
    a.state=state;
    this.ended.add(a.ticket);
    if(this.ended.size>1024){
      const oldest=this.ended.values().next().value;
      this.ended.delete(oldest);this.tickets.delete(oldest);
    }
    this.desk.changed();
  }
  expire(a){
    if(live(a)&&Date.now()>=a.expiresAt)this.end(a,'expired');
  }
  active(groupId){
    const rows=[];
    for(const a of this.tickets.values()){
      this.expire(a);
      if(live(a)&&(!groupId||a.groupId===groupId))rows.push(a);
    }
    return rows;
  }
  pause(groupId){
    for(const a of this.active(groupId))this.end(a,'revoked');
  }
  advanced(groupId,{roomUri,round,mode,maxRounds}){
    for(const a of this.active(groupId)){
      if(a.roomUri!==roomUri||a.state!=='pending'||a.approvedRound>=round)continue;
      // Keep an open stale grant visible for renewal, but never allow it
      // to authorize a rolled-back room or hold up reload.
      a.stale=true;
      delete a.scope;
      if(mode==='done'||round>=maxRounds)this.end(a,'revoked');
    }
  }
  handoffs(groupId){
    return this.active(groupId).filter(a=>a.state==='claimed'&&a.replyAction==='envoy_handoff');
  }
  requiresHandoff(grant,room){
    // The owner may revoke the grant during the room read.
    this.expire(grant);
    return grant.state==='claimed'&&validRoom(room,grant.roomUri)&&room.currentRound===grant.approvedRound&&
      room.lastAuthorId==='codex'&&!closed(room)&&!room.activeSelfConflictIds?.length;
  }
  delivery(groupId,text){
    // Even a single outstanding grant needs an explicit source room.
    const ids=text.match(/\brm_[a-f0-9]{24}\b/g);
    if(!ids)return;
    const matches=this.handoffs(groupId).filter(a=>ids.includes(a.roomId));
    return matches.length===1?matches[0]:undefined;
  }
  isDelivery(groupId,uri){
    if(!uri)return false;
    for(const a of this.tickets.values())if(a.groupId===groupId&&a.deliveryUri===uri)return true;
    return false;
  }
  complete(groupId,uri,deliveryUri){
    for(const a of this.active(groupId))if(a.roomUri===uri&&a.state==='claimed'){
      if(deliveryUri)a.deliveryUri=deliveryUri;
      this.end(a,'completed');
    }
  }
  async admin({action,group,target,round,ttl=30,scope,dryRun=false,revision}){
    const d=this.desk;
    if(revision!==undefined)ensure(revision===d.revision,'STALE_PANEL');
    const selected=group===undefined?null:memberGroup(d.registry.groups,group);
    const pairs=selected?[d.pairs.get(selected.id)]:[...d.pairs.values()].filter(p=>p.active);
    if(selected)ensure(pairs[0]?.active,'PAIR_PAUSED');
    const active=this.active(selected?.id);
    if(action==='list'){
      const rooms=pairs.flatMap(p=>p.openRooms().map(r=>({groupId:p.pair.id,groupName:p.pair.name,...r,
        approvalState:active.find(a=>a.groupId===p.pair.id&&a.roomId===r.roomId)?.state??null})));
      return {status:'LIST',approvals:active.map(summary),rooms:rooms.sort((a,b)=>b.updatedAt-a.updatedAt)};
    }
    ensure(typeof dryRun==='boolean','BAD_ACTION');
    if(action==='revoke'){
      ensure(!dryRun,'BAD_ACTION');
      const matches=active.filter(a=>a.id===target||a.roomId===target||a.roomUri===target);
      ensure(matches.length,'APPROVAL_DENIED');ensure(matches.length===1,'AMBIGUOUS_GROUP');
      const wasClaimed=matches[0].state==='claimed';
      this.end(matches[0],'revoked');
      return {status:'REVOKED',wasClaimed,...summary(matches[0])};
    }
    ensure(action==='grant','BAD_ACTION');
    const roomId=localId(target),roomUri='envoy://local/'+roomId;
    const matches=pairs.filter(p=>p.locate(roomId));
    ensure(matches.length,'ROOM_NOT_FOUND');ensure(matches.length===1,'AMBIGUOUS_GROUP');
    const p=matches[0],{id:groupId,key:sessionKey,codex:codexThreadId}=p.pair;
    const rev=p.revision;
    ensure(Number.isInteger(ttl)&&ttl>=5&&ttl<=60,'BAD_TTL');
    scope=validateScope(scope);
    ensure(!p.busy,'BUSY');
    const room=await p.engine.read(roomUri,{selfHandle:'codex'}).catch(()=>null);
    ensure(p.active&&p.revision===rev&&d.pairs.get(groupId)===p,'SESSION_CHANGED');
    ensure(!p.busy,'BUSY');
    if(revision!==undefined)ensure(revision===d.revision,'STALE_PANEL');
    ensure(validRoom(room,roomUri),'ROOM_NOT_FOUND');
    const approvedRound=room.currentRound;
    ensure(round===undefined||round===approvedRound,'ROUND_MISMATCH');
    ensure(!closed(room),'ROOM_CLOSED');
    ensure(p.lookup('codex',codexThreadId)?.id===codexThreadId,'STALE_CHAT');
    const old=this.active(groupId).find(a=>a.roomId===roomId);
    ensure(!old||old.state==='pending'&&old.approvedRound<approvedRound,'ALREADY_APPROVED');
    const grantedAt=Date.now(),expiresAt=grantedAt+ttl*60000;
    if(dryRun)return {status:'DRY_RUN',groupId,roomId,approvedRound,expiresAt};
    if(old)this.end(old,'revoked');
    const a={id:randomUUID(),ticket:randomUUID(),groupId,sessionKey,codexThreadId,roomId,roomUri,approvedRound,scope,grantedAt,expiresAt,state:'pending'};
    this.tickets.set(a.ticket,a);
    a.timer=setTimeout(()=>this.end(a,'expired'),ttl*60000);
    a.timer.unref();d.changed();
    let delivered=false;
    try{delivered=await this.wake(codexThreadId,a.ticket)}catch{}
    this.expire(a);
    ensure(!['expired','revoked'].includes(a.state),terminal[a.state]);
    return {...summary(a),ticket:a.ticket,status:delivered?'APPROVED':'APPROVED_WAKE_FAILED',wakeStatus:delivered?'QUEUED':'NOT_DELIVERED'};
  }
  async claim(p,{role,id,ticket,lease,content}){
    const a=this.tickets.get(ticket);
    if(!a||role!=='codex'||id!==a.codexThreadId||p?.pair.id!==a.groupId||p.pair.codex!==id||
      p.pair.key!==a.sessionKey||lease!==undefined||content!==undefined)return denied('APPROVAL_DENIED');
    this.expire(a);
    if(a.stale){
      if(a.state==='pending')this.end(a,'revoked');
      return denied('APPROVAL_STALE_ROUND');
    }
    if(a.state!=='pending')return denied(terminal[a.state]);
    if(a.claiming)return denied('APPROVAL_USED');
    if(!p.active||p.busy)return denied(p.busy?'BUSY':'PAIR_PAUSED');
    a.claiming=true;
    p.busy=true;
    try{
      const room=await p.engine.read(a.roomUri,{selfHandle:'codex'}).catch(()=>null);
      // Admin revoke or expiry can interleave with the read. Consume synchronously after it.
      this.expire(a);
      if(a.state!=='pending')return denied(terminal[a.state]);
      if(!validRoom(room,a.roomUri)||room.currentRound!==a.approvedRound||closed(room)||!['agy','codex'].includes(room.lastAuthorId)){
        this.end(a,'revoked');
        return denied(room?.currentRound>a.approvedRound?'APPROVAL_STALE_ROUND':'APPROVAL_REVOKED');
      }
      // A local grant takes over just this rework notice, never a normal receipt lease.
      if(room.lastAuthorId==='agy'&&p.tasks?.finishNotice(a.roomUri,a.approvedRound-1))p.schedule();
      p.reverse.releaseRoom(a.roomUri);
      const handoff=room.lastAuthorId==='codex';
      a.state='claimed';a.replyAction=handoff?'envoy_handoff':'envoy_send';
      const delivery=handoff
        ?`原房第 ${a.approvedRound} 轮已由你发出，当前轮到对方发言。完成后请勿往原房调用 envoy_send，直接用 envoy_handoff 新开交付房，标明原房号 ${a.roomId} 与验收摘要，单向交付给 Antigravity，发完即结束本轮。`
        :`完成后在原房调用 envoy_send(room_uri="${a.roomUri}", expected_round=${a.approvedRound}, mode="done", next_turn="done", content="验收摘要") 关房交付，结束本轮。`;
      const response={replyAction:a.replyAction,...(handoff?{originalRoomUri:a.roomUri}:{}),
        status:'APPROVED_LOCAL_DEV',writesAllowed:'local_dev_only',room_uri:a.roomUri,approved_round:a.approvedRound,room,
        approval:{id:a.id,mode:'one_shot_local_dev',scope:a.scope,expires_at:a.expiresAt,
          allowed:['local_code_edits','local_tests_and_builds'],
          forbidden:['git_push','merge_to_main','publish_or_release','out_of_workspace_edits','secrets_or_config_exfiltration','external_side_effects']},
        guidance:`仅按本房间截至第 ${a.approvedRound} 轮的任务书和授权范围修改工作区本地代码、运行本地测试与构建。严禁 git push、合并主分支、发布上线、越界修改、泄漏密钥或配置及其他外部操作。到期或撤回即停，仅此一次有效。${delivery}`};
      delete a.scope;
      this.desk.changed();
      return response;
    }finally{delete a.claiming;p.busy=false}
  }
  summaries(groupId){return this.active(groupId).map(summary)}
}
