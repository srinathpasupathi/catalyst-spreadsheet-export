'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const { join } = require('node:path');
const { connect } = require('./lib/catalyst');
const { readSettings, runExport } = require('./lib/run');

module.exports = async (jobRequest, context) => {
  let folder;
  let ok = false;
  try {
    const settings = readSettings(process.env);
    folder = await fs.mkdtemp(join(os.tmpdir(), 'export-'));
    ({ ok } = await runExport({
      exportId: jobRequest.getAllJobParams()?.export_id,
      store: await connect(context, settings),
      settings,
      path: join(folder, 'export.xlsx'),
      remainingMs: () => {
        const ms = Number(context.getRemainingExecutionTimeMs());
        if (!Number.isFinite(ms)) throw new Error('Could not read the remaining execution time');
        return ms;
      },
      log: console.log
    }));
  } catch (error) {
    // Log these fields by name and nothing else. The whole error can hold request headers.
    console.error('export_job failed', error?.code, error?.message);
  }
  // The same machine may run the next job, so don't leave customer data on its disk.
  if (folder) await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
  if (ok) context.closeWithSuccess(); else context.closeWithFailure();
};
