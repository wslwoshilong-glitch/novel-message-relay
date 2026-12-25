import {mkdir,writeFile,readFile,rename,unlink,lstat,realpath} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {digest} from './continuity.mjs';
import {museContext} from './economy.mjs';

export async function folders(root){
  if(!path.isAbsolute(root)||root.startsWith('\\\\')||path.resolve(root)===path.parse(root).root)throw Error('需要独立的本地交换目录');
  const inbox=path.join(root,'收件'),outbox=path.join(root,'反馈');
  for(const dir of [root,inbox,outbox]){
    await mkdir(dir,{recursive:true});
    if((await lstat(dir)).isSymbolicLink()||path.relative(path.resolve(dir),await realpath(dir))!=='')throw Error('不接受链接目录');
  }
  return {inbox,outbox};
}
export async function put(root,input,expires,probe=false){
  const {inbox,outbox}=await folders(root);
  const job=randomUUID();
  const meta={job,chapter:input.chapter,revision:input.revision,hash:digest(input.message)};
  const file=path.join(inbox,job+'.json'),result=path.join(outbox,job+'.json');
  const data={...meta,expires:new Date(expires).toISOString(),mode:probe?'probe':'review',text:input.message,
    replyTemplate:{...meta,note:''}};
  await writeFile(file+'.tmp',JSON.stringify(data,null,2),{flag:'wx',encoding:'utf8'});
  await rename(file+'.tmp',file);
  return {file,result,meta};
}
export async function feedback({result,meta}){
  const s=await lstat(result).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
  if(!s)return null;
  if(!s.isFile()||s.isSymbolicLink()||s.size>8192||s.nlink!==1)throw Error('反馈文件异常');
  let f;
  try{f=JSON.parse((await readFile(result,'utf8')).replace(/^\uFEFF/,''));}
  catch(e){if(e instanceof SyntaxError)return null;throw e;}
  if(!f||Object.keys(f).sort().join()!=='chapter,hash,job,note,revision'||!Object.keys(meta).every(k=>f[k]===meta[k])||
    typeof f.note!=='string'||!f.note.trim()||f.note.length>300)throw Error('反馈不匹配');
  return f.note.trim();
}
export async function askFolder(cfg,input,signal,poll=2000){
  if(!Number.isInteger(cfg.waitSeconds)||cfg.waitSeconds<1||cfg.waitSeconds>1200)throw Error('请设置等待上限');
  const end=Math.min(Date.now()+cfg.waitSeconds*1000,Date.parse(cfg.until));
  signal.throwIfAborted();
  let task;
  try{
    task=await put(cfg.folder,input,end);
    while(Date.now()<end){
      signal.throwIfAborted();
      const note=await feedback(task);
      if(note&&Date.now()<end)return {status:'received',note:museContext(note)};
      await sleep(Math.min(poll,Math.max(0,end-Date.now())),null,{signal});
    }
    return {status:'timeout'};
  }catch{signal.throwIfAborted();return {status:'unavailable'};}
  finally{if(task)await unlink(task.file).catch(e=>{if(e.code!=='ENOENT')throw e;});}
}
