'use strict';

// The only file of this function that talks to Catalyst.

const fs = require('node:fs');
const { zcAuth } = require('@zcatalyst/auth');
const { Datastore } = require('@zcatalyst/datastore');
const { Stratus } = require('@zcatalyst/stratus');

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// ROWIDs are larger than JavaScript can hold exactly in a number, so they stay text.
function rowId(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new Error('ROWID lost its last digits');
  if (!/^\d{1,19}$/.test(String(value))) throw new Error('Unexpected ROWID');
  return String(value);
}

async function connect(context, { bucketName }) {
  // Admin scope, because a job has no signed-in user.
  const app = await zcAuth.init(context, { scope: 'admin' });
  // Always pass the app to the service class, so calls run with the scope you chose.
  const datastore = new Datastore(app);
  const bucket = new Stratus(app).bucket(bucketName);
  const runs = datastore.table('ExportRuns');
  const select = async (table, query) => (await datastore.executeZCQLQuery(query)).map((row) => row[table]);

  return {
    // run.js has checked that exportId is 32 hex characters.
    async findRequest(exportId) {
      const [row] = await select('ExportRequests',
        `SELECT ExportName, CREATEDTIME FROM ExportRequests WHERE ExportId = '${exportId}' LIMIT 1`);
      return row ? { name: row.ExportName, createdTime: row.CREATEDTIME } : null;
    },

    /** Returns the ROWID of our run, or null when another job has the export. */
    async claimRun({ exportId, token, startedAt }) {
      try {
        const row = await runs.insertRow({ ExportId: exportId, RunToken: token, RunStatus: 'running', StartedAtMs: startedAt });
        return rowId(row.ROWID);
      } catch (error) {
        const [row] = await select('ExportRuns', `SELECT ROWID, RunToken FROM ExportRuns WHERE ExportId = '${exportId}' LIMIT 1`);
        if (!row) throw error;
        // The SDK sends an insert again after a dropped connection, so the duplicate can be our own row.
        return row.RunToken === token ? rowId(row.ROWID) : null;
      }
    },

    async finishRun(runId, values) {
      await runs.updateRow({ ROWID: runId, ...values });
    },

    // Table and column names come from definitions.js, which checks them.
    async readPage({ table, columns }, after, limit) {
      const names = [...new Set(['ROWID', 'CREATEDTIME', ...columns.map((column) => column.name)])];
      const rows = await select(table,
        `SELECT ${names.join(', ')} FROM ${table} WHERE ROWID > ${rowId(after)} ORDER BY ROWID ASC LIMIT ${Number(limit)}`);
      return rows.map((row) => ({ ...row, ROWID: rowId(row.ROWID) }));
    },

    async upload(key, path, bytes, ttlSeconds) {
      await bucket.putObject(key, fs.createReadStream(path), {
        contentType: XLSX,
        contentLength: String(bytes),
        overwrite: 'true', // a second attempt writes the same file
        ttl: String(ttlSeconds)
      });
    }
  };
}

module.exports = { connect };
