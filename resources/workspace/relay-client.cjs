'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const https = require('node:https');
const {finalizeEvent} = require('./buzz-runtime.cjs');
const stamp = () => Math.floor(Date.now() / 1000);
const sign = (key, template) => finalizeEvent(template, key);
const auth = event => 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64');
const digest = input => crypto.createHash('sha256').update(input).digest('hex');
const signedEvent = (key, kind, content, tags) =>
  sign(key, {kind, content, tags, created_at: stamp()});

function requestsFor(origin) {
  assert(new URL(origin).protocol === 'https:' && new URL(origin).origin === origin, 'Invalid Relay origin');
  function signedRequest(key, method, pathname, body, headers = {}) {
    assert(pathname.startsWith('/') && !pathname.startsWith('//'), 'Expected a local Relay path');
    const url = origin + pathname;
    const tags = [['u', url], ['method', method], ['nonce', crypto.randomUUID()]];
    if (body !== null) tags.push(['payload', digest(body)]);
    return request(method, url, body, {...headers, Authorization: auth(signedEvent(key, 27235, '', tags))});
  }

  function avatarRequest(key, method, pathname, body = null, type) {
    const hash = method === 'PUT' ? digest(body) : /^\/media\/([0-9a-f]{64})(?:\.(?:thumb\.webp|[a-z0-9]{1,8}))?$/.exec(pathname)?.[1];
    assert(hash && (method === 'GET' || (method === 'PUT' && pathname === '/upload')));
    const tags = [['t',method === 'PUT' ? 'upload' : 'get'],['x',hash],
      ['expiration',String(stamp()+60)],['server',new URL(origin).host]];
    const description = method === 'PUT' ? 'Upload file' : 'Get media';
    return request(method,origin+pathname,body,{Authorization:auth(signedEvent(key,24242,description,tags)),
      ...(type && {'content-type':type,'x-sha-256':hash})});
  }

  function request(method, url, body = null, headers = {}) {
    assert(new URL(url).origin === origin, 'Unexpected Relay origin');
    return new Promise((resolve, reject) => {
      const req = https.request(url, {method, timeout: 10000, headers: {
        ...headers, ...(body !== null && {'content-type': headers['content-type'] || 'application/json', 'content-length': Buffer.byteLength(body)}),
      }}, res => {
        const parts = [];
        res.on('data', data => parts.push(data));
        res.on('end', () => resolve({status:res.statusCode, headers:res.headers, bytes:Buffer.concat(parts)}));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(Error('Chat service timed out')));
      req.end(body);
    });
  }

  async function json(method, key, pathname, value) {
    const result = await signedRequest(key, method, pathname, value === undefined ? null : JSON.stringify(value));
    const parsed = JSON.parse(result.bytes.toString());
    if (result.status >= 400 || parsed.accepted === false) throw Error('Relay ' + pathname + ': ' + (parsed.error || result.status));
    return parsed;
  }

  async function publish(key, kind, content, tags) {
    const event = signedEvent(key, kind, content, tags);
    await json('POST', key, '/events', event);
    return event;
  }
  return {signedRequest, avatarRequest, request, json, publish};
}
module.exports = {requestsFor,sign};
