'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { cell, escapeXml, excelDate, looksLikeFormula } = require('../functions/export_job/lib/cells');

const FORMULAS = ['=1+1', '+1', '-1+2', '@SUM(A1)', '=HYPERLINK("https://evil.example","x")', "=cmd|'/c calc'!A0", ' =1', '\t=1', '\r=1', '\n@x',
  '\u00a0=1', '\u0000=1', '\uff1d1+1', '\uff0b1', '\uff0d1', '\uff20x'];

test('text that looks like a formula stays text', () => {
  for (const value of FORMULAS) {
    assert.match(cell(value, 'text', 'text'), /^<c t="inlineStr" s="4">/, value);
    assert.match(cell(value, 'text', 'apostrophe'), /preserve">'/, value);
    for (const type of ['text', 'number', 'boolean', 'date', 'datetime']) {
      const xml = cell(value, type, 'text');
      assert.ok(!xml.includes('<f'), value);
      assert.ok(xml.includes('inlineStr') || /^<c><v>-?\d+<\/v><\/c>$/.test(xml), value);
    }
  }
  for (const value of ['ORD-1', 'a=b', '1-2', 'me@example.com', '']) assert.equal(looksLikeFormula(value), false, value);
});

test('a value cannot break out of its cell', () => {
  const xml = cell('</t></is></c><c><f>1+1</f></c>', 'text', 'text');
  assert.ok(!xml.includes('<f>'));
  assert.ok(xml.includes('&lt;/t&gt;'));
});

test('characters that XML does not allow are written the way Excel does', () => {
  assert.equal(escapeXml('a\u0000b\u000bc\rd'), 'a_x0000_b_x000B_c_x000D_d');
  assert.equal(escapeXml('_x0041_'), '_x005F_x0041_');
  assert.equal(escapeXml('line\n\ttab \u{1F600} \u0ba4'), 'line\n\ttab \u{1F600} \u0ba4');
  assert.equal(escapeXml('half \ud83d pair'), 'half \ufffd pair');
  assert.equal(escapeXml('\ufffe'), '_xFFFE_');
});

test('numbers are numbers, and long ones keep every digit as text', () => {
  assert.equal(cell('5', 'number'), '<c><v>5</v></c>');
  assert.equal(cell('-12.50', 'number'), '<c><v>-12.50</v></c>');
  assert.equal(cell(0, 'number'), '<c><v>0</v></c>');
  assert.equal(cell('123456789012345', 'number'), '<c><v>123456789012345</v></c>');
  for (const value of ['1234567890123456', '007', '1,5', '0x10', 'NaN', '1e999', '12abc']) {
    assert.match(cell(value, 'number', 'text'), /t="inlineStr"/, value);
  }
});

test('booleans arrive as true or as "true"', () => {
  for (const value of [true, 'true']) assert.equal(cell(value, 'boolean'), '<c t="b"><v>1</v></c>');
  for (const value of [false, 'false']) assert.equal(cell(value, 'boolean'), '<c t="b"><v>0</v></c>');
  assert.match(cell('maybe', 'boolean', 'text'), /maybe/);
});

test('dates become Excel dates, and impossible ones stay text', () => {
  assert.equal(excelDate('1900-03-01'), 61);
  assert.equal(excelDate('2026-12-25'), 46381);
  assert.equal(excelDate('2026-12-25 12:00:00'), 46381.5);
  assert.equal(excelDate('2026-12-25 06:00:00:000'), 46381.25);
  for (const value of ['2026-02-30', '2026-13-01', '1899-01-01', '2026-12-25 24:00:00', '25/12/2026', '']) assert.equal(excelDate(value), null, value);
  assert.match(cell('2026-02-30', 'date', 'text'), /2026-02-30/);
});

test('empty values make no cell, and a value that does not fit is an error', () => {
  for (const value of [null, undefined, '']) assert.equal(cell(value, 'text'), '');
  assert.ok(cell('x'.repeat(32767), 'text', 'text'));
  assert.throws(() => cell('x'.repeat(32768), 'text', 'text'), { reason: 'cell_too_long' });
});
