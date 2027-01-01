import fs from 'node:fs';
import {join,resolve} from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline/promises';
import {verifyBundle} from './integrity.mjs';
import {manager,freePort,panelPort} from './manage.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),home=homedir();
process.umask(0o077);
async function confirm(autoYes=false){
  if(autoYes)return true;
  if(!process.stdin.isTTY)throw Error('CONFIRMATION_REQUIRED');
  const cli=createInterface({input:process.stdin,output:process.stdout});
  try{return (await cli.question('输入 YES 确认，其他输入取消 > ')).trim()==='YES'}
  finally{cli.close()}
}
async function run(){
  const op=process.argv[2]??'doctor';
  const rest=process.argv.slice(3);
  const autoYes=rest.length===1&&rest[0]==='--yes'&&['install','uninstall','recover'].includes(op);
  if(!['verify','doctor','install','uninstall','recover'].includes(op)||(rest.length&&!autoYes))
    throw Error('USAGE');
  const info=verifyBundle(root);
  console.log('Envoy Desktop',info.version,info.localTest?'本地测试签名，未认证发行人':'请单独核对公钥指纹','· 包内文件校验通过');
  if(op==='verify')return;
  if(process.platform!=='darwin'||process.getuid()===0)throw Error('MAC_USER_REQUIRED');
  if(fs.realpathSync(home)!==home||fs.statSync(home).uid!==process.getuid())throw Error('HOME_UNSAFE');
  if(process.env.CODEX_HOME&&resolve(process.env.CODEX_HOME)!==join(home,'.codex'))throw Error('CUSTOM_CODEX_HOME');
  const port=panelPort();
  const m=manager(home,root,{available:()=>freePort(port)});
  if(op==='uninstall'||op==='recover'){
    console.log('将撤销可核对的 Envoy 注册，保留历史、备份与手改内容。请先停用 AGY 中的 Envoy 自动化。');
    console.log(await m.remove(()=>confirm(autoYes),op==='recover'));return;
  }
  let ok=true;
  const probe=async(label,fn)=>{
    try{const value=await fn();console.log('✓',label,value??'');return value}
    catch(e){ok=false;console.log('×',label,reason(e))}
  };
  await probe('宿主索引与 SQLite',async()=>{
    const {catalog}=await import('../payload/desktop/catalog.mjs');
    const {codex,agy}=catalog(home);
    if(!codex.length||!agy.length)throw Error('OPEN_ONE_CHAT_PER_HOST');
    return '可读';
  });
  await probe('AGY 通知入口与自动化目录',()=>{
    fs.accessSync(join(home,'.gemini/antigravity/bin/agentapi'),fs.constants.X_OK);
    fs.accessSync(join(home,'.gemini/config'),fs.constants.W_OK);
    return '可访问，实际唤醒需配对后验证';
  });
  await probe('可用空间与套接字路径',()=>{
    const disk=fs.statfsSync(home);
    if(disk.bavail*disk.bsize<120*1024*1024)throw Error('DISK_SPACE');
    if(Buffer.byteLength(join(home,'.local/state/envoy-pair/bridge-000000000000.sock'))>=104)throw Error('SOCKET_PATH_TOO_LONG');
  });
  const state=await probe('安装状态',()=>m.inspect());
  if(state==='RECOVERY_REQUIRED')throw Error('RECOVERY_REQUIRED');
  if(state==='INSTALLED'){
    console.log('已安装，同版不改写。');
    try{
      const {panelHealth}=await import(pathToFileURL(join(m.dest,'desktop/client.mjs')));
      const live=await panelHealth();
      if(live.status!=='ONLINE')throw Error('RELOAD_REQUIRED');
      console.log(live.active?'面板已配对':'面板已暂停',
        '本次面板启动后已确认身份的端',live.hosts.join(', ')||'暂无',
        live.verified?'本次配对自测已通过':'尚未通过自测');
    }catch{console.log('未确认面板在线。请在 AGY 启用自动化并重载工具。')}
    console.log('可在主对话说「我第一次用 Envoy，请带我上手，先别发消息」。');
    console.log('envoy-pair 新组默认由发起侧主控。可在组合设置或用 agent-envoy desktop access <group> --lead codex|agy 切换。');
    console.log('配对后可一次对比两张截图，或按需查阅最多四份已确认的文本附件。');
    if(!ok)process.exitCode=1;
    return;
  }
  await probe('本机端口 '+(port||'ephemeral'),async()=>{if(!await freePort(port))throw Error('PORT_BUSY')});
  if(!ok)throw Error('PRECHECK_FAILED');
  if(op==='doctor')return;
  console.log('配对后可按需只读分享用户选定的文本快照。模型可能上云。短审稿选快速问答，长盲测选后台评审，先看本组预览权限。升级到 v0.3.0 后刷新两端 MCP，优先用 envoy_preview 盲测，测完关闭。面板只读预览不认领任务。两轮复核用 two_pass=true 留房追问，可等对方空闲。仅在未中断且仍获授权时续读同组回执的同前缀 nextTicket。中断后按原房间与轮次恢复。纯文字快问收到 envoy_turn 时按票据读取，中断后省略 kept 恢复全部历史。重载两端 MCP 后询问使用方式。首次添加助手或配置跨组白名单后在目标客户端调用 envoy_doctor（跨组仅限 Codex 主对话单跳只读委派），菜单未更新时仅刷新该端 agent_envoy_local。');
  console.log('将写入 ~/.local/share/envoy-desktop-v1、Codex 与 AGY 的 agent_envoy_local 和 envoy-pair 自动化。');
  console.log('配置备份在 ~/.local/state/envoy-install-v1。保留工具审批，安装后需手动启用。');
  console.log('面板启动后会只读检查 GitHub 新版，设置 ENVOY_NO_UPDATE_CHECK=1 可关闭。需要升级时运行 npx -y github:Chamberlain1008/agent-envoy desktop upgrade --yes。');
  const result=await m.install(()=>confirm(autoYes));
  console.log(result);
  if(result==='INSTALLED'){
    console.log('请在 AGY 启用 Envoy 自动化，纯文字快问收到 envoy_turn 时按票据读取，中断后省略 kept 恢复全部历史。重载两端 MCP 后打开 http://127.0.0.1:48773/ 。在主对话说「我第一次用 Envoy，请带我上手，先别发消息」。');
    console.log('envoy-pair 新组默认由发起侧主控。可在组合设置或用 agent-envoy desktop access <group> --lead codex|agy 切换。');
    console.log('配对后可一次对比两张截图，或按需查阅最多四份已确认的文本附件。');
  }
}
function reason(e){
  const msg=/^[A-Z][A-Z0-9_]{2,64}$/.test(e.message)?e.message:e.code??'CHECK_FORMAT_OR_PERMISSIONS';
  return /^[A-Z][A-Z0-9_]{2,64}$/.test(msg)?msg:'CHECK_FORMAT_OR_PERMISSIONS';
}
run().catch(e=>{console.error('已停止',reason(e),'· 参见 README.md');process.exitCode=1});
