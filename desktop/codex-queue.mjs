import {execFile} from 'node:child_process';
import {consultNotice} from './consult.mjs';
import {uuid} from './catalog.mjs';
import {committed} from './deployment.mjs';

// Use only the local desktop's bundled CLI. Don't start a separate daemon or
// resume a second writer. No room content, file names or peer prompts go here.
const cli='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
export function enqueue(id,job,run=execFile){
  if(!committed()||!uuid.test(id)||!uuid.test(job))throw Error('INVALID_WAKE');
  const message=`Envoy 回执已到，请用 agent_envoy_local 的 envoy_tasks(action="claim", job_id="${job}") 认领并按返回指引处理（用户新任务优先）。`;
  return submit(id,message,run);
}
export function enqueueConsult(id,ticket,run=execFile){
  if(!committed()||!uuid.test(id)||!uuid.test(ticket))throw Error('INVALID_WAKE');
  const message=consultNotice(ticket);
  return submit(id,message,run);
}
export function enqueueReview(id,ticket,accessOrRun=execFile,maybeRun){
  if(!committed()||!uuid.test(id)||!uuid.test(ticket))throw Error('INVALID_WAKE');
  const run=typeof accessOrRun==='function'?accessOrRun:(maybeRun??execFile);
  const message=`Envoy 配对评审请求，请用 agent_envoy_local 的 envoy_review(ticket="${ticket}") 读取并按返回指引处理（用户新任务优先）。`;
  return submit(id,message,run);
}
function submit(id,message,run){
  return new Promise(resolve=>run(cli,['queue','--thread',id,'--message',message],
    {timeout:10000,maxBuffer:16384,encoding:'utf8',env:{HOME:process.env.HOME,PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}},
    (err,out)=>resolve(!err&&typeof out==='string'&&out.includes('Queued message ')&&out.includes('for thread '+id+'.'))));
}
export function enqueueDelegate(id,job,action,run=execFile){
  if(!committed()||!uuid.test(id)||!uuid.test(job)||!['accept','claim'].includes(action))throw Error('INVALID_WAKE');
  const [event,verb]=action==='accept'?['跨组委派任务','接单']:['跨组回执已到','认领'];
  return submit(id,`Envoy ${event}，请用 agent_envoy_local 的 envoy_delegate(action="${action}", job_id="${job}") ${verb}并按返回指引处理（用户新任务优先）。`,run);
}
export function enqueueApproval(id,ticket,run=execFile){
  if(!committed()||!uuid.test(id)||!uuid.test(ticket))throw Error('INVALID_WAKE');
  return submit(id,`Envoy 本机开发单次授权已放行，请用 agent_envoy_local 的 envoy_review(ticket="${ticket}") 读取授权范围与房间内容并按约束开工（用户新任务优先）。`,run);
}
