import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {api,headers} from './muse-sheets.mjs';
import {accessToken,loadAccount} from './sheets-auth.mjs';
import {digest} from './continuity.mjs';

export function selectable(r,cfg){
  return !!(cfg?.transport==='sheets'&&cfg.sheetId&&cfg.prefix&&r.input.kind==='draft'&&r.state==='completed'&&
    r.archive&&r.review?.verdict==='approved'&&!r.archiveError&&!r.continuityError&&
    r.input.message_id?.startsWith(cfg.prefix)&&!r.library);
}
export async function connectLibrary(cfg){
  const account=await loadAccount();
  if(account.id!==cfg.sheetId)throw Error('表格绑定不匹配');
  const token=await accessToken(account);
  return (range,method='GET',body)=>api(token,'/'+account.id+'/values/Queue!'+range,method,body);
}
export async function libraryAction(store,cfg,action,id,confirmation,connect=connectLibrary){
  const r=await store.get(id);
  if(!r||!cfg?.sheetId)throw Error('未找到稿件或未绑定表格');
  const {chapter,revision,message}=r.input;
  const hash=digest(message);
  const job='book-'+id;
  if(action==='library_submit'){
    if(!selectable(r,cfg)||confirmation!==hash)throw Error('请确认当前稿线的无待改通过稿');
    const archive=await readFile(join(r.archive,'正文.txt'),'utf8');
    const receipt=JSON.parse(await readFile(join(r.archive,'记录.json'),'utf8'));
    if(archive!==message||receipt.sha256!==hash||receipt.chapter!==chapter||receipt.revision!==revision||receipt.verdict!=='approved')throw Error('原文或存稿记录不匹配');
    if((await store.allRecords()).some(x=>x.library&&x.input.chapter===chapter))throw Error('该章已有收录请求，请先核对，禁止自动覆盖。');
    const call=await connect(cfg);
    const header=(await call('A1:I1')).values?.[0];
    if(!headers.every((h,i)=>header?.[i]===h))throw Error('表头不匹配');
    const until=new Date(Date.now()+86400000).toISOString();
    const library={job,hash,sheet:cfg.sheetId,until,authorConfirmedAt:new Date().toISOString(),state:'投递待核对'};
    await store.update(id,{library});
    const row=[job,message,'','待收录',chapter,revision,until,hash,'作者定稿收录'];
    await call('A:I:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS','POST',{values:[row]});
    await store.update(id,{library:{...library,state:'待收录'}});
    return {ok:true};
  }
  const lib=r.library;
  if(action!=='library_check'||!lib||lib.hash!==hash||lib.sheet!==cfg.sheetId||lib.job!==job)throw Error('没有匹配的收录请求');
  const call=await connect(cfg);
  const matches=((await call('A2:A?valueRenderOption=FORMULA')).values??[]).flatMap((v,i)=>v[0]===job?[i+2]:[]);
  if(matches.length!==1)throw Error('收录任务不存在或重复，请人工核对，不自动重发');
  const n=matches[0],row=(await call('A'+n+':I'+n+'?valueRenderOption=FORMULA')).values?.[0]??[];
  if(![job,message,null,null,chapter,revision,lib.until,hash,'作者定稿收录'].every((v,i)=>v===null||v===row[i]))throw Error('收录任务已变化，拒绝回执');
  const state=row[3],note=row[2]??'';
  if(!['待收录','已收录','待核对'].includes(state)||typeof note!=='string'||note.length>500||note.trimStart().startsWith('=')||(state==='已收录'&&!note.trim()))throw Error('回执不完整');
  await store.update(id,{library:{...lib,state:state==='待收录'&&Date.parse(lib.until)<Date.now()?'超时待核对':state,note}});
  return {ok:true};
}
