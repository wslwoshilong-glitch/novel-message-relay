import {queue} from './muse-sheets.mjs';
import {askFolder} from './muse-folder.mjs';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {digest} from './continuity.mjs';
import {museContext} from './economy.mjs';

export function eligible(cfg,input){
  return cfg?.enabled===true&&input.kind==='draft'&&input.revision===1&&
    Number.isSafeInteger(cfg.start)&&cfg.start>0&&Number.isSafeInteger(cfg.end)&&input.chapter>=cfg.start&&input.chapter<=cfg.end&&
    Date.parse(cfg.until)>Date.now()&&input.message.length<=12000&&
    typeof cfg.prefix==='string'&&cfg.prefix.trim().length>=5&&input.message_id?.startsWith(cfg.prefix)===true;
}
export async function askMuse(cfg,input,signal,{send=fetch,token=process.env.HY_EDITOR_TOKEN,poll=5000}={}){
  if(!eligible(cfg,input))return {status:'skipped'};
  if(cfg.transport==='sheets')return queue(cfg,input,signal);
  if(cfg.transport==='folder')return askFolder(cfg,input,signal,poll);
  if(cfg.transport&&cfg.transport!=='https')throw Error('未知交接方式');
  if(!token&&cfg.tokenFile)token=(await readFile(cfg.tokenFile,'utf8')).trim();
  const base=new URL(cfg.origin);
  if(base.protocol!=='https:'||base.href!==base.origin+'/'||!/^([a-f0-9]{64})$/.test(token??'')||
    !Number.isInteger(cfg.waitSeconds)||cfg.waitSeconds<10||cfg.waitSeconds>840)throw Error('Muse 连接配置不完整');
  const job=randomUUID(),path='/v1/jobs/'+job;
  const task={job,chapter:input.chapter,revision:input.revision,hash:digest(input.message),text:input.message,
    expires:Math.min(Date.now()+cfg.waitSeconds*1000,Date.parse(cfg.until))};
  const maxWait=AbortSignal.timeout(Math.max(1,task.expires-Date.now()));
  const stop=AbortSignal.any([signal,maxWait]);
  const call=async(method,url,body)=>{
    const cleanup=method==='DELETE';
    const response=await send(base.origin+url,{method,redirect:'error',cache:'no-store',
      signal:cleanup?AbortSignal.timeout(3000):AbortSignal.any([stop,AbortSignal.timeout(8000)]),
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
    if(!response.ok)throw Error('Muse 交接服务未成功响应');
    return response.json();
  };
  signal.throwIfAborted();
  try{
    if((await call('POST','/v1/jobs',task)).job!==job)throw Error('投递编号不符');
    while(Date.now()<task.expires){
      await sleep(Math.min(poll,task.expires-Date.now()),null,{signal:stop});
      if(Date.now()>=task.expires)break;
      const {feedback:f}=await call('GET',path);
      if(f===null)continue;
      if(!f||!['job','chapter','revision','hash'].every(k=>task[k]===f[k])||typeof f.note!=='string'||!f.note.trim())throw Error('副编反馈不匹配');
      return {status:'received',note:museContext(f.note)};
    }
    return {status:'timeout'};
  }catch{
    signal.throwIfAborted();
    return {status:maxWait.aborted?'timeout':'unavailable'};
  }finally{await call('DELETE',path).catch(()=>{});}
}
