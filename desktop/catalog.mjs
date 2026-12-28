import {watch} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {homedir} from 'node:os';
import {join} from 'node:path';

export const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function parseTimestamp(raw){
  if(typeof raw==='string'){
    const text=raw.trim();
    if(!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/i.test(text))return;
    const iso=text.replace(' ','T').replace(/(\.\d{3})\d+/,'$1').replace(/([+-]\d{2})(\d{2})$/,'$1:$2');
    const ms=Date.parse(iso);
    if(Number.isSafeInteger(ms)&&ms>=1e12&&ms<1e14)return ms;
    return;
  }
  if(!Number.isFinite(raw))return;
  if(raw>=1e9&&raw<1e10)return Math.floor(raw*1000);
  if(raw>=1e12&&raw<1e14)return Math.floor(raw);
  if(raw>=1e15&&raw<=Number.MAX_SAFE_INTEGER)return Math.floor(raw/1000);
}

export function classifyContext(role,metrics,now=Date.now()){
  if(role!=='codex'&&role!=='agy')return;
  const codex=role==='codex',unit=codex?'tokens':'steps';
  const value=metrics?.[unit];
  if(!Number.isSafeInteger(value)||value<0)return;
  const level=value<(codex?500_000:200)?'light':value<(codex?5_000_000:1000)?'medium':'heavy';
  const updatedAt=parseTimestamp(metrics.updatedAt);
  const hasTs=updatedAt!==undefined&&Number.isFinite(now);
  return {unit,value,level,...(hasTs?{cold:now-updatedAt>15*60*1000,updatedAt}:{})};
}

// The picker needs titles. The delivery path only needs the selected ID and
// its availability. Keep the two queries on identical eligibility predicates.
function query(role,home,id){
  const codex=role==='codex',single=id!==undefined;
  const name=codex?'.codex/state_5.sqlite':'.gemini/antigravity/conversation_summaries.db';
  const db=new DatabaseSync(join(home,name),{readOnly:true,allowExtension:false});
  try{
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=800');
    const title=single?'':codex?', substr(name,1,80) title':', substr(title,1,80) title';
    const table=codex?'threads':'conversation_summaries';
    const columns=new Set(db.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name));
    const count=codex?'tokens_used':'step_count',stamp=codex?'updated_at':'last_modified_time';
    const metrics=(columns.has(count)?', '+count+' AS '+(codex?'tokens':'steps'):'')+
      (columns.has(stamp)?', '+stamp+' AS updatedAt':'');
    const order=columns.has(stamp)?' ORDER BY '+stamp+' DESC':'';
    const children=!codex&&columns.has('parent_conversation_id')&&columns.has('nesting_depth');
    function entry(row){
      const context=classifyContext(role,row);
      const result={id:row.id,busy:row.busy!==0,...(context?{context}:{})};
      if(children){
        const activeChild=!!row.activeChild;
        const updatedAt=Math.max(parseTimestamp(row.updatedAt)??0,row.childTime??0)||undefined;
        result.busy||=activeChild;
        result.activity={steps:(row.steps??0)+(row.childSteps??0),updatedAt,activeChild,
          ...(activeChild&&columns.has('agent_name')?{childAgent:row.browser?'browser':'subagent'}:{})};
      }
      return result;
    }
    let sql=codex?
      'SELECT id, 0 busy'+title+metrics+" FROM threads WHERE archived=0 AND source IN ('vscode','cli') AND attached_thread_parent_id IS NULL"+
        (single?' AND id=? LIMIT 1':order+' LIMIT 500'):
      "SELECT conversation_id id, (not_fully_idle OR status!='CASCADE_RUN_STATUS_IDLE') busy"+title+metrics+
        ' FROM conversation_summaries s WHERE NOT killed'+
        (columns.has('nesting_depth')?' AND nesting_depth=0':columns.has('parent_conversation_id')?" AND COALESCE(parent_conversation_id,'')=''":'')+
        (single?' AND s.conversation_id=?':'')+
        ' AND NOT EXISTS (SELECT 1 FROM conversations_fts f WHERE f.conversation_id=s.conversation_id AND f.archived=1)'+
        (single?' LIMIT 1':order+' LIMIT 500');
    if(children){
      // Aggregate direct children once per picker query. Normalize timestamp units
      // and offsets before MAX, and never select raw agent names or child titles.
      db.function('epoch_ms',value=>parseTimestamp(value)??null);
      const running="(not_fully_idle!=0 OR status!='CASCADE_RUN_STATUS_IDLE')";
      sql=`WITH parents AS (${sql})
        SELECT p.*, c.* FROM parents p LEFT JOIN (
          SELECT parent_conversation_id,
            SUM(${columns.has(count)?'COALESCE(step_count,0)':'0'}) childSteps,
            MAX(${columns.has(stamp)?'epoch_ms(last_modified_time)':'NULL'}) childTime,
            MAX(${running}) activeChild,
            MAX(${columns.has('agent_name')?running+" AND agent_name='browser'":'0'}) browser
          FROM conversation_summaries WHERE nesting_depth>0 AND NOT killed
            AND parent_conversation_id IN (SELECT id FROM parents)
          GROUP BY parent_conversation_id
        ) c ON c.parent_conversation_id=p.id`+(!single&&columns.has(stamp)?' ORDER BY p.updatedAt DESC':'');
    }
    if(single){
      const row=db.prepare(sql).get(id);
      return row?.id===id?entry(row):undefined;
    }
    return db.prepare(sql).all().filter(row=>uuid.test(row.id)).map(row=>({
      ...entry(row),title:(row.title||'未命名对话').replace(/[\p{Cc}\p{Cf}]/gu,' ')
    }));
  }finally{db.close()}
}
export function available(role,id,home=homedir()){
  if(!['agy','codex'].includes(role)||typeof id!=='string'||!uuid.test(id))return;
  return query(role,home,id);
}
export function catalog(home=homedir()){
  return {codex:query('codex',home),agy:query('agy',home)};
}

// Only a hint: file events never establish that this specific chat is idle.
// Watch the DB and (when present) its WAL only during a foreground wait.
// Missing/coalesced events and file replacement fall back to the bounded timer.
export function observeSummary(onWrite,home=homedir()){
  const base=join(home,'.gemini/antigravity/conversation_summaries.db');
  const open=[];
  for(const path of [base,base+'-wal']){
    try{
      const w=watch(path,{persistent:false},onWrite);
      w.on('error',()=>w.close());
      open.push(w);
    }catch{} // No WAL or no watcher resources.
  }
  return ()=>{for(const w of open)w.close()};
}

// One consumer per pending wake. Coalesce unrelated writes, never poll faster
// than once per 100ms, and retain the original safety deadline.
export function idleHints(subscribe,signal){
  if(signal.aborted)return {next:async()=>false,dispose(){}};
  let pending,dirty=false,last=performance.now(),throttle=100;
  const close=subscribe?.(()=>{dirty=true;pending?.hint()});
  const stop=()=>{pending?.end(false);close?.()};
  signal.addEventListener('abort',stop,{once:true});
  return {
    next(ms){
      if(signal.aborted)return Promise.resolve(false);
      return new Promise(resolve=>{
        let hinted;
        const end=event=>{
          clearTimeout(timer);clearTimeout(hinted);
          pending=undefined;dirty=false;last=performance.now();
          // If the caller asks again the last signal did not yield an idle turn.
          throttle=event?Math.min(800,throttle*2):100;
          resolve(event);
        };
        const timer=setTimeout(()=>end(false),ms);
        const hint=()=>{hinted??=setTimeout(()=>end(true),Math.max(1,throttle-(performance.now()-last)))};
        pending={end,hint};
        if(dirty)hint();
      });
    },
    dispose(){
      signal.removeEventListener('abort',stop);
      if(!signal.aborted)stop();
    }
  };
}
