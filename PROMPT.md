# The prompt

Open this folder in Claude Code, Codex or Cursor, and paste this:

```text
Set up this repo as a spreadsheet export on Catalyst. Read README.md and AGENTS.md first.

1. Check that Node.js is 22 or later, the Catalyst CLI is installed and I'm logged in.
   If not, tell me what to run and wait.
2. Show me my Catalyst projects and ask which one to use. Don't pick one for me.
3. Run `catalyst init` for that project. Keep the existing catalyst.json and functions folder.
4. Ask me whether to export the sample Orders table or one of my own. For my own, ask for the
   columns, change definitions.js and export-names.js, and update the tests that name Orders.
5. Create the tables from README.md, if you have a tool for it. Otherwise tell me what to click
   and wait. Check that ExportId is unique and mandatory in ExportRequests and ExportRuns.
6. Do the same for the Stratus bucket (ask me for a name, Authenticated, not Public) and for the
   job pool named exports, with 1024 MB of memory.
7. Copy both catalyst-config.example.json files to catalyst-config.json in the same folders.
   Fill in the bucket name and a new random EXPORT_API_KEY. Don't print the key and don't commit it.
8. Run `npm ci` and `npm test`. Then show me what will be deployed and ask before you deploy.
9. Run `catalyst deploy --only functions:export_api,functions:export_job`.
10. Ask me before you add test rows. Then add a few orders, one with the note =1+1. Start an export,
    send the same request again and expect the same id. Wait until it is ready, download the file
    and check the number of rows. The note must show =1+1, not 2.
11. Tell me where to find the API key and which rows and files the test left behind.
```
