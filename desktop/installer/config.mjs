import {parse} from 'smol-toml';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
export const configNames=['.codex/config.toml','.gemini/config/mcp_config.json','.gemini/config/sidecars/envoy-pair/sidecar.json'];
const key='agent_envoy_local';
const obj=v=>v&&typeof v==='object'&&!Array.isArray(v);
const ensure=(v,msg='CONFIG_FORMAT')=>{if(!v)throw Error(msg)};

// Locate object boundaries without reformatting unrelated host configuration.
// Reject duplicate keys, including escaped spellings. JSON.parse checks syntax first.
function locate(text,spans=[]){
  let pos=0,insert;
  const skip=()=>{while(/\s/.test(text[pos]||''))pos++};
  const str=()=>{
    const begin=pos++;
    while(pos<text.length&&text[pos]!=='"'){if(text[pos]==='\\')pos++;pos++}
    return JSON.parse(text.slice(begin,++pos));
  };
  function value(target=false,depth=0){
    ensure(depth<100);
    skip();
    const ch=text[pos];
    if(ch==='"'){str();return}
    if(ch!=='{'&&ch!=='['){while(pos<text.length&&!/[\s,\]}]/.test(text[pos]))pos++;return}
    const object=ch==='{',end=object?'}':']',seen=new Set();
    pos++;skip();
    if(target)insert=pos;
    let prev;
    while(text[pos]!==end){
      const start=pos;
      let k;
      if(object){
        k=str();ensure(!seen.has(k),'DUPLICATE_JSON_KEY');seen.add(k);skip();pos++;
      }
      value(depth===0&&k==='mcpServers',depth+1);
      const after=pos;
      skip();
      if(target&&k===key)spans.push(text[pos]===','?[start,pos+1]:[prev??start,after]);
      if(text[pos]===','){prev=pos;pos++;skip()}
    }
    pos++;
  }
  value();
  return insert;
}
export function configure(old,dest,node=process.execPath){
  ensure(old[2]===null,'SIDECAR_EXISTS');
  const toml=old[0]??'',json=old[1]??'{}';
  const c=parse(toml),a=JSON.parse(json);
  ensure(obj(a)&&(!Object.hasOwn(a,'mcpServers')||obj(a.mcpServers)));
  ensure(!Object.hasOwn(c,'mcp_servers')||obj(c.mcp_servers));
  ensure(!Object.hasOwn(c.mcp_servers??{},key)&&!Object.hasOwn(a.mcpServers??{},key),'MCP_EXISTS');
  const mcp=join(dest,'desktop/mcp.mjs');
  const spec=role=>({command:node,args:[mcp,role]});
  const block='\n[mcp_servers.'+key+']\ncommand = '+JSON.stringify(node)+'\nargs = '+JSON.stringify(spec('codex').args)+'\n';
  const nextC=toml+block;
  (c.mcp_servers??={})[key]=spec('codex');
  ensure(isDeepStrictEqual(parse(nextC),c),'TOML_MERGE');
  const offset=locate(json)??json.indexOf('{')+1;
  const add=a.mcpServers?{[key]:spec('agy')}:{mcpServers:{[key]:spec('agy')}};
  const insert=JSON.stringify(add).slice(1,-1)+(Object.keys(a.mcpServers??a).length?',':'');
  const nextA=json.slice(0,offset)+insert+json.slice(offset);
  (a.mcpServers??={})[key]=spec('agy');
  ensure(isDeepStrictEqual(JSON.parse(nextA),a),'JSON_MERGE');
  return [nextC,nextA,JSON.stringify({display_name:'Envoy · 本机协作',
    description:'本机面板 http://127.0.0.1:48773/ ，每次启动后需手动开始协作。',
    command:node,args:[join(dest,'desktop/panel.mjs')],restart_policy:'never'},null,2)+'\n'];
}

// Uninstall only a known registration. Validate the remaining document by parsing it again.
export function detach(i,current,original,expected){
  ensure(i<2&&current!==null,'MANUAL_RESTORE');
  const toml=i===0,field=toml?'mcp_servers':'mcpServers',decode=toml?parse:JSON.parse;
  const obj=decode(current);
  ensure(isDeepStrictEqual(obj[field]?.[key],decode(expected)[field][key]));
  delete obj[field][key];
  let next;
  if(toml){
    const lines=current.split(/(?<=\n)/);
    const begin=lines.findIndex(line=>/^\s*\[mcp_servers\.agent_envoy_local\]\s*(?:#.*)?\s*$/.test(line));
    ensure(begin>=0);
    const keep=lines.slice(0,begin);
    // Preserve comments when a host pretty-prints the args array across lines.
    const comments=line=>{
      const outside=line.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g,v=>' '.repeat(v.length));
      const comment=outside.indexOf('#');
      if(comment>=0)keep.push(line.slice(comment));
    };
    comments(lines[begin]);
    for(let j=begin+1;j<lines.length;j++){
      if(/^\s*\[/.test(lines[j])){keep.push(...lines.slice(j));break}
      if(!/^\s*(?:command|args)\s*=/.test(lines[j])){keep.push(lines[j]);continue}
      let assignment='';
      for(;;){
        const line=lines[j];
        ensure(line!==undefined&&!line.includes('"""')&&!line.includes("'''")&&assignment.length<8192,'UNSAFE_MERGE');
        comments(line);
        assignment+=line;
        try{parse(assignment);break}catch{j++}
      }
    }
    next=keep.join('');
    if(!Object.keys(obj[field]).length&&!Object.hasOwn(decode(original??''),field))delete obj[field];
  }else{
    const spans=[];locate(current,spans);
    ensure(spans.length===1);
    const [start,end]=spans[0];
    next=current.slice(0,start)+current.slice(end);
  }
  ensure(isDeepStrictEqual(decode(next),obj),'UNSAFE_MERGE');
  return next;
}
