import { randomUUID } from "crypto";
import { jsonbParam, query, queryOne, type Queryable } from "@/lib/db/query";
import { HELD_CONTACT, REQUEST_HOURS } from "@/lib/mcp/request-view";
import type { AiOrigin } from "@/lib/server/ai-origin";
import { payloadHashOf } from "@/lib/server/mcp/request-hash";
import { createUserNotification } from "@/lib/server/notifications";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

// Contact that an AI app's change would set off waits here for a person (audit Jan 2027, SVC-10): one AI request for
// each person in the CRM and change, with everything that waits in it. Showing, confirming and ending it is in
// mcp/held-contact.ts. Nothing is sent or called from this file.

export type HeldItem =
  /** A step of an automation: the queue row (status HELD) it is done from. Also a step that waits for somebody to open such a message. */
  | {
      kind: "STEP"; queueId: string; automationId: string; nodeId: string; step: string; run: string | null;
      /** As it was when it was held, whatever is published since: null, the run went on without it; else the run waits for it, and goes on with these steps when there is no result. */
      waits: string[] | null;
    }
  | { kind: "FIRST_CALL"; start: "NEW" | "REPEAT" | "MISSED_CALL" | "TYPED_IN"; leadId: string; opportunityId: string | null }
  | { kind: "BOT_CALL"; leadId: string };
/** `from`: the AI app by its name, for a change that is only known from the history. */
export type HeldPayload = {
  ref: string; from: string | null; recordType: string; recordId: string; items: HeldItem[];
  /** Written with the confirm: every step the window named (`stepKey`). The confirm is for these and no others. */
  named?: string[];
};

/** Of the run history, for every count of runs: a confirmed step is done in a row of its own, but its run is counted already. One that failed is still shown as such. */
export const COUNTS_AS_RUN_SQL = `(coalesce(context ->> 'confirmedStep', '') <> 'true' or status = 'FAILED')`;

/** One step that writes or calls, under the name a person read. Made into something else or renamed since, it is another one. */
export const stepKey = (automationId: string, nodeId: string, data: { type?: unknown; label?: unknown }) => JSON.stringify([automationId, nodeId, String(data.type ?? ""), String(data.label ?? "")]);

/** Who decides: the person whose app it was; for an agent, whom its admin picked. An admin when that person has left. */
async function confirmerOf(tenantId: string, origin: AiOrigin, client?: Queryable): Promise<string | null> {
  const row = await queryOne<{ id: string }>(
    `select u.id from "User" u left join "Role" r on r.id = u."roleId"
       left join "McpAgent" g on g."tenantId" = $1 and g.id = $3
      where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'
        and (u.id in (case when $3::text is null then $2 end, g."confirmerUserId", g."responsibleUserId") or ${TENANT_ADMIN_ROLE_SQL})
      order by (u.id = coalesce(g."confirmerUserId", case when $3::text is null then $2 end)) desc nulls last, (u.id is not distinct from g."responsibleUserId") desc, u."createdAt", u.id limit 1`,
    [tenantId, origin.userId, origin.agentId], client);
  return row?.id ?? null;
}

export type Decision = "GO" | "DECLINED" | { tell: () => Promise<void> };
type Asked = { id: string; payload: HeldPayload; state: string; over: boolean };
const ASKED = `id, "payload", "state", "expiresAt" <= now() as over`;
const decided = ({ state, over }: Asked): "GO" | "DECLINED" | null => (state === "RUNNING" || state === "DONE" ? "GO" : state === "WAITING" && !over ? null : "DECLINED");

/** What was asked about one run so far, the newest first. */
async function askedOfRun(tenantId: string, origin: AiOrigin, client: Queryable): Promise<Asked[]> {
  return !origin.run ? [] : query<Asked>(`select ${ASKED} from "McpActionRequest" where "tenantId" = $1 and "tool" = $2 and "payload" ->> 'ref' = $3 and "payload" -> 'items' @> $4::jsonb order by "createdAt" desc, id desc for update`,
    [tenantId, HELD_CONTACT, origin.ref, JSON.stringify([{ run: origin.run }])], client);
}

/** What was decided about one message of a run: a confirm is for what its window named, a no is for the whole run. Null: not decided, or not asked. */
export async function stepDecision(tenantId: string, origin: AiOrigin, key: string | null, client: Queryable): Promise<"GO" | "DECLINED" | null> {
  const asked = await askedOfRun(tenantId, origin, client);
  if (key && asked.some((entry) => decided(entry) === "GO" && entry.payload.named?.includes(key))) return "GO";
  return asked.length && decided(asked[0]) === "DECLINED" && !asked.some((entry) => !decided(entry)) ? "DECLINED" : null;
}

/** The same for a step that waits for somebody to open a message. WAITS: that message waits for a person itself. */
export async function messageDecision(tenantId: string, origin: AiOrigin, isIt: (item: HeldItem) => boolean, client: Queryable): Promise<"WAITS" | "DECLINED" | null> {
  const asked = await askedOfRun(tenantId, origin, client), its = asked.find((entry) => entry.payload.items.some(isIt));
  if (its) { const answer = decided(its); return answer === "GO" ? null : answer ?? "WAITS"; }
  return asked.length && asked.every((entry) => decided(entry) === "DECLINED") ? "DECLINED" : null;
}

/**
 * Asks a person about one thing, or says what they decided about its run already. In the caller's transaction, so that
 * work that is rolled back leaves no request. `make` runs only when it has to wait. `tell` is for after the commit.
 * Throws when nobody could decide: then nothing may go out either.
 */
export async function askPerson(tenantId: string, origin: AiOrigin, about: { recordType: string; recordId: string }, make: () => Promise<HeldItem> | HeldItem, client: Queryable, key: string | null = null): Promise<Decision> {
  // One at a time for one change and person: two automations never make two requests.
  await client.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`ai-contact:${tenantId}:${origin.ref}:${about.recordId}`]);
  const before = await stepDecision(tenantId, origin, key, client);
  if (before) return before;
  const waiting = await queryOne<Asked>(
    `select ${ASKED} from "McpActionRequest" where "tenantId" = $1 and "tool" = $2 and "state" = 'WAITING' and "expiresAt" > now() and "payload" ->> 'ref' = $3 and "payload" ->> 'recordId' = $4 order by "createdAt" desc limit 1 for update`,
    [tenantId, HELD_CONTACT, origin.ref, about.recordId], client);
  const item = await make();
  // Who decides is settled once the work is committed: a later step of it may give the lead to somebody else.
  const tell = (id: string, isNew: boolean) => async () => { await (await import("@/lib/server/mcp/held-contact")).settleWhoDecides(tenantId, id, isNew); };
  if (waiting) {
    const payload: HeldPayload = { ...waiting.payload, items: [...waiting.payload.items, item] };
    // The fingerprint moves with it: a Confirm for what was on the screen before doesn't count for this.
    await query(`update "McpActionRequest" set "payload" = $3::jsonb, "payloadHash" = $4, "expiresAt" = now() + make_interval(hours => $5) where "tenantId" = $1 and id = $2`,
      [tenantId, waiting.id, jsonbParam(payload), payloadHashOf(HELD_CONTACT, payload), REQUEST_HOURS], client);
    return { tell: tell(waiting.id, false) };
  }
  const confirmer = await confirmerOf(tenantId, origin, client);
  if (!confirmer) throw new Error("AI_CONTACT_NOBODY_TO_CONFIRM");
  const payload: HeldPayload = { ref: origin.ref, from: origin.label, ...about, items: [item] }, id = randomUUID();
  await query(
    `insert into "McpActionRequest" (id, "tenantId", "connectionId", "agentId", "userId", "confirmerUserId", "tool", "payload", "payloadHash", "recordType", "recordIds", "expiresAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb, now() + make_interval(hours => $12))`,
    [id, tenantId, origin.connectionId, origin.agentId, origin.agentId ? confirmer : origin.userId, confirmer, HELD_CONTACT, jsonbParam(payload), payloadHashOf(HELD_CONTACT, payload), about.recordType, jsonbParam([about.recordId]), REQUEST_HOURS], client);
  return { tell: tell(id, true) };
}

/** Tells these people that contact waits for them. No names: notifications are also shown outside the CRM's own pages. */
export async function tellOfContact(tenantId: string, requestId: string, from: string | null, userIds: readonly string[], forAdmins: boolean): Promise<void> {
  for (const userId of userIds) {
    await createUserNotification({
      tenantId, userId, category: "INTEGRATIONS", title: "Contact after an AI change waits for you",
      message: `${from || "An AI app"} changed a record, and that would send a message or start a call. ${forAdmins ? "The person it was asked of can't decide it, so an admin has to. " : ""}Look at it in AI requests and confirm or reject it within ${REQUEST_HOURS} hours.`,
      data: { event: "MCP_REQUEST", requestId },
    }).catch(() => undefined);
  }
}
