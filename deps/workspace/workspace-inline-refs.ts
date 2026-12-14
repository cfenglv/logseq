import {keyOf, type Source} from "./workspace-sources";

export type SearchGraph = (repo:string, text:string, exact:boolean)=>Promise<Source[]> | Source[];
export type Mention = {from:number;to:number;name:string;repo:string;ref?:Source;choices?:Source[];pending?:Promise<void>;needsLookup?:boolean;ignored?:boolean};
type Draft = {text:string; sources:Source[]; marks:Mention[]};
const byDraft = new Map<string,Draft>();
const storageKey = (key:string) => "logseq.workspace.agent.draft." + key;

export function readDraft(key:string):Draft {
  let draft=byDraft.get(key);
  if (!draft) {
    const saved=localStorage.getItem(storageKey(key));
    draft=saved ? JSON.parse(saved) as Draft : {text:"",sources:[],marks:[]};
    byDraft.set(key,draft);
  }
  return draft;
}

export function persistDraft(key:string) {
  const draft=readDraft(key);
  if (draft.text || draft.sources.length || draft.marks.length) {
    const marks=draft.marks.map(({pending,...stored})=>stored);
    localStorage.setItem(storageKey(key),JSON.stringify({...draft,marks}));
  } else localStorage.removeItem(storageKey(key));
}

export function clearDraft(key:string) {
  byDraft.delete(key);
  localStorage.removeItem(storageKey(key));
}

export function moveDraft(from:string,to:string) {
  const draft=readDraft(from);
  if (!(draft.text || draft.sources.length || draft.marks.length)) return;
  byDraft.set(to,draft);
  persistDraft(to);
  clearDraft(from);
}

export function resumeLookups(key:string,lookup:SearchGraph,updated:()=>void) {
  for (const mark of mentions(key)) {
    if (!mark.needsLookup || mark.pending) continue;
    mark.pending=Promise.resolve().then(()=>lookup(mark.repo,mark.name,true)).then(rows=>{
      if (rows.length===1) mark.ref=rows[0]!;
      else if (rows.length>1) mark.choices=rows;
    }).catch(()=>{mark.choices=[];}).finally(()=>{
      delete mark.pending;
      delete mark.needsLookup;
      if (mentions(key).includes(mark)) updated();
    });
  }
}

export function mentions(key:string) { return readDraft(key).marks; }

// Retain the bound UUID when edits move a reference, including when two graphs have identical titles.
export function editMentions(key:string,text:string,repo:string,lookup:SearchGraph,updated:()=>void,
  chosen?:{from:number;ref:Source}) {
  const previous=readDraft(key);
  const old=previous.text;
  let left=0,end=0;
  while (left<old.length && left<text.length && old[left]===text[left]) left++;
  while(end<old.length-left && end<text.length-left && old[old.length-1-end]===text[text.length-1-end]) end++;
  const shift=text.length-old.length;
  const retained=new Map<number,Mention>();
  for (const mark of previous.marks) {
    if (mark.to<=left) retained.set(mark.from,mark);
    else if (mark.from>=old.length-end) {
      mark.from+=shift;mark.to+=shift;retained.set(mark.from,mark);
    }
  }
  const marks:Mention[]=[];
  for (const match of text.matchAll(/\[\[([^\[\]\n]+)\]\]/g)) {
    const from=match.index, to=from+match[0].length, name=match[1]!;
    const keep=retained.get(from);
    if (chosen?.from===from) marks.push({from,to,name,repo:chosen.ref.repo!,ref:chosen.ref});
    else if (keep && keep.name===name) marks.push(keep);
    else {
      marks.push({from,to,name,repo,needsLookup:true});
    }
  }
  previous.text=text;
  previous.marks=marks;
  persistDraft(key);
  resumeLookups(key,lookup,updated);
}
export function unbind(key:string,ref:Source) {
  for (const mark of mentions(key)) if (mark.ref && keyOf(mark.ref)===keyOf(ref)) {
    delete mark.ref;mark.ignored=true;
  }
}
