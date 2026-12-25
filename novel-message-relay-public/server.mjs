import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { loadSettings,ensureService,localCall } from './local.mjs';

const config=await loadSettings(process.argv[2]);
const active=new Map();const session=randomUUID();let initialized=false,closing=false;
const send=packet=>{if(!closing)process.stdout.write(JSON.stringify({jsonrpc:'2.0',...packet})+'\n');};
const tools=[
  {name:'relay_status',description:'只读检查程序专用编辑聊天、中转模式与连续性档案状态。不启动模型。暂停或需要人工核对时，停止写作和重试，等待作者。',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'relay_get_continuity',description:'只读检索连续性档案上下文包（不启动模型，不读其他项目或凭据）。写作新章或修改稿件前，传入chapter与本章涉及的entities（人物/地点/能力）或query/ids，获取已入档设定、人物当前状态、知情边界、未回收伏笔及出处引文。摘录仅含已入档工作依据，查不到不等于无矛盾；需要语言、心理和现场因果时回查原文。',inputSchema:{type:'object',properties:{chapter:{type:'integer',minimum:1,description:'当前准备写作或核对的章号。'},entities:{type:'array',items:{type:'string',maxLength:40},maxItems:12,description:'相关人物、地点或能力名称。'},query:{type:'string',maxLength:200,description:'可选关键词查询。'},ids:{type:'array',items:{type:'string',maxLength:20},maxItems:20,description:'可选指定档案编号（F/A开头）查看详情与替代链。'},budget_chars:{type:'integer',minimum:400,maximum:8000,description:'上下文字符预算，默认约1800中文字。'}},additionalProperties:false}},
  {name:'relay_to_editor',description:'提交完整原文供存档及审核，只有作者手选小改验收时向编辑发送差异，等待并返回完整编辑回复。提交正文时kind=draft，message只放完整正文，chapter和revision为实际章号稿次，message_id请保持稳定。明确通过的提交稿由普通程序保存，并在启用连续性档案时自动为审稿附上精简依据、校验并入档本轮增量。逐条确认模式会等待作者放行；暂停、错误、control.stopRequested=true时停止写作及重试，等待作者。程序不会自行规划剧情或推进章节。相同已完成投递重启后也不会重复调用模型。',inputSchema:{type:'object',properties:{message:{type:'string'},kind:{type:'string',enum:['message','draft']},chapter:{type:'integer',minimum:1},revision:{type:'integer',minimum:1},message_id:{type:'string',maxLength:200,description:'同一投递重试保持一致；不同正文或确实重新审稿使用新标识。'}},required:['message'],additionalProperties:false}}
];
async function cancel(request){
  request.cancelRequested=true;
  try{await localCall(config,'/api/cancel',{clientRequestId:request.clientRequestId});}catch{}
}
async function handle(packet){
  if(!packet||typeof packet!=='object')return;
  const {id,method,params={}}=packet;
  if(method==='notifications/cancelled'){const request=active.get(params.requestId);if(request)await cancel(request);return;}
  if(method==='notifications/initialized'){initialized=true;return;}
  if(id===undefined)return;
  try{
    let result;
    if(method==='initialize')result={protocolVersion:params.protocolVersion??'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'novel-message-relay',version:'0.4.0'}};
    else if(method==='ping')result={};
    else if(!initialized)throw new Error('MCP initialization is not complete.');
    else if(method==='tools/list')result={tools};
    else if(method==='tools/call'){
      if(active.has(id))throw new Error('Duplicate active request id.');
      const request={clientRequestId:session+':'+String(id),cancelRequested:false};active.set(id,request);
      try{
        await ensureService(config);
        if(request.cancelRequested)throw new Error('本次工具调用已取消，未开始新的审稿。');
        if(params.name==='relay_status'){
          const status=await localCall(config,'/api/status');result={content:[{type:'text',text:JSON.stringify(status)}]};
        }else if(params.name==='relay_get_continuity'){
          const response=await localCall(config,'/api/continuity/context',params.arguments??{});
          const {text,...meta}=response;
          result={content:[{type:'text',text}],structuredContent:meta};
        }else if(params.name==='relay_to_editor'){
          const response=await localCall(config,'/api/send',{input:params.arguments,clientRequestId:request.clientRequestId});
          const {reply,...receipt}=response;
          // Keep long prose exactly once in the model's context.
          const content=[{type:'text',text:reply}];
          if(receipt.archiveError)content.push({type:'text',text:'审稿已完成但存稿失败，请暂停。作者可在控制面板仅补存，无需再次审稿。'});
          if(receipt.continuityError)content.push({type:'text',text:'审稿与存稿已完成，但连续性档案更新失败，请暂停。作者可在控制面板仅修复档案，无需再次审稿。'});
          result={content,structuredContent:receipt,...((receipt.archiveError||receipt.continuityError)?{isError:true}:{})};
        }else throw new Error('Unknown tool.');
      }catch(error){result={isError:true,content:[{type:'text',text:error.message}],...(error.receipt?{structuredContent:error.receipt}:{})};}
      finally{active.delete(id);}
    }else return send({id,error:{code:-32601,message:'Unknown method'}});
    send({id,result});
  }catch(error){send({id,error:{code:-32603,message:error.message}});}
}
const input=createInterface({input:process.stdin});
input.on('line',line=>{try{handle(JSON.parse(line)).catch(()=>{});}catch{send({id:null,error:{code:-32700,message:'Invalid JSON'}});}});
input.on('close',()=>{closing=true;Promise.allSettled([...active.values()].map(cancel)).catch(()=>{});});
process.stdout.on('error',()=>{});
