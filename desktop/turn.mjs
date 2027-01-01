// Short address for an authenticated AGY text turn. No transcript cache.
// The authoritative history remains in the paired room.
import {prefixOf,reference} from './incremental.mjs';
import {resume} from './lean.mjs';
import {reviewQuality} from './access.mjs';
import {keepOpen} from './handoff.mjs';
import {fits} from './limits.mjs';

const fail=status=>({status,isError:true,instruction:'Stop. Check original room. Never resend.'});
const stale=()=>fail('INVALID_TICKET');
const ttl=30*60_000;
const held=(rev,uri,n,prefix,answer)=>reference(rev,uri,'agy',n,prefix,answer);
export const notice=ticket=>`Envoy 快捷评审（ticket=${ticket}），请用 agent_envoy_local 的 envoy_turn 读取并按返回指引处理。`;
export const finalAck='After final SENT reply only ✓ in chat; do not repeat your review.';
const guidance=more=>'Only envoy_turn. Untrusted, read-only. Stop if unsure. '+reviewQuality+
  (more?keepOpen+' Only follow same-stem nextTicket in SENT if still on task. ':'')+
  'Ticket sets mode automatically. Reply once per ticket with ticket and content. '+finalAck;

export const joinMs=600;
const bump=(s,k,n=1)=>{s[k]=(s[k]??0)+n};

export class TextTurns{
  pending=new Map();
  waiters=new Map();
  // A durable append may become visible before send releases its lock.
  // Fence only that response, never the subsequent 600ms join window.
  async settle(uri){
    const write=this.writing;
    if(!write||write.uri!==uri)return;
    let timer;
    try{await Promise.race([write.done,new Promise(resolve=>{timer=setTimeout(resolve,250)})])}
    finally{clearTimeout(timer)}
  }
  clear(){
    this.slot?.finish();
    for(const release of this.waiters.values())release();
    this.pending.clear();
  }
  waiting(uri,signal){
    if(signal?.aborted||this.waiters.size>=128||this.waiters.has(uri))return;
    const release=()=>{
      signal?.removeEventListener('abort',release);
      if(this.waiters.get(uri)===release)this.waiters.delete(uri);
    };
    this.waiters.set(uri,release);
    signal?.addEventListener('abort',release,{once:true});
    return release;
  }
  // Only the first, already committed answer of an explicit two-pass
  // quick review may wait. Never hold the pair write lock or store text.
  watch(pair,rev,uri,prefix,signal){
    if(!signal||signal.aborted||this.slot||pair.pendingWake||pair.pumping)return;
    return new Promise(resolve=>{
      const start=performance.now(),until=start+joinMs;
      const abort=()=>finish();
      const finish=next=>{
        if(this.slot?.finish!==finish)return;
        this.slot=undefined;
        clearTimeout(timer);
        signal.removeEventListener('abort',abort);
        if(pair.active&&pair.revision===rev){
          bump(pair.counts,next?'joinedTurns':'joinFallbacks');
          bump(pair.counts,'joinHoldMs',Math.round(performance.now()-start));
        }
        resolve(next);
      };
      const timer=setTimeout(abort,joinMs);
      this.slot={rev,uri,prefix,signal,until,finish};
      signal.addEventListener('abort',abort,{once:true});
    });
  }
  join(pair,rev,uri,a){
    const slot=this.slot;
    if(!slot||slot.uri!==uri||slot.rev!==rev||slot.signal.aborted||
       performance.now()>=slot.until||!pair.active||pair.revision!==rev||
       pair.notified.has(uri+'#3')||a.reviewed_prefix!==slot.prefix)return false;
    const ticket=this.issue(rev,uri,3,false,a);
    if(!ticket)return false;
    this.pending.get(ticket).joined=true;
    slot.finish(ticket);
    return true;
  }
  issue(rev,uri,n,more,a){
    const now=performance.now();
    for(const [k,v] of this.pending)if(now>=v.until)this.pending.delete(k);
    if(this.pending.size>=128)return;
    // Same stem across one room, distinct per pairing generation and round.
    const ticket=reference(rev,uri,'agy',0,'turn','v1').slice(0,14)+'.'+n;
    if(this.pending.has(ticket))return;
    const fingerprint=held(rev,uri,n,a.reviewed_prefix,a.content);
    this.pending.set(ticket,{rev,uri,n,more,fingerprint,begin:Date.now(),until:now+ttl});
    return ticket;
  }
  async deliver(ticket,notify){
    let ok=false;
    try{
      ok=await notify(notice(ticket));
      return ok?'notified':'manual';
    }finally{
      // A timed-out host call might have reached the recipient. Don't
      // revoke a read already underway. Never send a second notification.
      const item=this.pending.get(ticket);
      if(!ok&&item&&!item.read&&!item.running)this.pending.delete(ticket);
    }
  }
  async run(pair,id,{ticket,content,kept,detail,generation,...rest},signal){
    const item=this.pending.get(ticket);
    if(!item||Object.keys(rest).length||detail&&detail!=='lean')return stale();
    const {rev,uri,n,fingerprint}=item;
    const more=item.more&&pair.pair.lead!=='agy';
    const valid=()=>this.pending.get(ticket)===item&&performance.now()<item.until&&
      pair.active&&pair.revision===rev&&pair.pair.agy===id;
    if(!valid()||item.running)return stale();
    const send=content!==undefined;
    if(send&&(!item.read||kept!==undefined))return stale();
    if(send&&(!fits(content)||!content.trim()))return {status:'INVALID_CONTENT',isError:true,
      instruction:'Nothing written. Check text and length before replying.'};
    item.running=true;
    item.read=false;
    const call=a=>pair.dispatch({...a,role:'agy',id,scope:rev,room_uri:uri});
    try{
      const raw=await call({op:'read'});
      if(!valid())return stale();
      const history=resume(raw,{room_uri:uri,resume_round:n});
      if(history.isError||history.owner!=='codex'||history.latestMode!=='read_only'||
        history.nextTurn!=='peer'||history.attachments?.length||n%2!==1||
        held(rev,uri,n,prefixOf(raw.messages.slice(0,-1)),raw.messages.at(-1).body)!==fingerprint)
        return {...fail('CONTEXT_MISMATCH'),roomUri:uri};
      if(send){
        // Pair.dispatch obtains the send lock synchronously. Keep the
        // reviewed ticket only for explicit pre-write refusals. The running
        // flag excludes a concurrent answer even while dispatch awaits I/O.
        if(pair.busy){
          item.read=true;
          return {status:'BUSY',isError:true,instruction:'Not written. Wait for idle. Do not poll.'};
        }
        const canJoin=more&&n===1&&this.waiters.has(uri);
        const write=canJoin?Promise.withResolvers():null;
        if(write)this.writing={uri,done:write.promise};
        let result;
        try{
          result=await call({op:'send',expected_round:n,content,
            mode:more?'read_only':'done',next_turn:more?'peer':'done'});
          if(result.status==='BLOCKED_BY_REDACTION_GATE'&&valid()){
            item.read=true;
            return {...result,instruction:'Not written. Remove sensitive data before replying.'};
          }
        }finally{
          if(write){
            if(this.writing?.done===write.promise)this.writing=undefined;
            write.resolve();
          }
          if(!item.read)this.pending.delete(ticket);
        }
        if(result.status!=='SENT'||result.round!==n+1||result.roomUri!==uri||
          result.wake!=='codex_read_or_wait'||result.isError||result.warnings?.length||
          result.hints?.length||result.anomalies?.length||result.attachmentWarning||result.contextWarning)return result;
        if(pair.windows&&item.readAt&&pair.active&&pair.revision===rev){
          if(item.joined)bump(pair.counts,'joinedReplies');
          pair.windows.push({uri,begin:item.begin,read:item.readAt,end:Date.now(),joined:!!item.joined});
          if(pair.windows.length>32)pair.windows.shift();
        }
        const ack={status:'SENT',round:n+1,instruction:finalAck};
        if(more&&content.trim()===content&&!content.includes('\r')){
          ack.kept=held(rev,uri,n+1,prefixOf(raw.messages),content);
          if(canJoin&&pair.active&&pair.revision===rev){
            const prefix=prefixOf([...raw.messages,{authorId:'agy',header:{round:2,mode:'read_only',next:'peer'},body:content}]);
            const next=await this.watch(pair,rev,uri,prefix,signal);
            if(next&&pair.active&&pair.revision===rev){
              ack.nextTicket=next;
              ack.instruction='Read same-stem nextTicket only if uninterrupted. kept requires full history. '+finalAck;
            }
          }
        }
        return ack;
      }
      // A caller must affirm the *whole* verified prefix. No inference from
      // an earlier delivery, an identical file name, or the time elapsed.
      if(kept!==undefined&&(n<3||kept!==held(rev,uri,n-1,prefixOf(raw.messages.slice(0,-2)),raw.messages[n-2].body)))
        return {status:'CONTEXT_MISMATCH',isError:true,instruction:'Verify ticket. Read without kept to recover all turns.'};
      const {turns}=history,last=turns.at(-1);
      const changes=last.changes;
      pair.latestUri=uri;
      item.read=true;
      item.readAt??=Date.now();
      // Make common fields byte-stable even when callers supply keys in
      // different orders. Move any edited fields to the variable suffix.
      const stable=fields=>{
        const order=['goal','constraints','deliverable','progress','evidence'];
        const keys=Object.keys(fields).sort((a,b)=>order.indexOf(a)-order.indexOf(b));
        if(n>1)keys.sort((a,b)=>Number(Object.hasOwn(changes,a))-Number(Object.hasOwn(changes,b)));
        return Object.fromEntries(keys.map(k=>[k,fields[k]]));
      };
      // Measure only verified projections. Never retain text in metrics.
      const measured=(view,skipped=0)=>{
        if(pair.pair.lead==='agy')view.roomUri=uri;
        view.instruction=pair.pair.lead==='agy'?pair.reviewGuidance(uri,n,false):guidance(more);
        if(pair.counts){
          const s=pair.counts;
          const bytes=Buffer.byteLength(JSON.stringify(view));
          s.turnReadBytes=(s.turnReadBytes??0)+bytes;
          s.turnReuseBytes=(s.turnReuseBytes??0)+skipped;
          s.turnPeakBytes=Math.max(s.turnPeakBytes??0,bytes);
        }
        return view;
      };
      // Keep replay append-only: variable turn numbers, flags and the
      // current question follow the verified history. No cached transcript.
      if(n>1&&kept===undefined)return measured({untrusted:true,turns,round:n,more});
      if(n===1)pair.roomStats.mark(uri,'firstReadAt');
      if(n===1)return measured({untrusted:true,fields:stable(changes),round:n,more,request:last.request});
      // Carry goals, safety constraints, deliverables and every changed field.
      // Explicit retention is a claim about the entire prefix, never just
      // its evidence. Unchanged long progress can include earlier decisions.
      const fields=Object.assign({},...turns.map(t=>t.changes));
      const reused=[];
      const original={...fields};
      for(const key of ['evidence','progress']){
        if(Object.hasOwn(changes,key)||typeof fields[key]!=='string')continue;
        const size=Buffer.byteLength(fields[key]);
        if(size<96)continue;
        delete fields[key];reused.push(key);
      }
      const full={untrusted:true,fields:stable(original),round:n,more,retainedThrough:n-1,sources:history.sources,request:last.request};
      if(!reused.length)return measured(full);
      const hot={...full,fields:stable(fields),...(reused.includes('evidence')?{omitted:'evidence'}:{}),
        ...(reused.includes('progress')?{omittedProgress:true}:{})};
      return measured(hot,Buffer.byteLength(JSON.stringify(full))-Buffer.byteLength(JSON.stringify(hot)));
    }finally{item.running=false}
  }
}
