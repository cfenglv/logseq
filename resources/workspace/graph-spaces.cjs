'use strict';
const crypto=require('node:crypto');
const {requestsFor,sign}=require('./relay-client.cjs');
module.exports=function graphSpaces(status){
 const {core:c,db,server,transport}=status.native;
 const byGraph=new Map(), byCommunity=new Map(), linked=new Map();
 async function rtcId(repo){
   const bound=status.runtimeFor(repo);
   if(bound){
     const id=await transport.invoke(bound,c.keyword('thread-api/get-rtc-graph-uuid'),c.vector(repo));
     return id?String(id):null;
   }
   const lease=c.vector(c.keyword('workspace/membership'),c.random_uuid());
   const names=c.to_array(server.list_graph_items(c.hash_map())).flatMap(r=>[c.get(r,c.keyword('graph-name')),c.get(r,c.keyword('legacy-graph-name'))]);
   if(!names.some(n=>n && ('logseq_db_'+n).toLowerCase()===repo.toLowerCase()))return null;
   const rt=await db.ensure_runtime_BANG_(repo,lease);
   try{
     const id=await transport.invoke(rt,c.keyword('thread-api/get-rtc-graph-uuid'),c.vector(repo));
     return id?String(id):null;
   }finally{await db.release_runtime_BANG_(repo,lease);}
 }
 async function bind(id,session,key){
   const url=session.base+'/chat/identity';
   const proof=sign(key,{kind:27235,created_at:Math.floor(Date.now()/1000),content:'',
     tags:[['u',url],['method','POST'],['account',session.id],['graph',id],['nonce',crypto.randomUUID()]]});
   const r=await fetch(url,{method:'POST',redirect:'error',headers:{authorization:'Bearer '+session.idToken,'content-type':'application/json'},body:JSON.stringify(proof)});
   if(r.status===409)throw Object.assign(Error('Chat identity belongs to another device.'),{code:'chat-identity-conflict'});
   if(r.status===403||r.status===404)return r.status;
   if(!r.ok)throw Error('Chat service unavailable.');
   return r.status;
 }
 function unavailable(repo,id,code){
   linked.delete(id);
   const old=byGraph.get(repo.toLowerCase());byGraph.delete(repo.toLowerCase());if(old)byCommunity.delete(old.communityId);
   if(code===403)throw Object.assign(Error('Chat access ended'),{code:'graph-access-denied'});
   return null;
 }
 async function directory(repo,id,session){
   const res=await fetch(session.base+'/chat/graphs/'+encodeURIComponent(id)+'/directory',{
     headers:{authorization:'Bearer '+session.idToken},redirect:'error'});
   if(res.status===403||res.status===404)return unavailable(repo,id,res.status);
   if(!res.ok)throw Error('Chat membership is unavailable.');
   return res.json();
 }
 async function resolve(repo,enter=false){
   if(typeof repo!=='string')return null;
   const id=await rtcId(repo);if(!id)return null;
   const session=await status.currentSession();
   const {viewer,key:own}=status.identity;
   if(enter || linked.get(id)!==session.idToken){
     const code=await bind(id,session,own);
     if(code!==200)return unavailable(repo,id,code);
     linked.set(id,session.idToken);
   }
   const g=await directory(repo,id,session);
   if(!g)return null;
   let space=byCommunity.get(g.communityId);
   if(!space){
     const client=requestsFor(g.origin);
     const rows=await client.json('POST',own,'/query',[{kinds:[39000],authors:[g.author]}]);
     const tag=(row,key)=>row.tags.find(t=>t[0]===key)?.[1];
     const channels=rows.filter(row=>['stream','forum'].includes(tag(row,'t'))).map(row=>tag(row,'d')).filter(Boolean);
     space={origin:g.origin,repo,graphId:id,communityId:g.communityId,author:g.author,viewer,scope:g.origin+':'+viewer,channels,...client};
     byCommunity.set(g.communityId,space);
   }
   const members=g.members.map(m=>({...m,pubkey:m.pubkey||''}));
   if(space.displayMembers)space.displayMembers.splice(0,space.displayMembers.length,...members);
   else space.displayMembers=members;
   byGraph.set(repo.toLowerCase(),space);return space;
 }
 function get(repo){const s=typeof repo==='string' && byGraph.get(repo.toLowerCase());if(!s)throw Error('Chat is unavailable for this graph');return s;}
 return {get,resolve,byGraph,byCommunity,rtcId,directory,bind};
};
