'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { readSettings, runExport } = require('../functions/export_job/lib/run');
const { checkDefinition, definitions } = require('../functions/export_job/lib/definitions');
const { fakeCatalyst, inFolder, order, readSheet, time } = require('./helpers');

const ID = 'a'.repeat(32);
const settings = readSettings({ STRATUS_BUCKET: 'test-bucket' });

function run(fake, changes = {}) {
  if (!fake.state.requests.has(ID)) fake.state.requests.set(ID, { name: 'orders', createdTime: time(100) });
  return inFolder((folder) => runExport({
    exportId: ID, store: fake.job, settings, path: join(folder, 'out.xlsx'), remainingMs: () => 900000, log: () => {}, wait: async () => {}, ...changes
  }));
}
const sheet = (fake) => readSheet(fake.state.objects.get(`exports/${ID}/orders.xlsx`));
const range = (from, to, created) => Array.from({ length: to - from }, (_, i) => order(from + i, created));

test('every row is exported once, around every page boundary', async () => {
  for (const count of [0, 1, 299, 300, 301, 600, 907]) {
    const fake = fakeCatalyst({ orders: range(1000, 1000 + count) });
    assert.deepEqual(await run(fake), { ok: true, outcome: 'ready' });
    assert.deepEqual(sheet(fake).column('A'), fake.state.orders.map((row) => row.ROWID), String(count));
    assert.equal(fake.state.runs.get(ID).RowsWritten, count);
  }
});

test('rows added, deleted and changed during the export cause no gap and no repeat', async () => {
  const original = range(10000, 11500);
  let next = 0;
  const fake = fakeCatalyst({
    orders: [...original],
    beforePage(state, page) {
      if (page === 0 || page > 20) return;
      // New rows on both sides of the reading position: a new ROWID can be lower than an old one.
      next += 1;
      state.orders.push(order(9000 + next, 200), order(20000 + next, 200));
      // Rows that were already read disappear. With offsets, this would skip rows.
      const gone = 10000 + Math.min(page, 5) * 50;
      state.orders = state.orders.filter((row) => Number(row.ROWID) < 10000 || Number(row.ROWID) >= gone);
      state.orders.find((row) => row.ROWID === '11499').Notes = `change ${page}`;
    }
  });
  await run(fake);
  assert.ok(next > 4);
  assert.deepEqual(sheet(fake).column('A'), original.map((row) => row.ROWID));
});

test('the creation time decides, not the ROWID', async () => {
  const fake = fakeCatalyst({ orders: [order(1, 101), order(2, 99), order(3, 100), order(4, 500), order(5, 0)] });
  await run(fake);
  assert.deepEqual(sheet(fake).column('A'), ['2', '5']);
});

test('20 overlapping jobs for one export write one file', async () => {
  for (let round = 0; round < 3; round++) {
    const fake = fakeCatalyst({ orders: range(1, 50) });
    let uploads = 0;
    const { upload } = fake.job;
    fake.job.upload = (...args) => { uploads += 1; return upload(...args); };
    const outcomes = (await Promise.all(Array.from({ length: 20 }, () => run(fake)))).map((result) => result.outcome);
    assert.equal(outcomes.filter((outcome) => outcome === 'ready').length, 1);
    assert.equal(outcomes.filter((outcome) => outcome === 'already_claimed').length, 19);
    assert.equal(uploads, 1);
  }
});

test('ROWIDs beyond the safe number range are not mixed up', async () => {
  const fake = fakeCatalyst({ orders: [order('9007199254740993'), order('9007199254740992'), order('999999999999999999')] });
  await run(fake);
  assert.deepEqual(sheet(fake).column('A'), ['9007199254740992', '9007199254740993', '999999999999999999']);
});

test('the limits stop an export and say why', async () => {
  const cases = [
    ['too_many_rows', { settings: { ...settings, maxRows: 400 } }],
    ['file_too_large', { settings: { ...settings, maxBytes: 2000 } }],
    ['out_of_time', { remainingMs: () => 60000 }]
  ];
  for (const [reason, changes] of cases) {
    const fake = fakeCatalyst({ orders: range(1, 1001) });
    assert.deepEqual(await run(fake, changes), { ok: false, outcome: reason });
    assert.equal(fake.state.runs.get(ID).RunStatus, 'failed');
    assert.equal(fake.state.runs.get(ID).Reason, reason);
    assert.equal(fake.state.objects.size, 0);
  }
  const exact = fakeCatalyst({ orders: range(1, 401) });
  assert.equal((await run(exact, { settings: { ...settings, maxRows: 400 } })).ok, true);
});

test('a page that fails is read again, and a lasting failure is recorded', async () => {
  for (const [failures, ok] of [[2, true], [3, false]]) {
    const fake = fakeCatalyst({ orders: range(1, 701) });
    const { readPage } = fake.job;
    let left = failures;
    fake.job.readPage = (definition, after, limit) => (after === '300' && left-- > 0
      ? Promise.reject({ statusCode: 500, code: 'INTERNAL', message: 'down' }) : readPage(definition, after, limit));
    assert.equal((await run(fake)).ok, ok);
    if (ok) assert.equal(sheet(fake).column('A').length, 700);
    else assert.equal(fake.state.runs.get(ID).RunStatus, 'failed');
  }
});

test('pages in the wrong order, or an unknown time format, fail instead of giving a wrong file', async () => {
  for (const orders of [[order(5), order(4)], [order(5), order(5)], [order(5, 0, { CREATEDTIME: '25/12/2026' })], [order(5, 0, { CREATEDTIME: undefined })]]) {
    const fake = fakeCatalyst();
    fake.job.readPage = async () => orders;
    assert.deepEqual(await run(fake), { ok: false, outcome: 'internal' });
  }
});

test('the file is a complete workbook with typed cells', async () => {
  const fake = fakeCatalyst({ orders: [order(1, 0, { Notes: '=1+1', Paid: false, CustomerName: null }), order(2)] });
  await run(fake);
  const { parts, cells, xml } = sheet(fake);
  assert.deepEqual(Object.keys(parts), ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/worksheets/sheet1.xml']);
  assert.deepEqual(cells.B1, { type: 'inlineStr', style: 1, value: 'Order' });
  assert.equal(cells.C2, undefined);
  assert.deepEqual(cells.D2, { type: 'n', style: 0, value: '2' });
  assert.deepEqual(cells.F2, { type: 'b', style: 0, value: '0' });
  assert.deepEqual(cells.G2, { type: 'inlineStr', style: 4, value: '=1+1' });
  assert.equal(cells.H2.style, 3);
  assert.ok(!/<f[ >]/.test(xml));
  assert.match(xml, /<row r="3">.*<\/row><\/sheetData><\/worksheet>$/s);
});

test('a wrong id or a missing request never claims a run', async () => {
  const fake = fakeCatalyst();
  for (const exportId of [undefined, '', "' OR '1'='1", 'b'.repeat(32)]) await assert.rejects(run(fake, { exportId }));
  assert.equal(fake.state.runs.size, 0);
});

test('an export that the job does not know fails with a reason', async () => {
  for (const name of ['nope', 'constructor', '__proto__']) {
    const fake = fakeCatalyst();
    fake.state.requests.set(ID, { name, createdTime: time(1) });
    assert.deepEqual(await run(fake), { ok: false, outcome: 'unknown_export' });
  }
});

test('settings and definitions are checked', () => {
  for (const change of [{ STRATUS_BUCKET: '' }, { MAX_ROWS: '1048576' }, { MAX_ROWS: '-1' }, { MAX_FILE_MB: '101' }, { KEEP_HOURS: 'x' }, { FORMULA_GUARD: 'off' }]) {
    assert.throws(() => readSettings({ STRATUS_BUCKET: 'b', ...change }), undefined, JSON.stringify(change));
  }
  const good = definitions.orders;
  for (const change of [{ table: 'Orders WHERE 1=1' }, { sheet: 'a/b' }, { sheet: 'x'.repeat(32) }, { columns: [] },
    { columns: [{ name: 'a, b', header: 'x', type: 'text' }] }, { columns: [{ name: 'a', header: 'x', type: 'formula' }] }]) {
    assert.throws(() => checkDefinition({ ...good, ...change }), undefined, JSON.stringify(change));
  }
});

test('the example config gives the job enough memory, and its settings are valid', () => {
  const { deployment } = require('../functions/export_job/catalyst-config.example.json');
  assert.equal(deployment.memory, 512);
  assert.equal(readSettings(deployment.env_variables).maxRows, 100000);
});

test('the names in the API and in the job are the same', () => {
  assert.deepEqual(require('../functions/export_api/lib/export-names'), Object.keys(definitions));
});

test('the job function closes the context, cleans up and logs no headers when it fails', async (t) => {
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args));
  const folders = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('export-')).length;
  const before = folders();
  process.env.STRATUS_BUCKET = 'test-bucket';
  t.after(() => { delete process.env.STRATUS_BUCKET; });
  const closed = [];
  await require('../functions/export_job/index')({ getAllJobParams: () => ({}) }, {
    catalystHeaders: { 'x-zc-admin-cred-token': 'token-value' },
    getRemainingExecutionTimeMs: () => 1, closeWithSuccess: () => closed.push('success'), closeWithFailure: () => closed.push('failure')
  });
  assert.deepEqual(closed, ['failure']);
  assert.ok(logged.length && !JSON.stringify(logged).includes('token-value'));
  assert.equal(folders(), before);
});

test('when an export fails, its file is closed before the job deletes the folder', async (t) => {
  const opened = [];
  const create = fs.createWriteStream;
  t.mock.method(fs, 'createWriteStream', (...args) => {
    const stream = create(...args);
    opened.push(stream);
    return stream;
  });
  const fake = fakeCatalyst();
  fake.job.readPage = async () => [order(5), order(4)];
  await inFolder(async (folder) => {
    const result = await runExport({
      exportId: ID,
      store: { ...fake.job, findRequest: async () => ({ name: 'orders', createdTime: time(100) }) },
      settings, path: join(folder, 'out.xlsx'), remainingMs: () => 900000, log: () => {}, wait: async () => {}
    });
    assert.equal(result.ok, false);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].closed, true);
  });
});
