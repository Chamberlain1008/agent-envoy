// Local, synthetic only. Count host-visible tool arguments + results, not the
// internal socket traffic. Hold the same prompts, replies and random IDs fixed.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {getEncoding} from 'js-tiktoken';
import {projectRead,projectWrite} from '../lean.mjs';
import {Pair} from '../pair.mjs';
import {handoff,compactContext,withContext} from '../handoff.mjs';
import {pump} from '../tasks.mjs';

const encoder=getEncoding('o200k_base');
const cost=(...xs)=>xs.reduce((n,x)=>n+encoder.encode(typeof x==='string'?x:JSON.stringify(x)).length,0);
const median=xs=>xs.toSorted((a,b)=>a-b)[Math.floor(xs.length/2)];
const dir=mkdtempSync(join(tmpdir(),'envoy-meter-'));
const codex=randomUUID(),agy=randomUUID();
const p=new Pair(dir,()=>({codex:[{id:codex}],agy:[{id:agy}]}),async()=>true,async()=>true);
p.schedule=()=>{};
p.set({action:'start',codex,agy,revision:p.revision});
const c=a=>p.handle({...a,role:'codex',id:codex});
const g=a=>p.handle({...a,role:'agy',id:agy});
const snapshot=raw=>compactContext(withContext(structuredClone(raw)));
async function run(kind,index){
  let lean=0,cold=0,peerRef,evidenceHeld;
  let manual=0,base=0,delta=0,recovery=0;
  const both=(...x)=>{const n=cost(...x);base+=n;delta+=n};
  const short=kind==='quick',background=kind==='background',late=kind==='late-image-marker';
  const context={goal:'检查队列 '+index,progress:'第一版，仍有分歧',constraints:'只读，不发布',deliverable:'指出风险'};
  if(!short)context.evidence=Array.from({length:36+index*8},(_,i)=>
    'case '+i+': verify revision '+index+'; 新消息先处理，未确认的回复留在原任务。').join('\n');
  let room_uri;
  for(let i=0;i<(kind==='two-pass'?2:1);i++){
    const content=i?'仅复核变更':'检查本次修改'+(late?'\n[Envoy image abcdefab1234cdef · use verified attachments only]':'');
    const request=i?{room_uri,expected_round:2,context:{progress:'第二版，仍有分歧'},content}:
      {topic:'合成任务',context,content,...(background?{background:true,checkpoint:'abcde123'}:{}),...(short?{wait_reply_sec:5}:{})};
    const sent=i*2+1,answer='建议保留验收项 '+index+'，版本不同应暂停。';
    manual+=2*cost(Object.values(request.context).join('\n'),content,answer);
    async function respond(uri){
      const read={op:'read',room_uri:uri},raw=await g(read),inbound=snapshot(raw);
      const warmRead=peerRef?{...read,prior_context:peerRef}:read;
      const warm=projectRead(structuredClone(raw),warmRead,p.revision);
      const fresh=projectRead(structuredClone(raw),read,p.revision);
      assert.deepEqual(fresh.handoff.fields,inbound.handoff.fields);
      assert.equal(warm.handoff.request,inbound.handoff.request);
      assert.equal(warm.handoff.untrusted,true);
      assert.equal(warm.currentRound,sent);
      if(i){
        assert.ok(peerRef);
        assert.equal(warm.handoff.omitted,'evidence');
        assert.equal(warm.messages[0].body,inbound.messages[0].body);
        assert.deepEqual({...warm.handoff.fields,evidence:evidenceHeld},inbound.handoff.fields);
      }else{
        assert.deepEqual(warm.handoff.fields,inbound.handoff.fields);
        evidenceHeld=warm.handoff.fields.evidence;
      }
      peerRef=warm.handoff.peer_ref;
      assert.equal(inbound.handoff.fields.constraints,context.constraints);
      assert.equal(inbound.handoff.fields.evidence,context.evidence);
      assert.equal(inbound.handoff.fields.progress,request.context.progress);
      const write={op:'send',room_uri:uri,expected_round:sent,content:answer,
        ...(kind==='two-pass'&&!i?{}:{mode:'done',next_turn:'done'})};
      const posted=await g(write);
      both(read,inbound,write,posted);
      lean+=cost(warmRead,warm,write,projectWrite(posted,write));
      cold+=cost(read,fresh,write,projectWrite(posted,write));
    }
    const post=await handoff(request,async a=>{
      if(a.op==='wait')await respond(a.room_uri);
      return c(a);
    });
    const {context_ref,...oldPost}=post;
    both({op:'handoff',...request});base+=cost(oldPost);delta+=cost(post);
    const ack=projectWrite(post,request);
    assert.equal(ack.roomUri,post.roomUri);
    assert.equal(ack.context_ref,context_ref);
    const writeCost=cost({op:'handoff',...request},ack);
    lean+=writeCost;cold+=writeCost;
    if(short){assert.deepEqual(ack.reply,post.reply);assert.equal(post.reply.content,answer);assert.equal(base,delta);continue}
    assert.ok(context_ref);room_uri=post.roomUri;
    let read={op:'wait',room_uri,after_round:sent};
    if(background){
      await pump(p,p.revision);
      read={op:'tasks',action:'claim',job_id:post.job_id,checkpoint:request.checkpoint};
    }
    if(late){
      const room=await c({op:'read',room_uri});
      // Metadata only. No actual image, upload or visual cost in this fixture.
      p.images.bind({bytes:Buffer.alloc(0),width:300,height:100},post,'codex');
      const receipt_id=p.receipts.remember('codex',room);
      read={op:'read',receipt_id,pair_code:p.revision.slice(-8)};
      const waiting={status:'WAITING',receipt_id};
      both(waiting);lean+=cost(waiting);cold+=cost(waiting);
    }
    await respond(room_uri);
    if(background)await pump(p,p.revision);
    const smaller={...read,known_context:context_ref};
    // A claim may run once only. Use the same verified room and lease to
    // reconstruct its full compact control, without a second claim.
    const view=await c(smaller);
    let control;
    if(background){
      const room=snapshot(await c({op:'read',room_uri}));
      control={...view,room};
      const finish={op:'tasks',action:'finish',job_id:post.job_id,lease:view.lease,checkpoint:request.checkpoint};
      const done=await c(finish);assert.equal(done.status,'FINISHED');both(finish,done);lean+=cost(finish,done);cold+=cost(finish,done);
    }else control=late?await c(read):snapshot(await c(read));
    const v=view.room??view,h=v.handoff;
    assert.equal(h.omitted,'evidence');
    const full=(control.room??control).handoff;
    assert.equal(full.fields.evidence,context.evidence);
    assert.deepEqual({...h.fields,evidence:context.evidence},full.fields);
    assert.equal(v.reply?.content??v.messages?.[0]?.body,answer);
    base+=cost(read,control);delta+=cost(smaller,view);
    const projected=projectRead(structuredClone(view),smaller);
    const visible=projected.room??projected;
    assert.deepEqual(visible.handoff.fields,h.fields);
    assert.equal(visible.handoff.request,h.request);
    assert.equal(visible.reply?.content??visible.messages?.[0]?.body,answer);
    assert.equal(projected.lease,view.lease);
    assert.deepEqual(projected.attachments,view.attachments);
    lean+=cost(smaller,projected);cold+=cost(smaller,projected);
    const recover={op:'read',room_uri};
    recovery+=cost(recover,snapshot(await c(recover)));
  }
  return {manual,base,delta,lean,cold,savedPct:100*(delta-lean)/delta,extraPct:100*(lean-manual)/manual,
    sharePct:100*(lean-manual)/lean,withRefetch:delta+recovery,pct:100*(base-delta)/base,
    vsManualPct:100*(delta-manual)/manual,refetchVsBasePct:100*(delta+recovery-base)/base};
}
try{
  for(const kind of ['quick','long','two-pass','late-image-marker','background']){
    const samples=[];
    for(let i=0;i<5;i++)samples.push(await run(kind,i));
    const metrics=Object.fromEntries(Object.keys(samples[0]).map(k=>[k,+median(samples.map(s=>s[k])).toFixed(1)]));
    // Persistable measurements only. No prompts, locators or identities.
    const rows=samples.map(({manual,base,delta,cold,lean,withRefetch},i)=>
      ({fixture:i,manual,base,delta,cold,lean,withRefetch}));
    console.log(JSON.stringify({kind,...metrics,...(process.argv.includes('--samples')?{samples:rows}:{}),
      minSavingPct:+Math.min(...samples.map(s=>s.pct)).toFixed(1)}));
    assert.ok(samples.every(x=>x.delta<=x.base&&x.lean<=x.cold&&x.cold<=x.delta));
  }
}finally{p.pause();rmSync(dir,{force:true,recursive:true})}
