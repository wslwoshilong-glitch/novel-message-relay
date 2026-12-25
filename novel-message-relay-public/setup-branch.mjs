import { Rpc, resolveCodex } from './relay.mjs';
import { readFile, writeFile, access } from 'node:fs/promises';
const settingsPath=new URL('./settings.json',import.meta.url);
const receiptPath=new URL('./branch-setup.json',import.meta.url);
try {await access(receiptPath);throw new Error('Branch setup receipt already exists; refusing to create another branch.');}catch(e){if(e.code!=='ENOENT')throw e;}
const config=JSON.parse(await readFile(settingsPath,'utf8'));
const [sourceThreadId,lastTurnId,branchName='小说—程序专用审稿']=process.argv.slice(2);
if(!sourceThreadId||!lastTurnId)throw new Error('用法: node setup-branch.mjs <源聊天ID> <源回合ID> [分支名]');

if(config.threadId!==sourceThreadId)throw new Error('Configured editor has already changed; refusing to fork again.');
const rpc=new Rpc(await resolveCodex());
try {
 await rpc.initialize();
 const result=await rpc.request('thread/fork',{threadId:sourceThreadId,lastTurnId,excludeTurns:true});
 const newThreadId=result.thread.id;
 const receipt={sourceThreadId,lastCompletedTurnId:lastTurnId,threadId:newThreadId,createdAt:new Date().toISOString(),persistent:true,modelCallsStarted:0};
 await writeFile(receiptPath,JSON.stringify(receipt,null,2),{flag:'wx',encoding:'utf8'});
 await rpc.request('thread/name/set',{threadId:newThreadId,name:branchName});
 const history=await rpc.request('thread/turns/list',{threadId:newThreadId,limit:1,itemsView:'notLoaded'});
 const latest=history.data?.[0];
 if(latest?.id!==lastTurnId)throw new Error('Branch exists, but history cutoff validation failed. Check branch-setup.json; no model was called.');
 config.sourceThreadId=sourceThreadId;
 config.sourceCompletedTurnId=lastTurnId;
 config.threadId=newThreadId;
 config.editorTitle=branchName;
 await writeFile(settingsPath,JSON.stringify(config,null,2),'utf8');
 console.log(JSON.stringify({...receipt,title:config.editorTitle,historyCutoffVerified:true,inheritedTurnStatus:latest.status}));
} finally {await rpc.close();}
