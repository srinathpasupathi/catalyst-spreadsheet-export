# Test results

Measured on 25 December 2026 in the Development environment. All rows were made up.

| | |
| --- | --- |
| Data centre | India |
| Functions | `node24`. `export_job` ran with 256 MB, and with 512 MB in the last runs |
| Job pool | 1024 MB |
| Bucket | Private, with a new name |
| Tools | `curl`, and openpyxl in Python to read the files |

The sample table had another name in the test project, because `Orders` was taken. For the measurements, the job also stored its own time and memory in the `Reason` column. A temporary third function added rows and started overlapping requests. The row limit test and the last export used the job code of this repo without that extra line.

These are observations from one morning, not guarantees.

**Two versions of the code.** After most of these runs, one fix was made in `lib/workbook.js`: the job now waits until its file is closed before it deletes the temporary folder. The section [After the fix](#after-the-fix) was run with the version in this repo. All other sections are from the version before it.

## Start an export and get the file

```bash
curl -X POST "YOUR_FUNCTION_URL/exports" -H "x-api-key: $EXPORT_API_KEY" \
  -H "Idempotency-Key: live-quiet-0001" -H "content-type: application/json" \
  -d '{"export":"orders"}'
```

```text
{"created":true,"id":"a871a19c...","export":"orders","status":"queued"}   HTTP 202, 0.25 s
09:15:56 queued
09:15:58 ready    "rows":6200, "bytes":254653
download 200, 254653 bytes, application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
```

Sending a finished export's POST again gave `"created":false`, the same id and HTTP 200.

## Size, time and memory

The time runs from just before the job's claim until the upload has finished. The memory is the peak of the whole process.

| Rows | File | Time | Peak memory |
| --- | --- | --- | --- |
| 6,200 | 254,653 bytes | 0.67 s | 89 MB |
| 9,700 | 396,817 bytes | 0.93 s | 90 MB |
| 15,900 | 649,733 bytes | 1.36 s | 91 MB |
| 22,000 | 898,900 bytes | 1.80 s | 94 MB |
| 26,000, three runs | about 1.06 MB | 1.92, 1.94 and 1.98 s | 93 to 94 MB |

## Is the file right?

These files were read with openpyxl and compared with the table, cell by cell.

| Export | Rows in the file | Missing | Twice | Newer than the request |
| --- | --- | --- | --- | --- |
| Nothing else going on | 6,200 | 0 | 0 | 0 |
| While 19,900 rows were being added, first | 9,700 | 0 | 0 | 0 |
| The same, second | 15,900 | 0 | 0 | 0 |
| The same, third | 22,000 | 0 | 0 | 0 |
| While 732 rows were being deleted and 732 changed, first | 25,832 | 0 | 0 | 0 |
| The same, second | 25,693 | 0 | 0 | 0 |
| Last run, 512 MB | 25,634 | 0 | 0 | 0 |

"Missing" counts rows that were older than the request and still in the table afterwards. The two files made during the deletions also held 482 and 211 rows that were no longer in the table at the end. All of them were in the log of deleted rows. Changed rows had the old or the new value, as the README says.

One value looked different in openpyxl. The text `_x0041_` is written as `_x005F_x0041_`, because the file format reads the first form as the letter A. openpyxl shows the longer form. This has not been checked in Excel.

## Text that looks like a formula

The rows held `=1+1`, `=HYPERLINK("https://example.com","x")`, `+44 20 7946 0000`, `-5` and `@SUM(A1)`. openpyxl read each one back as the same text, and found no formula cell in any of the files above.

## 20 overlapping requests for one export

The temporary function called the API's `requestExport` 20 times with `Promise.all`, with one key, in three rounds.

```text
round 1: 20 answered, 1 with "created":true, 1 id, 0 errors
round 2: 20 answered, 1 with "created":true, 1 id, 0 errors
round 3: 20 answered, 1 with "created":true, 1 id, 0 errors
```

All 60 calls found the export still queued, so each one submitted a job. Each export ended with one row in `ExportRuns`.

## Requests that must fail

| Request | Answer |
| --- | --- |
| No API key, or a wrong one | 401 |
| Unknown export name | 400 `unknown_export` |
| No `Idempotency-Key` | 400 `invalid_idempotency_key` |
| Broken JSON | 400 `invalid_json` |
| A body of 9,000 bytes | 413 |
| `GET /exports/a' OR '1'='1` | 404 |
| An id that doesn't exist, or a real id in upper case | 404 |
| `DELETE` | 405 |
| `MAX_ROWS` set to 1000 | `"status":"failed","reason":"too_many_rows"`, and the same when sent again |

## The signed link

With `LINK_TTL_SECONDS` set to 30, a new link was opened every 5 seconds:

```text
09:22:32 200    about 3 seconds after signing
09:22:59 200
09:23:05 400    "Request has expired"
```

The link without its signature answered 400, the object's plain address 403, and a link with a changed lifetime 400.

## Memory after a deploy

| Step | Memory of `export_job` |
| --- | --- |
| First deploy, no `memory` in the config file | 256 MB |
| Deploy with `"memory": 512` | 512 MB |
| Deploy again without it | still 512 MB |

`catalyst functions:config --memory 512MB export_job --non-interactive` stopped with `Non-interactive mode requires prepared inputs for: confirm`. This was CLI 1.27.2. That's why the setting is in the config file.

After a deploy that changed `LINK_TTL_SECONDS`, the first request still used the old value. A few minutes later the new one was in use.

## After the fix

`export_job` was deployed again. For this check, a temporary wrapper ran the repo's own handler four times in one process, so that each run would meet anything the one before had left behind. It counted the job's folders in the temporary folder.

| Run | Result | Folders before | During | Right after | 1 second later |
| --- | --- | --- | --- | --- | --- |
| 1, `MAX_ROWS` 5000 | `too_many_rows` | 0 | 1 | 0 | 0 |
| 2, normal limits | ready, 25,634 rows, 1.9 s | 0 | 1 | 0 | 0 |
| 3, `MAX_FILE_MB` 1 | `file_too_large` | 0 | 1 | 0 | 0 |
| 4, normal limits | ready, 25,634 rows, 1.9 s | 0 | 1 | 0 | 0 |

The files of runs 2 and 4 were compared with the table like the others: no row missing, none twice, none newer than the request, and no formula cell. Without the wrapper, six jobs started a few seconds apart each ran in a new process.

## Not tested

More than 26,000 rows on Catalyst, the deletion after `KEEP_HOURS`, the Production environment, and Excel itself.
