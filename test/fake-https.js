'use strict';

// Replaces https.request, so the real @zcatalyst packages can run without a
// network. Each call is answered by `respond({ method, host, path, query, headers, body })`,
// which returns { status, body }, or { drop: true } for a dropped connection.

const https = require('node:https');
const { Readable, Writable } = require('node:stream');

function installFakeHttps(respond) {
  const original = https.request;
  const calls = [];
  https.request = (...args) => {
    const callback = typeof args.at(-1) === 'function' ? args.pop() : null;
    const options = typeof args[0] === 'string' || args[0] instanceof URL
      ? { ...urlOptions(new URL(args[0])), ...args[1] }
      : args[0];
    const chunks = [];
    const request = new Writable({
      autoDestroy: false, // the SDK drops a response whose request is destroyed
      write(chunk, encoding, done) { chunks.push(Buffer.from(chunk, encoding)); done(); },
      final(done) { done(); setImmediate(answer); }
    });
    const headers = Object.fromEntries(Object.entries(options.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    request.setHeader = (name, value) => { headers[name.toLowerCase()] = value; };
    request.getHeader = (name) => headers[name.toLowerCase()];
    request.setTimeout = () => request;
    request.setNoDelay = () => request;
    request.setSocketKeepAlive = () => request;
    if (callback) request.once('response', callback);

    function answer() {
      const url = new URL(options.path || '/', `https://${options.hostname || options.host}`);
      const call = {
        method: options.method,
        host: url.host,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        headers,
        body: Buffer.concat(chunks)
      };
      calls.push(call);
      const reply = respond(call);
      if (reply.drop) {
        request.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
        return;
      }
      const payload = Buffer.isBuffer(reply.body) ? reply.body : Buffer.from(JSON.stringify(reply.body ?? {}));
      const response = Readable.from(call.method === 'HEAD' ? [] : [payload]);
      response.statusCode = reply.status || 200;
      response.headers = { 'content-type': Buffer.isBuffer(reply.body) ? 'application/octet-stream' : 'application/json' };
      request.emit('response', response);
    }
    return request;
  };
  return { calls, restore: () => { https.request = original; } };
}

function urlOptions(url) {
  return { hostname: url.hostname, path: url.pathname + url.search };
}

// The headers Catalyst adds to a function request, with made-up values.
const CATALYST_HEADERS = {
  'x-zc-projectid': '1000',
  'x-zc-project-key': 'test-project-key',
  'x-zc-project-domain': 'test-project.example.test',
  'x-zc-environment': 'Development',
  'x-zc-admin-cred-type': 'token',
  'x-zc-admin-cred-token': 'test-admin-token',
  'x-zc-user-type': 'user'
};

module.exports = { installFakeHttps, CATALYST_HEADERS };
