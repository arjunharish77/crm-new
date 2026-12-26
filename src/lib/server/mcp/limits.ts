import { query, queryOne } from "@/lib/db/query";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { createUserNotification } from "@/lib/server/notifications";
import { checkRateLimit } from "@/lib/server/rate-limit";
import type { McpCaller } from "@/lib/server/mcp/access";
import { McpRefusedError } from "@/lib/server/mcp/refused";

// Decision 11. Requests a minute are counted in Redis like the CRM's other rate limits; the daily numbers
// in the database, so that a restart never starts a day again. Every count here is one statement that
// adds only when the result stays within the limit, so requests sent at the same moment can't pass it.

type Counter = "recordsRead" | "changes";

/** Before anything else a request does. Also counts it for the usage figures. */
export async function countMcpRequest(caller: McpCaller) {
  const rate = await checkRateLimit({ key: `mcp:${caller.tenantId}:${caller.who}`, limit: caller.limits.requestsPerMinute, windowSeconds: 60 });
  if (!rate.allowed) throw new McpRefusedError("RATE", rate.resetSeconds);
  await queryOne(
    `insert into "McpUsageDay" ("tenantId", "who", "day", "requests") values ($1, $2, (now() at time zone $3)::date, 1)
     on conflict ("tenantId", "who", "day") do update set "requests" = "McpUsageDay"."requests" + 1`,
    [caller.tenantId, caller.who, await getTenantTimeZone(caller.tenantId)],
  );
}

async function take(caller: McpCaller, counter: Counter, amount: number, limit: number) {
  if (amount <= 0) return true;
  const row = await queryOne(
    `insert into "McpUsageDay" as d ("tenantId", "who", "day", "${counter}")
       select $1, $2, (now() at time zone $3)::date, $4::int where $4::int <= $5::int
     on conflict ("tenantId", "who", "day") do update set "${counter}" = d."${counter}" + excluded."${counter}"
       where d."${counter}" + excluded."${counter}" <= $5::int
     returning "${counter}"`,
    [caller.tenantId, caller.who, await getTenantTimeZone(caller.tenantId), amount, limit],
  );
  if (!row) await tellAdminsOnce(caller, counter);
  return !!row;
}

/**
 * Called with the number of records in an answer BEFORE the answer is given. Refused means the answer is
 * thrown away, so the limit holds to the record.
 */
export async function takeMcpRecords(caller: McpCaller, records: number) {
  if (!(await take(caller, "recordsRead", records, caller.limits.recordsPerDay))) throw new McpRefusedError("DAILY_LIMIT");
}

/** One everyday change, before it is made. `giveBack` when it wasn't made after all. */
export async function takeMcpChange(caller: McpCaller) {
  if (!(await take(caller, "changes", 1, caller.limits.changesPerDay))) throw new McpRefusedError("DAILY_LIMIT");
  return async function giveBack() {
    await query(
      `update "McpUsageDay" set "changes" = greatest("changes" - 1, 0) where "tenantId" = $1 and "who" = $2 and "day" = (now() at time zone $3)::date`,
      [caller.tenantId, caller.who, await getTenantTimeZone(caller.tenantId)],
    );
  };
}

// Once per person or agent and day.
async function tellAdminsOnce(caller: McpCaller, counter: Counter) {
  const first = await queryOne(
    `insert into "McpUsageDay" as d ("tenantId", "who", "day", "limitToldAt") values ($1, $2, (now() at time zone $3)::date, now())
     on conflict ("tenantId", "who", "day") do update set "limitToldAt" = now() where d."limitToldAt" is null returning "who"`,
    [caller.tenantId, caller.who, await getTenantTimeZone(caller.tenantId)],
  );
  if (!first) return;
  const admins = await query<{ id: string }>(
    `select u.id from "User" u join "Role" r on r.id = u."roleId"
      where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}`, [caller.tenantId]);
  const name = caller.kind === "AGENT" ? `The agent "${caller.appName}"` : `${caller.user.name || "A user"} (with ${caller.appName})`;
  const what = counter === "changes" ? `${caller.limits.changesPerDay.toLocaleString("en-IN")} changes` : `${caller.limits.recordsPerDay.toLocaleString("en-IN")} records read`;
  for (const admin of admins) {
    await createUserNotification({
      tenantId: caller.tenantId, userId: admin.id, title: "An AI app reached its daily limit", category: "INTEGRATIONS",
      message: `${name} reached today's limit of ${what}. It works again tomorrow, or raise the limit in Settings › AI apps and agents.`,
      data: { event: "MCP_DAILY_LIMIT", href: "/dashboard/settings/integrations/ai-apps" },
    }).catch(() => undefined);
  }
}

/** What the caller has used today, for the caller themselves. */
export async function mcpUseToday(caller: McpCaller) {
  const row = await queryOne<{ requests: number; recordsRead: number; changes: number }>(
    `select "requests", "recordsRead", "changes" from "McpUsageDay" where "tenantId" = $1 and "who" = $2 and "day" = (now() at time zone $3)::date`,
    [caller.tenantId, caller.who, await getTenantTimeZone(caller.tenantId)],
  );
  return row ?? { requests: 0, recordsRead: 0, changes: 0 };
}
