'use strict';

const crypto = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { definitions } = require('./definitions');
const { writeWorkbook } = require('./workbook');

const EXPORT_ID = /^[0-9a-f]{32}$/;
const EXCEL_MAX_ROWS = 1048575; // 1,048,576 minus the header
const PAGE = 300; // the most rows one ZCQL SELECT returns
const RESERVE_MS = 2 * 60 * 1000; // time kept for the upload
const SYSTEM_TIME = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d:\d{3}$/;

const problem = (reason, message) => Object.assign(new Error(message), { reason });

/** For steps that are safe to repeat. */
async function withRetries(step, wait = sleep) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      if (attempt === 3) throw error;
      await wait(attempt * 1000);
    }
  }
}

function systemTime(value) {
  if (!SYSTEM_TIME.test(value)) throw problem('internal', 'CREATEDTIME has an unexpected format');
  return value;
}

/**
 * Yields every row that was created before `cutoff`, once.
 *
 * ROWID gives a fixed order to page through, so a deleted or added row can't
 * shift the pages. It says nothing about age: a new row can get a lower ROWID
 * than an old one. CREATEDTIME decides which rows belong in the file.
 */
async function* readPages({ store, definition, cutoff, maxRows, remainingMs, wait }) {
  systemTime(cutoff);
  let after = '0';
  let kept = 0;
  for (;;) {
    if (remainingMs() < RESERVE_MS) throw problem('out_of_time', 'Not enough time left to read every row');
    const page = await withRetries(() => store.readPage(definition, after, PAGE), wait);
    if (!page.length) return; // Stop at an empty page, so nothing depends on how full a page is.
    for (const row of page) {
      // The whole promise rests on this order, so check it instead of trusting it.
      if (!/^\d{1,19}$/.test(row.ROWID) || BigInt(row.ROWID) <= BigInt(after)) throw problem('internal', 'Rows did not arrive in ROWID order');
      after = row.ROWID;
    }
    // Both times come from Data Store in one fixed-width format, so comparing the text compares the times.
    const rows = page.filter((row) => systemTime(row.CREATEDTIME) < cutoff);
    kept += rows.length;
    if (kept > maxRows) throw problem('too_many_rows', `More than ${maxRows} rows`);
    yield rows;
  }
}

function readSettings(env) {
  const number = (name, fallback, max) => {
    const value = Number(env[name] || fallback);
    if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} must be a whole number from 1 to ${max}`);
    return value;
  };
  const guard = env.FORMULA_GUARD || 'text';
  if (guard !== 'text' && guard !== 'apostrophe') throw new Error('FORMULA_GUARD must be text or apostrophe');
  if (!env.STRATUS_BUCKET) throw new Error('STRATUS_BUCKET is not set');
  return {
    bucketName: env.STRATUS_BUCKET,
    guard,
    maxRows: number('MAX_ROWS', 100000, EXCEL_MAX_ROWS),
    maxBytes: number('MAX_FILE_MB', 50, 100) * 1024 * 1024, // Stratus recommends a multipart upload from 100 MB
    keepSeconds: number('KEEP_HOURS', 72, 8760) * 3600
  };
}

/** Returns { ok, outcome }. `path` is where the file may be written before the upload. */
async function runExport({ exportId, store, settings, path, remainingMs, log, now = Date.now, wait }) {
  if (typeof exportId !== 'string' || !EXPORT_ID.test(exportId)) throw new Error('export_id is missing or wrong');
  const request = await store.findRequest(exportId);
  if (!request) throw new Error('There is no such export request');

  // Many jobs may start for one export. ExportId is unique in ExportRuns, so
  // only one of them can insert the row, and only that one goes on.
  const token = crypto.randomUUID();
  const runId = await store.claimRun({ exportId, token, startedAt: now() });
  if (!runId) {
    log(`Export ${exportId} already has a run`);
    return { ok: true, outcome: 'already_claimed' };
  }

  try {
    if (!Object.hasOwn(definitions, request.name)) throw problem('unknown_export', 'This export is not defined in the job');
    const definition = definitions[request.name];
    const pages = readPages({ store, definition, cutoff: request.createdTime, maxRows: settings.maxRows, remainingMs, wait });
    const { rows, bytes } = await writeWorkbook({ path, definition, pages, guard: settings.guard, maxBytes: settings.maxBytes });
    const objectKey = `exports/${exportId}/${request.name}.xlsx`;
    await withRetries(() => store.upload(objectKey, path, bytes, settings.keepSeconds), wait);
    await withRetries(() => store.finishRun(runId, { RunStatus: 'ready', RowsWritten: rows, FileBytes: bytes, ObjectKey: objectKey }), wait);
    log(`Export ${exportId} is ready: ${rows} rows, ${bytes} bytes`);
    return { ok: true, outcome: 'ready' };
  } catch (error) {
    const reason = error?.reason || 'internal';
    log(`Export ${exportId} failed: ${reason}`, error?.code, error?.message);
    await withRetries(() => store.finishRun(runId, { RunStatus: 'failed', Reason: reason }), wait);
    return { ok: false, outcome: reason };
  }
}

module.exports = { readPages, readSettings, runExport };
