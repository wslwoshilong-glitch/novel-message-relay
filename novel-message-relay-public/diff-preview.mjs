import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';

const size = s => Array.from(s).length;
const sha = s => createHash('sha256').update(s).digest('hex');
const paragraphs = s => s.replace(/^\uFEFF/, '').split(/\r\n?|\n/).filter(p=>p.trim());
export function preview(oldText,newText,issues) {
  const a=paragraphs(oldText), b=paragraphs(newText);
  if(!a.length || !b.length || a[0].trim()!==b[0].trim()) throw Error('请核对两稿标题与版本线');
  if(!issues?.trim()) throw Error('缺少首审意见');
  if(a.length*b.length>4000000) throw Error('篇幅过大，请按章处理');
  // Longest common subsequence of nonblank lines. Keep both sides of deletions.
  const dp=Array.from({length:a.length+1},()=>new Uint32Array(b.length+1));
  for(let i=a.length-1;i>=0;i--) for(let j=b.length-1;j>=0;j--)
    dp[i][j]=a[i]===b[j]?1+dp[i+1][j+1]:Math.max(dp[i+1][j],dp[i][j+1]);
  const rows=[];
  let i=0,j=0;
  while(i<a.length || j<b.length){
    if(i<a.length && j<b.length && a[i]===b[j]) rows.push([' ',a[i++],++j]);
    else if(i<a.length && (j===b.length || dp[i+1][j]>=dp[i][j+1])) rows.push(['-',a[i++],i]);
    else rows.push(['+',b[j++],j]);
  }
  const lines=[];
  let last=-1;
  rows.forEach(([op,s,n],k)=>{
    if(op===' ' && ![rows[k-1],rows[k+1]].some(r=>r && r[0]!==' ')) return;
    if(k>last+1) lines.push('…');
    lines.push(op+n+' '+s);
    last=k;
  });
  const delta=lines.join('\n');
  const packet=['仅按原编号答通过或不通过及一句理由。证据不足标待核。不新增意见、不改句。','原意见',issues,'旧稿为减号，新稿为加号，空格为新稿上下文。',delta].join('\n');
  const mode=!delta?'无段落差异，核对排版及意见':size(packet)>1500 || size(packet)>=size(newText)?'整章复审':'差异候选，先核对版本与意见范围';
  return {base:sha(oldText),revision:sha(newText),fullChars:size(newText),diffChars:size(delta),packetChars:size(packet),mode,packet};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.argv.length!==5) throw Error('用法 node diff-preview.mjs 初稿.txt 修订稿.txt 编号意见.txt');
  const {packet,...info}=preview(...process.argv.slice(2).map(p=>readFileSync(p,'utf8')));
  console.log(info);
  if(info.mode.startsWith('差异候选')) console.log(packet);
}
