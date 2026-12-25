import http from 'node:http';
import { readFile,writeFile,mkdir } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { Relay,digest } from './relay.mjs';
import { RequestStore } from './store.mjs';
import { Controller } from './control.mjs';
import { directory,loadSettings,accessToken } from './local.mjs';

async function processLock(config){
  // OS ownership is released on process exit; no stale PID file can be reclaimed wrongly.
  const lock=net.createServer(socket=>socket.destroy());
  const name=digest(config.threadId);
  const address=process.platform==='win32'?{path:'\\\\.\\pipe\\gray_novel_relay_'+name}:{host:'127.0.0.1',port:45000+parseInt(name.slice(0,4),16)%15000};
  try{await new Promise((resolve,reject)=>{lock.once('error',reject);lock.listen(address,resolve);});}
  catch{throw new Error('这个审稿分支已有中转服务，或其独占端点被占用；未抢占连接。');}
  return ()=>new Promise(resolve=>lock.close(resolve));
}

export async function startBroker(config,{relay=new Relay(config),store=new RequestStore(path.join(config.dataRoot,'requests')),continuity=null,useProcessLock=true}={}){
  const token=await accessToken(config);const expected=Buffer.from('Bearer '+token);
  const release=useProcessLock?await processLock(config):async()=>{};
  const controller=new Controller(config,relay,store,continuity);
  let server,closing=false;
  try{await store.init();if(useProcessLock)await store.recoverAbandonedLocks();await controller.init();}catch(error){await release();throw error;}
  const reply=(response,status,value)=>{if(response.destroyed)return;response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});response.end(JSON.stringify(value));};
  async function body(request){
    if(!request.headers['content-type']?.startsWith('application/json'))throw new Error('请求必须为 JSON。');
    let length=0;const chunks=[];
    for await(const chunk of request){length+=chunk.length;if(length>8500000)throw new Error('请求过大，未发送。');chunks.push(chunk);}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  const close=async()=>{
    if(closing)return;closing=true;
    if(controller.active){await controller.cancel(controller.active.id);for(let n=0;n<200&&controller.active;n++)await new Promise(resolve=>setTimeout(resolve,100));}
    await relay.close();
    if(server?.listening)await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();});
    await release();
  };
  const handle=async(request,response)=>{
    const allowedHosts=[`127.0.0.1:${config.servicePort}`,`localhost:${config.servicePort}`];
    if(!allowedHosts.includes(request.headers.host))return reply(response,403,{error:'只接受本机访问。'});
    const url=new URL(request.url,'http://127.0.0.1');
    if(request.method==='GET'&&url.pathname==='/health')return reply(response,200,{name:'novel-message-relay',version:'0.4.0',instance:config.instance});
    if(request.method==='GET'&&url.pathname==='/'){
      response.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
      response.end(await readFile(path.join(directory,'panel.html')));return;
    }
    const presented=Buffer.from(request.headers.authorization??'');
    if(presented.length!==expected.length||!timingSafeEqual(presented,expected))return reply(response,401,{error:'请从桌面快捷方式打开控制面板。'});
    const origin=request.headers.origin;
    if(origin&&!allowedHosts.map(host=>'http://'+host).includes(origin))return reply(response,403,{error:'拒绝其他网页发起的操作。'});
    try{
      if(closing)throw new Error('中转服务正在退出，请勿重复提交。');
      if(request.method==='GET'&&url.pathname==='/api/state')return reply(response,200,await controller.state());
      if(request.method==='GET'&&url.pathname==='/api/status'){
        const status=await relay.status();
        const continuity=await controller.continuityStatus().catch(error=>({enabled:controller.continuityEnabled,error:error.message,modelCallsStarted:0}));
        let contextText=null;
        if(controller.continuityEnabled&&controller.continuity){
          const nextChapter=continuity.coverage?.candidateOnly?.[0]??(continuity.coverage?.covered?.length?Math.max(...continuity.coverage.covered)+1:null);
          const pack=await controller.continuityContext({chapter:nextChapter}).catch(()=>null);
          contextText=pack?.text??null;
        }
        return reply(response,200,{...status,mode:controller.mode,unresolvedCount:controller.unresolved.size,
          continuity:{enabled:continuity.enabled,root:continuity.root,coverage:continuity.coverage??null,counts:continuity.counts??null,contextText}});
      }
      if(request.method==='GET'&&url.pathname==='/api/continuity/status')return reply(response,200,await controller.continuityStatus());
      if(request.method==='POST'&&url.pathname==='/api/continuity/context')return reply(response,200,await controller.continuityContext(await body(request)));
      if(request.method==='POST'&&url.pathname==='/api/send'){
        const value=await body(request);
        if(typeof value.clientRequestId!=='string'||value.clientRequestId.length>200)throw new Error('投递连接标识无效。');
        response.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});response.flushHeaders();
        const heartbeat=setInterval(()=>{if(!response.destroyed)response.write(' ');},15000);heartbeat.unref();
        try{const result=await controller.submit(value.input,value.clientRequestId);if(!response.destroyed)response.end(JSON.stringify(result));}
        catch(error){if(!response.destroyed)response.end(JSON.stringify({relayError:error.message,...(error.receipt?{receipt:error.receipt}:{})}));}
        finally{clearInterval(heartbeat);}return;
      }
      if(request.method==='POST'&&url.pathname==='/api/cancel'){
        const value=await body(request);return reply(response,200,await controller.cancel(null,value.clientRequestId));
      }
      if(request.method==='POST'&&url.pathname==='/api/control'){
        const value=await body(request);
        if(value.action==='shutdown'){
          if(controller.active)throw new Error('先取消或结束当前投递，再退出服务。');
          reply(response,200,{ok:true});setImmediate(()=>close().catch(()=>{}));return;
        }
        return reply(response,200,await controller.control(value));
      }
      reply(response,404,{error:'找不到此操作。'});
    }catch(error){reply(response,409,{error:error.message,...(error.receipt?{receipt:error.receipt}:{})});}
  };
  server=http.createServer((request,response)=>{handle(request,response).catch(error=>reply(response,500,{error:error.message}));});
  server.requestTimeout=0;server.headersTimeout=30000;server.keepAliveTimeout=5000;
  try{await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(config.servicePort,'127.0.0.1',resolve);});}
  catch(error){await release();throw error;}
  return {server,controller,close};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  let config;
  try{
    config=await loadSettings(process.argv[2]);const broker=await startBroker(config);
    for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>broker.close().then(()=>process.exit(0)).catch(()=>process.exit(1)));
  }catch(error){
    if(config){await mkdir(config.dataRoot,{recursive:true});await writeFile(path.join(config.dataRoot,'service-error.log'),new Date().toISOString()+' '+error.message+'\n','utf8');}
    process.exitCode=1;
  }
}
