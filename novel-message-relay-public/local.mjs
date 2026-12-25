import { readFile,writeFile,mkdir } from 'node:fs/promises';
import { randomBytes,createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const directory=path.dirname(fileURLToPath(import.meta.url));
export async function loadSettings(file=path.join(directory,'settings.json')){
  const settingsPath=path.resolve(file);
  const config=JSON.parse(await readFile(settingsPath,'utf8'));
  if(typeof config.threadId!=='string'||!config.threadId.trim())throw new Error('缺少程序专用审稿聊天。');
  if(typeof config.archiveRoot!=='string'||!path.isAbsolute(config.archiveRoot))throw new Error('存稿目录必须是完整路径。');
  if(config.model!==undefined&&(typeof config.model!=='string'||!config.model.trim()))throw new Error('审稿模型设置无效。');
  if(config.reasoningEffort!==undefined&&!['low','medium','high','xhigh','max','ultra'].includes(config.reasoningEffort))throw new Error('审稿思考强度设置无效。');
  if(config.appServerArgs!==undefined&&(!Array.isArray(config.appServerArgs)||!config.appServerArgs.length||config.appServerArgs.some(value=>typeof value!=='string')))throw new Error('审稿进程启动设置无效。');
  const servicePort=config.servicePort??43167;
  if(!Number.isInteger(servicePort)||servicePort<1024||servicePort>65535)throw new Error('本地端口设置无效。');
  if(config.continuityEnabled!==undefined&&typeof config.continuityEnabled!=='boolean')throw new Error('连续性开关设置无效。');
  if(config.continuityBudgetChars!==undefined&&(!Number.isInteger(config.continuityBudgetChars)||config.continuityBudgetChars<400||config.continuityBudgetChars>8000))throw new Error('连续性预算字数设置无效。');
  if(config.continuityHistorySources!==undefined&&(!Array.isArray(config.continuityHistorySources)||config.continuityHistorySources.some(item=>!item||typeof item.path!=='string'||!path.isAbsolute(item.path))))throw new Error('历史资料来源设置无效。');
  if(config.economy!==undefined&&typeof config.economy!=='boolean')throw Error('精简模式配置无效');
  const baseDir=path.dirname(settingsPath);
  return {...config,settingsPath,servicePort,
    continuityEnabled:config.continuityEnabled??true,
    continuityRoot:path.resolve(baseDir,config.continuityRoot??'continuity'),
    continuityBudgetChars:config.continuityBudgetChars??1800,
    continuityHistorySources:config.continuityHistorySources??[],
    dataRoot:path.resolve(baseDir,config.dataRoot??'runtime'),
    instance:createHash('sha256').update(settingsPath.toLowerCase()).digest('hex')};
}
export const serviceUrl=config=>`http://127.0.0.1:${config.servicePort}`;
export async function accessToken(config){
  await mkdir(config.dataRoot,{recursive:true});
  const file=path.join(config.dataRoot,'access-token');
  try{await writeFile(file,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});}catch(error){if(error.code!=='EEXIST')throw error;}
  for(let n=0;n<10;n++){
    const token=await readFile(file,'utf8');if(/^[a-f0-9]{64}$/.test(token))return token;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  throw new Error('本地访问凭据文件损坏；没有向任何模型发送消息。');
}
export async function health(config){
  let response;
  try{response=await fetch(serviceUrl(config)+'/health',{signal:AbortSignal.timeout(1000)});}catch{return false;}
  const value=await response.json().catch(()=>null);
  if(value?.name!=='novel-message-relay'||value.instance!==config.instance)throw new Error('本地端口被其他服务占用，请勿重复启动。');
  return true;
}
export async function ensureService(config){
  if(await health(config))return;
  const child=spawn(process.execPath,[path.join(directory,'broker.mjs'),config.settingsPath],{cwd:directory,detached:true,windowsHide:true,stdio:'ignore'});
  let spawnError;child.on('error',error=>{spawnError=error;});child.unref();
  for(let n=0;n<150;n++){
    if(spawnError)throw spawnError;
    if(await health(config))return;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw new Error('中转服务未能启动。请查看 runtime/service-error.log；没有自动开始审稿。');
}
export async function localCall(config,route,body){
  const token=await accessToken(config);
  const response=await fetch(serviceUrl(config)+route,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+token,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const result=await response.json();
  if(!response.ok||result.relayError){const error=new Error(result.relayError??result.error??'本地中转请求失败。');error.receipt=result.receipt;throw error;}
  return result;
}
