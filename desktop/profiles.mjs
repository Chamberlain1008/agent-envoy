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
  constructor(dir,{panel=false}={}){
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const st=fs.lstatSync(dir);
    ensure(st.isDirectory()&&st.uid===process.getuid()&&!(st.mode&0o077),'UNSAFE_DIRECTORY');
    this.dir=dir;
    this.file=join(dir,'groups.json');
    if(panel)this.lock=lockRegistry(dir);
    try{this.#read()}catch(e){this.lock?.close();throw e}
  }
  releasePanelLock(){
    this.lock?.close();
    this.lock=undefined;
  }
  #read(){
    const saved=load(this.file);
    if(saved!==undefined){
      ensure(saved?.version===1&&validId(saved.generation),'INVALID_PROFILES');
      validateProfiles(saved.groups);
      const recent=saved.recent??[];
      ensure(Array.isArray(recent)&&recent.every(id=>saved.groups.some(p=>p.id===id))&&unique(recent),'INVALID_PROFILES');
      this.groups=saved.groups;this.generation=saved.generation;this.recent=recent;
    }else{
      const legacy=load(join(this.dir,'selection.json'));
      this.groups=legacy===undefined?[]:[{
        id:randomUUID(),name:'默认组合',codex:legacy?.codex,agy:legacy?.agy,
        key:legacy?.key,helpers:{codex:[],agy:[]}
      }];
      validateProfiles(this.groups);
      if(this.groups.length)this.commit(this.groups);
    }
  }
  commit(groups,recent=[]){
    const lock=this.lock??lockRegistry(this.dir);
    try{this.#write(groups,recent)}finally{if(!this.lock)lock.close()}
  }
  #write(groups,recent){
    validateProfiles(groups);
    ensure(Array.isArray(recent)&&recent.every(id=>groups.some(p=>p.id===id))&&unique(recent),'INVALID_PROFILES');
    ensure(load(this.file)?.generation===this.generation,'PROFILES_CHANGED');
    const generation=randomUUID(),tmp=this.file+'.'+generation;
    const fd=fs.openSync(tmp,'wx',0o600);
    try{
      fs.writeFileSync(fd,JSON.stringify({version:1,generation,groups,recent}));
      fs.fsyncSync(fd);
    }finally{fs.closeSync(fd)}
    fs.renameSync(tmp,this.file);
    this.generation=generation;this.groups=groups;this.recent=recent;
    const root=fs.openSync(this.dir,'r');
    try{fs.fsyncSync(root)}finally{fs.closeSync(root)}
  }
}
