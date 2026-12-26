import type { Queryable } from "@/lib/db/query";
import { writeAuditRow } from "@/lib/server/audit-write";
import { logEvent } from "@/lib/server/logger";
import { inTenant, requireWhatsApp, WhatsAppError, type WhatsAppErrorCode, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { EVENT_KINDS, eventKindName, eventResult, healthWords, keptKindName, type ConnectionLog, type EventKindFilter, type EventRow, type HealthRow } from "@/lib/whatsapp/connection-log";

// Settings › WhatsApp › Connection log (owner decision W17, 25 Dec 2026), for workspace admins:
// the events Meta sent to a connection and what became of them, and the connection's health over time.
//
// Health is kept on the connection as its latest value only. Each change is also written as one audit
// line (no new table), from wherever the health is set. A send that works again flips the health back
// in messages.ts without coming through here, so `noteHealth` compares the connection with its last
// line and writes what is missing: it is called (through `recordHealth`) after every change made here and
// before the log is read.
//
// An event's content is never returned: only what kind of event it was. Since 26 Dec 2026 the event keeps
// its kind in a column of its own, set when it is stored (words from a fixed list, never content), so it
// is known after the body is cleared. An event stored before that has no kept kind: its kind is read from
// the names of its parts while Meta's body is still stored, and is no longer known once it is processed.

export const HEALTH_AUDIT_ACTION = "WHATSAPP_CONNECTION_HEALTH_CHANGED";
const ENTITY = "WHATSAPP_CONNECTION";
const PAGE_SIZES = [10, 25, 50];
const EVENT_DAYS = 30;
/** A busy number gets hundreds of thousands of events a month: the list counts up to this many. */
const COUNT_LIMIT = 10_000;

type Actor = { id: string; tenantId: string | null; isPlatformAdmin?: boolean | null } & Record<string, unknown>;
type Health = { health: string; healthCode: string | null; at: string | null };

/**
 * Writes the audit line for a connection's health when it differs from the last line written. Safe to call
 * any number of times; the first line says how the connection stood when it was first looked at.
 * `actor`: the person whose check or change it was; without one (a send in the worker found the problem
 * or solved it, or the line is being caught up) it is written under a stand-in user and says it was the
 * CRM itself.
 */
export async function noteHealth(client: Queryable, tenantId: string, connectionId: string, actor?: Actor | null): Promise<boolean> {
  const row = (await client.query<{ health: string; healthCode: string | null; at: Date | null; createdBy: string | null; last: Health | null }>(
    `select k.health, k."healthCode", k."checkedAt" as at, k."createdBy",
            (select a.after from "AuditLog" a where a."tenantId" = $1 and a."entityType" = '${ENTITY}' and a."entityId" = k.id and a.action = '${HEALTH_AUDIT_ACTION}' order by a."createdAt" desc, a.id desc limit 1) as last
       from public."WhatsAppConnection" k where k."tenantId" = $1 and k.id = $2`, [tenantId, connectionId])).rows[0];
  if (!row || row.health === "UNCHECKED") return false;
  if (row.last && row.last.health === row.health && (row.last.healthCode ?? null) === (row.healthCode ?? null)) return false;
  let writer: Parameters<typeof writeAuditRow>[0] | null = actor?.id && actor.tenantId === tenantId && !actor.isPlatformAdmin ? { id: actor.id, tenantId } : null;
  if (!writer) {
    // The audit log needs a real user: whoever connected the account, else an admin, else anyone here.
    const standIn = (await client.query<{ id: string }>(
      `select u.id from "User" u left join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u."deletedAt" is null
        order by (u.id = $2) desc, (${TENANT_ADMIN_ROLE_SQL}) desc nulls last, u."createdAt", u.id limit 1`, [tenantId, row.createdBy])).rows[0];
    if (!standIn) return false;
    writer = { id: standIn.id, tenantId, changeSource: { kind: "SYSTEM", label: "WhatsApp connection check" } };
  }
  await writeAuditRow(writer, {
    action: HEALTH_AUDIT_ACTION, entityType: ENTITY, entityId: connectionId,
    before: row.last ? { health: row.last.health, healthCode: row.last.healthCode ?? null } : null,
    after: { health: row.health, healthCode: row.healthCode ?? null, at: row.at ? new Date(row.at).toISOString() : null },
  }, client);
  return true;
}

/**
 * The same, for the places where the health is set: the history line never stands in the way of the change
 * itself (a message's status in the worker, an admin's save). Whatever the line's own statements did is
 * undone when it fails, and the failure is logged without any content.
 */
export async function recordHealth(client: Queryable, tenantId: string, connectionId: string, actor?: Actor | null): Promise<void> {
  const SAVEPOINT = "whatsapp_health_line";
  try {
    await client.query(`savepoint ${SAVEPOINT}`);
  } catch {
    // Not inside a transaction: there is nothing to protect, and nothing to undo.
    await noteHealth(client, tenantId, connectionId, actor).catch((error: unknown) => logEvent("warn", "whatsapp_health_line_failed", { tenantId, connectionId, code: String((error as Error)?.message ?? "").slice(0, 60) }));
    return;
  }
  try {
    await noteHealth(client, tenantId, connectionId, actor);
    await client.query(`release savepoint ${SAVEPOINT}`);
  } catch (error) {
    await client.query(`rollback to savepoint ${SAVEPOINT}`);
    await client.query(`release savepoint ${SAVEPOINT}`);
    logEvent("warn", "whatsapp_health_line_failed", { tenantId, connectionId, code: String((error as Error)?.message ?? "").slice(0, 60) });
  }
}

const healthMessage = (code: string | null) => {
  if (!code) return null;
  const setup: Record<string, WhatsAppErrorCode> = { TOKEN_INVALID: "ACCESS_TOKEN_REFUSED", PERMISSION_MISSING: "ACCESS_TOKEN_LIMITED", PAYMENT_REQUIRED: "PAYMENT_METHOD_MISSING", ACCOUNT_BLOCKED: "ACCOUNT_RESTRICTED" };
  return new WhatsAppError((setup[code] ?? code) as WhatsAppErrorCode).userMessage ?? "Meta refused the last check.";
};

const pageOf = (params: URLSearchParams, name: string) => Math.min(1_000, Math.max(1, Math.trunc(Number(params.get(name))) || 1));

/**
 * One page of each list for a connection (the first one when none is named): Meta's events of the last 30
 * days, newest first, and the health changes. Workspace admins only.
 */
export async function connectionLog(user: WhatsAppUser, params: URLSearchParams): Promise<ConnectionLog> {
  const asked = Math.trunc(Number(params.get("size")));
  const size = PAGE_SIZES.includes(asked) ? asked : PAGE_SIZES[0];
  const [eventPage, healthPage] = [pageOf(params, "events"), pageOf(params, "health")];
  const result = params.get("result")?.trim().toUpperCase() ?? "";
  const kindAsked = params.get("kind")?.trim().toUpperCase() ?? "";
  const kinds: string[] = Object.hasOwn(EVENT_KINDS, kindAsked) ? [...EVENT_KINDS[kindAsked as EventKindFilter].kinds] : [];
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "admin");
    const connections = (await tx.query<{ id: string; name: string; status: string; health: string; healthCode: string | null; checkedAt: Date | null; lastWebhookAt: Date | null }>(
      `select id, name, status, health, "healthCode", "checkedAt", "lastWebhookAt" from public."WhatsAppConnection" where "tenantId" = $1 order by "createdAt", id`, [tenantId])).rows;
    const wanted = params.get("connection")?.trim() ?? "";
    const connection = connections.find((item) => item.id === wanted) ?? connections[0] ?? null;
    const list = connections.map((item) => ({ id: item.id, name: item.name }));
    if (!connection) return { connections: list, connectionId: null, now: null, events: { rows: [], total: 0, page: 1, pageSize: size }, health: { rows: [], total: 0, page: 1, pageSize: size }, eventDays: EVENT_DAYS };
    // What a send changed without telling this file is written down before the list is read.
    await recordHealth(tx, tenantId, connection.id);

    const where = [`e."tenantId" = $1`, `e."connectionId" = $2`, `e."receivedAt" > now() - interval '${EVENT_DAYS} days'`];
    if (result === "FAILED") where.push(`e.state = 'FAILED'`);
    else if (result === "WAITING") where.push(`e.state = 'PENDING'`);
    else if (result === "SKIPPED") where.push(`e.state = 'PROCESSED' and e."errorCode" is not null`);
    else if (result === "PROBLEMS") where.push(`(e.state = 'FAILED' or e.attempts > 1 or e."errorCode" is not null)`);
    // By kind: only events that kept one (those stored before the kind was kept have none to look for).
    const args: unknown[] = [tenantId, connection.id];
    if (kinds.length) { args.push(kinds); where.push(`string_to_array(e.kind, ',') && $3::text[]`); }
    const [limitAt, offsetAt] = [`$${args.length + 1}`, `$${args.length + 2}`];
    const eventTotal = (await tx.query<{ count: number }>(`select count(*)::int as count from (select 1 from public."WhatsAppWebhookEvent" e where ${where.join(" and ")} limit ${COUNT_LIMIT + 1}) counted`, args)).rows[0]?.count ?? 0;
    // Only the names of the parts of Meta's body are read (which field changed, and whether it carried
    // messages or delivery updates): never a message, a name or a phone number.
    const events = (await tx.query<{ id: string; kind: string | null; state: string; attempts: number; errorCode: string | null; receivedAt: Date; processedAt: Date | null; nextAttemptAt: Date | null; fields: string[] | null; messages: boolean; statuses: boolean }>(
      `select e.id, e.kind, e.state, e.attempts, e."errorCode", e."receivedAt", e."processedAt", case when e.state = 'PENDING' then e."nextAttemptAt" end as "nextAttemptAt",
              case when jsonb_typeof(e.payload) = 'object' then (select array_agg(distinct f) from jsonb_path_query(e.payload, '$.entry[*].changes[*].field') f) end as fields,
              coalesce(jsonb_typeof(e.payload) = 'object' and jsonb_path_exists(e.payload, '$.entry[*].changes[*].value.messages[*]'), false) as messages,
              coalesce(jsonb_typeof(e.payload) = 'object' and jsonb_path_exists(e.payload, '$.entry[*].changes[*].value.statuses[*]'), false) as statuses
         from public."WhatsAppWebhookEvent" e where ${where.join(" and ")} order by e."receivedAt" desc, e.id desc limit ${limitAt} offset ${offsetAt}`, [...args, size, (eventPage - 1) * size])).rows;

    const healthWhere = `a."tenantId" = $1 and a."entityType" = '${ENTITY}' and a."entityId" = $2 and a.action = '${HEALTH_AUDIT_ACTION}'`;
    const healthTotal = (await tx.query<{ count: number }>(`select count(*)::int as count from "AuditLog" a where ${healthWhere}`, [tenantId, connection.id])).rows[0]?.count ?? 0;
    const changes = (await tx.query<{ id: string; createdAt: Date; before: Health | null; after: Health; source: string | null; by: string | null }>(
      `select a.id, a."createdAt", a.before, a.after, a.metadata -> 'source' ->> 'kind' as source, u.name as by
         from "AuditLog" a left join "User" u on u.id = a."userId" and u."tenantId" = a."tenantId"
        where ${healthWhere} order by a."createdAt" desc, a.id desc limit $3 offset $4`, [tenantId, connection.id, size, (healthPage - 1) * size])).rows;

    const iso = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString() : null);
    return {
      connections: list, connectionId: connection.id, eventDays: EVENT_DAYS,
      now: { ...healthWords(connection.status === "DISABLED" ? "OFF" : connection.health, healthMessage(connection.healthCode)), checkedAt: iso(connection.checkedAt), lastEventAt: iso(connection.lastWebhookAt) },
      events: {
        total: Math.min(eventTotal, COUNT_LIMIT), totalIsCapped: eventTotal > COUNT_LIMIT, page: eventPage, pageSize: size,
        rows: events.map((row): EventRow => ({
          id: row.id, at: iso(row.receivedAt)!, kind: keptKindName(row.kind) ?? eventKindName({ fields: row.fields ?? [], messages: row.messages, statuses: row.statuses, state: row.state }),
          ...eventResult({ state: row.state, errorCode: row.errorCode, attempts: Number(row.attempts) }), tries: Number(row.attempts), doneAt: iso(row.processedAt), nextTryAt: iso(row.nextAttemptAt),
        })),
      },
      health: {
        total: healthTotal, page: healthPage, pageSize: size,
        rows: changes.map((row): HealthRow => ({
          id: row.id, at: row.after?.at ?? iso(row.createdAt)!, recordedAt: iso(row.createdAt)!,
          ...healthWords(row.after?.health ?? "", healthMessage(row.after?.healthCode ?? null)),
          before: row.before ? healthWords(row.before.health, null).label : null,
          by: row.source && row.source !== "USER" ? "The CRM, while sending or checking" : row.by ?? "Someone no longer here",
        })),
      },
    };
  });
}
