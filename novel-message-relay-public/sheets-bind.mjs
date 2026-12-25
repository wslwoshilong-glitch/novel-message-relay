import {readFile,writeFile,rename,unlink} from 'node:fs/promises';
import {loadAccount,accessToken} from './sheets-auth.mjs';
import {headers,api} from './muse-sheets.mjs';
import {randomUUID} from 'node:crypto';
const file=new URL('settings.json',import.meta.url);
async function bind(){
  const local=await loadAccount();
  if(!/^[-_a-zA-Z0-9]{12,}$/.test(local.id))throw Error('队列表编号无效');
  const token=await accessToken(local);
  const reply=await api(token,'/'+local.id+'/values/Queue!A1:I1?valueRenderOption=FORMULA');
  if(!headers.every((h,i)=>reply.values?.[0]?.[i]===h))throw Error('表头不匹配，不修改配置');
  const source=await readFile(file,'utf8');
  const cfg=JSON.parse(source);
  if(cfg.museBridge.enabled!==false)throw Error('已有运行中的交接配置，未更换');
  if(cfg.museBridge.sheetId&&cfg.museBridge.sheetId!==local.id)throw Error('已绑定其他队列');
  cfg.museBridge.transport='sheets';
  cfg.museBridge.sheetId=local.id;
  const temp=new URL('runtime/bind-'+randomUUID()+'.tmp',import.meta.url);
  try{
    await writeFile(temp,JSON.stringify(cfg,null,2)+'\n',{flag:'wx'});
    if(await readFile(file,'utf8')!==source)throw Error('设置已变化');
    await rename(temp,file);
  }finally{await unlink(temp).catch(()=>{});}
  console.log('已核验 Google 令牌刷新和九列表头，队列已绑定，自动投稿关闭。');
}
bind().catch(e=>{console.error(e.code??e.message);process.exitCode=1;});
