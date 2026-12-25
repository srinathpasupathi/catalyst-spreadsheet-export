'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const { join } = require('node:path');
const { unzipSync, strFromU8 } = require('fflate');

const pause = () => new Promise((resolve) => setImmediate(resolve));
const duplicate = () => ({ statusCode: 409, code: 'DUPLICATE_VALUE', message: 'duplicate' });

/** 65 becomes 2026-12-25 08:01:05:000, the way Data Store writes system times. */
const time = (seconds) => `2026-12-25 08:${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}:000`;

const order = (id, created = 0, changes = {}) => ({
  ROWID: String(id), OrderNumber: `ORD-${id}`, CustomerName: 'Test', Quantity: '2', Amount: '9.5', Paid: true, Notes: '',
  CREATEDTIME: time(created), ...changes
});

/**
 * In-memory stand-in for both Catalyst files. Every call yields before and after
 * its one atomic step, so calls that are started together really overlap. Only
 * the unique constraints protect anything here, as in Data Store.
 */
function fakeCatalyst({ orders = [], beforePage = () => {} } = {}) {
  const state = { requests: new Map(), runs: new Map(), objects: new Map(), jobs: [], orders, pages: 0, clock: 100 };
  const unique = (map, key, row) => {
    if (map.has(key)) throw duplicate();
    map.set(key, row);
  };
  const step = async (work) => { await pause(); const result = work(); await pause(); return result; };
  const copy = (value) => (value ? { ...value } : null);
  return {
    state,
    api: {
      findRequest: (id) => step(() => copy(state.requests.get(id))),
      insertRequest: ({ id, name, token }) => step(() => unique(state.requests, id, { id, name, token, createdTime: time(state.clock) })),
      findRun: (id) => step(() => {
        const run = state.runs.get(id);
        return run ? { status: run.RunStatus, reason: run.Reason, startedAt: run.startedAt, rows: run.RowsWritten, bytes: run.FileBytes, objectKey: run.ObjectKey } : null;
      }),
      submitJob: (id) => step(() => { state.jobs.push(id); }),
      objectExists: (key) => step(() => state.objects.has(key)),
      signedUrl: async (key, seconds) => `https://files.example.test/${key}?ttl=${seconds}`
    },
    job: {
      findRequest: (id) => step(() => copy(state.requests.get(id))),
      claimRun: ({ exportId, token, startedAt }) => step(() => {
        try {
          unique(state.runs, exportId, { token, startedAt, RunStatus: 'running' });
          return exportId;
        } catch {
          return null;
        }
      }),
      finishRun: (runId, values) => step(() => { Object.assign(state.runs.get(runId), values); }),
      readPage: (_definition, after, limit) => step(() => {
        beforePage(state, state.pages++);
        return state.orders.filter((row) => BigInt(row.ROWID) > BigInt(after))
          .sort((a, b) => (BigInt(a.ROWID) < BigInt(b.ROWID) ? -1 : 1)).slice(0, limit).map((row) => ({ ...row }));
      }),
      upload: (key, path, bytes) => step(() => {
        const file = fs.readFileSync(path);
        if (file.length !== bytes) throw new Error('wrong length');
        state.objects.set(key, file);
      })
    }
  };
}

const unescape = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** Reads the sheet back: { A2: { type, style, value } } plus the raw XML. */
function readSheet(file) {
  const parts = Object.fromEntries(Object.entries(unzipSync(file)).map(([name, data]) => [name, strFromU8(data)]));
  const xml = parts['xl/worksheets/sheet1.xml'];
  const cells = {};
  for (const [, ref, attributes, body] of xml.matchAll(/<c r="([A-Z]+\d+)"([^>]*)>(.*?)<\/c>/gs)) {
    cells[ref] = {
      type: /t="(\w+)"/.exec(attributes)?.[1] || 'n',
      style: Number(/s="(\d+)"/.exec(attributes)?.[1] || 0),
      value: unescape(/<(?:v|t)[^>]*>(.*?)<\/(?:v|t)>/s.exec(body)[1])
    };
  }
  const column = (letter) => Object.entries(cells).filter(([ref]) => new RegExp(`^${letter}\\d+$`).test(ref) && ref !== `${letter}1`).map(([, c]) => c.value);
  return { parts, xml, cells, column };
}

async function inFolder(run) {
  const folder = fs.mkdtempSync(join(os.tmpdir(), 'test-export-'));
  try { return await run(folder); } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}`, server.address().port);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

module.exports = { fakeCatalyst, inFolder, order, readSheet, time, withServer };
