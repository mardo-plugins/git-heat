import {escapeHtml} from "./blame.js";
import {parseNumstatLog,scoreHotspots} from "./history.js";

const xml = s => escapeHtml(String(s).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g,"�"));
const day = 86400;
const rank = entries => [...entries].sort((a,b)=>b[1]-a[1] || (a[0]<b[0]?-1:1));

// Only scan prose. Keep quote examples and fenced snippets out of the
// dashboard, including backticks shorter than the surrounding fence.
function* targets(text) {
  const rows=text.replace(/^\uFEFF/,"").split(/\r\n?|\n/);
  let first=0, fence="";
  if (/^---[ \t]*$/.test(rows[0])) {
    for (let i=1;i<rows.length;i++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(rows[i])) {first=i+1;break;}
    }
  }
  for (let i=first;i<rows.length;i++) {
    const line=rows[i];
    const run=/^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (run) {
      const tail=line.slice(run[0].length);
      if (fence) {
        if (run[1][0]===fence[0] && run[1].length>=fence.length && !tail.trim()) fence="";
      } else if (run[1][0]!=="`" || !tail.includes("`")) fence=run[1];
      continue;
    }
    if (fence || /^ {0,3}>/.test(line) || !line.includes("[")) continue;
    const token=/`+|\[\[|\]\(/g;
    let code=0, m, budget=line.length*4;
    while (budget>0 && (m=token.exec(line))) {
      if (line[m.index-1]==="\\") continue;
      if (m[0][0]==="`") {
        if (!code || code===m[0].length) code=code?0:m[0].length;
        continue;
      }
      if (code) continue;
      const begin=token.lastIndex, wiki=m[0]==="[[", angle=!wiki && line[begin]==="<";
      const start=begin+Number(angle);
      let j=start, depth=0;
      // Balance literal parentheses and brackets. A malformed link must
      // never trigger an unbounded search for each subsequent opener.
      for (;j<line.length && j-start<=2048 && --budget>=0;j++) {
        const c=line[j];
        if (c==="\\") {j++;continue;}
        if (angle) {if (c===">") break;continue;}
        if (wiki && c==="[") {if (line[j+1]==="[") break;depth++;}
        else if (!wiki && c==="(") depth++;
        else if (c===(wiki?"]":")")) {if (!depth) break;depth--;}
        else if (!wiki && (c===" " || c==="\t")) break;
      }
      if (budget<0 || j===start || j-start>2048) continue;
      if (wiki) {
        if (!line.startsWith("]]",j)) continue;
        token.lastIndex=j+2;
      } else {
        if (angle && line[j]!==">") continue;
        const end=j+Number(angle);
        const close=/^(?:[ \t]+"[^"]{0,512}")?\)/.exec(line.slice(end,end+1024));
        if (!close) continue;
        token.lastIndex=end+close[0].length;
      }
      const raw=line.slice(start,j).replace(/\\([()[\] ])/g,"$1");
      yield [wiki?raw.split("|",1)[0]:raw,wiki];
    }
  }
}

function links(text, path, files) {
  const out = new Set(), parent = path.split("/").slice(0,-1);
  for (const [raw,wiki] of targets(text)) {
    let dest = raw.split("#",1)[0];
    if (!dest || /^(?:[a-z]+:|\/\/)/i.test(dest)) continue;
    try { dest = decodeURIComponent(dest); } catch { continue; }
    const parts = dest.startsWith("/") ? [] : parent.slice();
    for (const part of dest.split("/")) {
      if (part === "..") parts.pop();
      else if (part && part !== ".") parts.push(part);
    }
    const rel = parts.join("/");
    for (const target of wiki ? [rel,rel+".md",dest,dest+".md"] : [rel]) {
      if (files.has(target)) { out.add(target); break; }
    }
    if (out.size===100) break;
  }
  return [...out];
}

export function analyze(raw,path,text,now=Date.now()/1000) {
  if (!raw || raw.length>1100000) return null;
  const commits=parseNumstatLog(raw);
  if (!commits.length || commits.reduce((n,c)=>n+c.files.length,0)>12000) return null;
  const ranked=scoreHotspots(commits,now);
  const byPath=new Map(ranked.map(row=>[row.path,row]));
  const activity=Array(14).fill(0), authors=new Map(), pairs=new Map();
  // Trace aliases backwards. A later reuse of a renamed path is a different file.
  const aliases=new Map(), counts=new Map(), latest=new Map();
  let broad=0, touches=0;
  for (const [index,commit] of commits.entries()) {
    const bin=13+Math.floor(commit.time/day)-Math.floor(now/day);
    if (bin>=0 && bin<14) activity[bin]++;
    const paths=new Set();
    const renamed=[];
    for (const f of commit.files) {
      const current=aliases.get(f.path) || f.path;
      paths.add(current);
      if (f.old) renamed.push([f.path,f.old,current]);
    }
    for (const [dest] of renamed) aliases.delete(dest);
    for (const [,old,current] of renamed) aliases.set(old,current);
    for (const p of paths) {
      if (!counts.has(p)) { counts.set(p,new Map()); latest.set(p,index); }
      const map=counts.get(p);
      map.set(commit.author,(map.get(commit.author)||0)+1);
    }
    if (!paths.has(path)) continue;
    touches++;
    authors.set(commit.author,(authors.get(commit.author)||0)+1);
    if (paths.size>30) {broad++;continue;}
    for (const p of paths) if (p!==path) pairs.set(p,(pairs.get(p)||0)+1);
  }
  const contributors=rank(authors);
  let factor=0,sum=0;
  while (sum<touches*0.8) sum+=contributors[factor++][1];
  const stale=byPath.has(path)?links(text,path,byPath).filter(p=>latest.get(p)<latest.get(path)):[];
  const hotspots=ranked.slice(0,16).map(f=>{
    const [name,n]=rank(counts.get(f.path)||[])[0] || ["Unknown",0];
    return {...f,owner:name,percent:Math.round(100*n/f.commits)};
  });
  return {commits:commits.length,activity,hotspots,contributors,factor,touches,broad,stale,pairs:rank(pairs).slice(0,10)};
}

export function chart(report) {
  const bins=report.activity, max=Math.max(1,...bins);
  const points=bins.map((v,i)=>(10+i*36)+","+(64-54*v/max).toFixed(1)).join(" ");
  let out='<svg xmlns="http://www.w3.org/2000/svg" version="1.1" viewBox="0 0 488 260" width="100%" role="img">'+
    '<title>Commit activity over 14 UTC days and age-weighted line churn</title>'+
    '<polyline points="'+points+'" stroke="#0d9488" stroke-width="2.5" fill="none"/>';
  bins.forEach((v,i)=>{out+='<circle cx="'+(10+i*36)+'" cy="'+(64-54*v/max).toFixed(1)+'" r="3" fill="#0d9488"><title>'+v+' commits</title></circle>';});
  function tile(rows,x,y,w,h) {
    if (!rows.length || w<1 || h<1) return;
    if (rows.length===1) {
      const f=rows[0], color=f.intensity>.65?"#b83b35":f.intensity>.28?"#a35a12":"#126970";
      out+='<rect x="'+x+'" y="'+y+'" width="'+w+'" height="'+h+'" fill="'+color+'" stroke="#fff">'+
        '<title>'+xml(f.path)+' · '+f.churn+' changed lines</title></rect>';
      if (w>24 && h>18) out+='<text x="'+(x+6)+'" y="'+(y+14)+'" font-size="12" fill="#fff">'+(report.hotspots.indexOf(f)+1)+'</text>';
      return;
    }
    const total=rows.reduce((s,f)=>s+f.score,0);
    let k=1,part=rows[0].score;
    while (k<rows.length-1 && part<total/2) part+=rows[k++].score;
    const cut=Math.round((w>=h?w:h)*part/total);
    tile(rows.slice(0,k),x,y,w>=h?cut:w,w>=h?h:cut);
    tile(rows.slice(k),x+(w>=h?cut:0),y+(w>=h?0:cut),w>=h?w-cut:w,w>=h?h:h-cut);
  }
  tile(report.hotspots.filter(f=>f.score>0),2,78,484,180);
  return out+"</svg>";
}

export function dashboard(r,path) {
  const list=(items,empty)=>items.length?"<ol>"+items.map(t=>"<li>"+xml(t)+"</li>").join("")+"</ol>":"<p>"+empty+"</p>";
  return '<article style="max-height:76vh;width:min(76vw,650px);overflow:auto;padding:16px;overflow-wrap:anywhere;user-select:text">'+
    "<h2>Git Heat · "+xml(path)+"</h2><p>"+r.commits+" non-merge commits · latest 14 UTC days</p>"+chart(r)+
    "<h3>Hotspots · weighted churn</h3>"+list(r.hotspots.map(f=>f.path+" · "+f.commits+" touches · "+f.churn+
      " changed lines · "+f.owner+" "+f.percent+"%"+(f.percent>=80 && f.commits>=3?" · silo":"")),"No changes.")+
    "<h3>Ownership · "+r.touches+" touches</h3><p>Bus factor estimate (80% of touches) · "+(r.factor||"unknown")+"</p>"+
    list(r.contributors.slice(0,12).map(([a,n])=>a+" · "+n),"No sampled history for this path.")+
    "<h3>Edited together</h3>"+list(r.pairs.map(([p,n])=>p+" · "+n+" shared commits"),"No co-changes.")+
    "<p>"+r.broad+" bulk commits excluded from pairing.</p><h3>Linked files changed later</h3>"+
    list(r.stale,"No newer targets found in the sample.")+"<p>Review links before updating prose. Author names and dates are local Git metadata.</p></article>";
}

// Walk zero-context patches backwards, from HEAD to its first parents.
// A replacement pairs old/new lines by ordinal. Extra new rows are births.
// Ignore deleted ancestors, which have no row left in the current editor.
export function lineTouches(raw, size) {
  if (!raw || raw.length>1200000 || !Number.isInteger(size) || size<1 || size>20000) return null;
  const positions=Int32Array.from({length:size},(_,i)=>i), counts=new Uint16Array(size);
  let commits=0, budget=1200000;
  for (const patch of raw.split(/^commit:(?:[a-f0-9]{40}|[a-f0-9]{64})$/m).slice(1)) {
    if (++commits>80 || (budget-=size)<0 || /^Binary files /m.test(patch)) return null;
    let index=0, delta=0, previous=0;
    for (const match of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      const removed=Number(match[2]??1), added=Number(match[4]??1);
      const left=Number(match[1])-Number(removed>0), right=Number(match[3])-Number(added>0);
      if (![left,right,removed,added].every(n=>Number.isInteger(n) && n>=0 && n<1e8) ||
          right<previous || left!==right+delta) return null;
      previous=right+added;
      while (index<size && positions[index]<previous) {
        const p=positions[index];
        if (p>=right) {
          counts[index]++;
          positions[index]=p-right<removed ? left+p-right : -1;
        } else if (p>=0) positions[index]+=delta;
        index++;
      }
      delta+=removed-added;
    }
    for (;index<size;index++) if (positions[index]>=0) positions[index]+=delta;
  }
  return commits ? {commits,counts} : null;
}
