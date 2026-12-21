const text=value=>typeof value==='string'&&value.trim().length>0;
const elided=value=>typeof value==='string'&&/… \(truncated, use `get_(?:document|issue|project)` for full description\)$/.test(value);
const PROJECT_CARD=/<project((?:[ \t]+[\w-]+="[^"<>\r\n]*")+)[ \t]*(?:\/[ \t]*>|>[^<>\r\n]*<\/project>)/y;
const PROJECT_KEY=/^P-[A-Z0-9]+-\d+$/;
const quotePrefix=/^ {0,3}> ?/;
const listPrefix=/^( {0,3}(?:[*+-]|\d{1,9}[.)]))( +|\r?$)/;
const blankLine=/^[ \t]*\r?$/;
const thematicRule=/^ {0,3}([*_-])(?: *\1){2,} *\r?$/;
const atxHeading=/^ {0,3}#{1,6}(?: |\r?$)/;

function layoutLine(raw){
 let extra=0;
 return raw.replace(/\t/g,(_,offset)=>{const width=4-(offset+extra)%4;extra+=width-1;return ' '.repeat(width);});
}
function listStart(line,paragraph){
 const list=line.match(listPrefix);
 if(!list||thematicRule.test(line))return null;
 const marker=list[1].trim(),empty=blankLine.test(line.slice(list[0].length));
 if(paragraph&&(empty||(marker.length>1&&Number(marker.slice(0,-1))!==1)))return null;
 const padding=!empty&&list[2].length<=4?list[2].length:1;
 return {marker,indent:' '.repeat(list[1].length+padding),empty};
}
function openingFence(line){
 const match=line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
 return match&&!(match[1][0]==='`'&&match[2].includes('`'))?match[1]:null;
}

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

function markdownParts(value){
 const parts=[],containers=[];
 let fence=null,paragraph=false,indented=null,prose=[];
 const flushProse=()=>{
  if(!prose.length)return;
  parts.push({code:false,text:prose.join('\n')});
  prose=[];
 };
 const closeIndented=()=>{
  if(!indented)return;
  prose.push(...indented.blanks);
  indented=null;
 };
 for(const raw of value.split('\n')){
  let line=layoutLine(raw),depth=0;
  for(const prefix of containers){
   if(prefix===quotePrefix){
    if(!quotePrefix.test(line))break;
    line=line.replace(quotePrefix,'');
   }else{
    if(blankLine.test(line)?prefix.empty:!line.startsWith(prefix.indent))break;
    prefix.empty=false;
    line=line.slice(prefix.indent.length);
   }
   depth++;
  }
  if(fence){
   if(depth===containers.length){
    fence.lines.push(raw);
    const close=line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/);
    if(close&&close[1][0]===fence.mark[0]&&close[1].length>=fence.mark.length){
     parts.push({code:true,text:fence.lines.join('\n')});
     fence=null;
    }
    continue;
   }
   parts.push({code:true,text:fence.lines.join('\n')});
   fence=null;
  }
  let changed=depth!==containers.length;
  const open=openingFence(line);
  if(changed&&paragraph&&!blankLine.test(line)&&!quotePrefix.test(line)&&!listStart(line,false)&&
    !thematicRule.test(line)&&!atxHeading.test(line)&&!open){
   prose.push(raw);
   continue;
  }
  containers.length=depth;
  while(true){
   const list=listStart(line,paragraph&&!changed);
   if(list){containers.push(list);line=line.slice(list.indent.length);}
   else if(quotePrefix.test(line)){containers.push(quotePrefix);line=line.replace(quotePrefix,'');}
   else break;
   changed=true;
  }
  if(changed){paragraph=false;closeIndented();}
  if(blankLine.test(line)){
   paragraph=false;
   if(indented)indented.blanks.push(raw);
   else prose.push(raw);
   continue;
  }
  const innerOpen=openingFence(line);
  if(innerOpen){
   closeIndented();
   flushProse();
   fence={mark:innerOpen,lines:[raw]};
   paragraph=false;
   continue;
  }
  if(!paragraph&&line.startsWith('    ')){
   if(indented){
    indented.part.text+='\n'+[...indented.blanks,raw].join('\n');
    indented.blanks=[];
   }else{
    flushProse();
    const part={code:true,text:raw};
    parts.push(part);
    indented={part,blanks:[]};
   }
   continue;
  }
  closeIndented();
  const underline=paragraph&&/^ {0,3}(?:=+|-+) *\r?$/.test(line);
  paragraph=!underline&&!thematicRule.test(line)&&!atxHeading.test(line);
  prose.push(raw);
 }
 if(fence)parts.push({code:true,text:fence.lines.join('\n')});
 closeIndented();
 flushProse();
 return parts;
}

// Only the bound project and verified reference reads can turn a rendered chip into a key.
// Fenced, indented, and inline code stay literal.
function projectChips(value,project,references=null){
 if(typeof value!=='string')return value;
 const ownOk=text(project?.uuid)&&text(project?.id)&&project.id!==project.uuid;
 const refMap=referenceMap(references,project);
 if(!ownOk&&!refMap.size)return value;
 return markdownParts(value).map(part=>part.code?part.text:replaceProjectCards(part.text,project,refMap,ownOk)).join('\n');
}

// A write and its read-back are compared by their words and numbers in order. Linear reformats a text on save
// (spacing, list markers, escapes, link wrappers, issue chips), so formatting is not evidence; a changed, lost or
// stale word is. A link counts as the words of its label and title and its exact destination, without the angle
// wrapper and percent-encoding; a link to its own label (README.md:7 stored as [README.md:7](<http://README.md:7>))
// counts once, and an issue chip counts as its label.
const linkTarget=dest=>{dest=dest.replace(/^<|>$/g,'');try{return decodeURI(dest);}catch{return dest;}};
const normalizeProseText=value=>value.normalize('NFC')
 .replace(/<issue\b[^<>]*\blabel="([^"]*)"[^<>]*\/\s*>|<issue\b[^<>]*>([^<>]*)<\/issue>/g,(all,label,inner)=>` ${label??inner} `)
 .replace(/\[((?:[^\[\]\\\n]|\\.|\[[^\[\]\n]*\])*)\]\((<[^<>\n]*>|(?:[^\s<>()]|\([^\s<>()]*\))*)((?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?)\)/g,
  (all,label,dest,title)=>{const target=linkTarget(dest);return ` ${label} ${[label,`http://${label}`].includes(target)?'':Buffer.from(target).toString('hex')} ${title} `;});
const normalizedProse=(value,project,references=null)=>normalizeProseText(projectChips(value,project,references));
const wordTokens=value=>value.match(/[\p{L}\p{N}]+/gu)??[];
const tokenize=(value,keySplit)=>{
 const runs=value.split(keySplit),tokens=[];
 for(let i=0;i<runs.length;i++){
  if(i%2)tokens.push(runs[i]);
  else tokens.push(...wordTokens(runs[i]));
 }
 return tokens;
};
function words(value,project,references=null){
 if(typeof value!=='string')return [];
 const ownOk=text(project?.uuid)&&text(project?.id)&&project.id!==project.uuid;
 const refMap=referenceMap(references,project);
 const selfKey=text(project?.id)&&project.id!==project.uuid&&!PROJECT_KEY.test(project.id)
  ?project.id.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'):null;
 const keySplit=selfKey
  ?new RegExp(`(?<![\\p{L}\\p{N}])(P-[A-Z0-9]+-\\d+|${selfKey})(?![\\p{L}\\p{N}])`,'gu')
  :/(?<![\p{L}\p{N}])(P-[A-Z0-9]+-\d+)(?![\p{L}\p{N}])/gu;
 const tokens=[];
 for(const part of markdownParts(value)){
  if(part.code){
   tokens.push('\0code',...tokenize(part.text.normalize('NFC'),keySplit),'\0/code');
   continue;
  }
  const prose=ownOk||refMap.size?replaceProjectCards(part.text,project,refMap,ownOk):part.text;
  tokens.push(...tokenize(normalizeProseText(prose),keySplit));
 }
 return tokens;
}

export { text, elided, projectChips, normalizedProse, wordTokens, words };
