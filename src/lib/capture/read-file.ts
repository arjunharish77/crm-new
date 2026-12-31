import { rowsOfTable } from "@/lib/capture/sources";
import { csvRows } from "@/lib/csv-rows";

// An agency's file, read in the browser: the file itself never reaches the server, only its rows. Used on the agency's
// own page and by the workspace's people.

export const MOST_BYTES = 10 * 1024 * 1024;
export type LeadFile = { fileName: string; columns: string[]; rows: Array<{ number: number; values: Record<string, string> }> };
export class FileProblem extends Error {}

type Cell = { value?: unknown };
/** What stands in a cell of a workbook, as it reads: links, formulas and styled words are objects there. */
export function cellValue(value: unknown): unknown {
  if (value === null || value === undefined || value instanceof Date || typeof value !== "object") return value ?? "";
  const cell = value as { result?: unknown; text?: unknown; richText?: Array<{ text?: unknown }>; error?: unknown };
  if (Array.isArray(cell.richText)) return cell.richText.map((part) => String(part.text ?? "")).join("");
  if (cell.result !== undefined) return cellValue(cell.result);
  if (cell.text !== undefined) return cellValue(cell.text);
  return "";
}
async function sheetRows(data: ArrayBuffer): Promise<unknown[][]> {
  // Nearly a megabyte of code, so only when somebody opens an Excel file.
  const Excel = (await import("exceljs")).default, book = new Excel.Workbook();
  try { await book.xlsx.load(data as never); } catch { throw new FileProblem("This Excel file can't be read. Save it as .xlsx or CSV and try again."); }
  const sheet = book.worksheets.find((item) => item.state === "visible" && item.actualRowCount > 0) ?? book.worksheets.find((item) => item.actualRowCount > 0);
  if (!sheet) return [];
  const rows: unknown[][] = [];
  sheet.eachRow({ includeEmpty: true }, (row) => { const cells: unknown[] = []; row.eachCell({ includeEmpty: true }, (cell: Cell, column: number) => { if (column <= 200) cells[column - 1] = cellValue(cell.value); }); rows.push(Array.from(cells, (cell) => cell ?? "")); });
  return rows;
}

export async function readLeadFile(file: File): Promise<LeadFile> {
  if (file.size > MOST_BYTES) throw new FileProblem("The file is larger than 10 MB. Split it in two.");
  const isSheet = /\.xlsx$/i.test(file.name);
  if (/\.xls$/i.test(file.name)) throw new FileProblem("This is an old Excel file. Save it as .xlsx or CSV and try again.");
  if (!isSheet && !/\.(csv|txt)$/i.test(file.name)) throw new FileProblem("Choose an Excel file (.xlsx) or a CSV file.");
  let table: ReturnType<typeof rowsOfTable>;
  if (isSheet) table = rowsOfTable(await sheetRows(await file.arrayBuffer()));
  else {
    const text = (await file.text()).replace(/^\uFEFF/, "");
    if (text.includes("\u0000")) throw new FileProblem("This isn't a CSV file with text in it. Save it as CSV and try again.");
    // Excel writes semicolons where the comma is the decimal sign.
    const first = text.split(/\r?\n/, 1)[0] ?? "", semicolons = first.split(";").length > first.split(",").length;
    if (semicolons) throw new FileProblem("The columns of this file are separated by semicolons. Save it as .xlsx, or as CSV with commas.");
    const { rows, lines } = csvRows(text);
    table = rowsOfTable(rows, lines);
  }
  if (!table.rows.length) throw new FileProblem("There are no rows under the heading in this file.");
  return { fileName: file.name.slice(-200), columns: table.columns, rows: table.rows };
}

/** A file with only the headings, to fill in. */
export const templateCsv = (columns: string[]) => `\uFEFF${columns.map((name) => (/[",\n\r]/.test(name) ? `"${name.replace(/"/g, '""')}"` : name)).join(",")}\r\n`;
