'use strict';

// What can be exported. Callers choose a name from here and never send a table
// or column name. Add the name to functions/export_api/lib/export-names.js too.
//
// Types: text, number, boolean, date, datetime.
const definitions = {
  orders: {
    table: 'Orders',
    sheet: 'Orders',
    columns: [
      { name: 'ROWID', header: 'Row ID', type: 'text', width: 22 },
      { name: 'OrderNumber', header: 'Order', type: 'text', width: 16 },
      { name: 'CustomerName', header: 'Customer', type: 'text', width: 28 },
      { name: 'Quantity', header: 'Quantity', type: 'number' },
      { name: 'Amount', header: 'Amount', type: 'number' },
      { name: 'Paid', header: 'Paid', type: 'boolean' },
      { name: 'Notes', header: 'Notes', type: 'text', width: 40 },
      { name: 'CREATEDTIME', header: 'Created', type: 'datetime', width: 20 }
    ]
  }
};

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TYPES = ['text', 'number', 'boolean', 'date', 'datetime'];

// These names go into ZCQL, so a wrong one stops the function when it loads.
function checkDefinition({ table, sheet, columns }) {
  if (!IDENTIFIER.test(table)) throw new Error(`Wrong table name: ${table}`);
  if (!/^[^\\/?*[\]:']{1,31}$/.test(sheet)) throw new Error(`Wrong sheet name: ${sheet}`);
  if (!columns.length) throw new Error(`${table} has no columns to export`);
  for (const { name, type, header } of columns) {
    if (!IDENTIFIER.test(name) || !TYPES.includes(type) || typeof header !== 'string') throw new Error(`Wrong column in ${table}: ${name}`);
  }
}
Object.values(definitions).forEach(checkDefinition);

module.exports = { definitions, checkDefinition };
