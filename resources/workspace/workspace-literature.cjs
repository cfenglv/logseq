'use strict';
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const fields=['title','authors','date','publication','type','doi','arxiv','url','citekey'];
const stringId=value=>value==null ? null : String(value);
module.exports=function literatureTools({core,kw,get,worker,withGraph}) {
  const uuid=id=>core.uuid(id);
  const recordOf=fields=>core.js__GT_clj(fields,kw('keywordize-keys'),true);
  const state=row=>core.name(get(row,'status'));
  function check(row,allowed) {
    if (!row || !allowed.includes(state(row)))
      throw Error('Literature: '+String(row && (get(row,'reason') || get(row,'status')) || 'unavailable'));
    return row;
  }
  const changesOf=row=>core.to_array(get(row,'changes')).map(item=>({
    field:core.name(get(item,'field')),old:get(item,'current')??null,value:get(item,'source')??null}));
  async function plan(target,input,location,seed) {
    const data=input.fields || {};
    assert(Object.entries(data).every(([key,val])=>fields.includes(key) && typeof val==='string'),'Unsupported bibliography field.');
    let paper=input.paper;
    if (!paper) {
      const record=core.assoc(recordOf(data),kw('uuid'),uuid(seed));
      const row=location.id
        ? await worker(target,'literature-import-paper',uuid(location.id),record,true)
        : await worker(target,'workspace-preview-literature-destination',location.label,record);
      check(row,['ready','planned','existing']);
      paper=stringId(get(row,'paper-uuid'));
      if (state(row)!=='existing') return {paper,create:true,changes:Object.entries(data).map(([field,value])=>({field,value}))};
    }
    const update=await worker(target,'literature-update-paper',uuid(paper),recordOf(data),true);
    check(update,['planned','unchanged']);
    return {paper,create:false,changes:changesOf(update)};
  }
  async function preview(repo,input,location) {
    const seed=randomUUID();
    return withGraph(repo,async target=>{
      const planned=await plan(target,input,location,seed);
      assert(planned.paper,'Unable to identify paper.');
      if(input.asset) check(await worker(target,'workspace-preview-pdf-link',uuid(input.asset),uuid(planned.paper)),['ready','already-linked']);
      const row=planned.create ? null : await worker(target,'pull',core.vector(kw('block/title')),core.vector(kw('block/uuid'),uuid(planned.paper)));
      const label=input.fields?.title || get(row,'block/title') || planned.paper;
      return {target:{kind:'paper',id:planned.paper,repo,label},text:'',literature:{input,seed,location,...planned}};
    });
  }
  async function saveBook(proposal,location) {
    const {target,literature:p}=proposal;
    return withGraph(target.repo,async graph=>{
      const next=await plan(graph,p.input,location,p.seed);
      assert(next.paper===p.paper && next.create===p.create && JSON.stringify(next.changes)===JSON.stringify(p.changes),
        'The bibliography changed after preview. Review a fresh proposal.');
      if (p.create) {
        const record=core.assoc(recordOf(p.input.fields),kw('uuid'),uuid(p.seed));
        const row=await worker(graph,'literature-import-paper',uuid(location.id),record,false);
        check(row,['created','existing']);assert.equal(stringId(get(row,'paper-uuid')),p.paper);
      } else if(next.changes.length) {
        check(await worker(graph,'literature-update-paper',uuid(p.paper),recordOf(p.input.fields),false),['updated','unchanged']);
      }
      return target;
    });
  }
  const link=(repo,paper,asset)=>withGraph(repo,async graph=>{
    check(await worker(graph,'literature-link-pdf',uuid(asset),uuid(paper)),['linked','already-linked']);
  });
  return {preview,saveBook,link};
};
