'use strict';
const net = require('node:net');
const {once} = require('node:events');

// The QA launcher passes Buzz's JSON lines to native Codex stdio across a
// private socket. The desktop and model process keep separate permissions.
module.exports = async function connectCodex(socketPath, routes) {
  const socket = net.createConnection(socketPath);
  const exited = new Promise(resolve=>socket.once('close',()=>resolve(null)));
  socket.setEncoding('utf8').on('data',routes.onStdout);
  socket.on('error',error=>routes.onStderr(error.message));
  await once(socket,'connect');
  return {
    write: text => new Promise((resolve,reject)=>socket.write(text,error=>error ? reject(error) : resolve())),
    end: async () => socket.end(),
    kill: async () => socket.destroy(),
    exited,
  };
};
