import {loadAccount,saveAccount,authorize,accessToken} from './sheets-auth.mjs';
import {queue,createQueue} from './muse-sheets.mjs';
import {randomBytes} from 'node:crypto';
async function run(){
 const [op,file]=process.argv.slice(2);
 if(!['setup','probe','status'].includes(op))throw Error('用法 node sheets-setup.mjs setup 客户端文件路径 | status | probe');
 let account;
 try{account=await loadAccount();}catch(e){if(e.code!=='ENOENT')throw e;}
 if(!account){
   if(op!=='setup'||!file)throw Error('请先运行 setup 并指定桌面 OAuth 客户端文件。');
   account=await authorize(file);
   account.id=await createQueue(await accessToken(account));
   await saveAccount(account);
 }
 console.log('队列表 https://docs.google.com/spreadsheets/d/'+account.id+'/edit');
 if(op!=='probe')return;
 const flag=randomBytes(4).toString('hex');
 const input={chapter:9001,revision:1,message:'虚构联调。船头编号 '+flag+' 。小林把唯一的钥匙留在岸上，独自划到河心后拿出同一把钥匙开锁。'};
 console.log('只投一次虚构样稿，最多等待 10 分钟。请在 Muse 指定旁聊中运行一次读写测试。');
 const result=await queue({sheetId:account.id,waitSeconds:600,until:new Date(Date.now()+600000).toISOString()},input,new AbortController().signal,{probe:true});
 if(result.status!=='received'||!result.note.includes(flag))throw Error('联调未通过，状态 '+result.status+'。先核对表格，勿直接重投。');
 console.log('联调通过，行号 '+result.row+'。未开启正式投稿。');
}
run().catch(e=>{console.error(e.code??e.message);process.exitCode=1;});
