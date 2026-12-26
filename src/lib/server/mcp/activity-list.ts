import { query } from "@/lib/db/query";
import { ACTIVITY_COUNT_LIMIT, activityPaging, type ActivityRange } from "@/lib/security-activity";
import { auditHref } from "@/lib/display/audit";
import type { McpAsked, McpLevel, McpOutcome } from "@/lib/server/mcp/activity";
import { findTool } from "@/mcp/registry";

// Settings › AI apps and agents › Activity: what AI apps and agents did in one workspace. The log holds
// record ids only. A row gives a record's type and a link, never its name: opening it is checked by the
// record's own page, so the list can't tell an admin more than the CRM would.

export const MCP_OUTCOMES: readonly McpOutcome[] = ["OK", "REFUSED", "LIMIT", "NOT_FOUND", "INVALID", "ERROR"];
export const MCP_LEVELS: readonly McpLevel[] = ["READ", "EVERYDAY", "SENSITIVE"];
/** The newest rows one CSV file holds. */
export const MCP_ACTIVITY_EXPORT_MAX = 5_000;
const LINKS_PER_ROW = 50;

export type McpActivityFilters = { userId?: string | null; appId?: string | null; outcome?: string | null; level?: string | null };
export type McpActivityEntry = {
  id: string;
  at: string;
  who: string;
  isAgent: boolean;
  app: string | null;
  tool: string;
  level: McpLevel;
  outcome: McpOutcome;
  asked: McpAsked;
  recordType: string | null;
  recordCount: number;
  records: Array<{ type: string; href: string }>;
};

/** The filters in an address. A value the list doesn't know is left out. */
export function readMcpActivityFilters(params: URLSearchParams): McpActivityFilters {
  const one = (name: string) => params.get(name)?.slice(0, 100) || null;
  const outcome = one("result");
  const level = one("level");
  return {
    userId: one("person"), appId: one("app"),
    outcome: outcome && (MCP_OUTCOMES as readonly string[]).includes(outcome) ? outcome : null,
    level: level && (MCP_LEVELS as readonly string[]).includes(level) ? level : null,
  };
}

function whereFor(tenantId: string, range: ActivityRange, filters: McpActivityFilters) {
  const values: unknown[] = [tenantId, range.from, range.before];
  const clauses = [`a."tenantId" = $1`, `a."createdAt" >= $2`, `a."createdAt" < $3`];
  const add = (column: string, value: string | null | undefined) => {
    if (!value) return;
    values.push(value);
    clauses.push(`a."${column}" = $${values.length}`);
  };
  add("userId", filters.userId);
  // An agent's lines carry the person who answers for it: they aren't what that person did.
  if (filters.userId) clauses.push(`a."agentId" is null`);
  add("appId", filters.appId);
  add("outcome", filters.outcome);
  add("level", filters.level);
  return { values, where: clauses.join(" and ") };
}

async function readRows(tenantId: string, range: ActivityRange, filters: McpActivityFilters, limit: number, offset: number) {
  const { values, where } = whereFor(tenantId, range, filters);
  return query<any>(
    `select a.id, a."createdAt", a."agentId", a."tool", a."level", a."outcome", a."asked", a."recordType", a."recordIds", a."recordCount",
            coalesce(u.name, u.email) as "personName", g."name" as "agentName", app."name" as "appName"
       from (select * from "McpActivity" a where ${where} order by a."createdAt" desc, a.id desc limit $${values.length + 1} offset $${values.length + 2}) a
       left join "User" u on u.id = a."userId" and u."tenantId" = a."tenantId"
       left join "McpAgent" g on g.id = a."agentId" and g."tenantId" = a."tenantId"
       left join "McpApp" app on app.id = a."appId"
      order by a."createdAt" desc, a.id desc`,
    [...values, limit, offset],
  );
}

const TYPES_WITH_A_PAGE = { Lead: "LEAD", Opportunity: "OPPORTUNITY", Task: "TASK", Case: "CASE", Application: "APPLICATION" } as const;

// A search finds several kinds of record and the log keeps only their ids: which kind each one is.
async function typesOf(tenantId: string, ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const parts = Object.entries(TYPES_WITH_A_PAGE).map(([table, type]) => `select id, '${type}' as type from "${table}" where "tenantId" = $1 and id = any($2::text[])`);
  const rows = await query<{ id: string; type: string }>(parts.join(" union all "), [tenantId, ids]);
  return new Map(rows.map((row) => [row.id, row.type]));
}

const idsOf = (row: any): string[] => (Array.isArray(row.recordIds) ? row.recordIds.filter((id: unknown): id is string => typeof id === "string").slice(0, LINKS_PER_ROW) : []);

function toEntry(row: any, types: Map<string, string>): McpActivityEntry {
  const records = idsOf(row).flatMap((id) => {
    const type = row.recordType === "MIXED" ? types.get(id) : row.recordType;
    const href = type ? auditHref({ action: "VIEWED", entityType: type, entityId: id }, { isAdmin: false }) : null;
    return href ? [{ type: type as string, href }] : [];
  });
  return {
    id: row.id, at: row.createdAt,
    who: row.agentId ? row.agentName ?? "A removed agent" : row.personName ?? "A removed person",
    isAgent: !!row.agentId, app: row.appName ?? null,
    tool: row.tool === "(unknown tool)" ? "Something the CRM doesn't offer" : findTool(row.tool)?.title ?? row.tool,
    level: row.level, outcome: row.outcome, asked: row.asked ?? {},
    recordType: row.recordType, recordCount: Number(row.recordCount) || 0, records,
  };
}

export async function listMcpActivity(tenantId: string, range: ActivityRange, filters: McpActivityFilters, asked: { page?: unknown; pageSize?: unknown }) {
  const { pageSize, offset } = activityPaging(asked);
  const { values, where } = whereFor(tenantId, range, filters);
  const [rows, counted] = await Promise.all([
    readRows(tenantId, range, filters, pageSize, offset),
    query<{ count: number }>(`select count(*)::int as count from (select 1 from "McpActivity" a where ${where} limit ${ACTIVITY_COUNT_LIMIT}) c`, values),
  ]);
  const types = await typesOf(tenantId, [...new Set(rows.filter((row) => row.recordType === "MIXED").flatMap(idsOf))]);
  const total = Number(counted[0]?.count ?? 0);
  return { data: rows.map((row) => toEntry(row, types)), total, totalIsCapped: total >= ACTIVITY_COUNT_LIMIT, range };
}

/** The newest rows of the same list for a file, and whether there were more. No links: a file is passed on. */
export async function readMcpActivityForExport(tenantId: string, range: ActivityRange, filters: McpActivityFilters) {
  const rows = await readRows(tenantId, range, filters, MCP_ACTIVITY_EXPORT_MAX + 1, 0);
  return { rows: rows.slice(0, MCP_ACTIVITY_EXPORT_MAX).map((row) => toEntry(row, new Map())), more: rows.length > MCP_ACTIVITY_EXPORT_MAX };
}
