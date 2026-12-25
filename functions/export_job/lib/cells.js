'use strict';

// Turns one Data Store value into one worksheet cell. Pure.

const MAX_CELL_LENGTH = 32767; // Excel's limit
const STYLE = { normal: 0, header: 1, date: 2, datetime: 3, quoted: 4 };

const isTrue = (value) => value === true || value === 'true';
const isFalse = (value) => value === false || value === 'false';

/** Text that a spreadsheet would read as a formula if someone typed it in. */
function looksLikeFormula(text) {
  return /^[\s\u0000-\u001f]*[=+\-@\uff1d\uff0b\uff0d\uff20]/.test(text);
}

function escapeXml(text) {
  return text
    .toWellFormed() // half of a surrogate pair is not valid in XML
    // Excel reads _x0041_ as a letter, so protect text that already looks like that.
    .replace(/_(?=x[0-9A-Fa-f]{4}_)/g, '_x005F_')
    .replace(/[\u0000-\u0008\u000b\u000c\u000d\u000e-\u001f\ufffe\uffff]/g,
      (character) => `_x${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Text is always written with the type "string". There is no code path that
 * writes a formula, so a spreadsheet shows =1+1 and does not calculate it.
 */
function textCell(value, guard) {
  let text = String(value);
  let style = STYLE.normal;
  if (looksLikeFormula(text)) {
    // quotePrefix keeps it text when someone edits the cell. A CSV file made from
    // the sheet loses that, so the apostrophe guard changes the value itself.
    style = STYLE.quoted;
    if (guard === 'apostrophe') text = `'${text}`;
  }
  if (text.length > MAX_CELL_LENGTH) throw Object.assign(new Error('A value is too long for one cell'), { reason: 'cell_too_long' });
  return `<c t="inlineStr"${style ? ` s="${style}"` : ''}><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}

/** Days since 1899-12-30, the way Excel counts. Null for anything that isn't a real date after 1900-03-01. */
function excelDate(value) {
  // Catalyst writes system times as 2026-12-25 08:40:07:706, with a colon before the milliseconds.
  const match = /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d):(\d\d)(?:[:.](\d{1,3}))?)?$/.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map((part) => Number(part || 0));
  const milliseconds = Number((match[7] || '0').padEnd(3, '0'));
  const time = Date.UTC(year, month - 1, day, hour, minute, second, milliseconds);
  const check = new Date(time);
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return null;
  const serial = (time - Date.UTC(1899, 11, 30)) / 86400000;
  return serial >= 61 ? serial : null;
}

function cell(value, type, guard) {
  if (value === null || value === undefined || value === '') return ''; // no cell
  if (type === 'number') {
    const text = String(value);
    const digits = text.replace(/[eE].*$/, '').replace(/\D/g, '').replace(/^0+/, '');
    // Excel keeps 15 digits. A longer number stays complete as text.
    if (/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d{1,3})?$/.test(text) && digits.length <= 15 && Number.isFinite(Number(text))) {
      return `<c><v>${text}</v></c>`;
    }
  }
  if (type === 'boolean') {
    if (isTrue(value)) return '<c t="b"><v>1</v></c>';
    if (isFalse(value)) return '<c t="b"><v>0</v></c>';
  }
  if (type === 'date' || type === 'datetime') {
    const serial = excelDate(String(value));
    if (serial !== null) return `<c s="${STYLE[type]}"><v>${type === 'date' ? Math.floor(serial) : serial}</v></c>`;
  }
  // Anything unexpected is shown as it is, never guessed.
  return textCell(value, guard);
}

const headerCell = (text) => `<c t="inlineStr" s="${STYLE.header}"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;

module.exports = { cell, headerCell, escapeXml, excelDate, looksLikeFormula };
