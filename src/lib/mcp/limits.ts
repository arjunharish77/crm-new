// The MCP limits (owner decision 11, 26 Dec 2026). Client-safe: the settings screens show the same numbers.
export type McpLimitName = "requestsPerMinute" | "recordsPerDay" | "changesPerDay" | "bulkRecords";
export type McpLimits = Record<McpLimitName, number>;
export type McpCallerKind = "PERSON" | "AGENT";

export const MCP_LIMIT_NAMES: readonly McpLimitName[] = ["requestsPerMinute", "recordsPerDay", "changesPerDay", "bulkRecords"];

export const MCP_LIMIT_LABELS: Record<McpLimitName, string> = {
  requestsPerMinute: "Requests a minute",
  recordsPerDay: "Records read a day",
  changesPerDay: "Everyday changes a day",
  bulkRecords: "Records in one bulk request",
};

export const MCP_DEFAULT_LIMITS: Record<McpCallerKind, McpLimits> = {
  PERSON: { requestsPerMinute: 60, recordsPerDay: 2_000, changesPerDay: 200, bulkRecords: 100 },
  AGENT: { requestsPerMinute: 60, recordsPerDay: 5_000, changesPerDay: 500, bulkRecords: 100 },
};

// The most a workspace admin may set until the Super Admin changes it.
export const MCP_DEFAULT_CEILINGS: McpLimits = { requestsPerMinute: 120, recordsPerDay: 20_000, changesPerDay: 2_000, bulkRecords: 100 };

/** The limits a stored value holds: whole numbers from 0 for known names; anything else is dropped. */
export function cleanMcpLimits(value: unknown): Partial<McpLimits> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Partial<McpLimits> = {};
  for (const name of MCP_LIMIT_NAMES) {
    const limit = (value as Record<string, unknown>)[name];
    if (typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0) result[name] = limit;
  }
  return result;
}

/** The person's or agent's own number, else the workspace's, else the usual one; never above the ceiling. */
export function effectiveMcpLimits(kind: McpCallerKind, input: { ceilings?: unknown; workspace?: unknown; own?: unknown }): McpLimits {
  const ceilings = { ...MCP_DEFAULT_CEILINGS, ...cleanMcpLimits(input.ceilings) };
  const workspace = input.workspace && typeof input.workspace === "object" ? cleanMcpLimits((input.workspace as Record<string, unknown>)[kind]) : {};
  const wanted = { ...MCP_DEFAULT_LIMITS[kind], ...workspace, ...cleanMcpLimits(input.own) };
  return Object.fromEntries(MCP_LIMIT_NAMES.map((name) => [name, Math.min(wanted[name], ceilings[name])])) as McpLimits;
}
