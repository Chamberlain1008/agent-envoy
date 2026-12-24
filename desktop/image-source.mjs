// Only the sender opens local files. A peer cannot supply a source path in a
// room or use a read tool to open files. The outbox is a deliberate allowlist.
import {constants as c} from 'node:fs';
import {open,mkdtemp,rm,writeFile,lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {raster,dimensions,maxImage} from './images.mjs';

const sips=args=>promisify(execFile)('/usr/bin/sips',args,{timeout:12000,maxBuffer:16384});
async function snapshot(path,limit){
  const f=await open(path,c.O_RDONLY|c.O_NOFOLLOW|c.O_NONBLOCK);
  try{
    const st=await f.stat();
    if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||!st.size)throw Error('INVALID_IMAGE');
    if(st.size>limit)throw Error('IMAGE_TOO_LARGE');
    const buf=Buffer.alloc(st.size);
    if((await f.read(buf,0,buf.length,0)).bytesRead!==st.size)throw Error('INVALID_IMAGE');
    return buf;
  }finally{await f.close()}
}
export const defaultMaxImageEdge=1600;
export async function loadImage(base,name,{fullRes=false,maxEdge=defaultMaxImageEdge}={}){
  if(!Number.isInteger(maxEdge)||maxEdge<=0)throw Error('INVALID_MAX_EDGE');
  if(typeof name!=='string'||!/^[-\p{L}\p{N}_. ()]{1,160}\.(png|jpe?g|webp)$/iu.test(name))
    throw Error('INVALID_IMAGE_NAME');
  const dir=join(base,'outbox');
  for(const folder of [base,dir]){
    const st=await lstat(folder);
    if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077))throw Error('PRIVATE_DIRECTORY_REQUIRED');
  }
  const raw=await snapshot(join(dir,name),16*1024*1024);
  const header=raw.toString('hex',0,12);
  if(!/^(89504e470d0a1a0a|ffd8ff|52494646.{8}57454250)/.test(header))throw Error('INVALID_IMAGE');
  const tmp=await mkdtemp(join(tmpdir(),'envoy-image-'));
  try{
    const input=join(tmp,'src'),output=join(tmp,'raster.png');
    await writeFile(input,raw,{mode:0o600,flag:'wx'});
    const {stdout}=await sips(['-g','pixelWidth','-g','pixelHeight',input]);
    const width=Number(stdout.match(/pixelWidth:\s*(\d+)/)?.[1]);
    const height=Number(stdout.match(/pixelHeight:\s*(\d+)/)?.[1]);
    dimensions(width,height);
    const resize=fullRes!==true&&Math.max(width,height)>maxEdge?['-Z',String(maxEdge)]:[];
    const color=['-m','/System/Library/ColorSync/Profiles/sRGB Profile.icc'];
    await sips([...color,...orient(raw),...resize,'-s','format','png',input,'--out',output]);
    return raster(await snapshot(output,maxImage+1024*1024)).bytes.toString('base64');
  }finally{await rm(tmp,{recursive:true,force:true})}
}

// macOS sips does not reliably materialize a phone's JPEG orientation.
// Read just the primary IFD's inline orientation. Ignore malformed offsets.
function orient(buf){
  if(buf.readUInt16BE(0)!==0xffd8)return [];
  for(let i=2;i+4<=buf.length&&buf[i]===255;){
    const tag=buf[i+1],size=buf.readUInt16BE(i+2),end=i+2+size;
    if(size<2||end>buf.length||tag===0xda||tag===0xd9)break;
    if(tag===0xe1&&size>=16&&buf.toString('latin1',i+4,i+10)==='Exif\0\0'){
      const t=buf.subarray(i+10,end);
      const le=t.readUInt16BE()===0x4949;
      if(!le&&t.readUInt16BE()!==0x4d4d)break;
      const u16=p=>le?t.readUInt16LE(p):t.readUInt16BE(p);
      const start=le?t.readUInt32LE(4):t.readUInt32BE(4);
      if(u16(2)!==42||start<8||start+2>t.length)break;
      for(let j=0,p=start+2;j<u16(start)&&p+12<=t.length;j++,p+=12){
        if(u16(p)!==274||u16(p+2)!==3||(le?t.readUInt32LE(p+4):t.readUInt32BE(p+4))!==1)continue;
        return ({2:['-f','horizontal'],3:['-r','180'],4:['-f','vertical'],
          5:['-r','90','-f','horizontal'],6:['-r','90'],
          7:['-r','90','-f','vertical'],8:['-r','270']})[u16(p+8)]??[];
      }
    }
    i=end;
  }
  return [];
}
