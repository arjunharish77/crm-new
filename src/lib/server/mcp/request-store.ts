import { randomUUID } from "crypto";
import { appBaseUrlString } from "@/lib/app-url";
import { jsonbParam, query, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { HELD_CONTACT, MAX_WAITING_REQUESTS, REQUEST_HOURS, type RequestState } from "@/lib/mcp/request-view";
import { createUserNotification } from "@/lib/server/notifications";
import type { McpCaller } from "@/lib/server/mcp/access";
import { payloadHashOf } from "@/lib/server/mcp/request-hash";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { ToolError, type McpTool, type PreparedRequest, type ToolAnswer } from "@/mcp/types";

// AI requests (decision 6): what a sensitive tool wants to do, kept until a person confirms it in the CRM.
// Saving and reading are here; opening, confirming and rejecting are in requests.ts.

export type RequestRow = {
  id: string; tenantId: string; connectionId: string | null; agentId: string | null; userId: string; confirmerUserId: string;
  tool: string; payload: Record<string, unknown>; payloadHash: string; state: RequestState; recordType: string | null; recordIds: string[];
  result: { message?: string } | null; createdAt: string | Date; expiresAt: string | Date; decidedBy: string | null; decidedAt: string | Date | null;
};

export { payloadHashOf, sha256, stableJson } from "@/lib/server/mcp/request-hash";

/** The page of one request. Opening it still needs the person's own sign-in. */
export const requestLink = (id: string) => `${appBaseUrlString()}/dashboard/ai-requests?request=${encodeURIComponent(id)}`;

/**
 * Whether person $2 of workspace $1 may look at and decide request "r". Contact after an AI change is also the admins'
 * once the person it was asked of can't decide it (held-contact.ts marks it so); everything else is one person's.
 */
export const MAY_DECIDE_SQL = `(r."confirmerUserId" = $2 or r."decidedBy" = $2 or (r."tool" = '${HELD_CONTACT}' and r."result" ->> 'forAdmins' = 'true'
  and exists (select 1 from "User" u join "Role" r on r.id = u."roleId" where u.id = $2 and u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL})))`;

/** Past its time but not yet marked by the daily job: reads as expired everywhere. */
export const STATE_SQL = `case when r."state" = 'WAITING' and r."expiresAt" <= now() then 'EXPIRED' else r."state" end`;

/** An everyday tool asks for only a part of what it does, which has a name of its own. */
export const requestTitleOf = (tool: McpTool) => (tool.level !== "sensitive" && tool.request?.title) || tool.title;

/** Who asked, over the joins "g" (agent) and "a" (app): a request of the CRM's own names the app whose change it is about. */
export const FROM_SQL = `coalesce(g."name", a."name", case when r."tool" = '${HELD_CONTACT}' then r."payload" ->> 'from' end, 'An AI app')`;

/** Saves what a tool prepared, tells the person, and tells the AI that nothing has happened yet. */
export async function createRequest(caller: McpCaller, tool: McpTool, prepared: PreparedRequest<Record<string, unknown>>): Promise<ToolAnswer> {
  const { tenantId } = caller;
  // As the database gives it back, so that the fingerprint fits what will run.
  const payload = JSON.parse(JSON.stringify(prepared.payload)) as Record<string, unknown>;
  const hash = payloadHashOf(tool.name, payload);
  const saved = await withTransaction(caller.user, async (tx) => {
    // One at a time per person or agent: the same request twice, and the limit, are decided on settled numbers.
    await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`mcp-request:${tenantId}:${caller.who}`]);
    const waiting = (await tx.query<{ id: string; payloadHash: string; expiresAt: string; connectionId: string | null }>(
      `select id, "payloadHash", "expiresAt", "connectionId" from "McpActionRequest"
        where "tenantId" = $1 and "userId" = $2 and "agentId" is not distinct from $3 and "state" = 'WAITING' and "expiresAt" > now() and "tool" <> $4`,
      // What a change set off isn't something the app asked for: it takes no place of its requests.
      [tenantId, caller.user.id, caller.agentId, HELD_CONTACT])).rows;
    // An app that asks again gets the request it already made.
    const same = waiting.find((row) => row.payloadHash === hash && row.connectionId === caller.connectionId);
    if (same) return { id: same.id, expiresAt: same.expiresAt, isNew: false };
    if (waiting.length >= MAX_WAITING_REQUESTS) throw new ToolError(`Nothing was done: ${MAX_WAITING_REQUESTS} requests are already waiting to be confirmed in the CRM. Ask the person to go through them first.`);
    const id = randomUUID();
    const row = (await tx.query<{ expiresAt: string }>(
      `insert into "McpActionRequest" (id, "tenantId", "connectionId", "agentId", "userId", "confirmerUserId", "tool", "payload", "payloadHash", "recordType", "recordIds", "expiresAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb, now() + make_interval(hours => $12)) returning "expiresAt"`,
      [id, tenantId, caller.connectionId, caller.agentId, caller.user.id, caller.confirmerUserId, tool.name, jsonbParam(payload), hash, prepared.recordType, jsonbParam(prepared.recordIds), REQUEST_HOURS])).rows[0];
    return { id, expiresAt: row.expiresAt, isNew: true };
  });
  if (saved.isNew) {
    // No names or content here: notifications are also shown outside the CRM's own pages.
    await createUserNotification({
      tenantId, userId: caller.confirmerUserId, category: "INTEGRATIONS", title: `${caller.appName} asks you to confirm something`,
      message: `${requestTitleOf(tool)}. Look at it in AI requests and confirm or reject it within ${REQUEST_HOURS} hours.`,
      data: { event: "MCP_REQUEST", requestId: saved.id },
    }).catch(() => undefined);
  }
  return {
    data: {
      status: "WAITING_FOR_CONFIRMATION", requestId: saved.id, expiresAt: saved.expiresAt, confirmIn: requestLink(saved.id),
      note: caller.kind === "AGENT" ? "Nothing has been done yet. The person who looks after this agent has to confirm it in the CRM." : "Nothing has been done yet. Tell the person to open the link and press Confirm or Reject. my_requests shows what they decided.",
    },
    recordType: prepared.recordType, recordIds: prepared.recordIds,
  };
}

/** What a change would have sent or called, waiting for a person: for the answer to the AI that made the change. */
export async function heldContactOf(tenantId: string, ref: string) {
  const rows = await query<{ id: string }>(`select id from "McpActionRequest" where "tenantId" = $1 and "tool" = $2 and "createdAt" > now() - interval '10 minutes' and "payload" ->> 'ref' = $3 order by "createdAt" limit 5`, [tenantId, HELD_CONTACT, ref]);
  return rows.length ? { note: "This change would send a message or start a call. That hasn't happened: a person has to confirm it in the CRM first. Tell the person.", confirmIn: rows.map((row) => requestLink(row.id)) } : null;
}

/** The caller's own requests, for the AI that made them: another app of the same person doesn't see them. */
export async function requestsOfCaller(caller: McpCaller, limit: number) {
  return query<Pick<RequestRow, "id" | "tool" | "state" | "recordType" | "recordIds" | "result" | "createdAt" | "expiresAt" | "decidedAt">>(
    `select r.id, r."tool", ${STATE_SQL} as "state", r."recordType", r."recordIds", r."result", r."createdAt", r."expiresAt", r."decidedAt"
       from "McpActionRequest" r left join "McpConnection" c on c.id = r."connectionId" and c."tenantId" = r."tenantId"
      where r."tenantId" = $1 and r."userId" = $2 and (r."agentId" = $3 or ($3::text is null and r."agentId" is null and c."appId" = $4))
      order by r."createdAt" desc, r.id limit $5`,
    [caller.tenantId, caller.user.id, caller.agentId, caller.appId, limit]);
}

/** One request, only for somebody who may decide it. */
export async function requestFor(person: { id: string; tenantId: string }, id: string) {
  return queryOne<RequestRow>(`select r.*, ${STATE_SQL} as "state" from "McpActionRequest" r where r."tenantId" = $1 and r.id = $3 and ${MAY_DECIDE_SQL}`, [person.tenantId, person.id, id]);
}
