const text=value=>typeof value==='string'&&value.trim().length>0;
const elided=value=>typeof value==='string'&&/… \(truncated, use `get_(?:document|issue|project)` for full description\)$/.test(value);

// Only the project identity from the bound dump can turn a rendered chip into a key.
function projectChips(value,project){
 if(!text(project?.uuid)||!text(project.id)||project.id===project.uuid)return value;
 return value.replace(/<project((?:\s+[\w-]+="[^"<>]*")+)\s*(?:\/\s*>|>[^<>]*<\/project>)/g,
  (all,attrs)=>attrs.match(/(?:^|\s)id="([^"]+)"/)?.[1]===project.uuid?project.id:all);
}

// A write and its read-back are compared by their words and numbers in order. Linear reformats a text on save
// (spacing, list markers, escapes, link wrappers, issue chips), so formatting is not evidence; a changed, lost or
// stale word is. A link counts as the words of its label and title and its exact destination, without the angle
// wrapper and percent-encoding; a link to its own label (README.md:7 stored as [README.md:7](<http://README.md:7>))
// counts once, and an issue chip counts as its label.
const linkTarget=dest=>{dest=dest.replace(/^<|>$/g,'');try{return decodeURI(dest);}catch{return dest;}};
const normalizedProse=(value,project)=>projectChips(value,project).normalize('NFC')
 .replace(/<issue\b[^<>]*\blabel="([^"]*)"[^<>]*\/\s*>|<issue\b[^<>]*>([^<>]*)<\/issue>/g,(all,label,inner)=>` ${label??inner} `)
 .replace(/\[((?:[^\[\]\\\n]|\\.|\[[^\[\]\n]*\])*)\]\((<[^<>\n]*>|(?:[^\s<>()]|\([^\s<>()]*\))*)((?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?)\)/g,
  (all,label,dest,title)=>{const target=linkTarget(dest);return ` ${label} ${[label,`http://${label}`].includes(target)?'':Buffer.from(target).toString('hex')} ${title} `;});
const wordTokens=value=>value.match(/[\p{L}\p{N}]+/gu)??[];
const words=(value,project)=>wordTokens(normalizedProse(value,project));

export { text, elided, projectChips, normalizedProse, wordTokens, words };
