import fs from 'node:fs';
import {join,dirname,relative,isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:net';
import {DatabaseSync} from 'node:sqlite';
import {configure,configNames,detach} from './config.mjs';
import {tree,hash} from './integrity.mjs';
import {localize} from './icons.mjs';
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const stat=p=>fs.lstatSync(p,{throwIfNoEntry:false});
const digest=s=>s===null?null:hash(s);
const privateMode=0o700;
function syncDir(path){
  const fd=fs.openSync(path,'r');
  try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
}
function put(p,data,mode=0o600,guard=()=>{},createOnly=false){
  const tmp=p+'.tmp-'+randomUUID();
  const fd=fs.openSync(tmp,'wx',mode);
  try{
    try{fs.writeFileSync(fd,data);fs.fchmodSync(fd,mode);fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
    guard();
    if(createOnly)fs.linkSync(tmp,p);else fs.renameSync(tmp,p);
    syncDir(dirname(p));
  }finally{if(stat(tmp))fs.unlinkSync(tmp)}
}
export function panelPort(env=process.env){
  const raw=env?.ENVOY_PANEL_PORT;
  if(raw===undefined||raw==='')return 48773;
  check(/^\d+$/.test(String(raw)),'INVALID_PORT');
  const n=Number(raw);
  check(Number.isInteger(n)&&n>=0&&n<=65535,'INVALID_PORT');
  return n;
}
export async function freePort(port=panelPort()){
  check(Number.isInteger(port)&&port>=0&&port<=65535,'INVALID_PORT');
  return new Promise(resolve=>{
    const s=createServer(c=>c.destroy());
    s.once('error',()=>resolve(false));
    s.listen(port,'127.0.0.1',()=>s.close(()=>resolve(true)));
  });
}
export function manager(home,base,{checkpoint=()=>{},available=freePort}={}){
  const store=join(home,'.local/state/envoy-install-v1'),journal=join(store,'transaction.json');
  const dest=join(home,'.local/share/envoy-desktop-v1'),ready=join(dest,'READY');
  const targets=configNames.map(n=>join(home,n)),lock=join(store,'lock.sqlite');
  const payload=join(base,'payload');
  function dir(p,create=false){
    const rel=relative(home,p);
    check(!rel.startsWith('..')&&!isAbsolute(rel),'UNSAFE_PATH');
    let here=home;
    for(const part of rel.split('/')){
      here=join(here,part);
      if(!stat(here)){
        if(!create)return false;
        fs.mkdirSync(here,{mode:privateMode});
      }
      const s=stat(here);
      check(s.isDirectory()&&s.uid===process.getuid()&&!(s.mode&0o022),'UNSAFE_PARENT');
    }
    return true;
  }
  function read(p){
    if(!dir(dirname(p)))return null;
    const s=stat(p);
    if(!s)return null;
    check(s.isFile()&&s.nlink===1&&s.uid===process.getuid()&&s.size<=4*1024*1024,'UNSAFE_FILE');
    const data=fs.readFileSync(p),str=data.toString('utf8');
    check(Buffer.from(str).equals(data),'CONFIG_ENCODING');
    return str;
  }
  function state(){
    const j=read(journal);
    if(j===null)return null;
    const tx=JSON.parse(j);
    check(/^[a-f0-9]{12}$/.test(tx.id)&&Array.isArray(tx.files)&&tx.files.length===3,'INVALID_STATE');
    return tx;
  }
  const archive=t=>join(store,t.id);
  const save=t=>put(journal,JSON.stringify(t));
  function locked(fn){
    dir(store,true);
    check(!(stat(store).mode&0o077),'PRIVATE_STATE_REQUIRED');
    if(!stat(lock)){
      try{fs.closeSync(fs.openSync(lock,'wx',0o600))}catch(e){if(e.code!=='EEXIST')throw e}
    }
    const s=stat(lock);
    check(s.isFile()&&s.nlink===1&&s.uid===process.getuid()&&!(s.mode&0o077),'UNSAFE_LOCK');
    // A kernel-backed lock is released even on SIGKILL. Never infer liveness from a PID file.
    const db=new DatabaseSync(lock,{allowExtension:false});
    try{
      try{db.exec('BEGIN EXCLUSIVE')}catch(e){throw Error(e.errcode===5||e.errcode===6?'LOCKED':'INVALID_LOCK_DB')}
      return fn();
    }finally{db.close()}
  }
  function write(i,from,to,mode){
    const p=targets[i];
    dir(dirname(p),true);
    const guard=()=>check(digest(read(p))===from,'CONFIG_CHANGED_'+i);
    if(to===null){guard();fs.unlinkSync(p);syncDir(dirname(p))}
    else put(p,to,mode,guard,from===null);
  }
  function volume(p){
    while(!stat(p))p=dirname(p);
    return stat(p).dev;
  }
  function plan(){
    const old=targets.map(read);
    check(!stat(dest)&&!stat(dirname(targets[2])),'EXISTING_INSTALLATION');
    check(!stat(join(home,'.local/state/envoy-pair/bridge.sock')),'LEGACY_PAIR');
    for(const p of [store,dirname(dest),...targets.map(dirname)]){
      let parent=p;
      while(!stat(parent))parent=dirname(parent);
      dir(parent);fs.accessSync(parent,fs.constants.W_OK|fs.constants.X_OK);
    }
    check(volume(store)===volume(dirname(dest)),'DIFFERENT_VOLUMES');
    const next=configure(old,dest);
    return {old,next,files:old.map((s,i)=>({before:digest(s),after:hash(next[i]),mode:stat(targets[i])?.mode&0o777||0o600}))};
  }
  function inspect(){
    const tx=state();
    if(!tx){plan();return 'NEW'}
    if(tx.phase!=='installed'||read(ready)===null)return 'RECOVERY_REQUIRED';
    check(read(ready)===tx.id,'INCOMPLETE');
    preflight(tx,true);
    check(tree(dest,true)===tx.installedHash,'RUNTIME_DRIFT');
    check(tx.payload===tree(payload),'OTHER_VERSION');
    return 'INSTALLED';
  }
  function preflight(tx,inspectOnly=false){
    check(volume(store)===volume(dirname(dest)),'DIFFERENT_VOLUMES');
    const conflicts=[],ops=[];
    for(const i of [2,1,0]){
      try{
        const f=tx.files[i],raw=read(targets[i]),from=digest(raw);
        const prev=f.before===null?null:read(join(archive(tx),'before-'+i));
        check(digest(prev)===f.before,'BACKUP_CHANGED');
        if(!inspectOnly&&(from===f.before||from===tx.restored?.[i]))continue;
        let value=prev;
        if(from!==f.after){
          check(i<2&&typeof tx.node==='string'&&(tx.phase==='installed'||
            (tx.phase==='recovery'&&tx.restoreFrom?.[i]===from)),'DRIFT');
          const expected=configure(i===0?[prev,null,null]:[null,prev,null],dest,tx.node)[i];
          check(hash(expected)===f.after,'DRIFT');
          value=detach(i,raw,prev,expected);
          if(tx.phase==='recovery')check(digest(value)===tx.restored[i],'DRIFT');
        }
        ops.push({i,from,value,mode:stat(targets[i]).mode&0o777});
      }catch{conflicts.push(i)}
    }
    check(!conflicts.length,'MANUAL_RESTORE_'+conflicts.join('_'));
    return ops;
  }
  function undo(tx){
    const backup=archive(tx),ops=preflight(tx);
    if(stat(dest))check(dir(dest)&&read(join(dest,'INSTALL_ID'))===tx.id,'FOREIGN_RUNTIME');
    const marker=read(ready);
    check(marker===null||marker===tx.id,'FOREIGN_RUNTIME');
    tx.restored??={};
    tx.restoreFrom??={};
    for(const op of ops){
      tx.restored[op.i]=digest(op.value);
      tx.restoreFrom[op.i]=op.from;
    }
    tx.phase='recovery';save(tx);
    if(marker!==null){fs.unlinkSync(ready);syncDir(dest)}
    for(const op of ops){
      write(op.i,op.from,op.value,op.mode);
      checkpoint('undo-'+op.i);
    }
    if(stat(dest)){
      check(dir(dest)&&read(join(dest,'INSTALL_ID'))===tx.id,'FOREIGN_RUNTIME');
      // Preserve even a manually modified runtime; never recursively delete a user tree.
      fs.renameSync(dest,join(backup,'disabled-runtime'));syncDir(dirname(dest));
    }
    const side=dirname(targets[2]);
    if(dir(side)&&fs.readdirSync(side).length===0)fs.rmdirSync(side);
    fs.renameSync(journal,join(backup,'closed.json'));syncDir(store);
  }
  function personalize(stage,id){
    const module=join(stage,'desktop/deployment.mjs'),page=join(stage,'desktop/index.html');
    const code=read(module);
    check(code.includes('const generation=null;'),'RUNTIME_UNSUPPORTED');
    put(module,code.replace('const generation=null;','const generation="'+id+'";'));
    put(page,localize(read(page)));
  }
  // Serialize with install/remove. Move the old dependencies into the backup
  // on the same volume, without making another copy of node_modules.
  function upgrade(runtime,generation){
    return locked(()=>{
      const tx=state();
      check(dir(join(runtime,'desktop')),'MISSING_RUNTIME');
      check(generation?runtime===dest&&tx?.phase==='installed'&&tx.id===generation&&
        read(ready)===generation&&read(join(dest,'INSTALL_ID'))===generation:
        !tx&&!stat(dest)&&runtime===join(home,'.local/share/envoy-desktop'),'STATE_CHANGED');
      check(volume(store)===volume(runtime),'DIFFERENT_VOLUMES');
      const backup=fs.mkdtempSync(join(store,'upgrade-'+Date.now()+'-'));
      const preservePage=!tx&&stat(join(runtime,'desktop/index.html'));
      const entries=fs.readdirSync(join(payload,'desktop'))
        .filter(f=>!preservePage||f!=='index.html').map(f=>join('desktop',f));
      entries.push('dist');
      if(tx){
        put(join(backup,'transaction.json'),JSON.stringify(tx));
        // A forced refresh through an installed shim already has the
        // generation and localized HTML. Keep its original package digest.
        const code=read(join(payload,'desktop/deployment.mjs'));
        if(!code.includes('const generation="'+generation+'";')){
          tx.payload=tree(payload);
          personalize(payload,generation);
        }
        entries.push('node_modules','SKILL.md','package.json');
      }else{
        for(const f of ['package.json','node_modules'])if(!stat(join(runtime,f)))entries.push(f);
      }
      fs.mkdirSync(join(backup,'desktop'),{mode:privateMode});
      const moved=[];
      try{
        for(const entry of entries){
          const old=join(runtime,entry),saved=join(backup,entry),next=join(payload,entry);
          if(stat(old))fs.renameSync(old,saved);
          moved.push({old,saved,next});
          fs.renameSync(next,old);
        }
        if(tx){
          tx.installedHash=tree(dest,true);
          save(tx);
        }
        return backup;
      }catch(error){
        for(const {old,saved,next} of moved.reverse()){
          if(stat(old))fs.renameSync(old,next);
          if(stat(saved))fs.renameSync(saved,old);
        }
        throw error;
      }
    });
  }
  async function install(confirm){
    const current=inspect();
    if(current==='INSTALLED')return 'UNCHANGED';
    check(current==='NEW','RECOVERY_REQUIRED');
    const snapshot=plan();
    check(await available(),'PORT_BUSY');
    if(!await confirm())return 'CANCELLED';
    return locked(()=>{
      check(!state(),'LOCKED');
      const {old,next,files}=plan();
      check(JSON.stringify(files)===JSON.stringify(snapshot.files),'CONFIG_CHANGED');
      const tx={id:randomUUID().replaceAll('-','').slice(0,12),phase:'installing',node:process.execPath,files,payload:tree(payload)};
      const backup=archive(tx),stage=join(backup,'stage');
      fs.mkdirSync(backup,{mode:privateMode});
      old.forEach((s,i)=>{if(s!==null)put(join(backup,'before-'+i),s)});
      dir(dirname(dest),true);
      fs.cpSync(payload,stage,{recursive:true,errorOnExist:true,force:false});
      fs.chmodSync(stage,privateMode);
      check(tree(stage)===tx.payload,'COPY_CHANGED');
      personalize(stage,tx.id);
      put(join(stage,'INSTALL_ID'),tx.id);
      save(tx);
      try{
        check(!stat(dest),'EXISTING_INSTALLATION');
        fs.renameSync(stage,dest);syncDir(dirname(dest));
        checkpoint('runtime');
        for(const i of [0,1,2]){
          write(i,files[i].before,next[i],files[i].mode);
          checkpoint(i);
        }
        check(files.every((f,i)=>digest(read(targets[i]))===f.after),'CONFIG_CHANGED');
        tx.installedHash=tree(dest,true);
        tx.phase='installed';save(tx);
        checkpoint('commit');
        // Publish the activation flag last, after durable registration and journal writes.
        put(ready,tx.id,0o600,()=>{
          check(files.every((f,i)=>digest(read(targets[i]))===f.after),'CONFIG_CHANGED');
        },true);
        return 'INSTALLED';
      }catch(e){undo(tx);throw e}
    });
  }
  async function remove(confirm,recover=false){
    const tx=state();
    if(!tx)return 'ABSENT';
    check(!recover||tx.phase!=='installed'||read(ready)===null,'ALREADY_INSTALLED');
    check(await available(),'STOP_SIDECAR');
    if(!await confirm())return 'CANCELLED';
    return locked(()=>{
      check(JSON.stringify(state())===JSON.stringify(tx),'STATE_CHANGED');
      undo(tx);
      return recover?'RECOVERED':'REMOVED';
    });
  }
  return {inspect,install,upgrade,remove,state,targets,dest,store};
}
