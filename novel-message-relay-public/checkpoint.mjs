import {digest} from './continuity.mjs';

// Walk the actual run backwards. Never fill holes by matching chapter numbers elsewhere.
export function checkpoint(records,index,id){
  const ordered=records.filter(r=>r.input.kind==='draft').sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  const pos=ordered.findIndex(r=>r.id===id),end=ordered[pos];
  if(!end||end.input.chapter<10)throw Error('未找到十章节点');
  const blocks=[];
  for(const r of ordered.slice(pos)){
    if(r.threadId!==end.threadId||
       Date.parse(blocks.at(-1)?.time??end.createdAt)-Date.parse(r.createdAt)>86400000)break;
    if(r.state==='completed'&&r.review?.verdict==='revise'&&r.input.chapter===blocks.at(-1)?.chapter)continue;
    const n=end.input.chapter-blocks.length;
    if(r.input.chapter!==n||r.state!=='completed'||!['approved','approved_with_pending_fixes'].includes(r.review?.verdict))break;
    const hash=digest(r.input.message);
    const same=x=>x.source?.deliveryId===r.id&&x.source.sha256===hash;
    const lines=index.conflicts.filter(c=>same(c)&&!c.resolved).map(c=>'待核 '+c.id+' '+c.description);
    const labels={thread:'伏笔',state:'状态',timeline:'时间',knowledge:'知情'};
    for(const f of Object.values(index.facts)){
      if(!same(f)||!labels[f.type]||!f.accepted||['candidate','retracted'].includes(f.status))continue;
      lines.push([f.id,labels[f.type],f.knower,f.threadStatus,f.pendingFix?'待改':'',f.certainty!=='confirmed'?f.certainty:'',f.statement].filter(Boolean).join(' '));
    }
    blocks.push({time:r.createdAt,chapter:n,title:'第'+n+'章 · 第'+r.input.revision+'稿 '+r.input.message.split(/\r?\n/)[0].slice(0,35),lines});
    if(blocks.length===10)break;
  }
  if(blocks.length!==10)throw Error('未找到连续十章通过稿，已停止拼接。请核对版本及缺章。');
  let text='仅查伏笔、人物状态及时间线。以下为历史变化，核对标题及版本后使用。缺项不代表无问题。\n';
  for(const block of blocks.reverse()){
    text+=block.title+'\n';
    let used=0,skip=0;
    for(const line of block.lines){
      if(used+line.length+1>410){skip++;continue;}
      text+=line+'\n';used+=line.length+1;
    }
    if(!block.lines.length)text+='无可核验的相关条目\n';
    if(skip)text+='另有'+skip+'项未列\n';
  }
  if(text.length>5000)throw Error('查账包超出预算');
  return text;
}
