'use strict';

const crypto = require('node:crypto');
const EXPORT_NAMES = require('./export-names');

const EXPORT_ID = /^[0-9a-f]{32}$/;
// A job is stopped after 15 minutes. A run that is older than this can't still be working.
const RUN_LIMIT_MS = 16 * 60 * 1000;

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function describe(request, backend, { linkSeconds, now }) {
  const base = { id: request.id, export: request.name };
  const run = await backend.findRun(request.id);
  if (!run) return { ...base, status: 'queued' };
  if (run.status === 'failed') return { ...base, status: 'failed', reason: run.reason || 'internal' };
  if (run.status !== 'ready') {
    return now - run.startedAt > RUN_LIMIT_MS
      ? { ...base, status: 'failed', reason: 'stopped' }
      : { ...base, status: 'running' };
  }
  if (!await backend.objectExists(run.objectKey)) return { ...base, status: 'expired' };
  return {
    ...base,
    status: 'ready',
    rows: run.rows,
    bytes: run.bytes,
    fileUrl: await backend.signedUrl(run.objectKey, linkSeconds),
    expiresInSeconds: linkSeconds
  };
}

/** The same Idempotency-Key always leads to the same export. */
async function requestExport({ body, idempotencyKey }, backend, { linkSeconds, now = Date.now() }) {
  if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => key !== 'export')) {
    throw new ApiError(400, 'invalid_body', 'The body must be a JSON object with one field, export.');
  }
  if (!EXPORT_NAMES.includes(body.export)) {
    throw new ApiError(400, 'unknown_export', `export must be one of: ${EXPORT_NAMES.join(', ')}.`);
  }
  if (typeof idempotencyKey !== 'string' || !/^[\x21-\x7e]{8,200}$/.test(idempotencyKey)) {
    throw new ApiError(400, 'invalid_idempotency_key', 'Send an Idempotency-Key header of 8 to 200 characters without spaces.');
  }
  const id = crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32);

  let request = await backend.findRequest(id);
  let created = false;
  if (!request) {
    const token = crypto.randomUUID();
    let insertError = null;
    try {
      await backend.insertRequest({ id, name: body.export, token });
    } catch (error) {
      // Another request was first, or the insert failed, or the SDK sent our own
      // insert twice after a dropped connection. Reading the row back tells which.
      insertError = error;
    }
    request = await backend.findRequest(id);
    if (!request) throw insertError || new Error('The export request could not be read back.');
    created = request.token === token;
  }
  if (request.name !== body.export) {
    throw new ApiError(409, 'idempotency_key_in_use', 'This Idempotency-Key was used for a different export.');
  }

  const result = await describe(request, backend, { linkSeconds, now });
  // Also reached when an earlier attempt stored the request but could not submit
  // the job. A second job for the same export does no harm: only one can claim it.
  if (result.status === 'queued') await backend.submitJob(id);
  return { created, ...result };
}

async function getExport(id, backend, { linkSeconds, now = Date.now() }) {
  const request = EXPORT_ID.test(id) ? await backend.findRequest(id) : null;
  if (!request) throw new ApiError(404, 'not_found', 'There is no export with this id.');
  return describe(request, backend, { linkSeconds, now });
}

module.exports = { ApiError, EXPORT_ID, requestExport, getExport };
