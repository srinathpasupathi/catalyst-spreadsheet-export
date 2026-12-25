'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../functions/export_api/index');
const { requestExport, getExport } = require('../functions/export_api/lib/service');
const { fakeCatalyst, withServer } = require('./helpers');

const ENV = { EXPORT_API_KEY: 'test-only-key', STRATUS_BUCKET: 'test-bucket', JOB_POOL: 'exports' };
const KEY = 'monday-orders-1';
const ask = (api) => requestExport({ body: { export: 'orders' }, idempotencyKey: KEY }, api, { linkSeconds: 900 });

function run(callback, { env = ENV, fake = fakeCatalyst(), connect = async () => fake.api, logs = [] } = {}) {
  return withServer(createHandler({ connect, env, log: (...args) => logs.push(args) }), (base) => callback({
    post: (headers = {}, body = '{"export":"orders"}') =>
      fetch(`${base}/exports`, { method: 'POST', body, headers: { 'x-api-key': ENV.EXPORT_API_KEY, 'idempotency-key': KEY, ...headers } }),
    get: (path, init = {}) => fetch(base + path, { ...init, headers: { 'x-api-key': ENV.EXPORT_API_KEY, ...init.headers } })
  }, fake));
}

test('an export goes from queued to running to ready to expired', () => run(async ({ post, get }, { state }) => {
  const response = await post();
  assert.equal(response.status, 202);
  const { id, status, created } = await response.json();
  assert.equal(status, 'queued');
  assert.equal(created, true);
  assert.deepEqual(state.jobs, [id]);
  const now = async () => (await get(`/exports/${id}`)).json();
  assert.equal((await now()).status, 'queued');

  state.runs.set(id, { RunStatus: 'running', startedAt: Date.now() });
  assert.equal((await now()).status, 'running');
  Object.assign(state.runs.get(id), { RunStatus: 'ready', RowsWritten: 7, FileBytes: 99, ObjectKey: 'exports/x.xlsx' });
  state.objects.set('exports/x.xlsx', true);
  assert.deepEqual(await now(), {
    id, export: 'orders', status: 'ready', rows: 7, bytes: 99,
    fileUrl: 'https://files.example.test/exports/x.xlsx?ttl=900', expiresInSeconds: 900
  });
  assert.equal((await post()).status, 200);
  assert.equal(state.jobs.length, 1);
  state.objects.clear();
  assert.equal((await now()).status, 'expired');
}));

test('a run that stopped without a word is reported as failed', async () => {
  const { api, state } = fakeCatalyst();
  const { id } = await ask(api);
  state.runs.set(id, { RunStatus: 'running', startedAt: 0 });
  assert.equal((await getExport(id, api, { linkSeconds: 900, now: 16 * 60000 })).status, 'running');
  assert.deepEqual(await getExport(id, api, { linkSeconds: 900, now: 16 * 60000 + 1 }), { id, export: 'orders', status: 'failed', reason: 'stopped' });
});

test('20 overlapping requests with one key make one export', async () => {
  for (let round = 0; round < 3; round++) {
    const { api, state } = fakeCatalyst();
    const results = await Promise.all(Array.from({ length: 20 }, () => ask(api)));
    assert.equal(state.requests.size, 1);
    assert.equal(new Set(results.map((result) => result.id)).size, 1);
    assert.equal(results.filter((result) => result.created).length, 1);
  }
});

test('when the job could not be submitted, the same request submits it again', async () => {
  const { api, state } = fakeCatalyst();
  const { submitJob } = api;
  api.submitJob = async () => { throw { statusCode: 500, code: 'INTERNAL', message: 'down' }; };
  await assert.rejects(ask(api));
  api.submitJob = submitJob;
  assert.equal((await ask(api)).status, 'queued');
  assert.equal(state.jobs.length, 1);
});

test('a failed insert is an error, not a success', async () => {
  const { api } = fakeCatalyst();
  api.insertRequest = async () => { throw { statusCode: 500, code: 'INTERNAL', message: 'down' }; };
  await assert.rejects(ask(api), { code: 'INTERNAL' });
});

test('one key cannot be used for two different exports', async () => {
  const { api, state } = fakeCatalyst();
  const { id } = await ask(api);
  state.requests.get(id).name = 'customers';
  await assert.rejects(ask(api), { status: 409 });
});

test('keys that differ only in upper and lower case are different exports', async () => {
  const { api } = fakeCatalyst();
  const make = (idempotencyKey) => requestExport({ body: { export: 'orders' }, idempotencyKey }, api, { linkSeconds: 900 });
  const [lower, upper] = [await make('monday-orders-1'), await make('Monday-Orders-1')];
  assert.notEqual(lower.id, upper.id);
  assert.equal(upper.created, true);
  // ZCQL compares text without regard to case, so only lowercase ids may get that far.
  await assert.rejects(getExport(lower.id.toUpperCase(), api, { linkSeconds: 900 }), { status: 404 });
});

test('a missing or wrong API key is 401 and never reaches Catalyst', async () => {
  let connected = 0;
  const connect = async () => { connected += 1; return fakeCatalyst().api; };
  await run(async ({ post, get }) => {
    assert.equal((await post({ 'x-api-key': 'wrong' })).status, 401);
    assert.equal((await get(`/exports/${'a'.repeat(32)}`, { headers: { 'x-api-key': '' } })).status, 401);
  }, { connect });
  await run(async ({ post }) => {
    assert.equal((await post({ 'x-api-key': '' })).status, 401);
    assert.equal((await post({ 'x-api-key': 'undefined' })).status, 401);
  }, { connect, env: { ...ENV, EXPORT_API_KEY: undefined } });
  assert.equal(connected, 0);
});

test('bad requests get a 4xx answer and start nothing', () => run(async ({ post, get }, { state }) => {
  for (const body of ['{', '[]', 'null', '{}', '{"export":"users"}', '{"export":"constructor"}', '{"export":"orders","table":"Users"}']) {
    assert.equal((await post({}, body)).status, 400, body);
  }
  assert.equal((await post({ 'idempotency-key': 'short' })).status, 400);
  assert.equal((await post({ 'idempotency-key': 'has a space in it' })).status, 400);
  assert.equal((await post({}, 'x'.repeat(9000))).status, 413);
  for (const id of ['x', "a'%20OR%20'1'='1", 'A'.repeat(32), 'b'.repeat(32)]) assert.equal((await get(`/exports/${id}`)).status, 404, id);
  assert.equal((await get('/exports')).status, 405);
  assert.equal((await get('/exports/a/b')).status, 404);
  assert.equal((await get(`/exports/${'a'.repeat(32)}`, { method: 'DELETE' })).status, 405);
  assert.equal(state.requests.size + state.jobs.length, 0);
}));

test('an SDK error is vague for the caller, and its headers stay out of the log', async () => {
  const logs = [];
  const connect = async () => { throw { code: 'app/AUTH_ERROR', message: 'detail', value: { headers: { 'x-zc-admin-cred-token': 'token-value' } } }; };
  await run(async ({ post }) => {
    const response = await post();
    assert.equal(response.status, 500);
    assert.ok(!(await response.text()).includes('detail'));
  }, { logs, connect });
  assert.ok(JSON.stringify(logs).includes('detail'));
  assert.ok(!JSON.stringify(logs).includes('token-value'));
});
