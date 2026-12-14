'use strict';
const {spawn}=require('node:child_process');
const {once}=require('node:events');
module.exports=async function openCodex(executable,cwd,routes){
  const child=spawn(executable,['app-server','--listen','stdio://'],{cwd,stdio:['pipe','pipe','pipe']});
  const exited=new Promise(resolve=>child.once('close',resolve));
  child.stdout.setEncoding('utf8').on('data',routes.onStdout);
  child.stderr.setEncoding('utf8').on('data',routes.onStderr);
  await once(child,'spawn');
  return {exited,write:value=>new Promise((resolve,reject)=>child.stdin.write(value,e=>e?reject(e):resolve())),
    end:async()=>child.stdin.end(),kill:async()=>child.kill()};
};
