import { spawn } from 'node:child_process';
import { writeFile,mkdir } from 'node:fs/promises';
import path from 'node:path';
import { loadSettings,ensureService,accessToken,serviceUrl,localCall } from './local.mjs';

let config;
try{
  config=await loadSettings();
  await ensureService(config);
  if(process.argv.includes('--stop')){
    await localCall(config,'/api/control',{action:'shutdown'});
    console.log('Relay stopped.');
  }else if(process.argv.includes('--check')){
    console.log(JSON.stringify(await localCall(config,'/api/state')));
  }else{
    const url=serviceUrl(config)+'/#token='+await accessToken(config);
    if(process.platform!=='win32')throw new Error('请在 Windows 上使用桌面入口。');
    const browser=spawn('rundll32.exe',['url.dll,FileProtocolHandler',url],{windowsHide:true,detached:true,stdio:'ignore'});
    browser.on('error',()=>{process.exitCode=1;});browser.unref();
  }
}catch(error){
  if(config){await mkdir(config.dataRoot,{recursive:true});await writeFile(path.join(config.dataRoot,'launch-error.log'),new Date().toISOString()+' '+error.message+'\n','utf8');}
  console.error(error.message);process.exitCode=1;
}
