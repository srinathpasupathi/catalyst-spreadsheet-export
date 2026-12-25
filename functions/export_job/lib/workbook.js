'use strict';

// Writes an .xlsx file page by page, so the rows are never all in memory.

const fs = require('node:fs');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const yazl = require('yazl');
const { cell, headerCell, escapeXml } = require('./cells');

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

const files = (sheet) => ({
  '[Content_Types].xml': `${XML}<Types xmlns="${PACKAGE}/content-types">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    `<Override PartName="/xl/workbook.xml" ContentType="${TYPE}.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="${TYPE}.styles+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${TYPE}.worksheet+xml"/></Types>`,
  '_rels/.rels': `${XML}<Relationships xmlns="${PACKAGE}/relationships">` +
    `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  'xl/workbook.xml': `${XML}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets>` +
    `<sheet name="${escapeXml(sheet).replace(/"/g, '&quot;')}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': `${XML}<Relationships xmlns="${PACKAGE}/relationships">` +
    `<Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>`,
  // The order of cellXfs is the STYLE table in cells.js.
  'xl/styles.xml': `${XML}<styleSheet xmlns="${MAIN}">` +
    '<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd\\ hh:mm:ss"/></numFmts>' +
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" quotePrefix="1"/></cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
});

/** 0 is A, 25 is Z, 26 is AA. */
const letters = (index) => (index < 26 ? '' : letters(Math.floor(index / 26) - 1)) + String.fromCharCode(65 + (index % 26));

/** Writes the file and returns { rows, bytes }. `pages` is an async iterable of row arrays. */
async function writeWorkbook({ path, definition: { sheet, columns }, pages, guard, maxBytes }) {
  let rows = 0;
  let bytes = 0;

  const names = columns.map((_, i) => letters(i));
  // Some readers need the row number and the cell reference, although both are optional in the format.
  const rowXml = (number, cells) => `<row r="${number}">${cells.map((xml, i) => xml && `<c r="${names[i]}${number}"${xml.slice(2)}`).join('')}</row>`;

  async function* sheetXml() {
    yield `${XML}<worksheet xmlns="${MAIN}"><sheetViews><sheetView workbookViewId="0">` +
      '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>' +
      columns.map(({ width = 14 }, i) => `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`).join('') +
      `</cols><sheetData>${rowXml(1, columns.map(({ header }) => headerCell(header)))}`;
    for await (const page of pages) {
      let xml = '';
      for (const row of page) {
        rows += 1;
        xml += rowXml(rows + 1, columns.map(({ name, type }) => cell(row[name], type, guard)));
      }
      if (xml) yield xml;
    }
    yield '</sheetData></worksheet>';
  }

  const zip = new yazl.ZipFile();
  for (const [name, content] of Object.entries(files(sheet))) zip.addBuffer(Buffer.from(content), name);
  const source = Readable.from(sheetXml(), { objectMode: false });
  const failed = new Promise((_, reject) => {
    source.on('error', reject);
    zip.on('error', reject);
  });
  zip.addReadStream(source, 'xl/worksheets/sheet1.xml');
  zip.end();

  const count = new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      done(bytes > maxBytes ? Object.assign(new Error('The file is too large'), { reason: 'file_too_large' }) : null, chunk);
    }
  });
  const file = fs.createWriteStream(path);
  const closed = new Promise((resolve) => { file.once('close', resolve); });
  try {
    await Promise.race([pipeline(zip.outputStream, count, file), failed]);
  } finally {
    source.destroy();
    zip.outputStream.destroy();
    file.destroy();
    // Without this, the file could appear after the job has deleted its folder.
    await closed;
  }
  return { rows, bytes };
}

module.exports = { writeWorkbook };
