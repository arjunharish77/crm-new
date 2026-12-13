import { queryAsSystem } from "@/lib/db/query";

// B21 reader: active platform admins only (the route checks), view and filter on screen, no export
// (owner decision 2026-12-13). Keyset pagination on (occurredAt, id), newest first, no total count,
// so every page is one bounded index scan however large the table grows.

export const PLATFORM_AUDIT_PAGE_DEFAULT = 50;
export const PLATFORM_AUDIT_PAGE_MAX = 100;

export class PlatformAuditQueryError extends Error {
  constructor(readonly field: string) {
    super(`PLATFORM_AUDIT_QUERY_INVALID:${field}`);
    this.name = "PlatformAuditQueryError";
  }
}

export type PlatformAuditFilters = {
  action?: string;
  actorUserId?: string;
  targetTenantId?: string;
  targetType?: string;
  targetId?: string;
  outcome?: "SUCCEEDED" | "DENIED" | "FAILED";
  from?: string;
  to?: string;
  limit: number;
  cursor?: { occurredAt: string; id: string };
};

const ID = /^[A-Za-z0-9_.:@-]{1,200}$/;
const CODE = /^[A-Z][A-Z0-9_]{1,79}$/;

function isoDate(value: string, field: string) {
  if (value.length > 40 || Number.isNaN(Date.parse(value))) throw new PlatformAuditQueryError(field);
  return new Date(value).toISOString();
}

export function encodePlatformAuditCursor(row: { occurredAtCursor: string; id: string }) {
  return Buffer.from(JSON.stringify([row.occurredAtCursor, row.id]), "utf8").toString("base64url");
}

function decodeCursor(value: string) {
  if (value.length > 400) throw new PlatformAuditQueryError("cursor");
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") throw new Error("shape");
    // The timestamp keeps PostgreSQL's microseconds (a JS Date would round them and skip rows).
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(parsed[0]) || !ID.test(parsed[1])) throw new Error("value");
    return { occurredAt: parsed[0], id: parsed[1] };
  } catch {
    throw new PlatformAuditQueryError("cursor");
  }
}

/** Validates the query string. Unknown parameters are ignored; bad values are refused (400). */
export function parsePlatformAuditQuery(params: URLSearchParams): PlatformAuditFilters {
  const get = (name: string) => {
    const value = params.get(name)?.trim();
    return value ? value : undefined;
  };
  const filters: PlatformAuditFilters = { limit: PLATFORM_AUDIT_PAGE_DEFAULT };
  const action = get("action");
  if (action) {
    if (!CODE.test(action.toUpperCase())) throw new PlatformAuditQueryError("action");
    filters.action = action.toUpperCase();
  }
  for (const field of ["actorUserId", "targetTenantId", "targetId"] as const) {
    const value = get(field);
    if (value === undefined) continue;
    if (!ID.test(value)) throw new PlatformAuditQueryError(field);
    filters[field] = value;
  }
  const targetType = get("targetType");
  if (targetType) {
    if (!CODE.test(targetType.toUpperCase())) throw new PlatformAuditQueryError("targetType");
    filters.targetType = targetType.toUpperCase();
  }
  const outcome = get("outcome");
  if (outcome) {
    if (!["SUCCEEDED", "DENIED", "FAILED"].includes(outcome.toUpperCase())) throw new PlatformAuditQueryError("outcome");
    filters.outcome = outcome.toUpperCase() as PlatformAuditFilters["outcome"];
  }
  const from = get("from");
  if (from) filters.from = isoDate(from, "from");
  const to = get("to");
  if (to) filters.to = isoDate(to, "to");
  if (filters.from && filters.to && filters.from > filters.to) throw new PlatformAuditQueryError("to");
  const limit = get("limit");
  if (limit !== undefined) {
    const value = Number(limit);
    if (!Number.isInteger(value) || value < 1 || value > PLATFORM_AUDIT_PAGE_MAX) throw new PlatformAuditQueryError("limit");
    filters.limit = value;
  }
  const cursor = get("cursor");
  if (cursor) filters.cursor = decodeCursor(cursor);
  return filters;
}

export type PlatformAuditRow = {
  id: string;
  occurredAt: string;
  actorType: string;
  actorUserId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  actorLabel: string | null;
  channel: string;
  action: string;
  outcome: string;
  targetType: string;
  targetId: string | null;
  targetTenantId: string | null;
  targetTenantName: string | null;
  reason: string | null;
  before: unknown;
  after: unknown;
  metadata: unknown;
  requestId: string | null;
  sourceIp: string | null;
  dbRole: string;
};

/** One page, newest first. A fixed system query: this is a platform table with no tenant reader. */
export async function listPlatformAuditRows(filters: PlatformAuditFilters) {
  const values: unknown[] = [];
  const clauses: string[] = [];
  const add = (sql: (placeholder: string) => string, value: unknown) => {
    values.push(value);
    clauses.push(sql(`$${values.length}`));
  };
  if (filters.action) add(p => `a.action = ${p}`, filters.action);
  if (filters.actorUserId) add(p => `a."actorUserId" = ${p}`, filters.actorUserId);
  if (filters.targetTenantId) add(p => `a."targetTenantId" = ${p}`, filters.targetTenantId);
  if (filters.targetType) add(p => `a."targetType" = ${p}`, filters.targetType);
  if (filters.targetId) add(p => `a."targetId" = ${p}`, filters.targetId);
  if (filters.outcome) add(p => `a.outcome = ${p}`, filters.outcome);
  if (filters.from) add(p => `a."occurredAt" >= ${p}::timestamptz`, filters.from);
  if (filters.to) add(p => `a."occurredAt" <= ${p}::timestamptz`, filters.to);
  if (filters.cursor) {
    values.push(filters.cursor.occurredAt, filters.cursor.id);
    clauses.push(`(a."occurredAt", a.id) < ($${values.length - 1}::timestamptz, $${values.length})`);
  }
  values.push(filters.limit + 1);
  const rows = await queryAsSystem<PlatformAuditRow & { occurredAtCursor: string }>(
    `select a.id, a."occurredAt",
            to_char(a."occurredAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "occurredAtCursor",
            a."actorType", a."actorUserId", u.name as "actorName", u.email as "actorEmail", a."actorLabel", a.channel,
            a.action, a.outcome, a."targetType", a."targetId", a."targetTenantId", t.name as "targetTenantName",
            a.reason, a.before, a.after, a.metadata, a."requestId", a."sourceIp", a."dbRole"
     from "PlatformAuditLog" a
     left join "User" u on u.id = a."actorUserId"
     left join "Tenant" t on t.id = a."targetTenantId"
     ${clauses.length ? `where ${clauses.join(" and ")}` : ""}
     order by a."occurredAt" desc, a.id desc
     limit $${values.length}`,
    values,
  );
  const page = rows.slice(0, filters.limit);
  const last = page[page.length - 1];
  return {
    data: page.map(({ occurredAtCursor: _cursor, ...row }) => row),
    nextCursor: rows.length > filters.limit && last ? encodePlatformAuditCursor(last) : null,
  };
}
