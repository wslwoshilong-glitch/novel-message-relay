import {isTrial,runTrial} from './muse-trial.mjs';
import {selectable,libraryAction} from './muse-library.mjs';
import {candidate,museContext} from './economy.mjs';
import {askMuse,eligible} from './muse-client.mjs';
import {checkpoint} from './checkpoint.mjs';
import path from 'node:path';
import { archiveApproved, digest, validateInput } from './relay.mjs';
import { ContinuityStore } from './continuity.mjs';

const persistedReview = review => ({
  reply: review.reply,
  verdict: review.verdict,
  ...(review.continuity !== undefined ? { continuity: review.continuity } : {})
});

export class Controller {
  constructor(config,relay,store,continuity=null){
    this.config=config;this.relay=relay;this.store=store;this.mode='manual';this.active=null;
    this.unresolved=new Set();this.cancelledClients=new Set();this.lastProbe=null;
    this.continuityEnabled=config.continuityEnabled!==false;
    const continuityRoot=config.continuityRoot??null;
    this.continuity=continuity??(continuityRoot?new ContinuityStore({
      root:continuityRoot,archiveRoot:config.archiveRoot,
      budgetChars:config.continuityBudgetChars??1800,
      historySources:config.continuityHistorySources??[]
    }):null);
  }
  async init(){
    await this.store.init();
    await this.store.recoverInterrupted();
    if(this.continuity){
      await this.continuity.init();
      await this.syncHistoricalRecords();
    }
    for(const record of await this.store.allRecords())if(record.state==='delivery_unknown')this.unresolved.add(record.id);
    if(this.unresolved.size)this.mode='paused';
  }
  async syncHistoricalRecords(){
    const records=(await this.store.allRecords()).slice().reverse();
    for(const record of records){
      if(record.input?.kind!=='draft'||!record.review||!['completed','continuity_failed'].includes(record.state))continue;
      if(record.continuity?.batchId)continue;
      try{
        const summary=await this.continuity.ingest({
          deliveryId:record.id,input:record.input,verdict:record.review.verdict,
          delta:record.review.continuity,archive:record.archive??null,
          turnId:record.turnId??null,completedAt:record.completedAt??record.updatedAt
        });
        await this.store.update(record.id,{continuity:summary,continuityError:null});
      }catch{}
    }
    try{
      const status=await this.continuity.status();
      if(!status.coverage.inventoryAt)await this.continuity.inventory();
    }catch{}
  }
  async update(id,patch){
    const record=await this.store.update(id,patch);
    if(record.state==='delivery_unknown')this.unresolved.add(id);else this.unresolved.delete(id);
    return record;
  }
  async state(){
    const latest=await this.store.list(20);
    const unresolved=await Promise.all([...this.unresolved].filter(id=>!latest.some(record=>record.id===id)).map(id=>this.store.get(id)));
    const recent=[...unresolved.filter(Boolean),...latest].map(record=>({
      id:record.id,state:record.state,kind:record.input.kind??'message',chapter:record.input.chapter,revision:record.input.revision,
      verdict:record.review?.verdict,archive:record.archive??null,archiveError:record.archiveError??null,
      continuity:record.continuity??null,continuityError:record.continuityError??null,
      error:record.error??null,updatedAt:record.updatedAt,
      library:record.library??null,bookChoice:selectable(record,this.config.museBridge)?{hash:digest(record.input.message),title:record.input.message.trim().split(/\r?\n/)[0].slice(0,70)}:null,
      bridgeStatus:record.reviewPlan?.bridgeStatus??null,metrics:record.metrics??null,reply:record.review?.reply,turnId:record.turnId??null
    }));
    const a=this.active;
    const continuity=this.continuity?await this.continuity.status().catch(error=>({error:error.message})):null;
    return {version:'0.4.0',economy:this.config.economy===true,mode:this.mode,editorTitle:this.config.editorTitle??'程序专用审稿',archiveRoot:this.config.archiveRoot,
      continuityEnabled:this.continuityEnabled,continuityRoot:this.continuity?.root??null,continuity,
      active:a?.id?{id:a.id,diff:a.diff??null,state:a.phase,kind:a.input.kind??'message',chapter:a.input.chapter,revision:a.input.revision,message:a.input.message,submittedAt:a.createdAt}:null,
      recent,connection:{connected:!!this.relay.rpc&&!this.relay.rpc.closed,loaded:this.relay.loaded},unresolvedCount:this.unresolved.size};
  }
  metadata(record){
    const continuityError=record.continuityError??null;
    const continuity=record.continuity??null;
    const needsAuthor=record.review?.verdict==='needs_author'||Boolean(continuity?.conflicts?.some(c=>c.needsAuthor));
    const archiveStage=record.archiveError?'failed':record.archive?'saved':(record.input.kind==='draft'&&['approved','approved_with_pending_fixes'].includes(record.review?.verdict)?'pending':'not_applicable');
    const continuityStage=continuityError?'failed':continuity?.state??(this.continuityEnabled?(record.input.kind==='draft'?'pending':'not_applicable'):'disabled');
    return {
      id:record.id,verdict:record.review?.verdict,archive:record.archive??null,archiveError:record.archiveError??null,
      continuity,continuityError,
      stages:{review:'completed',archive:archiveStage,continuity:continuityStage},
      threadId:record.threadId,turnId:record.turnId??null,sha256:digest(record.input.message),
      control:{mode:this.mode,stopRequested:this.mode==='paused'||needsAuthor||!!record.archiveError||!!continuityError}
    };
  }
  async finish(record){
    if(!record.review)throw new Error('No validated editor review is available. Nothing was archived.');
    let archive=record.archive??null,archiveError=null;
    try{archive=await archiveApproved(this.config.archiveRoot,record.input,record.review,{
      editorThreadId:record.threadId,editorTurnId:record.turnId,archiveId:record.id,completedAt:record.completedAt
    });}catch(error){archiveError=error.message;}
    let continuity=record.continuity??null,continuityError=null;
    if(archiveError){
      continuity={state:'skipped_archive_failed'};
    }else if(!this.continuityEnabled||!this.continuity){
      continuity=record.continuity??{state:'disabled'};
    }else if(record.input.kind!=='draft'){
      continuity={state:'not_applicable'};
    }else{
      try{
        continuity=await this.continuity.ingest({
          deliveryId:record.id,input:record.input,verdict:record.review.verdict,
          delta:record.review.continuity,archive,turnId:record.turnId,completedAt:record.completedAt
        });
      }catch(error){
        continuityError=error.message;
        continuity={state:'continuity_failed',error:continuityError};
      }
    }
    const state=archiveError?'archive_failed':continuityError?'continuity_failed':'completed';
    const error=archiveError??continuityError??null;
    record=await this.update(record.id,{state,archive,archiveError,continuity,continuityError,error});
    const needsAuthor=record.review.verdict==='needs_author'||Boolean(continuity?.conflicts?.some(c=>c.needsAuthor));
    if(archiveError||continuityError||needsAuthor)this.mode='paused';
    return {reply:record.review.reply,...this.metadata(record)};
  }
  async continuityContext(query={}){
    if(!this.continuity)throw new Error('未配置连续性档案目录。');
    const pack=await this.continuity.context({
      chapter:query.chapter??null,
      text:typeof query.text==='string'?query.text:'',
      entities:query.entities??[],
      query:query.query??'',
      ids:query.ids??[],
      budgetChars:query.budget_chars??query.budgetChars,
      audience:query.audience??'writer'
    });
    return {...pack,continuityEnabled:this.continuityEnabled,modelCallsStarted:0};
  }
  async continuityStatus(){
    if(!this.continuity)return {enabled:false,root:null,modelCallsStarted:0};
    return {enabled:this.continuityEnabled,...(await this.continuity.status()),modelCallsStarted:0};
  }
  async submit(input,clientRequestId){
    validateInput(input);
    if(this.cancelledClients.delete(clientRequestId))throw new Error('本次连接已取消，消息未发送。');
    if(this.active)throw new Error('已有一条投递正在等待或审稿，请先处理它；本次未发送。');
    const active={input,clientRequestId,controller:new AbortController(),phase:'awaiting_approval',createdAt:new Date().toISOString()};
    this.active=active;
    let record;
    try{
      const claimed=await this.store.claim(input,this.config.threadId);record=claimed.record;active.id=record.id;
      if(record.review&&['reviewed','completed','archive_failed','continuity_failed'].includes(record.state))return await this.finish(record);
      if(['delivery_unknown','submitted_stopped','manually_resolved'].includes(record.state))throw new Error('这条消息已提交或结果待核对，不会自动重发。请在控制面板检查记录；确需重新审稿请使用新的 message_id。');
      if(this.unresolved.size)throw new Error('存在结果待核对的投递，先检查或人工结束该记录；本次未发送。');
      if(this.mode==='paused')throw new Error('中转已暂停。请在桌面控制面板选择逐条确认或自动传话；本次未发送。');
      const trial=isTrial(input,this.config.museBridge);
      if(trial&&record.trialStarted)throw Error('联调已投递，禁止重复运行。');
      if(this.mode==='manual'&&!trial){
        if(this.config.economy&&this.lastDraft&&this.lastDraft.rpc===this.relay.rpc&&this.relay.rpc&&!this.relay.rpc.closed&&this.relay.loaded)
          active.diff=candidate(this.lastDraft,input);
        await this.update(record.id,{state:'awaiting_approval',error:null});
        await new Promise((resolve,reject)=>{
          const done=(error)=>{clearTimeout(timer);active.controller.signal.removeEventListener('abort',aborted);active.approve=null;error?reject(error):resolve();};
          const aborted=()=>done(new Error('作者已取消，消息尚未发送。'));
          const timer=setTimeout(()=>done(new Error('等待作者放行超时，消息尚未发送。')),this.config.approvalTimeoutMs??1200000);
          active.approve=()=>done();active.controller.signal.addEventListener('abort',aborted,{once:true});
          if(active.controller.signal.aborted)aborted();
          else if(this.mode==='auto')done();
        });
      }
      if(active.controller.signal.aborted)throw new Error('作者已取消，消息尚未发送。');
      if(trial){
        active.phase='muse_wait';
        record=await this.update(record.id,{trialStarted:true});
        const out=await runTrial(this.config.museBridge,active.controller.signal);
        if(active.controller.signal.aborted||this.mode==='paused')throw Error('联调取消。');
        active.muse=out.muse;active.bridgeStatus='received';active.testPacket=out.packet;
      }
      if(this.mode==='auto'&&!active.muse&&!active.useDiff&&eligible(this.config.museBridge,input)){
        active.phase='muse_wait';
        const response=await askMuse(this.config.museBridge,input,active.controller.signal);
        if(active.controller.signal.aborted||this.mode!=='auto')throw Error('副编交接期间中断或模式已更改，未送主编。');
        active.bridgeStatus=response.status;
        active.muse=response.note;
      }
      active.phase='reviewing';
      this.lastDraft=null;
      const packet=active.useDiff?active.diff.packet:active.testPacket??null;
      let continuityContext=null;
      if(this.continuityEnabled&&this.continuity&&input.kind==='draft'){
        const pack=await this.continuity.context({chapter:input.chapter,text:input.message,audience:this.config.economy?'lean':'reviewer',...(this.config.economy?{budgetChars:Math.min(this.config.continuityBudgetChars??1500,packet?700:Math.max(700,5400-input.message.length-(active.muse?.length??0)))}:{})});
        continuityContext=pack.text;
      }
      const result=await this.relay.send(input,active.controller.signal,{
        manageArchive:true,
        ...(packet?{packet}:{}),...(active.muse?{muse:active.muse}:{}),
        ...(continuityContext?{continuityContext}:{}),
        onSubmitting:async()=>{record=await this.update(record.id,{state:'submitting',error:null,reviewPlan:{bridgeStatus:active.bridgeStatus??null,base:active.useDiff?active.diff.base:null,muse:active.muse||null}});},
        onStarted:async turnId=>{record=await this.update(record.id,{state:'running',turnId});},
        onReviewed:async review=>{record=await this.update(record.id,{state:'reviewed',review:persistedReview(review),metrics:review.metrics??null,turnId:review.turnId,completedAt:review.completedAt});}
      });
      // A cached Relay result is also persisted before any archive work.
      if(!record.review)record=await this.update(record.id,{state:'reviewed',review:persistedReview(result),metrics:result.metrics??null,turnId:result.turnId,completedAt:result.completedAt});
      const finished=await this.finish(record);
      if(input.kind==='draft'&&!packet&&record.review.verdict==='revise')this.lastDraft={input,review:record.review,rpc:this.relay.rpc};
      return finished;
    }catch(error){
      this.mode='paused';
      if(record){
        const current=await this.store.get(record.id);
        if(!['completed','archive_failed','continuity_failed','reviewed','delivery_unknown','submitted_stopped','manually_resolved'].includes(current.state)){
          const submitted=error.delivery==='unknown'||['submitting','running','cancelling'].includes(current.state);
          const state=submitted?(error.confirmedStopped?'submitted_stopped':'delivery_unknown'):(active.controller.signal.aborted?'cancelled_not_sent':'failed_not_sent');
          await this.update(record.id,{state,error:error.message,...(error.turnId?{turnId:error.turnId}:{})});
        }
        error.receipt={id:record.id,state:(await this.store.get(record.id)).state,turnId:error.turnId??record.turnId??null};
      }
      throw error;
    }finally{if(this.active===active)this.active=null;}
  }
  async cancel(id,clientRequestId){
    const active=this.active;
    if(!active||id&&id!==active.id||clientRequestId&&clientRequestId!==active.clientRequestId){
      if(clientRequestId){this.cancelledClients.add(clientRequestId);if(this.cancelledClients.size>1000)this.cancelledClients.delete(this.cancelledClients.values().next().value);}
      return {ok:true,cancelled:false};
    }
    if(!active.controller)return {ok:true,cancelled:false};
    this.mode='paused';
    if(active.phase!=='awaiting_approval'){
      active.phase='cancelling';
    }
    active.controller.abort();return {ok:true,cancelled:true};
  }
  async control(input){
    const {action,id}=input??{};
    if(['library_submit','library_check'].includes(action)){
      if(this.libraryBusy)throw Error('已有收录请求处理中');
      this.libraryBusy=true;
      try{return await libraryAction(this.store,this.config.museBridge,action,id,input.confirmation);}
      finally{this.libraryBusy=false;}
    }
    if(action==='checkpoint'){
      if(!this.continuity||!this.continuityEnabled)throw Error('请先启用连续性档案');
      return {text:checkpoint(await this.store.allRecords(),await this.continuity.index(),id),modelCallsStarted:0};
    }
    if(action==='mode'){
      if(!['manual','auto','paused'].includes(input.mode))throw new Error('未知运行模式。');
      if(input.mode!=='paused'&&this.unresolved.size)throw new Error('先核对结果未知的投递，或明确人工结束它，再恢复传话。');
      this.mode=input.mode;if(this.mode==='auto')this.active?.approve?.();return {ok:true};
    }
    if(action==='continuity_mode'){
      if(typeof input.enabled!=='boolean')throw new Error('连续性开关参数无效。');
      this.continuityEnabled=input.enabled;
      if(this.relay?.config)this.relay.config.continuityEnabled=input.enabled;
      return {ok:true,continuityEnabled:this.continuityEnabled};
    }
    if(action==='continuity_inventory'){
      if(!this.continuity)throw new Error('未配置连续性档案目录。');
      return {ok:true,...(await this.continuity.inventory()),modelCallsStarted:0};
    }
    if(action==='continuity_rebuild'){
      if(!this.continuity)throw new Error('未配置连续性档案目录。');
      await this.continuity.rebuild();
      return {ok:true, ...(await this.continuity.status()),modelCallsStarted:0};
    }
    if(action==='continuity_decide'){
      if(!this.continuity)throw new Error('未配置连续性档案目录。');
      return {...(await this.continuity.decide(input.decision??input)),modelCallsStarted:0};
    }
    if(action==='approve'){
      if(!this.active||this.active.id!==id||!this.active.approve)throw new Error('这条投递已不在等待放行。');
      if(input.muse&&this.active.input.kind!=='draft')throw Error('只有待审正文可以附加副编反馈');
      if(input.useDiff&&(!this.active.diff||input.base!==this.active.diff.base||this.lastDraft?.rpc!==this.relay.rpc||!this.relay.loaded||this.relay.rpc?.closed||input.muse))throw Error('验收条件已变化，请按全文送审。');
      this.active.muse=museContext(input.muse);
      this.active.useDiff=!!input.useDiff;
      this.active.approve();return {ok:true};
    }
    if(action==='cancel')return this.cancel(id);
    if(action==='acquire'){
      if(this.active)throw new Error('请先结束当前投递，再接管连接。');
      this.active={id:null,phase:'connecting',input:{message:''}};
      try{return await this.relay.acquire();}finally{this.active=null;}
    }
    if(action==='release'){
      if(this.active)throw new Error('请先结束当前投递，再释放连接。');
      this.mode='paused';this.active={id:null,phase:'reviewing'};
      try{await this.relay.close();return {ok:true};}finally{this.active=null;}
    }
    if(!['recover','repair','repair_continuity','acknowledge'].includes(action))throw new Error('未知操作。');
    if(this.active)throw new Error('请先处理当前投递。');
    // Hold the same mutex for read recovery and archive repair as for a send.
    this.active={id:null,phase:'reviewing',input:{message:''}};
    try{
      let record=await this.store.get(id);if(!record)throw new Error('找不到投递记录。');
      if(action==='acknowledge'){
        if(record.state!=='delivery_unknown')throw new Error('只有结果待核对的记录需要人工结束。');
        const status=await this.relay.status();if(status.status==='active')throw new Error('编辑仍在运行，请等待或中断后再核对。');
        await this.update(id,{state:'manually_resolved',authorAcknowledgedAt:new Date().toISOString(),error:'作者已人工核对并结束；程序未重发、未判定通过、未补存。'});
        return {ok:true};
      }
      if(record.review){
        const receipt=await this.finish(record);
        if(action==='repair_continuity'&&receipt.continuityError)throw new Error(receipt.continuityError);
        if(action==='repair'&&receipt.archiveError)throw new Error(receipt.archiveError);
        return {ok:true,stages:receipt.stages};
      }
      if(['repair','repair_continuity'].includes(action))throw new Error('没有已验证的审核回复，不能补存或修复档案。');
      try{
        const review=await this.relay.readCompleted(record.turnId);
        record=await this.update(id,{state:'reviewed',review:persistedReview(review),completedAt:record.completedAt??new Date().toISOString()});
        await this.finish(record);return {ok:true};
      }catch(error){
        if(error.terminalStatus)await this.update(id,{state:'submitted_stopped',error:'已核对编辑回合状态：'+error.terminalStatus+'；未重发、未存稿。'});
        throw error;
      }
    }finally{this.active=null;}
  }
}
