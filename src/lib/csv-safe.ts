// A spreadsheet treats a cell that starts with = + - @ (or a tab / carriage return) as a formula.
// Text from leads, users and form answers is written as text instead, by putting an apostrophe in
// front. Plain numbers ("-5", "+919876543210", "1e5") are left as they are. Text that already
// starts with an apostrophe (phone-part marker) is not a formula start, so it is never double-prefixed.
const FORMULA_START = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

export function neutralizeSpreadsheetFormula(text: string): string {
  if (!FORMULA_START.test(text) || PLAIN_NUMBER.test(text)) return text;
  return `'${text}`;
}

// One CSV cell, always quoted.
export function csvQuotedCell(value: unknown): string {
  return `"${neutralizeSpreadsheetFormula(String(value ?? "")).replace(/"/g, '""')}"`;
}
