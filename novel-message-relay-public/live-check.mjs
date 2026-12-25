// Explicit one-time real Codex check. It consumes one normal editor turn at most.
// Re-running the same check reuses its durable message id; no novel is submitted.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { directory,loadSettings,ensureService,localCall } from './local.mjs';

const config=await loadSettings();await ensureService(config);
const child=spawn(process.execPath,[path.join(directory,'server.mjs')],{windowsHide:true,stdio:['pipe','pipe','ignore']});
const reader=createInterface({input:child.stdout});const pending=new Map();let sequence=0;
reader.on('line',line=>{const packet=JSON.parse(line);const w=pending.get(packet.id);if(!w)return;pending.delete(packet.id);clearTimeout(w.timer);packet.error?w.reject(new Error(packet.error.message)):w.resolve(packet.result);});
function call(method,params,timeout=30000){return new Promise((resolve,reject)=>{const id=++sequence;const timer=setTimeout(()=>{pending.delete(id);reject(new Error('Live check timed out; inspect the control panel before retrying.'));},timeout);pending.set(id,{resolve,reject,timer});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});}
let approved=false;
try{
  const state=await localCall(config,'/api/state');if(state.active||state.unresolvedCount)throw new Error('Resolve the existing delivery before running a live check.');
  await localCall(config,'/api/control',{action:'mode',mode:'manual'});
  await call('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'novel-relay-live-check',version:'0.2.0'}});
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  const message='这是一条消息中转程序的连通测试，不是创作或审稿任务。不要读取文件，不修改小说设定，不推进章节。请仅在结构化输出的 reply 中写“联通测试通过”，verdict 使用 discussion。';
  let settled=false;
  const resultPromise=call('tools/call',{name:'relay_to_editor',arguments:{kind:'message',message,message_id:'relay-live-check-v0.2.0-20261030'}},(config.turnTimeoutMs??1200000)+60000);
  resultPromise.then(()=>{settled=true;},()=>{settled=true;});
  for(let attempt=0;attempt<100&&!settled;attempt++){
    const current=await localCall(config,'/api/state');
    if(current.active?.message===message&&current.active.state==='awaiting_approval'){
      await localCall(config,'/api/control',{action:'approve',id:current.active.id});approved=true;break;
    }
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  const result=await resultPromise;
  if(result.isError)throw new Error(result.content.map(item=>item.text).join('\n'));
  if(result.content.length!==1||result.content[0].text!=='联通测试通过'||result.structuredContent?.verdict!=='discussion'||Object.hasOwn(result.structuredContent,'reply'))throw new Error('Unexpected live check reply. Nothing was automatically retried.');
  const receipt={passed:true,checkedAt:new Date().toISOString(),reply:result.content[0].text,...result.structuredContent,approvedThisRun:approved};
  await writeFile(path.join(config.dataRoot,'live-check-result.json'),JSON.stringify(receipt,null,2),'utf8');
  console.log(JSON.stringify(receipt));
}catch(error){console.error(error.message);process.exitCode=1;}
finally{
  for(const w of pending.values())clearTimeout(w.timer);
  child.stdin.end();reader.close();
  const exited=new Promise(resolve=>child.once('exit',resolve));
  let timer;await Promise.race([exited,new Promise(resolve=>{timer=setTimeout(()=>{child.kill();resolve();},3000);})]);clearTimeout(timer);
  const current=await localCall(config,'/api/state').catch(()=>null);
  if(current&&!current.active){await localCall(config,'/api/control',{action:'release'});if(!current.unresolvedCount)await localCall(config,'/api/control',{action:'mode',mode:'manual'});}
}
