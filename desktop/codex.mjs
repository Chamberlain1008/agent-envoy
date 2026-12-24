// Fallback for Codex builds that omit the thread ID on MCP calls.
import {call} from './client.mjs';
import {readRequest} from './limits.mjs';
let out;
try{
  const request=await readRequest(process.stdin);
  out=await call('codex',process.env.CODEX_THREAD_ID,{detail:'lean',...request});
}catch(e){
  const status=['TOO_LARGE','INVALID_JSON','PANEL_OFFLINE','INVALID_RESPONSE','INSTALL_INCOMPLETE'].includes(e.message)?e.message:'UNAVAILABLE';
  out={isError:true,status};
}
console.log(JSON.stringify(out));
if(out.isError)process.exitCode=1;
