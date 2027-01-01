import {invalidateDelegates} from './delegates.mjs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import {normalizePeerAccess} from './access.mjs';
import {uuid} from './catalog.mjs';

export const roles=['codex','agy'];
export function ensure(condition,code){
  if(!condition)throw Error(code);
}
export const validId=id=>typeof id==='string'&&uuid.test(id);
const eq=(a,b)=>a.toLowerCase()===b.toLowerCase();
const unique=ids=>new Set(ids.map(id=>id.toLowerCase())).size===ids.length;
const privateFile=s=>s.isFile()&&s.nlink===1&&s.uid===process.getuid()&&!(s.mode&0o077);
function load(path){
  const stat=fs.lstatSync(path,{throwIfNoEntry:false});
  if(!stat)return;
  ensure(privateFile(stat)&&stat.size<=512*1024,'UNSAFE_PROFILES');
  return JSON.parse(fs.readFileSync(path,'utf8'));
}
function validName(name){
  return typeof name==='string'&&name.trim()===name&&name.length>0&&name.length<=48&&
    !/[\p{Cc}\p{Cf}]/u.test(name);
}
export function validateProfiles(groups){
  ensure(Array.isArray(groups)&&groups.length<=64,'PROFILE_LIMIT');
  const ids=[],names=[],keys=[];
  for(const p of groups){
    ensure(p&&validId(p.id)&&validId(p.key),'INVALID_PROFILE');
    ensure(p.lead===undefined||roles.includes(p.lead),'BAD_LEAD');
    ensure(p.reverse===undefined||typeof p.reverse==='boolean','INVALID_PROFILE');
    ensure(p.localPreview===undefined||typeof p.localPreview==='boolean','INVALID_PROFILE');
    ensure(p.localRepo===undefined||typeof p.localRepo==='boolean','INVALID_PROFILE');
    ensure(validName(p.name),'BAD_NAME');
    names.push(p.name.normalize('NFKC')); keys.push(p.id,p.key);
    for(const role of roles){
      const friends=p.helpers?.[role];
      ensure(validId(p[role])&&Array.isArray(friends)&&friends.every(validId),'BAD_MEMBER');
      ensure(friends.length<=32,'HELPER_LIMIT');
      ids.push(p[role],...friends);
    }
  }
  ensure(unique(ids),'CHAT_IN_USE');
  ensure(unique(names),'NAME_IN_USE');
  ensure(unique(keys),'DUPLICATE_KEY');
}
export function members(p,role){return [p[role],...p.helpers[role]]}
export function configuration(a,old){
  ensure(a.lead===undefined||roles.includes(a.lead),'BAD_LEAD');
  ensure(a.localPreview===undefined||typeof a.localPreview==='boolean','BAD_ACTION');
  ensure(a.localRepo===undefined||typeof a.localRepo==='boolean','BAD_ACTION');
  const change=!old||roles.some(role=>a[role]!==old[role]);
  const reverse=a.reverse!==undefined?a.reverse:(change?true:old?.reverse!==false);
  const {localPreview,localRepo}=normalizePeerAccess(old&&change ? undefined : {
    localPreview:a.localPreview??old?.localPreview,
    localRepo:a.localRepo??old?.localRepo
  });
  return {
    id:old?.id??randomUUID(), key:change?randomUUID():old.key,
    name:typeof a.name==='string'?a.name.trim():'',
    lead:a.lead===undefined?old?.lead??'codex':a.lead,
    codex:a.codex, agy:a.agy,
    helpers:{codex:a.helpers?.codex??[],agy:a.helpers?.agy??[]},
    ...(reverse===true?{}:{reverse}),
    localPreview,
    ...(localRepo?{localRepo:true}:{})
  };
}
export function validateSelection(p,list,old){
  for(const role of roles){
    const existing=old?members(old,role):[];
    for(const id of members(p,role)){
      if(!existing.includes(id))ensure(list[role]?.some(t=>t.id===id),'STALE_CHAT');
    }
  }
}
export function membership(groups,role,id){
  if(!roles.includes(role)||!validId(id))return;
  return groups.find(p=>members(p,role).some(t=>eq(t,id)));
}

// The panel owns this kernel lock from before its first read until exit.
// Offline writers hold the same lock across generation check and rename.
function lockRegistry(dir){
  const path=join(dir,'registry-lock.sqlite');
  try{fs.closeSync(fs.openSync(path,'wx',0o600))}catch(e){if(e.code!=='EEXIST')throw e}
  ensure(privateFile(fs.lstatSync(path)),'UNSAFE_LOCK');
  const db=new DatabaseSync(path,{allowExtension:false});
  try{db.exec('BEGIN IMMEDIATE');return db}
  catch(e){db.close();if(e.errcode===5)throw Error('REGISTRY_BUSY');throw e}
}

export function assertOffline(dir){
  lockRegistry(dir).close();
}

// The first write commits a complete new registry. The single-pair file remains
// intact for rollback. An empty registry must never resurrect that old selection.
export class Registry{
  recent=[];
  delegates=[];
  constructor(dir,{panel=false,existingOnly=false}={}){
    if(!existingOnly)fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const st=fs.lstatSync(dir);
    ensure(st.isDirectory()&&st.uid===process.getuid()&&!(st.mode&0o077),'UNSAFE_DIRECTORY');
    this.dir=dir;
    this.file=join(dir,'groups.json');
    if(panel)this.lock=lockRegistry(dir);
    try{this.#read(existingOnly)}catch(e){this.lock?.close();throw e}
  }
  releasePanelLock(){
    this.lock?.close();
    this.lock=undefined;
  }
  #read(existingOnly){
    const saved=load(this.file);
    if(saved!==undefined){
      ensure(saved?.version===1&&validId(saved.generation),'INVALID_PROFILES');
      validateProfiles(saved.groups);
      const recent=saved.recent??[];
      ensure(Array.isArray(recent)&&recent.every(id=>saved.groups.some(p=>p.id===id))&&unique(recent),'INVALID_PROFILES');
      this.delegates=saved.delegates===undefined?[]:saved.delegates;
      validateDelegates(saved.groups,this.delegates);
      this.groups=saved.groups.map(g=>({lead:'codex',...g}));this.generation=saved.generation;this.recent=recent;
    }else{
      ensure(!existingOnly,'PROFILES_CHANGED');
      const legacy=load(join(this.dir,'selection.json'));
      this.groups=legacy===undefined?[]:[{
        id:randomUUID(),name:'默认组合',lead:'codex',codex:legacy?.codex,agy:legacy?.agy,
        key:legacy?.key,helpers:{codex:[],agy:[]}
      }];
      validateProfiles(this.groups);
      if(this.groups.length)this.commit(this.groups);
    }
  }
  commit(groups,recent=[],delegates=this.delegates.filter(e=>groups.some(g=>g.id===e.from)&&groups.some(g=>g.id===e.to))){
    const lock=this.lock??lockRegistry(this.dir);
    try{this.#write(groups,recent,delegates)}finally{if(!this.lock)lock.close()}
  }
  #write(groups,recent,delegates){
    validateProfiles(groups);
    ensure(Array.isArray(recent)&&recent.every(id=>groups.some(p=>p.id===id))&&unique(recent),'INVALID_PROFILES');
    ensure(load(this.file)?.generation===this.generation,'PROFILES_CHANGED');
    validateDelegates(groups,delegates);
    const generation=randomUUID(),tmp=this.file+'.'+generation;
    const data=JSON.stringify({version:1,generation,groups,recent,delegates});
    ensure(Buffer.byteLength(data)<=512*1024,'PROFILE_LIMIT');
    const fd=fs.openSync(tmp,'wx',0o600);
    try{
      try{fs.writeFileSync(fd,data);fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
      invalidateDelegates(this.dir,groups,recent,delegates);
      fs.renameSync(tmp,this.file);
    }finally{fs.rmSync(tmp,{force:true})}
    this.delegates=delegates;
    this.generation=generation;this.groups=groups;this.recent=recent;
    const root=fs.openSync(this.dir,'r');
    try{fs.fsyncSync(root)}finally{fs.closeSync(root)}
  }
}

// Keep internal keys out of both previews and successful admin replies.
const publicBinding=p=>({
  id:p.id,name:p.name,lead:p.lead??'codex',codex:p.codex,agy:p.agy,helpers:p.helpers,
  peerAccess:normalizePeerAccess(p),reverse:p.reverse!==false
});
const configured=groups=>groups.some(g=>roles.some(role=>g.helpers[role].length));
export function memberGroup(groups,target){
  ensure(typeof target==='string'&&target.trim(),'BAD_GROUP');
  const exact=groups.find(g=>eq(g.id,target));
  if(exact)return exact;
  const normalize=s=>s.normalize('NFKC').toLowerCase();
  const matches=groups.filter(g=>normalize(g.name)===normalize(target));
  ensure(matches.length,'BAD_GROUP');
  ensure(matches.length===1,'AMBIGUOUS_GROUP');
  return matches[0];
}

export function planMembers(registry,a,list,active=false,lookup){
  const {groups,recent}=registry;
  const g=memberGroup(groups,a.group);
  const {action,side,chat}=a;
  ensure(['list','add','remove','replace'].includes(action),'BAD_ACTION');
  for(const key of ['dryRun','noStart','oldMainAsHelper','localPreview','localRepo','noReverse'])
    ensure(a[key]===undefined||typeof a[key]==='boolean','BAD_ACTION');
  let entry=g;
  if(action!=='list'){
    ensure(roles.includes(side)&&validId(chat),'BAD_MEMBER');
    const helpers=g.helpers[side],included=helpers.some(id=>eq(id,chat));
    const same=action==='replace'?eq(g[side],chat):action==='add'?included:!included;
    const owned=action==='replace'?same:included;
    if(!owned)ensure(!roles.some(role=>membership(groups,role,chat)),'CHAT_IN_USE');
    const catalog=action==='remove'&&(same||!active||a.noStart)?{}:list();
    // The picker is capped. An exact eligible UUID can predate its last 500 rows.
    const find=(role,uuid)=>{
      const match=catalog[role]?.find(row=>eq(row.id,uuid))??lookup?.(role,uuid);
      if(match&&!catalog[role].includes(match))catalog[role]=[...catalog[role],match];
      return match?.id;
    };
    // A saved helper may have been archived or deleted from the host.
    const id=action==='remove'?chat:find(side,chat);
    if(action!=='remove')ensure(id,'STALE_CHAT');
    if(!same){
      const updated={...g.helpers};
      if(action==='replace'){
        if(a.oldMainAsHelper){
          ensure(find(side,g[side]),'STALE_CHAT');
          updated[side]=[...new Set([...helpers,g[side]])];
        }
        entry=configuration({...g,[side]:id,helpers:updated,reverse:!a.noReverse},g);
        if(a.localPreview!==undefined)entry.localPreview=a.localPreview;
        if(a.localRepo)entry.localRepo=true;
      }else{
        updated[side]=action==='add'?[...helpers,id]:helpers.filter(x=>!eq(x,id));
        entry={...g,helpers:updated};
      }
      validateSelection(entry,catalog,g);
      if(active&&!a.noStart)ensure(roles.every(r=>find(r,entry[r])),'STALE_CHAT');
    }
  }
  const changed=entry!==g;
  const next=groups.map(row=>row===g?entry:row);
  validateProfiles(next);
  const queued=recent.includes(g.id);
  const remember=changed&&a.noStart?recent.filter(id=>id!==g.id):recent;
  const keyRotated=g.key!==entry.key;
  return {entry,next,remember,result:{
    changed,noop:!changed,dryRun:!!a.dryRun,before:publicBinding(g),after:publicBinding(entry),
    keyRotated,...(keyRotated?{rooms:'Old rooms stay with the previous key and will not migrate.'}:{}),
    activeBefore:active,activeAfter:active&&(!changed||!a.noStart),
    autoRestoreBefore:queued,autoRestoreAfter:remember.includes(g.id),
    configuredBefore:configured(groups),configuredAfter:configured(next),blockers:[]
  }};
}

function validateDelegates(groups,edges){
  const ids=new Set(groups.map(g=>g.id)),seen=new Set();
  ensure(Array.isArray(edges),'INVALID_DELEGATES');
  for(const edge of edges){
    ensure(edge&&Object.keys(edge).length===2&&ids.has(edge.from)&&ids.has(edge.to)&&edge.from!==edge.to,'INVALID_DELEGATES');
    const key=edge.from+edge.to;
    ensure(!seen.has(key),'INVALID_DELEGATES');
    seen.add(key);
  }
}
export function editDelegates(registry,{action,group,from,to,dryRun=false}){
  const {groups,recent,delegates=[]}=registry;
  ensure(typeof dryRun==='boolean'&&['allow','revoke','list'].includes(action),'BAD_ACTION');
  let next=delegates;
  if(action!=='list'){
    const edge={from:memberGroup(groups,from).id,to:memberGroup(groups,to).id};
    ensure(edge.from!==edge.to,'BAD_GROUP');
    const match=e=>e.from===edge.from&&e.to===edge.to;
    if(action==='allow'&&!delegates.some(match))next=[...delegates,edge];
    if(action==='revoke'&&delegates.some(match))next=delegates.filter(e=>!match(e));
  }
  const changed=next!==delegates;
  const id=group===undefined?null:memberGroup(groups,group).id;
  if(changed&&!dryRun)registry.commit(groups,recent,next);
  return {changed,noop:!changed,dryRun,applied:changed&&!dryRun,configured:!!(dryRun?delegates:next).length||groups.some(g=>g.helpers?.codex?.length),
    delegates:id?next.filter(e=>e.from===id||e.to===id):next};
}
