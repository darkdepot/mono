const text=value=>typeof value==='string'&&value.trim().length>0;
const elided=value=>typeof value==='string'&&/… \(truncated, use `get_(?:document|issue|project)` for full description\)$/.test(value);
const PROJECT_CARD=/<project((?:[ \t]+[\w-]+="[^"<>\r\n]*")+)[ \t]*(?:\/[ \t]*>|>[^<>\r\n]*<\/project>)/y;

function referenceMap(references,project){
 const map=new Map();
 if(!references)return map;
 const entries=references instanceof Map?references.values():Array.isArray(references)?references:[];
 for(const ref of entries){
  if(!ref||typeof ref!=='object'||!text(ref.uuid)||!text(ref.id)||!text(ref.url)||ref.id===ref.uuid||ref.uuid===project?.uuid)continue;
  map.set(ref.uuid,ref);
 }
 return map;
}

function replaceProjectCards(segment,project,refMap,ownOk){
 let out='',i=0;
 while(i<segment.length){
  if(segment[i]==='`'){
   let end=i;while(end<segment.length&&segment[end]==='`')end++;
   const ticks=end-i;let close=-1,scan=end;
   while(scan<segment.length){
    const next=segment.indexOf('`',scan);if(next<0)break;
    let nextEnd=next;while(nextEnd<segment.length&&segment[nextEnd]==='`')nextEnd++;
    if(nextEnd-next===ticks){close=nextEnd;break;}
    scan=nextEnd;
   }
   if(close<0){out+=segment.slice(i,end);i=end;}
   else{out+=segment.slice(i,close);i=close;}
   continue;
  }
  if(segment[i]==='<'&&segment.startsWith('<project',i)){
   let slashes=0;
   for(let j=i-1;j>=0&&segment[j]==='\\';j--)slashes++;
   PROJECT_CARD.lastIndex=i;
   const match=slashes%2===0?PROJECT_CARD.exec(segment):null;
   if(match){
    const end=PROJECT_CARD.lastIndex;
    const boundaryOk=!/[\p{L}\p{N}]$/u.test(segment.slice(0,i))&&!/[\p{L}\p{N}]$/u.test(out)&&!/^[\p{L}\p{N}]/u.test(segment.slice(end));
    if(boundaryOk){
     const fields=new Map();let dup=false;
     for(const [,key,val] of match[1].matchAll(/([\w-]+)="([^"]*)"/g)){
      if(fields.has(key)){dup=true;break;}
      fields.set(key,val);
     }
     const allowed=!dup&&[...fields.keys()].every(key=>['id','href','label'].includes(key));
     const id=fields.get('id');
     if(allowed&&ownOk&&id===project.uuid&&(!fields.has('href')||(text(project.url)&&fields.get('href')===project.url))){
      out+=project.id;i=end;continue;
     }
     const ref=allowed?refMap.get(id):null;
     if(ref&&fields.get('href')===ref.url){
      out+=ref.id;i=end;continue;
     }
    }
   }
  }
  out+=segment[i++];
 }
 return out;
}

// Only the bound project and verified reference reads can turn a rendered chip into a key.
function projectChips(value,project,references=null){
 if(typeof value!=='string')return value;
 const ownOk=text(project?.uuid)&&text(project?.id)&&project.id!==project.uuid;
 const refMap=referenceMap(references,project);
 if(!ownOk&&!refMap.size)return value;
 const lines=value.split('\n'),parts=[];
 let fence=null,prose=[];
 const flush=()=>{
  if(!prose.length)return;
  parts.push(replaceProjectCards(prose.join('\n'),project,refMap,ownOk));
  prose=[];
 };
 for(const line of lines){
  const quoteMatch=line.match(/^((?: {0,3}> ?)*)/);
  const quoteDepth=(quoteMatch[1].match(/>/g)??[]).length;
  if(fence){
   if(quoteDepth>=fence.quoteDepth){
    let rest=line;
    for(let q=0;q<fence.quoteDepth;q++)rest=rest.replace(/^ {0,3}> ?/,'');
    const close=rest.match(/^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/);
    parts.push(line);
    if(close&&close[1][0]===fence.mark[0]&&close[1].length>=fence.mark.length)fence=null;
    continue;
   }
   fence=null;
  }
  const rest=line.slice(quoteMatch[1].length);
  const marker=rest.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if(marker&&!(marker[1][0]==='`'&&marker[2].includes('`'))){
   flush();
   fence={mark:marker[1],quoteDepth};
   parts.push(line);
   continue;
  }
  prose.push(line);
 }
 flush();
 return parts.join('\n');
}

// A write and its read-back are compared by their words and numbers in order. Linear reformats a text on save
// (spacing, list markers, escapes, link wrappers, issue chips), so formatting is not evidence; a changed, lost or
// stale word is. A link counts as the words of its label and title and its exact destination, without the angle
// wrapper and percent-encoding; a link to its own label (README.md:7 stored as [README.md:7](<http://README.md:7>))
// counts once, and an issue chip counts as its label.
const linkTarget=dest=>{dest=dest.replace(/^<|>$/g,'');try{return decodeURI(dest);}catch{return dest;}};
const normalizedProse=(value,project,references=null)=>projectChips(value,project,references).normalize('NFC')
 .replace(/<issue\b[^<>]*\blabel="([^"]*)"[^<>]*\/\s*>|<issue\b[^<>]*>([^<>]*)<\/issue>/g,(all,label,inner)=>` ${label??inner} `)
 .replace(/\[((?:[^\[\]\\\n]|\\.|\[[^\[\]\n]*\])*)\]\((<[^<>\n]*>|(?:[^\s<>()]|\([^\s<>()]*\))*)((?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?)\)/g,
  (all,label,dest,title)=>{const target=linkTarget(dest);return ` ${label} ${[label,`http://${label}`].includes(target)?'':Buffer.from(target).toString('hex')} ${title} `;});
const wordTokens=value=>value.match(/[\p{L}\p{N}]+/gu)??[];
const words=(value,project,references=null)=>wordTokens(normalizedProse(value,project,references));

export { text, elided, projectChips, normalizedProse, wordTokens, words };
