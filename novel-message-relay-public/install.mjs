import { readFile,writeFile,mkdir,copyFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { directory,loadSettings } from './local.mjs';

const config=await loadSettings();
const target=path.join(os.homedir(),'.gemini','config','mcp_config.json');
await mkdir(path.dirname(target),{recursive:true});
let text='';try{text=await readFile(target,'utf8');}catch(error){if(error.code!=='ENOENT')throw error;}
const all=text.trim()?JSON.parse(text):{};
if(all.mcpServers!==undefined&&(!all.mcpServers||typeof all.mcpServers!=='object'||Array.isArray(all.mcpServers)))throw new Error('MCP 配置格式异常，未修改。');
all.mcpServers??={};
const entry={command:process.execPath,args:[path.join(directory,'server.mjs')],disabled:false,timeoutSeconds:2700,enabledTools:['relay_status','relay_get_continuity','relay_to_editor']};
if(JSON.stringify(all.mcpServers.gray_message_relay)!==JSON.stringify(entry)){
  if(text)await copyFile(target,path.join(directory,'mcp_config.before-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json'));
  all.mcpServers.gray_message_relay=entry;
  await writeFile(target,JSON.stringify(all,null,2)+'\n','utf8');
}
await writeFile(path.join(directory,'mcp-entry.json'),JSON.stringify({mcpServers:{gray_message_relay:entry}},null,2)+'\n','utf8');
await mkdir(config.archiveRoot,{recursive:true});
if(process.platform==='win32'){
  const quote=value=>"'"+value.replaceAll("'","''")+"'";
  // Ask Windows for the real Desktop location, including redirected desktops.
  const script=`$desktop = [Environment]::GetFolderPath('Desktop'); $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $desktop '小说消息中转台.lnk')); $shortcut.TargetPath = (Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'); $shortcut.Arguments = ${quote('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+path.join(directory,'open-panel.ps1')+'"')}; $shortcut.WorkingDirectory = ${quote(directory)}; $shortcut.Description = '灰原消息中转台'; $shortcut.WindowStyle = 7; $shortcut.Save(); Write-Output 'Desktop shortcut installed.'`;
  const encoded=Buffer.from(script,'utf16le').toString('base64');
  await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',encoded],{windowsHide:true});
}
console.log('MCP configuration and desktop shortcut installed. No model call started.');
