'use strict';

// Writes a file with made-up rows on this machine and reports time, memory and
// size. Usage: npm run measure -- 100000 [file-to-keep.xlsx]

const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { definitions } = require('../functions/export_job/lib/definitions');
const { writeWorkbook } = require('../functions/export_job/lib/workbook');

const total = Number(process.argv[2] || 100000);
const keep = process.argv[3];
const hex = (n) => (Math.imul(n + 1, 2654435761) >>> 0).toString(16).padStart(8, '0');

async function* pages() {
  for (let start = 0; start < total; start += 300) {
    yield Array.from({ length: Math.min(300, total - start) }, (_, i) => {
      const n = start + i;
      return {
        ROWID: String(10000000000000000n + BigInt(n)),
        OrderNumber: `ORD-${n}`,
        CustomerName: `Customer ${hex(n)}`,
        Quantity: String(n % 90),
        Amount: String((n % 100000) / 100),
        Paid: n % 2 === 0,
        Notes: n % 50 === 0 ? '=1+1' : `Note ${hex(n)} ${hex(n * 7)} ${hex(n * 13)} ${hex(n * 31)}`,
        CREATEDTIME: '2026-12-25 08:40:07:706'
      };
    });
  }
}

(async () => {
  const folder = fs.mkdtempSync(join(os.tmpdir(), 'measure-'));
  try {
    const path = keep || join(folder, 'out.xlsx');
    const before = process.memoryUsage().rss;
    const started = performance.now();
    const { rows, bytes } = await writeWorkbook({ path, definition: definitions.orders, pages: pages(), guard: 'text', maxBytes: Infinity });
    console.log(JSON.stringify({
      rows,
      seconds: Number(((performance.now() - started) / 1000).toFixed(1)),
      fileMB: Number((bytes / 1048576).toFixed(1)),
      startMB: Math.round(before / 1048576),
      peakMB: Math.round(process.resourceUsage().maxRSS / 1024)
    }));
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
})();
