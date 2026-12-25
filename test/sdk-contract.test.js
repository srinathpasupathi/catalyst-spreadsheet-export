'use strict';

// Runs both catalyst.js files with the installed @zcatalyst packages and fakes
// only the network. This catches a wrong method name, argument or return shape.
// It does not prove that the live service behaves like the fake.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { join } = require('node:path');
const api = require('../functions/export_api/lib/catalyst');
const job = require('../functions/export_job/lib/catalyst');
const { requestExport, getExport } = require('../functions/export_api/lib/service');
const { readSettings, runExport } = require('../functions/export_job/lib/run');
const { installFakeHttps, CATALYST_HEADERS } = require('./fake-https');
const { inFolder, order, readSheet, time, withServer } = require('./helpers');

const LINK = 'https://test-bucket-development.zohostratus.com/_signed/x?sig=1';
const settings = readSettings({ STRATUS_BUCKET: 'test-bucket' });
const SIGNATURE = { body: { data: { signature: 'sig=abc', expiry_time: Date.now() + 600000 } } };

/** Answers like Data Store does: ZCQL rows wrapped in the table name, and integers as strings. */
function fakeProject(orders) {
  const state = { ExportRequests: [], ExportRuns: [], jobs: [], object: null };
  const text = (row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === 'number' ? String(value) : value]));
  const respond = ({ method, path, body }) => {
    if (path.endsWith('/query')) {
      const { query } = JSON.parse(body);
      const table = /FROM (\w+)/.exec(query)[1];
      if (table === 'Orders') {
        const [, after, limit] = /^SELECT ROWID, CREATEDTIME, .* FROM Orders WHERE ROWID > (\d+) ORDER BY ROWID ASC LIMIT (\d+)$/.exec(query);
        assert.ok(Number(limit) <= 300);
        return { body: { data: orders.filter((row) => BigInt(row.ROWID) > BigInt(after)).slice(0, Number(limit)).map((row) => ({ Orders: row })) } };
      }
      const id = /WHERE ExportId = '([0-9a-f]{32})' LIMIT 1$/.exec(query)[1];
      return { body: { data: state[table].filter((row) => row.ExportId === id).map((row) => ({ [table]: row })) } };
    }
    const table = /\/table\/(\w+)\/row$/.exec(path)?.[1];
    if (table && method === 'POST') {
      const [row] = JSON.parse(body);
      if (state[table].some((other) => other.ExportId === row.ExportId)) {
        return { status: 409, body: { data: { error_code: 'DUPLICATE_VALUE', message: 'duplicate' } } };
      }
      state[table].push(text({ ...row, ROWID: `1234567890123456${state[table].length}`, CREATEDTIME: time(100) }));
      return { body: { data: [state[table].at(-1)] } };
    }
    if (table && method === 'PATCH') {
      const [change] = JSON.parse(body);
      Object.assign(state[table].find((row) => row.ROWID === change.ROWID), text(change));
      return { body: { data: [change] } };
    }
    if (path.endsWith('/job')) { state.jobs.push(JSON.parse(body)); return { body: { data: { job_id: '1' } } }; }
    if (path.endsWith('/bucket/signature')) return SIGNATURE;
    if (path.endsWith('/bucket/object/signed-url')) return { body: { data: { signature: LINK } } };
    if (method === 'PUT') { state.object = body; return { body: Buffer.alloc(0) }; }
    if (method === 'HEAD') return { status: state.object ? 200 : 404 };
    throw new Error(`Unexpected call: ${method} ${path}`);
  };
  return { state, respond };
}

async function withFake(respond, run) {
  const fake = installFakeHttps(respond);
  try {
    return await run({
      api: await api.connect({ headers: CATALYST_HEADERS }, { bucketName: 'test-bucket', jobPool: 'exports' }),
      job: await job.connect({ catalystHeaders: CATALYST_HEADERS }, settings)
    }, fake.calls);
  } finally {
    fake.restore();
  }
}

test('request, job, file and link work through the real SDK', async () => {
  const orders = Array.from({ length: 650 }, (_, i) => order(`${20000000000000000n + BigInt(i)}`, i % 2 ? 0 : 200));
  const { state, respond } = fakeProject(orders);
  await withFake(respond, (stores, calls) => inFolder(async (folder) => {
    const { id } = await requestExport({ body: { export: 'orders' }, idempotencyKey: 'monday-orders-1' }, stores.api, { linkSeconds: 600 });
    assert.deepEqual(state.jobs, [{
      job_name: `export_${id.slice(0, 12)}`, jobpool_name: 'exports', target_type: 'Function', target_name: 'export_job',
      params: { export_id: id }, source_type: 'API'
    }]);
    const start = () => runExport({
      exportId: state.jobs[0].params.export_id, store: stores.job, settings, path: join(folder, 'out.xlsx'),
      remainingMs: () => 900000, log: () => {}, wait: async () => {}
    });
    assert.equal((await start()).outcome, 'ready');
    assert.equal((await start()).outcome, 'already_claimed');

    const upload = calls.find((call) => call.method === 'PUT');
    assert.match(upload.path, new RegExp(`/exports/${id}/orders\\.xlsx$`));
    assert.equal(upload.headers['content-type'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(upload.headers['content-length'], String(state.object.length));
    assert.equal(upload.headers['expires-after'], String(72 * 3600));
    assert.deepEqual(readSheet(state.object).column('A'), orders.filter((_, i) => i % 2).map((row) => row.ROWID));

    const result = await getExport(id, stores.api, { linkSeconds: 600 });
    assert.deepEqual([result.status, result.rows, result.fileUrl], ['ready', 325, LINK]);
    assert.equal(result.bytes, state.object.length);
    assert.equal(calls.find((call) => call.path.endsWith('/signed-url')).query.expiry_in_seconds, '600');
  }));
});

test('an insert that the SDK sends twice still counts as our own', async () => {
  const { respond } = fakeProject([]);
  const dropped = new Set();
  await withFake((call) => {
    const reply = respond(call);
    if (call.method === 'POST' && call.path.endsWith('/row') && !dropped.has(call.path)) {
      dropped.add(call.path);
      return { drop: true }; // The row was stored, but the answer never arrived.
    }
    return reply;
  }, async (stores) => {
    const result = await requestExport({ body: { export: 'orders' }, idempotencyKey: 'monday-orders-1' }, stores.api, { linkSeconds: 600 });
    assert.equal(result.created, true);
    assert.ok(await stores.job.claimRun({ exportId: result.id, token: 'mine', startedAt: 1 }));
    assert.equal(await stores.job.claimRun({ exportId: result.id, token: 'other', startedAt: 1 }), null);
    assert.equal(dropped.size, 2);
  });
});

test('an unsafe id never reaches ZCQL', () => withFake(() => { throw new Error('no call expected'); }, async (stores) => {
  await assert.rejects(stores.api.findRequest("a' OR '1'='1"), /invalid export id/);
  await assert.rejects(stores.job.readPage({ table: 'Orders', columns: [] }, '0 OR 1=1', 300), /Unexpected ROWID/);
}));

test('a permission error is not reported as an expired file', () => withFake(
  (call) => (call.method === 'HEAD' ? { status: 403 } : SIGNATURE),
  async (stores) => assert.rejects(stores.api.objectExists('exports/a.xlsx'), { statusCode: 403 })
));

// The fake above never opens a socket. This one sends the file through Node's
// real HTTP client to a server on this machine.
test('the file stream arrives complete over a real connection', () => inFolder(async (folder) => {
  const path = join(folder, 'big.bin');
  const content = Buffer.alloc(3 * 1024 * 1024, 'abc');
  fs.writeFileSync(path, content);
  let received;
  let length;
  await withServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'PUT') { received = Buffer.concat(chunks); length = req.headers['content-length']; res.end(); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(SIGNATURE.body));
  }, async (_base, port) => {
    const original = https.request;
    https.request = (options, callback) => http.request({ ...options, agent: undefined, hostname: '127.0.0.1', port }, callback);
    try {
      const store = await job.connect({ catalystHeaders: CATALYST_HEADERS }, settings);
      await store.upload('exports/a.xlsx', path, content.length, 3600);
    } finally {
      https.request = original;
    }
  });
  assert.equal(length, String(content.length));
  assert.ok(received.equals(content));
}));

test('every service class gets the app', () => {
  for (const [name, count] of [['export_api', 3], ['export_job', 2]]) {
    const source = fs.readFileSync(join(__dirname, `../functions/${name}/lib/catalyst.js`), 'utf8');
    const made = source.match(/new (Datastore|JobScheduling|Stratus)\([^)]*\)/g);
    assert.equal(made.length, count);
    assert.ok(made.every((text) => text.endsWith('(app)')));
  }
});

test('the 1.x packages are installed, not the 0.0.x ones', () => {
  for (const name of ['export_api', 'export_job']) {
    for (const [dependency, version] of Object.entries(require(`../functions/${name}/package.json`).dependencies)) {
      assert.equal(JSON.parse(fs.readFileSync(join(__dirname, '../node_modules', dependency, 'package.json'))).version, version, dependency);
      assert.equal(require('../package.json').devDependencies[dependency], version, dependency);
    }
  }
});
