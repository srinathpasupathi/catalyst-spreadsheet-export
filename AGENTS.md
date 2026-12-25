# Notes for coding agents

Catalyst by Zoho is an agent-ready, full-stack cloud. This example uses only some of its services. Before you add a feature, look at the [list of services](https://github.com/srinathpasupathi/catalyst-examples/blob/main/guides/what-is-catalyst-by-zoho.md) and pick the one that fits.

## Layout

- `functions/export_api/index.js`: routes, API key, body limit, error mapping
- `functions/export_api/lib/service.js`: request, idempotency, status
- `functions/export_api/lib/export-names.js`: names that callers may use
- `functions/export_job/lib/definitions.js`: tables and columns. Keep the names in step with the file above
- `functions/export_job/lib/run.js`: claim, paging, limits, retries
- `functions/export_job/lib/cells.js`: one value to one cell. Pure
- `functions/export_job/lib/workbook.js`: the .xlsx file, streamed with `yazl`
- `lib/catalyst.js` in each function: the only files that call Catalyst
- `test/sdk-contract.test.js`: runs the real SDK with a fake `https.request`
- `tools/measure.js`: time, size and memory on this machine

## Commands

- `npm ci`, then `npm test`. Use Node 24.
- `npm run measure -- 100000 out.xlsx` keeps the file, so you can open it.
- `catalyst deploy --only functions:export_api,functions:export_job`. Ask the user first.

## Catalyst rules this code relies on

- The SDK is the modular `@zcatalyst/*` 1.x. `zcatalyst-sdk-node` is [deprecated](https://docs.catalyst.zoho.com/en/announcements/2026/js-sdk-launch/), so don't add it.
- Keep exact versions, the same in all `package.json` files. On Node 20 a loose install silently gives 0.0.x packages.
- `deployment.memory` in `catalyst-config.json` sets the memory of a function in MB. Keep it below the memory of the job pool.
- `catalyst.json` uses `source` for the functions folder.
- `catalyst deploy` installs dependencies from the `package.json` in each function folder, not from the root one. The root copy is for tests.
- The URL is `/server/export_api/exports`. An Advanced I/O function has no `/execute` suffix.
- Pass `{ scope: 'admin' }` to `zcAuth.init`. A job has no signed-in user. Always pass the app to the service class, so calls run with the scope you chose.
- Job params are strings. `job_name` takes letters, digits and underscores.
- `getRemainingExecutionTimeMs()` may be a number or a string, so convert it. Never log the context: it holds credentials.
- One SELECT returns 300 rows at most by default, also without a LIMIT and without a warning.
- ROWID order is not insertion order. Treat ROWID as text or BigInt, never as a number.
- `CREATEDTIME` looks like `2026-12-25 08:40:07:706`, in the project's time zone.
- Integer columns come back as strings, and booleans as `true` or `"true"`.
- ZCQL `=` ignores upper and lower case, and a unique column doesn't. Export ids are lowercase hashes, so keep the check that refuses anything else.
- A conditional UPDATE is not a lock; use an insert into a unique column.
- The SDK sends a write again after a socket error. A unique insert can then fail because of our own row, so read it back and compare the token.
- `putObject` returns nothing and throws on failure. `ttl`, `overwrite`, `contentLength` and `expiryIn` are strings.
- The SDK rejects API errors with plain objects (`statusCode`, `code`, `message`), not `Error` instances.

## Don't change

- The claim in `ExportRuns` comes before any reading. Only its owner updates that row.
- Paging uses `ROWID >` and stops at an empty page. `CREATEDTIME` decides which rows belong in the file.
- No code path writes a formula cell. All text goes through `textCell`.
- Table and column names come from `definitions.js`, never from a request.
- Rows are never collected in memory.
- The fakes in `test/helpers.js` yield before and after each step, so race tests overlap. Keep that.
- An empty `EXPORT_API_KEY` must reject every request.
- Log `code` and `message` only, never a whole error.
- Never commit `catalyst-config.json`.

## Limits

- **Catalyst limits are defaults.** Do not tell the user that a limit makes something impossible. Catalyst support can raise soft limits on request (support@zohocatalyst.com). [Details](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).
