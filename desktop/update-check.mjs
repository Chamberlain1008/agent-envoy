import {lstat,readFile,writeFile,rename,unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';

const endpoint='https://api.github.com/repos/Chamberlain1008/agent-envoy/releases/latest';
const command='npx -y github:Chamberlain1008/agent-envoy desktop upgrade --yes';
const limit=64*1024;
const valid=v=>typeof v==='string'&&/^v?\d+\.\d+\.\d+$/.test(v);
export function compareSemver(a,b){
  if(!valid(a)||!valid(b))return null;
  const parts=v=>v.replace(/^v/,'').split('.').map(BigInt);
  const x=parts(a),y=parts(b);
  for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]>y[i]?1:-1;
  return 0;
}
export const isNewerVersion=(latest,current)=>compareSemver(latest,current)===1;

function release(version,url){
  if(!valid(version)||typeof url!=='string'||
    !/^https:\/\/github\.com\/Chamberlain1008\/agent-envoy\/releases\/(?:tag\/)?[\w.-]+$/.test(url)||
    new URL(url).href!==url)return null;
  return {latestVersion:version.replace(/^v/,''),releaseUrl:url};
}
export function updateNotice(current,value){
  const safe=release(value?.latestVersion,value?.releaseUrl);
  return safe&&isNewerVersion(safe.latestVersion,current)?{...safe,upgradeCommand:command}:null;
}
export async function readUpdateCache(stateDir){
  try{
    const path=join(stateDir,'update-check.json');
    const s=await lstat(path);
    if(!s.isFile()||s.size>limit||s.nlink!==1)return null;
    const {checkedAt,latestVersion,releaseUrl}=JSON.parse(await readFile(path,'utf8'));
    const safe=release(latestVersion,releaseUrl);
    if(safe&&Number.isFinite(checkedAt))return {checkedAt,...safe};
  }catch{}
  return null;
}
async function latest(fetcher,current,signal){
  const response=await fetcher(endpoint,{signal,redirect:'error',credentials:'omit',
    headers:{Accept:'application/vnd.github+json','User-Agent':'agent-envoy/'+current}});
  if(response.status!==200||Number(response.headers?.get('content-length'))>limit)return null;
  const chunks=[];
  let size=0;
  for await(const chunk of response.body){
    size+=chunk.byteLength;
    if(size>limit)return null;
    chunks.push(chunk);
  }
  const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return release(data.tag_name,data.html_url);
}
export async function checkForUpdate({currentVersion,stateDir,env=process.env,fetcher=globalThis.fetch,
  now=Date.now,ttlMs=12*60*60*1000}){
  if(env.ENVOY_NO_UPDATE_CHECK==='1'||!valid(currentVersion))return null;
  const cached=await readUpdateCache(stateDir);
  const controller=new AbortController();
  let timer;
  try{
    const checkedAt=typeof now==='function'?now():now;
    if(cached&&checkedAt>=cached.checkedAt&&checkedAt-cached.checkedAt<ttlMs)return cached;
    const timeout=new Promise(resolve=>{
      timer=setTimeout(()=>{controller.abort();resolve(null)},4000);
    });
    const result=await Promise.race([latest(fetcher,currentVersion,controller.signal),timeout]);
    if(!result)return cached;
    const record={checkedAt,...result};
    const path=join(stateDir,'update-check.json'),tmp=path+'-'+randomUUID();
    try{
      await writeFile(tmp,JSON.stringify(record),{mode:0o600,flag:'wx'});
      await rename(tmp,path);
    }catch{await unlink(tmp).catch(()=>{})}
    return record;
  }catch{return cached}
  finally{clearTimeout(timer);controller.abort()}
}
