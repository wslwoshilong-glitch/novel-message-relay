import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {randomBytes,createHash} from 'node:crypto';
import {once} from 'node:events';
const dir=new URL('./runtime/',import.meta.url);
const file=new URL('sheets-account.dpapi',dir);
const scope='https://www.googleapis.com/auth/drive.file';
function dpapi(input,action){
  const script='$ErrorActionPreference="Stop";Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::'+action+'($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))';
  const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{input:input.toString('base64'),windowsHide:true,encoding:'utf8',timeout:15000});
  if(result.status!==0||!result.stdout)throw Error('Windows 当前用户凭据保护不可用');
  return Buffer.from(result.stdout.trim(),'base64');
}
export async function loadAccount(){
  return JSON.parse(dpapi(await readFile(file),'Unprotect').toString('utf8'));
}
export async function saveAccount(account){
  await mkdir(fileURLToPath(dir),{recursive:true});
  await writeFile(file,dpapi(Buffer.from(JSON.stringify(account)),'Protect'),{flag:'wx'});
}
async function exchange(fields,signal){
  const timeout=AbortSignal.timeout(15000);
  const r=await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams(fields),redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout});
  if(!r.ok)throw Error('Google 授权失败 HTTP '+r.status+'，请检查授权范围与有效期。');
  const t=await r.json();
  if(!t.access_token||(t.scope&&!t.scope.split(' ').includes(scope)))throw Error('未获得逐文件授权');
  return t;
}
export async function accessToken({client_id,client_secret,refresh_token},signal){
  return (await exchange({client_id,client_secret,refresh_token,grant_type:'refresh_token'},signal)).access_token;
}
export async function authorize(json){
  const raw=json==='--saved'?dpapi(await readFile(new URL('huiyuan-desktop.dpapi',dir)),'Unprotect').toString('utf8'):await readFile(json,'utf8');
  const {client_id,client_secret}=JSON.parse(raw.replace(/^\uFEFF/,'')).installed??{};
  if(!client_id?.endsWith('.apps.googleusercontent.com')||!client_secret)throw Error('请选择 Google 桌面应用 OAuth 客户端 JSON');
  const verifier=randomBytes(48).toString('base64url'),state=randomBytes(32).toString('hex');
  let finish,fail,timer,loginUrl;
  const localPath='/authorize/'+randomBytes(16).toString('hex');
  const pending=new Promise((ok,no)=>{finish=ok;fail=no;});
  const server=createServer((req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1');
    if(req.method==='GET'&&url.pathname===localPath&&loginUrl){
      res.writeHead(302,{Location:loginUrl,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});res.end();return;
    }
    if(req.method!=='GET'||url.pathname!=='/'||url.searchParams.get('state')!==state){res.writeHead(404);res.end();return;}
    res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
    res.end(url.searchParams.get('code')?'已收到 Google 授权回调，请返回 Codex 查看配置结果。':'未收到授权，请返回 Codex。');
    const code=url.searchParams.get('code');
    if(code)finish(code);else fail(Error('授权取消'));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try{
    const redirect_uri='http://127.0.0.1:'+server.address().port+'/';
    const params=new URLSearchParams({client_id,redirect_uri,response_type:'code',scope,state,prompt:'consent',access_type:'offline',
      code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});
    loginUrl='https://accounts.google.com/o/oauth2/v2/auth?'+params;
    console.log('请在本机浏览器打开临时授权地址，勿转发：'+new URL(localPath,redirect_uri).href);
    timer=setTimeout(()=>fail(Error('授权超时')),900000);
    const code=await pending;
    const t=await exchange({client_id,client_secret,grant_type:'authorization_code',code,redirect_uri,code_verifier:verifier});
    if(!t.refresh_token)throw Error('未获得后台刷新授权');
    return {client_id,client_secret,refresh_token:t.refresh_token};
  }finally{clearTimeout(timer);server.close();server.closeAllConnections();}
}
