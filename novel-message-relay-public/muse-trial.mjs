import {queue} from './muse-sheets.mjs';
export const trigger='三方联调：只测试通信，不推进小说。';
export const trialId='hy-trial-20261222-9002';
export function isTrial(input,cfg){
  if(input.message_id!==trialId)return false;
  if(input.kind!=='message'||input.message!==trigger||input.chapter||input.revision||
    cfg?.transport!=='sheets'||!cfg.sheetId||!(Date.parse(cfg.trialUntil)>Date.now()))throw Error('联调口令、时限或类型不符，不投递。');
  return true;
}
export async function runTrial(cfg,signal,send=queue){
  const input={chapter:9002,revision:1,message:'虚构联调，船头编号 H9037。船离岸前，小禾亲眼看见唯一的船桨沉入湖底。下一刻，她拿起那支船桨划向湖心。'};
  const res=await send({...cfg,until:new Date(Date.now()+600000).toISOString(),waitSeconds:600},input,signal,{probe:true});
  if(res.status!=='received'||!res.note?.includes('H9037'))throw Error('未收到匹配的 Muse 测试回执，终止联调，不重投。');
  return {muse:res.note,packet:input.message+' 仅为三方通信测试，不读写工作台，不存稿，不收录。主编独立判断上述矛盾，参考副编辑意见。reply 用“联调9002”开头，一句话说明采纳与否及原因，verdict=discussion，连续性无新增。'};
}
