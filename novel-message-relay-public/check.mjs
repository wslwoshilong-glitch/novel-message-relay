import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const dir=path.dirname(fileURLToPath(import.meta.url));
const processHandle=spawn(process.execPath,[path.join(dir,'server.mjs')],{windowsHide:true,stdio:['pipe','pipe','pipe']});
const pending=new Map();let seq=0;
processHandle.stderr.on('data',()=>{});
const reader=createInterface({input:processHandle.stdout});
reader.on('line',line=>{let p;try{p=JSON.parse(line);}catch{return;}const w=pending.get(p.id);if(!w)return;pending.delete(p.id);clearTimeout(w.timer);p.error?w.reject(new Error(p.error.message)):w.resolve(p.result);});
function call(method,params){return new Promise((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>reject(new Error('Check timed out')),35000);pending.set(id,{resolve,reject,timer});processHandle.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});}
try{
  await call('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'relay-readonly-check',version:'0.1.0'}});
  processHandle.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  const listed=await call('tools/list',{});console.log(JSON.stringify({step:'tools_list',tools:listed.tools.map(t=>t.name)}));
  const checked=await call('tools/call',{name:'relay_status',arguments:{}});
  if(checked.isError)throw new Error(checked.content[0].text);
  console.log(JSON.stringify({step:'read_existing_editor',...JSON.parse(checked.content[0].text)}));
  console.log('Read-only MCP check passed. No model turn was started.');
}catch(error){console.error(error.message);process.exitCode=1;}
finally{for(const w of pending.values())clearTimeout(w.timer);reader.close();processHandle.stdin.end();processHandle.kill();}
