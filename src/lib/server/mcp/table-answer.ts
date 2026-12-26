import { query } from "@/lib/db/query";
import { hideForCaller } from "@/lib/server/mcp/hide";
import type { McpCaller } from "@/lib/server/mcp/access";
import { cut } from "@/mcp/inputs";

// A table in an answer: the column names once, then the cells. The last hiding step (hide.ts) knows a
// contact by the name of its field, and a cell in a row has no name any more: the columns are checked here.

export type AnswerColumn = {
  label: string;
  /** Every name the column has in the CRM: its key, a custom field's key. All are checked. */
  names?: readonly string[];
  /** A count or an amount ("Emails sent"): never a contact, whatever its name. */
  isFigure?: boolean;
};
export type AnswerTable = { columns: string[]; rows: unknown[][]; note?: string };

/** Room for all tables of one answer together: under the limit for an answer (run-tool.ts). */
export const TABLE_CHARACTERS = 70_000;
export const TABLE_ROWS = 100;
const CELL_CHARACTERS = 500;

export type TableRoom = { characters: number };
export const tableRoom = (characters = TABLE_CHARACTERS): TableRoom => ({ characters });

/** What the hiding rule does with a field of this name: sent, sent empty, or not there at all. */
export function columnRule(caller: McpCaller, column: AnswerColumn): "show" | "empty" | "drop" {
  let rule: "show" | "empty" = "show";
  for (const name of [column.label, ...(column.names ?? [])]) {
    const tried = hideForCaller(caller, { [name]: "x" }) as Record<string, unknown>;
    if (!Object.hasOwn(tried, name)) return "drop";
    if (tried[name] === null && !column.isFigure) rule = "empty";
  }
  return rule;
}

function plainCell(caller: McpCaller, value: unknown, isFigure = false): unknown {
  // With its commas a large sum is seen to be one: a bare number of ten digits would be hidden as a phone number.
  if (isFigure && typeof value === "number" && Math.abs(value) >= 1e9) return value.toLocaleString("en-IN", { maximumFractionDigits: 2 });
  if (value === undefined || value === null || value === "") return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return plainCell(caller, value.filter((item) => item !== null && typeof item !== "object").join(", "));
  if (typeof value === "object") return null;
  // Hidden before it is cut: half a number or address would no longer be recognised as one.
  return typeof value === "string" && value.length > CELL_CHARACTERS ? cut(hideForCaller(caller, value), CELL_CHARACTERS) : value;
}

/** The table without hidden columns, cut to what fits; `note` says so when it was cut. */
export function answerTable(caller: McpCaller, columns: readonly AnswerColumn[], rows: ReadonlyArray<readonly unknown[]>, room: TableRoom, maxRows = TABLE_ROWS): AnswerTable {
  const rules = columns.map((column) => columnRule(caller, column));
  const kept = columns.map((_, index) => index).filter((index) => rules[index] !== "drop");
  const labels = kept.map((index) => columns[index].label);
  const result: unknown[][] = [];
  room.characters -= JSON.stringify(labels).length;
  for (const row of rows.slice(0, maxRows)) {
    const cells = kept.map((index) => (rules[index] === "empty" ? null : plainCell(caller, row[index], columns[index].isFigure)));
    const size = JSON.stringify(cells).length + 1;
    if (size > room.characters) break;
    room.characters -= size;
    result.push(cells);
  }
  return { columns: labels, rows: result, ...(result.length < rows.length ? { note: `Shows the first ${result.length} of ${rows.length} rows; the CRM has them all.` } : {}) };
}

/** What custom fields are called, by id: their key and label, for columnRule. */
export async function customFieldNames(tenantId: string | null, ids: readonly string[]): Promise<Map<string, [key: string, label: string]>> {
  if (!ids.length) return new Map();
  const rows = await query<{ id: string; key: string; label: string }>(`select id, key, label from "FieldDefinition" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, [...new Set(ids)]]);
  return new Map(rows.map((row) => [row.id, [row.key, row.label]]));
}
