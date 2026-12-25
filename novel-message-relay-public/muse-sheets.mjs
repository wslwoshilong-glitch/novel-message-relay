import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {museContext} from './economy.mjs';
import {digest} from './continuity.mjs';
import {loadAccount,accessToken} from './sheets-auth.mjs';

export const headers=['任务编号','正文','审核意见','审核状态','章号','稿次','截止时间UTC','正文校验','类型'];
const endpoint='https://sheets.googleapis.com/v4/spreadsheets';
export async function api(token,path,method='GET',body,signal){
  const deadline=AbortSignal.timeout(15000);
  const r=await fetch(endpoint+path,{method,redirect:'error',signal:signal?AbortSignal.any([signal,deadline]):deadline,
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
  if(!r.ok)throw Error('Google Sheets HTTP '+r.status);
  return r.json();
}
export async function createQueue(token){
  const sheet=await api(token,'','POST',{properties:{title:'小说 · Muse 副编队列'},sheets:[{properties:{title:'Queue',gridProperties:{frozenRowCount:1}},
    data:[{rowData:[{values:headers.map(stringValue=>({userEnteredValue:{stringValue}}))}]}]}]});
  if(!sheet.spreadsheetId)throw Error('未收到队列表 ID');
  return sheet.spreadsheetId;
}
export async function queue(cfg,input,signal,{request=api,account=loadAccount,tokenFor=accessToken,poll=15000,probe=false}={}){
  const until=Math.min(Date.now()+cfg.waitSeconds*1000,Date.parse(cfg.until));
  if(!Number.isInteger(cfg.waitSeconds)||cfg.waitSeconds<1||cfg.waitSeconds>1200||!(until>Date.now()))return {status:'skipped'};
  signal.throwIfAborted();
  try{
    const local=await account();
    if(!local.id||local.id!==cfg.sheetId||!/^[-_a-zA-Z0-9]{12,}$/.test(local.id))return {status:'unavailable'};
    const token=await tokenFor(local,signal);
    const base='/'+local.id+'/values/Queue!';
    const call=(range,method,body)=>request(token,base+range,method,body,signal);
    const read=async range=>(await call(range+'?valueRenderOption=FORMULA','GET')).values?.[0]??[];
    const title=await read('A1:I1');
    if(headers.some((h,i)=>h!==title[i]))return {status:'unavailable'};
    signal.throwIfAborted();
    if(Date.now()>=until)return {status:'timeout'};
    const row=[randomUUID(),input.message,'','待审核',input.chapter,input.revision,new Date(until).toISOString(),digest(input.message),probe?'虚构联调':'首稿辅审'];
    const res=await call('A:I:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS','POST',{values:[[...row]]});
    const match=/^'?Queue'?!A(\d+):I\1$/.exec(res.updates?.updatedRange??'');
    if(!match||Number(match[1])<2)throw Error('行号未确认，禁止重投');
    const n=match[1];
    while(Date.now()<until){
      await sleep(Math.min(poll,until-Date.now()),null,{signal});
      if(Date.now()>=until)break;
      const got=await read('A'+n+':I'+n);
      if(![0,1,4,5,6,7,8].every(i=>got[i]===row[i]))return {status:'mismatch'};
      if(got[3]==='待审核')continue;
      if(got[3]!=='已审核'||typeof got[2]!=='string'||!got[2].trim()||got[2].trimStart().startsWith('=')||got[2].length>300)return {status:'mismatch'};
      if(Date.now()>=until)break;
      return {status:'received',note:museContext(got[2]),row:Number(n)};
    }
    return {status:'timeout'};
  }catch{
    signal.throwIfAborted();
    return {status:Date.now()>=until?'timeout':'unavailable'};
  }
}
