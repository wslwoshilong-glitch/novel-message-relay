import {compactSchema,expand,usageSample} from './economy.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, rename, readdir, stat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { continuitySchema, validateDelta } from './continuity.mjs';

export const digest = text => createHash('sha256').update(text, 'utf8').digest('hex');
export const verdicts = ['approved', 'approved_with_pending_fixes', 'revise', 'needs_author', 'discussion'];
export const legacyReviewSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    reply: { type: 'string', description: '按本聊天原有规则给对方的完整回复，包括完整修改意见或下一章指引。不要为了中转而摘要或省略。' },
    verdict: { type: 'string', enum: verdicts, description: '针对本轮原样提交的正文：approved=明确通过；approved_with_pending_fixes=编辑通过但有尚未落实的小改；revise=需修改；needs_author=需作者决定；discussion=本轮不是正文审核。不得把你建议的尚未生成的新稿当作已通过的提交稿。' }
  }, required: ['reply', 'verdict']
};
export const reviewSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    ...legacyReviewSchema.properties,
    continuity: continuitySchema
  }, required: ['reply', 'verdict', 'continuity']
};

export class Rpc extends EventEmitter {
  constructor(command, args = ['app-server', '--stdio']) {
    super(); this.sequence = 0; this.pending = new Map(); this.closed = false;
    const {HY_EDITOR_TOKEN,HY_MUSE_TOKEN,...childEnv}=process.env;
    this.process = spawn(command, args, { env:childEnv, windowsHide: true, stdio: ['pipe','pipe','pipe'] });
    this.exitPromise = new Promise(resolve => { this.process.once('exit',resolve); this.process.once('error',resolve); });
    this.process.stderr.on('data', () => {}); // Never echo model content, tokens, or auth diagnostics.
    this.process.stdin.on('error',error=>this.fail(error));
    this.lines = createInterface({ input: this.process.stdout });
    this.lines.on('line', line => {
      let packet; try { packet = JSON.parse(line); } catch { return; }
      if (packet.method && packet.id !== undefined) {
        this.send({ jsonrpc: '2.0', id: packet.id, error: { code: -32000, message: 'Relay cannot approve actions or answer human questions. Open Codex to handle this request.' } });
        this.emit('humanRequired', packet.method); return;
      }
      if (packet.method) { this.emit('notification', packet); return; }
      const waiter = this.pending.get(packet.id); if (!waiter) return;
      this.pending.delete(packet.id); clearTimeout(waiter.timer);
      packet.error ? waiter.reject(new Error(packet.error.message)) : waiter.resolve(packet.result);
    });
    this.process.on('error', e => this.fail(e));
    this.process.on('exit', () => this.fail(new Error('Codex connection closed; delivery may be incomplete. Do not automatically resend.')));
  }
  send(packet) { if (!this.closed) this.process.stdin.write(JSON.stringify(packet) + '\n'); }
  request(method, params, timeout = 30000) {
    if (this.closed) return Promise.reject(new Error('Codex connection is closed.'));
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(method + ' timed out.')); }, timeout);
      this.pending.set(id, { resolve, reject, timer }); this.send({ jsonrpc:'2.0', id, method, params });
    });
  }
  fail(error) {
    if (this.closed) return; this.closed = true;
    for (const waiter of this.pending.values()) { clearTimeout(waiter.timer); waiter.reject(error); }
    this.pending.clear(); this.emit('disconnected', error);
  }
  async initialize() {
    await this.request('initialize', { clientInfo: { name:'novel_message_relay', title:'Novel Message Relay', version:'0.1.0' } });
    this.send({ jsonrpc:'2.0', method:'initialized', params:{} });
  }
  async close() {
    this.fail(new Error('Relay closed.')); this.lines.close();
    this.process.stdin.end(); this.process.kill();
    let timer;
    try { await Promise.race([this.exitPromise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Codex process did not exit; its writer lock may remain.')),5000);})]); }
    finally { clearTimeout(timer); }
  }
}

export async function resolveCodex(explicit) {
  if (explicit) return explicit;
  const base = path.join(process.env.LOCALAPPDATA ?? '', 'OpenAI', 'Codex', 'bin');
  try {
    const entries = await Promise.all((await readdir(base)).map(async name => {
      const file = path.join(base, name, 'codex.exe');
      try { return { file, time:(await stat(file)).mtimeMs }; } catch { return null; }
    }));
    const found = entries.filter(Boolean).sort((a,b) => b.time-a.time)[0];
    if (found) return found.file;
  } catch {}
  return process.platform === 'win32' ? 'codex.exe' : 'codex';
}

export function validateInput(input) {
  if (!input || typeof input.message !== 'string' || !input.message.trim()) throw new Error('message must contain the exact message to forward.');
  if (Buffer.byteLength(input.message, 'utf8') > 2000000) throw new Error('Message too large; nothing was sent.');
  if (input.kind !== undefined && !['message','draft'].includes(input.kind)) throw new Error('Invalid message kind.');
  if (input.kind === 'draft' && (!Number.isSafeInteger(input.chapter) || input.chapter < 1 || !Number.isSafeInteger(input.revision) || input.revision < 1)) throw new Error('A draft needs a positive chapter number and revision number.');
  if (input.message_id !== undefined && (typeof input.message_id !== 'string' || !input.message_id.trim() || input.message_id.length > 200)) throw new Error('message_id must be a nonempty string of at most 200 characters.');
  if (Object.keys(input).some(key => !['message','kind','chapter','revision','message_id'].includes(key))) throw new Error('Unexpected relay input field.');
}

export async function archiveApproved(root, input, review, provenance) {
  if (input.kind !== 'draft' || !['approved','approved_with_pending_fixes'].includes(review.verdict)) return null;
  if (!root) throw new Error('No archive folder configured.');
  const id = provenance.archiveId ?? randomUUID();
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(id)) throw new Error('Invalid archive identifier.');
  const savedAt = provenance.completedAt ?? new Date().toISOString();
  const stamp = new Date(savedAt).toISOString().replace(/[:.]/g,'-');
  const label = review.verdict === 'approved' ? '编辑通过' : '编辑通过_待落实小改';
  const name = `第${String(input.chapter).padStart(3,'0')}章_第${input.revision}稿_${label}_${stamp}_${id}`;
  await mkdir(root, { recursive:true });
  const staging = path.join(root, '.pending-' + id); const destination = path.join(root, name);
  const receipt = JSON.stringify({
    schemaVersion:1, chapter:input.chapter, revision:input.revision, verdict:review.verdict,
    source:'exact_submitted_message', sha256:digest(input.message), savedAt,
    authorAccepted:false, ...provenance
  }, null, 2);
  const files = [['正文.txt',input.message],['审核回复.txt',review.reply],['记录.json',receipt]];
  // A stable delivery id makes an interrupted archive safely repeatable.
  try {
    await stat(destination);
    for (const [file, expected] of files) if (await readFile(path.join(destination,file),'utf8') !== expected) throw new Error('Existing archive differs; no files were overwritten.');
    return destination;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await mkdir(staging,{recursive:true});
  for (const [file, expected] of files) {
    try { await writeFile(path.join(staging,file),expected,{encoding:'utf8',flag:'wx'}); }
    catch(error) { if(error.code!=='EEXIST'||await readFile(path.join(staging,file),'utf8')!==expected)throw error; }
  }
  await rename(staging, destination); return destination;
}

export class Relay {
  constructor(config, rpcFactory = (cmd,args) => new Rpc(cmd,args)) { this.config=config; this.rpcFactory=rpcFactory; this.busy=false; this.cache=new Map(); this.rpc=null; this.loaded=false; this.connecting=null; }
  async backend() {
    if(this.connecting)return this.connecting;
    if(this.rpc&&!this.rpc.closed)return this.rpc;
    this.connecting=(async()=>{
      const rpc=this.rpcFactory(await resolveCodex(this.config.codexCommand),this.config.appServerArgs??['app-server','--stdio']);
      this.rpc=rpc;this.loaded=false;
      rpc.on('disconnected',()=>{if(this.rpc===rpc)this.loaded=false;});
      try {await rpc.initialize();return rpc;}
      catch(e){if(this.rpc===rpc)this.rpc=null;await rpc.close();throw e;}
    })();
    try{return await this.connecting;}finally{this.connecting=null;}
  }
  async close() {if(this.connecting)await this.connecting.catch(()=>{});const rpc=this.rpc;this.rpc=null;this.loaded=false;if(rpc)await rpc.close();}
  async prepareEditor(rpc) {
    const before=await rpc.request('thread/read',{threadId:this.config.threadId,includeTurns:false});
    if(before.thread.status?.type==='active')throw new Error('Editor is busy. Wait for its current turn; nothing was sent.');
    try{if(!this.loaded){await rpc.request('thread/resume',{threadId:this.config.threadId,excludeTurns:true});this.loaded=true;}}
    catch(error){
      if(/active writer/i.test(error.message))throw new Error('原审稿聊天仍被 Codex 桌面端或另一个客户端占用。请先在那边释放连接；若切换聊天后仍占用，可完整退出 Codex 桌面端再点接管。未发送消息，也未另建聊天。');
      throw error;
    }
  }
  async acquire() {
    if(this.busy)throw new Error('已有审稿正在处理，暂不能接管。');
    this.busy=true;
    try{const rpc=await this.backend();await this.prepareEditor(rpc);return {ok:true,modelCallsStarted:0};}
    catch(error){await this.close();throw error;}
    finally{this.busy=false;}
  }
  async status() {
    if(this.connecting)await this.connecting;
    const existing=this.rpc&&!this.rpc.closed?this.rpc:null;
    const rpc=existing??this.rpcFactory(await resolveCodex(this.config.codexCommand),this.config.appServerArgs??['app-server','--stdio']);
    try {if(!existing)await rpc.initialize();const r=await rpc.request('thread/read',{threadId:this.config.threadId,includeTurns:false});
      return {editorThreadId:r.thread.id,editorTitle:r.thread.name??null,status:r.thread.status?.type,busy:this.busy,connectionOnly:!this.loaded,modelCallsStarted:0,archiveRoot:this.config.archiveRoot};
    } finally {if(!existing)await rpc.close();}
  }
  async readCompleted(turnId) {
    if(typeof turnId!=='string'||!turnId)throw new Error('No confirmed turn id. Inspect the dedicated editor chat before deciding what to do.');
    const rpc=await this.backend();
    let cursor=null,turn;
    for(let page=0;page<20;page++){
      const result=await rpc.request('thread/turns/list',{threadId:this.config.threadId,limit:50,sortDirection:'desc',itemsView:'full',...(cursor?{cursor}:{})});
      turn=result.data.find(item=>item.id===turnId);if(turn)break;
      cursor=result.nextCursor;if(!cursor)break;
    }
    if(!turn)throw new Error('The submitted turn was not found. Nothing was resent.');
    if(turn.status!=='completed'){
      const error=new Error('Editor turn is '+turn.status+'. Nothing was resent.');
      if(['interrupted','failed'].includes(turn.status))error.terminalStatus=turn.status;
      throw error;
    }
    let items=turn.items??[];
    if(!items.length){
      let next=null;
      do{const result=await rpc.request('thread/items/list',{threadId:this.config.threadId,turnId,sortDirection:'asc',...(next?{cursor:next}:{})});items.push(...result.data.map(entry=>entry.item));next=result.nextCursor;}while(next);
    }
    const finals=items.filter(item=>item.type==='agentMessage'&&item.phase!=='commentary');
    return this.parseReview(finals.map(item=>item.text),turnId);
  }
  parseReview(finals,turnId){
    if(finals.length!==1)throw new Error('Expected one complete editor response; received multiple or missing final messages. See the dedicated editor chat; nothing was archived.');
    let review;try{review=expand(JSON.parse(finals[0]));}catch{throw new Error('Editor response did not match relay protocol. See the dedicated editor chat; nothing was archived.');}
    if(!review||typeof review.reply!=='string'||!review.reply.trim()||!verdicts.includes(review.verdict)||Object.keys(review).some(key=>!['reply','verdict','continuity'].includes(key)))throw new Error('Invalid editor decision; nothing was archived.');
    if(review.continuity!==undefined&&review.continuity!==null&&validateDelta(review.continuity).status==='invalid')throw new Error('Invalid editor continuity delta; nothing was archived.');
    return {...review,threadId:this.config.threadId,turnId};
  }
  async send(input, signal, hooks={}) {
    validateInput(input);
    const key=digest(JSON.stringify([input,hooks.packet??null,hooks.muse??null]));
    if (this.cache.has(key)) {
      const cached=this.cache.get(key);
      if(cached.archiveError){
        try{cached.archive=await archiveApproved(this.config.archiveRoot,input,cached,{editorThreadId:cached.threadId,editorTurnId:cached.turnId});cached.archiveError=null;}
        catch(error){cached.archiveError=error.message;}
      }
      return cached;
    }
    if (this.busy) throw new Error('Another relay request is running. Nothing was sent.');
    this.busy=true;
    let rpc,turnId=null,submitted=false,usage=null,sentChars=0;
    const lean=this.config.economy===true&&input.kind==='draft';
    try {
      if(signal?.aborted)throw new Error('Relay cancelled before submission.');
      rpc=await this.backend();
      await this.prepareEditor(rpc);
      const events=[],buffered=[];let terminal=false,terminalStatus=null,settle,fail,stop;
      const completion=new Promise((resolve,reject)=>{settle=resolve;fail=reject;});completion.catch(()=>{});
      const stopped=new Promise((_,reject)=>{stop=reject;});stopped.catch(()=>{});
      const onAbort=()=>stop(new Error('Relay cancelled. Submitted text may remain in editor history.'));
      const onHuman=()=>stop(new Error('Codex requires human attention. No automatic approval was given.'));
      const onDisconnect=error=>fail(error);
      const consume=packet=>{
        const p=packet.params??{};
        if(p.threadId!==this.config.threadId)return;
        const eventTurn=p.turnId??p.turn?.id;if(eventTurn!==turnId)return;
        if(packet.method==='thread/tokenUsage/updated')usage=usageSample(p.tokenUsage?.last)??usage;
        if(packet.method==='item/completed'&&p.item?.type==='agentMessage'&&p.item.phase!=='commentary')events.push(p.item.text);
        if(packet.method==='turn/completed'){
          terminal=true;terminalStatus=p.turn.status;
          if(p.turn.status!=='completed')return fail(new Error(p.turn.error?.message??('Editor turn '+p.turn.status)));
          if(!events.length)for(const item of p.turn.items??[])if(item.type==='agentMessage'&&item.phase!=='commentary')events.push(item.text);
          settle();
        }
      };
      const onEvent=packet=>{if(!turnId)buffered.push(packet);else consume(packet);};
      rpc.on('notification',onEvent);rpc.on('disconnected',onDisconnect);rpc.on('humanRequired',onHuman);signal?.addEventListener('abort',onAbort,{once:true});
      const timer=setTimeout(()=>stop(new Error('Timed out waiting for editor. Delivery may be incomplete; do not automatically resend.')),this.config.turnTimeoutMs??1200000);
      try{
        await hooks.onSubmitting?.();
        if(signal?.aborted)throw new Error('Relay cancelled before submission.');
        submitted=true;
        const userInput=[{type:'text',text:hooks.packet??input.message}];
        if(hooks.muse)userInput.push({type:'text',text:hooks.muse});
        if(typeof hooks.continuityContext==='string'&&hooks.continuityContext.trim())userInput.push({type:'text',text:hooks.continuityContext});
        if(input.kind==='draft') userInput.push({type:'text',text:'【主编提醒，勿复述】T1作者裁决。T2 Codex主导剧情、爽点和悬念，先独立判断，再评估T3副编Muse的读者建议。事实核原文，偏好不当共识，择优取舍。T3 Gemini执笔。'});
        sentChars=userInput.reduce((n,u)=>n+u.text.length,0);
        const started=await rpc.request('turn/start',{
          threadId:this.config.threadId,input:userInput,
          ...(this.config.model?{model:this.config.model}:{}),
          ...(this.config.reasoningEffort?{effort:this.config.reasoningEffort}:{}),
          outputSchema:lean?compactSchema(legacyReviewSchema,this.config.continuityEnabled!==false):this.config.continuityEnabled===false?legacyReviewSchema:reviewSchema,sandboxPolicy:{type:'readOnly'},approvalPolicy:'never'
        });
        turnId=started.turn.id;
        await hooks.onStarted?.(turnId);
        for(const packet of buffered)consume(packet);
        if(signal?.aborted)onAbort();
        await Promise.race([completion,stopped]);
      }catch(error){
        if(submitted&&!terminal){
          // Keep the mutex until our own turn ends, or until its process exits.
          if(turnId&&!rpc.closed){
            try{
              await rpc.request('turn/interrupt',{threadId:this.config.threadId,turnId},5000);
              let grace;
              try{await Promise.race([completion.catch(()=>{}),new Promise((_,reject)=>{grace=setTimeout(()=>reject(new Error('Interrupt not confirmed.')),this.config.interruptGraceMs??8000);})]);}
              finally{clearTimeout(grace);}
              if(!terminal)await this.close();
            }catch{await this.close();}
          }else await this.close();
        }
        // Completion can win the race with a user's cancellation. Preserve the actual reply.
        if(terminalStatus!=='completed'){error.confirmedStopped=terminal;throw error;}
      }finally{
        clearTimeout(timer);rpc.off('notification',onEvent);rpc.off('disconnected',onDisconnect);rpc.off('humanRequired',onHuman);signal?.removeEventListener('abort',onAbort);
      }
      const review=this.parseReview(events,turnId);
      let archive=null,archiveError=null;
      const completedAt=new Date().toISOString();
      const result={...review,metrics:{usage,sentChars,replyChars:events[0].length,lean,diff:input.kind==='draft'&&!!hooks.packet,muse:!!hooks.muse},archive,archiveError,sha256:digest(input.message),completedAt};
      await hooks.onReviewed?.(result);
      if(!hooks.manageArchive){
        try {archive=await archiveApproved(this.config.archiveRoot,input,review,{editorThreadId:this.config.threadId,editorTurnId:turnId});}catch(e){archiveError=e.message;}
        result.archive=archive;result.archiveError=archiveError;
      }
      this.cache.set(key,result); if(this.cache.size>32)this.cache.delete(this.cache.keys().next().value);
      return result;
    }catch(error){error.delivery=submitted?'unknown':'not_sent';error.turnId=turnId;throw error;}
    finally{this.busy=false;}
  }
}
