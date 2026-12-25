'use strict';

// The only file of this function that talks to Catalyst.

const { zcAuth } = require('@zcatalyst/auth');
const { Datastore } = require('@zcatalyst/datastore');
const { JobScheduling } = require('@zcatalyst/job-scheduling');
const { Stratus } = require('@zcatalyst/stratus');
const { EXPORT_ID } = require('./service');

async function connect(req, { bucketName, jobPool }) {
  // Admin scope, because callers are other systems with an API key, so there is
  // no signed-in Catalyst user, and because jobs and signed links need it.
  // index.js has checked the API key before this runs.
  const app = await zcAuth.init(req, { scope: 'admin' });
  // Always pass the app to the service class, so calls run with the scope you chose.
  const datastore = new Datastore(app);
  const jobs = new JobScheduling(app);
  const bucket = new Stratus(app).bucket(bucketName);

  async function findOne(table, columns, id) {
    // ZCQL has no bound parameters here, so nothing but a checked id goes in.
    if (!EXPORT_ID.test(id)) throw new Error('Refusing to query with an invalid export id.');
    const rows = await datastore.executeZCQLQuery(`SELECT ${columns} FROM ${table} WHERE ExportId = '${id}' LIMIT 1`);
    return rows.length ? rows[0][table] : null;
  }

  return {
    async findRequest(id) {
      const row = await findOne('ExportRequests', 'ExportId, ExportName, RequestToken', id);
      return row && { id: row.ExportId, name: row.ExportName, token: row.RequestToken };
    },

    async insertRequest({ id, name, token }) {
      await datastore.table('ExportRequests').insertRow({ ExportId: id, ExportName: name, RequestToken: token });
    },

    async findRun(id) {
      const row = await findOne('ExportRuns', 'RunStatus, Reason, StartedAtMs, RowsWritten, FileBytes, ObjectKey', id);
      return row && {
        status: row.RunStatus,
        reason: row.Reason,
        startedAt: Number(row.StartedAtMs), // Integer columns come back as strings.
        rows: Number(row.RowsWritten),
        bytes: Number(row.FileBytes),
        objectKey: row.ObjectKey
      };
    },

    async submitJob(id) {
      await jobs.JOB.submitJob({
        job_name: `export_${id.slice(0, 12)}`,
        jobpool_name: jobPool,
        target_type: 'Function',
        target_name: 'export_job',
        params: { export_id: id }
      });
    },

    async objectExists(key) {
      try {
        // Without throwErr, a permission problem would also look like a missing object.
        return await bucket.headObject(key, { throwErr: true });
      } catch (error) {
        if (error?.statusCode === 404) return false;
        throw error;
      }
    },

    async signedUrl(key, seconds) {
      const result = await bucket.generatePreSignedUrl(key, 'GET', { expiryIn: String(seconds) });
      if (typeof result?.signature !== 'string') throw new Error('Stratus did not return a signed link.');
      return result.signature;
    }
  };
}

module.exports = { connect };
