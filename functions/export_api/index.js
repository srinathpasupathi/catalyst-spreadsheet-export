'use strict';

const crypto = require('node:crypto');
const { ApiError, requestExport, getExport } = require('./lib/service');

const MAX_BODY_BYTES = 8 * 1024;

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers
  });
  res.end(JSON.stringify(body));
}

function keyMatches(given, expected) {
  if (typeof given !== 'string' || !expected) return false;
  const digest = (value) => crypto.createHash('sha256').update(value).digest();
  return crypto.timingSafeEqual(digest(given), digest(expected));
}

function readConfig(env) {
  const linkSeconds = Number(env.LINK_TTL_SECONDS || 900);
  // 30 seconds to 7 days is the range Stratus documents for signed links.
  if (!Number.isInteger(linkSeconds) || linkSeconds < 30 || linkSeconds > 604800) {
    throw new Error('LINK_TTL_SECONDS must be a whole number from 30 to 604800.');
  }
  if (!env.STRATUS_BUCKET) throw new Error('STRATUS_BUCKET is not set.');
  if (!env.JOB_POOL) throw new Error('JOB_POOL is not set.');
  return { linkSeconds, bucketName: env.STRATUS_BUCKET, jobPool: env.JOB_POOL };
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk); // Read on without keeping it, so the caller gets the answer.
  }
  if (size > MAX_BODY_BYTES) throw new ApiError(413, 'too_large', 'The body must be 8 KB or smaller.');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiError(400, 'invalid_json', 'The body must be valid JSON.');
  }
}

function createHandler({ connect, env = process.env, log = console.error }) {
  return async function handler(req, res) {
    try {
      const path = new URL(req.url, 'http://localhost').pathname.replace(/\/+$/, '');
      const match = /^\/exports(?:\/([^/]+))?$/.exec(path);
      if (!match) throw new ApiError(404, 'not_found', 'Use /exports or /exports/{id}.');
      // An unset key closes the API. It never opens it.
      if (!keyMatches(req.headers['x-api-key'], env.EXPORT_API_KEY)) {
        throw new ApiError(401, 'unauthorized', 'Send a valid x-api-key header.');
      }
      const id = match[1];
      const method = id ? 'GET' : 'POST';
      if (req.method !== method) {
        return send(res, 405, { error: { code: 'method_not_allowed', message: `Use ${method}.` } }, { allow: method });
      }
      const config = readConfig(env);
      if (id) return send(res, 200, await getExport(id, await connect(req, config), config));

      const body = await readJson(req);
      const result = await requestExport({ body, idempotencyKey: req.headers['idempotency-key'] }, await connect(req, config), config);
      return send(res, result.status === 'queued' || result.status === 'running' ? 202 : 200, result);
    } catch (error) {
      if (error instanceof ApiError) {
        return send(res, error.status, { error: { code: error.code, message: error.message } });
      }
      // Log these fields by name and nothing else. The whole error can hold request headers.
      log('export_api failed', { statusCode: error?.statusCode, code: error?.code, message: error?.message });
      return send(res, 500, {
        error: { code: 'internal', message: 'The request failed. Sending it again with the same Idempotency-Key is safe.' }
      });
    }
  };
}

// Loaded on first use, so the tests for the handler don't need the SDK.
module.exports = createHandler({ connect: (...args) => require('./lib/catalyst').connect(...args) });
module.exports.createHandler = createHandler;
