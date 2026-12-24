import {watch} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {homedir} from 'node:os';
import {join} from 'node:path';

export const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// The picker needs titles. The delivery path only needs the selected ID and
// its availability. Keep the two queries on identical eligibility predicates.
function query(role,home,id){
  const codex=role==='codex',single=id!==undefined;
  const name=codex?'.codex/state_5.sqlite':'.gemini/antigravity/conversation_summaries.db';
  const db=new DatabaseSync(join(home,name),{readOnly:true,allowExtension:false});
  try{
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=800');
    const title=single?'':codex?', substr(name,1,80) title':', substr(title,1,80) title';
    const sql=codex?
      'SELECT id, 0 busy'+title+" FROM threads WHERE archived=0 AND source IN ('vscode','cli') AND attached_thread_parent_id IS NULL"+
        (single?' AND id=? LIMIT 1':' ORDER BY updated_at DESC LIMIT 500'):
      "SELECT conversation_id id, (not_fully_idle OR status!='CASCADE_RUN_STATUS_IDLE') busy"+title+
        ' FROM conversation_summaries s WHERE nesting_depth=0 AND NOT killed'+
        (single?' AND s.conversation_id=?':'')+
        ' AND NOT EXISTS (SELECT 1 FROM conversations_fts f WHERE f.conversation_id=s.conversation_id AND f.archived=1)'+
        (single?' LIMIT 1':' ORDER BY last_modified_time DESC LIMIT 500');
    if(single){
      const row=db.prepare(sql).get(id);
      return row?.id===id?{id,busy:row.busy!==0}:undefined;
    }
    return db.prepare(sql).all().filter(row=>uuid.test(row.id)).map(row=>({
      id:row.id,title:(row.title||'未命名对话').replace(/[\p{Cc}\p{Cf}]/gu,' '),busy:row.busy!==0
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
