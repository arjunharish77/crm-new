import { randomUUID } from "crypto";
import { execute, jsonbParam } from "@/lib/db/query";
import type { McpCaller } from "@/lib/server/mcp/access";

export type McpLevel = "READ" | "EVERYDAY" | "SENSITIVE";
export type McpOutcome = "OK" | "REFUSED" | "LIMIT" | "NOT_FOUND" | "INVALID" | "ERROR";
export type McpAsked = Record<string, string | number | boolean | null | string[]>;

const NAME = /^[A-Za-z][A-Za-z0-9_.]{0,59}$/;
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_IDS = 200;

const RECORD_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?)?$/;
const CHOICE = /^[A-Za-z][A-Za-z0-9_ .&()/-]{0,59}$/;

// Decision 10 keeps what was asked, never the data. A word on its own can be a customer's name, so text is
// kept only for the inputs a tool names as choices from the CRM's own lists; for the others the log says
// that something was typed. Record ids, dates and yes/no are kept.
function loggable(value: unknown, isChoice: boolean): McpAsked[string] {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) && Math.abs(value) < 1_000_000 ? value : "(value)";
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => String(loggable(item, isChoice)));
  if (typeof value !== "string") return "(value)";
  if (RECORD_UUID.test(value) || DATE.test(value)) return value;
  return isChoice && CHOICE.test(value) ? value : "(typed text)";
}

export function cleanAsked(asked: Record<string, unknown> | null | undefined, choices: readonly string[] = []): McpAsked {
  const result: McpAsked = {};
  for (const [name, value] of Object.entries(asked ?? {}).slice(0, 40)) {
    if (value !== undefined && NAME.test(name)) result[name] = loggable(value, choices.includes(name));
  }
  return result;
}

export type McpActivityInput = {
  tool: string;
  level: McpLevel;
  outcome: McpOutcome;
  asked?: Record<string, unknown> | null;
  /** The inputs whose values are choices from the CRM's own lists. */
  choices?: readonly string[];
  recordType?: string | null;
  recordIds?: readonly string[];
  recordCount?: number;
};

/** What the log needs to know of the caller: also there for a request decided later, without its caller. */
export type McpLogCaller = Pick<McpCaller, "tenantId" | "agentId" | "connectionId" | "appId"> & { user: { id: string } };

/** One line for one use of a tool. Which records, never what was in them. */
export async function logMcpActivity(caller: McpLogCaller, input: McpActivityInput) {
  const ids = [...new Set(input.recordIds ?? [])].filter((id) => RECORD_ID.test(id)).slice(0, MAX_IDS);
  await execute(
    `insert into "McpActivity" (id, "tenantId", "userId", "agentId", "connectionId", "appId", "tool", "level", "outcome", "asked", "recordType", "recordIds", "recordCount")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12::jsonb, $13)`,
    [randomUUID(), caller.tenantId, caller.user.id, caller.agentId, caller.connectionId, caller.appId, input.tool.slice(0, 100), input.level, input.outcome,
      jsonbParam(cleanAsked(input.asked, input.choices)), input.recordType ?? null, jsonbParam(ids), input.recordCount ?? ids.length],
  );
}
