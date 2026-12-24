// A reference is a continuity check, never a credential. It is only useful
// when the caller confirms that it still has the original evidence.
import {createHash} from 'node:crypto';
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('base64url').slice(0,22);
export const prefixOf=messages=>hash(messages.map(m=>[m.authorId,m.header.round,m.header.mode,m.header.next,m.body]));
export const reference=(rev,uri,owner,round,prefix,body)=>hash([rev,uri,owner,round,prefix,body]);

export function matches(room,rev,known,sent){
  const h=room?.handoff, turns=room?.messages;
  if(!known||!h?.checksum||h.owner!==room.selfIdentity||h.round!==sent||
    !Array.isArray(turns)||turns.length!==sent+1||room.currentRound!==sent+1||
    room.transport!=='local'||room.hints?.length||room.anomalies?.length||room.activeSelfConflictIds?.length||
    turns.some((m,i)=>!m.accepted||m.header?.round!==i+1||m.header.from!==m.authorId||
      m.authorId!==(i%2?(h.owner==='codex'?'agy':'codex'):h.owner))||
    turns[sent].trust!=='UNTRUSTED_PEER_DATA')return false;
  return known===reference(rev,room.roomUri,h.owner,sent,prefixOf(turns.slice(0,sent-1)),turns[sent-1].body);
}

// Only elide evidence. Goals, decisions, constraints and the complete answer
// remain visible. Re-reading without the reference always restores the brief.
export function reduceBrief(result,a,rev,room,sent){
  if(a.known_context===undefined||a.detail==='full')return result;
  if(!matches(room,rev,a.known_context,sent)){
    return {status:'CONTEXT_MISMATCH',isError:true,roomUri:room.roomUri,
      instruction:'Stop. Check task and version. Read the original room without known_context. Never resend.'};
  }
  if(result.attachmentWarning||room.attachmentWarning)return result;
  const target=result.room??result;
  const h=target.handoff;
  if(h?.fields?.evidence?.length>=512){
    const {evidence,...fields}=h.fields;
    target.handoff={...h,fields,omitted:'evidence',omittedBytes:Buffer.byteLength(evidence),recover:'read without known_context'};
  }
  return result;
}

// Numeric counters only. No body, hash, task id, user identity or file name.
// Count successful projections separately from recoveries, never billable tokens.
export class ReadCounts {
  incremental=0;
  omittedBytes=0;
  conflicts=0;
  returnedEvidenceBytes=0;
  expiredImages=0;
  record(result){
    const h=(result.room??result).handoff;
    if(result.status==='CONTEXT_MISMATCH')this.conflicts++;
    if(result.attachmentWarning||(result.room??result).attachmentWarning)this.expiredImages++;
    if(h?.omitted==='evidence'){
      this.incremental++;
      this.omittedBytes+=h.omittedBytes;
    }else if(h?.fields?.evidence&&(result.status==='RECEIVED'||h.owner===(result.room??result).selfIdentity)){
      this.returnedEvidenceBytes+=Buffer.byteLength(h.fields.evidence);
    }
  }
}
