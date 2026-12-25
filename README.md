# Spreadsheet export on Catalyst by Zoho

An API that exports Data Store rows to a real .xlsx file from a background job, built on Catalyst by Zoho.

I work on Catalyst at Zoho. This is my own example, not an official Zoho product.

**About Catalyst by Zoho:** it is an [agent-ready, full-stack cloud](https://catalyst.zoho.com/). One project brings front-end hosting, functions, app hosting, databases, file storage, sign-in, jobs, events and AI services. Coding agents can work with it through [agent skills](https://catalyst.zoho.com/catalyst-agent-skills.html), an [MCP server](https://docs.catalyst.zoho.com/en/ai-toolkit/catalyst-mcp-server/overview/) and a [CLI mode without prompts](https://docs.catalyst.zoho.com/en/ai-toolkit/ni-cli/motivation/).

## What it does

- Reads a table of any length in pages of 300, the most rows that one ZCQL query returns.
- Doesn't skip or repeat a row while others add, change and delete rows. [Which rows are in the file](#which-rows-are-in-the-file) has the exact rule.
- Writes numbers, dates and true/false values as such, not as text.
- Writes text that looks like a formula as text, so `=1+1` stays `=1+1`.
- Keeps the file in a private Stratus bucket and gives you a link that expires.

## How it fits together

```text
POST /exports  (x-api-key, Idempotency-Key)
  -> export_api, an Advanced I/O function
       Data Store      one row in ExportRequests
       Job Scheduling  starts the job
  -> export_job, a Job function
       lib/run.js       claims the export, reads the pages
       lib/cells.js     turns one value into one cell
       lib/workbook.js  writes the .xlsx to a temporary file, page by page
       lib/catalyst.js  the only file here that calls Catalyst
         Stratus        the finished file

GET /exports/{id}  -> status, and a signed link when it is ready
```

## Quickest way

Clone the repo, open it in Claude Code, Codex or Cursor, and paste the prompt from [PROMPT.md](PROMPT.md).

## Doing it yourself

You need Node.js 22 or later (I use 24), a Catalyst project, and the Catalyst CLI (`npm install -g zcatalyst-cli`, then `catalyst login`).

1. Link the folder to your project. Check afterwards that the content of `catalyst.json` is unchanged. The project ID is in the [General settings](https://docs.catalyst.zoho.com/en/getting-started/set-up-a-catalyst-project/general-settings/) of your project, and the org ID is part of the [console URL](https://docs.catalyst.zoho.com/en/getting-started/catalyst-organizations/).

   ```bash
   catalyst init --org YOUR_ORG_ID -p YOUR_PROJECT_ID -ni
   ```

2. In the console, open **Data Store** and create these tables.

   `ExportRequests`:

   | Column | Type | Settings |
   | --- | --- | --- |
   | `ExportId` | Var Char, length 32 | **Unique** and **Mandatory** |
   | `ExportName` | Var Char, length 64 | Mandatory |
   | `RequestToken` | Var Char, length 36 | Mandatory |

   `ExportRuns`:

   | Column | Type | Settings |
   | --- | --- | --- |
   | `ExportId` | Var Char, length 32 | **Unique** and **Mandatory** |
   | `RunToken` | Var Char, length 36 | Mandatory |
   | `RunStatus` | Var Char, length 20 | Mandatory |
   | `StartedAtMs` | BigInt | Mandatory |
   | `Reason` | Var Char, length 64 | |
   | `RowsWritten` | Int | |
   | `FileBytes` | BigInt | |
   | `ObjectKey` | Var Char, length 255 | |

   `Orders`, the sample table to export:

   | Column | Type |
   | --- | --- |
   | `OrderNumber` | Var Char, length 64 |
   | `CustomerName` | Var Char, length 255 |
   | `Quantity` | Int |
   | `Amount` | Double |
   | `Paid` | Boolean |
   | `Notes` | Text |

   Then open the permissions of `ExportRequests` and `ExportRuns` and remove every permission from the **App User** role. The functions use admin scope, so they don't need them.

3. In **Stratus**, create a bucket with the **Authenticated** permission, not Public. [Bucket names](https://docs.catalyst.zoho.com/en/cloud-scale/help/stratus/buckets/name-bucket/) are globally unique.

4. In **Job Scheduling**, create a job pool named `exports` for functions. Its memory [must be larger than the function's](https://docs.catalyst.zoho.com/en/job-scheduling/help/jobpool/key-concepts/), and the job here gets 512 MB, so give the pool 1024 MB.

5. Copy the config files and fill in the values. Git ignores the copies.

   ```bash
   cp functions/export_api/catalyst-config.example.json functions/export_api/catalyst-config.json
   cp functions/export_job/catalyst-config.example.json functions/export_job/catalyst-config.json
   ```

   For `export_api`:

   | Variable | Value |
   | --- | --- |
   | `EXPORT_API_KEY` | A long random value, for example from `openssl rand -hex 32` |
   | `STRATUS_BUCKET` | Your bucket's name |
   | `JOB_POOL` | The name of the job pool |
   | `LINK_TTL_SECONDS` | How long a link works, from 30 to 604800. The default is 900 |

   For `export_job`:

   | Variable | Value |
   | --- | --- |
   | `STRATUS_BUCKET` | The same bucket |
   | `MAX_ROWS` | Stop above this many rows, up to 1048575. The default is 100000 |
   | `MAX_FILE_MB` | Stop above this file size, up to 100. The default is 50 |
   | `KEEP_HOURS` | When Stratus deletes the file. The default is 72 |
   | `FORMULA_GUARD` | `text` or `apostrophe`. See [Formulas in the data](#formulas-in-the-data) |

6. Test and deploy.

   ```bash
   npm ci
   npm test
   catalyst deploy --only functions:export_api,functions:export_job
   ```

   `"memory": 512` in the config file of `export_job` gives the job 512 MB. The CLI's `functions:config --memory` can do the same, but it asks for a confirmation, so it doesn't work with `--non-interactive`.

To export your own table, add it to `functions/export_job/lib/definitions.js`, and add its name to `functions/export_api/lib/export-names.js`. Callers can only choose a name from that list. They never send a table or column name.

## API

Every request needs the `x-api-key` header.

### Start an export

```bash
curl -X POST "YOUR_FUNCTION_URL/exports" \
  -H "x-api-key: $EXPORT_API_KEY" \
  -H "Idempotency-Key: orders-2026-12-25" \
  -H "content-type: application/json" \
  -d '{"export": "orders"}'
```

```json
{ "created": true, "id": "5f0c...", "export": "orders", "status": "queued" }
```

Send the same `Idempotency-Key` again after a timeout or an error, and you get the same export. Use a new one for a new file.

### Get the file

```bash
curl "YOUR_FUNCTION_URL/exports/EXPORT_ID" -H "x-api-key: $EXPORT_API_KEY"
```

```json
{
  "id": "5f0c...",
  "export": "orders",
  "status": "ready",
  "rows": 12840,
  "bytes": 913202,
  "fileUrl": "https://...",
  "expiresInSeconds": 900
}
```

| Status | Meaning |
| --- | --- |
| `queued` | No job has started on it yet. If it stays like this, send the POST again with the same key |
| `running` | A job is working on it |
| `ready` | `fileUrl` is a new link each time you ask |
| `failed` | `reason` says why: `too_many_rows`, `file_too_large`, `out_of_time`, `cell_too_long`, `unknown_export`, `stopped` or `internal` |
| `expired` | The file was deleted after `KEEP_HOURS` |

A failed export stays failed. Start a new one with a new key.

### Status codes

| Code | Meaning |
| --- | --- |
| 202 | The export is queued or running |
| 200 | The export has ended, or you asked for its status |
| 400 | The JSON, the export name or the `Idempotency-Key` is not valid |
| 401 | The API key is missing or wrong |
| 404, 405 | There is no such export or path, or the method is wrong |
| 409 | The `Idempotency-Key` was used for a different export |
| 413 | The body is over 8 KB |
| 429 | Catalyst is running too many functions at once. Wait and try again |
| 500 | Something failed. Sending the same request again is safe |

## Which rows are in the file

A row is in the file, once, if it was created before the export was requested and it still exists when the job reads that part of the table.

- **Newer rows are left out.** The cutoff is the `CREATEDTIME` that Data Store gave the row in `ExportRequests`. It comes from the same clock as the `CREATEDTIME` of your rows.
- **Deleted rows may be missing.** It depends on whether the job had already read them.
- **Values are as they were when their page was read.** This is not a frozen picture of the table. If someone changes two orders during the export, the file can hold the new value of one and the old value of the other.

The job reads in ROWID order and remembers the last one: `WHERE ROWID > last ORDER BY ROWID ASC LIMIT 300`. Added or deleted rows can't shift the pages, as they do with an offset.

ROWID alone isn't enough, because a newer row can have a lower ROWID than an older one. This was observed on 25 December 2026 in the Development environment. So ROWID decides the order of reading, and `CREATEDTIME` decides what belongs in the file. The job stops with an error if the rows don't arrive in ROWID order, or if `CREATEDTIME` has an unexpected format.

Two cases are not covered. `CREATEDTIME` is in the project's time zone, so an export during the hour that repeats when daylight saving time ends can include newer rows or leave some out. And a row that becomes visible late, with an earlier `CREATEDTIME`, can be missed if the job has already passed its place.

## Formulas in the data

If a customer enters `=HYPERLINK(...)` as their name, a careless export runs it on your colleague's computer. This is called [CSV or formula injection](https://owasp.org/www-community/attacks/CSV_Injection).

An .xlsx file has a type for each cell, and this code only ever writes text, number, date and true/false cells. It never writes a formula. Text that starts like a formula also gets the "quote prefix" style, so it stays text when someone edits the cell.

That protection ends when someone saves the sheet as CSV, because CSV has no types. If your files take that route, set `FORMULA_GUARD` to `apostrophe`. It puts a `'` in front of such text. The price is that the value changes: `+44 20 ...` becomes `'+44 20 ...`, and `-` becomes `'-`.

## Size and memory

Measured on 25 December 2026 in the Development environment, with the job at its default 256 MB. The time runs from the job's claim to the finished upload, and the memory is the peak of the whole process:

| Rows | File | Time | Peak memory |
| --- | --- | --- | --- |
| 6,200 | 0.25 MB | 0.7 s | 89 MB |
| 15,900 | 0.65 MB | 1.4 s | 91 MB |
| 26,000 | 1.06 MB | 1.9 to 2.0 s | 94 MB |

The next numbers were measured on the same day on an Apple M3 Ultra with Node.js 24, with made-up rows in the 8 columns of the sample. They cover only the writing of the file, without Data Store and Stratus. Catalyst will be slower.

| Rows | File | Time | Peak memory of the process |
| --- | --- | --- | --- |
| 10,000 | 0.7 MB | 0.1 s | 73 MB |
| 100,000 | 6.9 MB | 0.7 s | 95 MB |
| 500,000 | 34.5 MB | 3.4 s | 144 MB |
| 1,048,575 | 72.5 MB | 7.1 s | 197 MB |

An empty Node.js process starts at about 48 MB. Rows are written page by page, so they are never all in memory. With the JavaScript heap limited to 128 MB, the largest file took 142 MB. Measure your own columns with `npm run measure -- 100000`.

The other limits:

- **Function memory** is [128 to 512 MB, 256 by default](https://docs.catalyst.zoho.com/en/cli/v1/working-with-functions/configure-function-memory/).
- **A job has [15 minutes](https://docs.catalyst.zoho.com/en/faq/serverless/functions-exec-limit/) by default.** Pages are read one after the other, so 100,000 rows are 334 queries. The largest live run so far had 26,000 rows. The job stops with `out_of_time` when 2 minutes are left.
- **The file is written to the temporary folder first.** I found no public page that says how much space a function has there. `MAX_FILE_MB` keeps it bounded.
- **Uploads are limited to 100 MB here**, because the [docs](https://docs.catalyst.zoho.com/en/sdk/javascript/v1/cloudscale/stratus/upload-object/) recommend a multipart upload from that size.
- **Excel allows [1,048,576 rows per sheet and 32,767 characters per cell](https://support.microsoft.com/en-us/office/excel-specifications-and-limits-1672b34d-7043-467e-8e27-269d656771c3).** One row is the header. A longer value stops the export instead of being cut off.

## Things that can catch you out

- **The unique constraints on `ExportId` are what make this safe.** In both tables, the first insert wins and the others stop. Measured on 25 December 2026 in the Development environment: of 20 overlapping inserts with the same unique value, 1 went in, in every run. That's an observation, not a documented guarantee. You [can't change that setting](https://docs.catalyst.zoho.com/en/cloud-scale/help/data-store/columns/) after the column is made.
- **Don't replace those inserts with `UPDATE ... WHERE status = 'queued'`.** A conditional UPDATE is not a lock; use an insert into a unique column.
- **By default, a ZCQL query without a LIMIT returns 300 rows and no warning.** Offsets in `LIMIT` also start at 1, not 0. This code doesn't use offsets.
- **Numbers with more than 15 digits are written as text.** Excel would change the last digits. That is also why the ROWID column is text.
- **Dates have no time zone.** They show what Data Store returns.
- **On Node 20, `npm install` without exact versions gives you the wrong SDK.** The 1.x `@zcatalyst` packages need Node 22, so npm quietly picks an old 0.0.x release instead. The versions here are pinned, and a test checks them.
- **A deploy replaces all environment variables of the function.** Keep the values in `catalyst-config.json`, not only in the console. Right after a deploy, one request was still answered with the old values, so check before you rely on a change.
- **Anyone with the link can open the file until it expires.** Keep `LINK_TTL_SECONDS` short. Stratus [allows 30 seconds to 7 days](https://docs.catalyst.zoho.com/en/sdk/javascript/v1/cloudscale/stratus/download-object/).
- **Every holder of the API key can export everything on the list.** There are no users, no per-row permissions and no rate limit.

## When you don't need this

- A few hundred rows. Build the file in the request and skip the job.
- Another program reads the data. CSV or JSON is simpler, and Data Store has a bulk read of its own.
- You need totals, charts, several sheets or a template. Use a spreadsheet library.
- You need the whole table exactly as it was at one moment. This can't promise that.

## Status

Measured on 25 December 2026 in the Development environment, India data centre, with made-up rows. The commands and outputs are in [RESULTS.md](RESULTS.md).

- **Run live:** both functions, exports of 6,200 to 26,000 rows compared with the table cell by cell, exports while rows were added, changed and deleted, 20 overlapping requests for one export, bad and unauthenticated requests, the row and file size limits, the clean-up after a failed export, and a signed link before and after it expired.
- **Tested only locally**, with 40 automated tests: retries after a dropped connection, the time limit, the `apostrophe` guard, and dates other than `CREATEDTIME`. These tests run the real `@zcatalyst` packages against a fake network.
- **Not tested:** more than 26,000 rows on Catalyst, the deletion after `KEEP_HOURS`, the Production environment, and opening the file in Excel itself. The files were read with openpyxl.

## Limits

Limits of Catalyst itself that this repo mentions are defaults or what one test project showed, not fixed ceilings. Catalyst support can raise soft limits on request: write to support@zohocatalyst.com with your project, the limit and the number you need. See [Catalyst limits and how to raise them](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).

## Related examples

- [catalyst-order-inventory](https://github.com/srinathpasupathi/catalyst-order-inventory): sell stock without overselling
- [catalyst-receipt-ocr](https://github.com/srinathpasupathi/catalyst-receipt-ocr): read receipts and send unclear ones to a person
- [catalyst-appointment-booking](https://github.com/srinathpasupathi/catalyst-appointment-booking): take bookings without double booking
- [catalyst-expense-approvals](https://github.com/srinathpasupathi/catalyst-expense-approvals): submit, approve and reject expenses with an audit trail

All examples, sorted by what you want to build: [catalyst-examples](https://github.com/srinathpasupathi/catalyst-examples).

## License

MIT
