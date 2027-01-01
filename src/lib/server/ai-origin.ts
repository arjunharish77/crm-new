import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "crypto";
import type { ChangeSource } from "@/lib/change-source";
import { query, queryOne, type Queryable } from "@/lib/db/query";

// Whether what is happening now was set off by an AI app or agent (audit Jan 2027, SVC-10). Kept beside the work
// itself and not on the user, so that whatever follows a change (automations, a first call, work nobody waits for)
// still knows it. It is written down with work that goes on later (AutomationQueue, AutomationEventBacklog, Task) and
// read back from the audit log for what the worker starts by itself.

export type AiOrigin = {
  /** One for each change an AI app made: what it sets off is asked for together. */
  ref: string;
  kind: "AI_APP" | "AI_AGENT";
  id: string | null;
  label: string | null;
  userId: string;
  agentId: string | null;
  connectionId: string | null;
  /** The automation run it is in, also after its waits: one decision counts for all its messages. */
  run?: string;
  /** A person confirmed what is done now. Never stored: it is for one step only. */
  released?: boolean;
  /** A held step that was confirmed, and nothing else of its run is left to do: the rest went on without it. */
  only?: boolean;
  /** Written on the queue row of a confirmed step that its run waited for. The worker takes it off again before anything runs. */
  waits?: boolean;
};
/** What is kept where others can read it (a task, the audit log): no connection, nothing of one run. */
export const keptOrigin = ({ ref, kind, id, label, userId, agentId }: AiOrigin) => ({ ref, kind, id, label, userId, agentId });

const store = new AsyncLocalStorage<{ origin: AiOrigin | null }>();

export const withAiOrigin = <T>(origin: AiOrigin | null, run: () => Promise<T>): Promise<T> => (origin ? store.run({ origin }, run) : run());
/** A person pressed Confirm in the CRM: what follows is theirs, also though the history names the AI app. */
export const asConfirmedByPerson = <T>(run: () => Promise<T>): Promise<T> => store.run({ origin: null }, run);
export const isConfirmedByPerson = () => store.getStore()?.origin === null;

const isAi = (source: ChangeSource | null | undefined) => source?.kind === "AI_APP" || source?.kind === "AI_AGENT";

/** Null: a person, or the CRM itself. `user`: a change marked as an AI app's counts as one wherever it comes from. */
export function currentAiOrigin(user?: { id: string; changeSource?: ChangeSource | null } | null): AiOrigin | null {
  const now = store.getStore();
  if (now) return now.origin;
  const source = user?.changeSource;
  return user && source && isAi(source) ? { ref: randomUUID(), kind: source.kind as AiOrigin["kind"], id: source.id ?? null, label: source.label ?? null, userId: user.id, agentId: source.kind === "AI_AGENT" ? source.id ?? null : null, connectionId: null } : null;
}

/** As it was stored with waiting work. Anything else reads as none. */
export function readAiOrigin(value: unknown): AiOrigin | null {
  const raw = value && typeof value === "object" ? value as Partial<AiOrigin> : null;
  if (!raw || typeof raw.ref !== "string" || typeof raw.userId !== "string" || (raw.kind !== "AI_APP" && raw.kind !== "AI_AGENT")) return null;
  const text = (item: unknown) => (typeof item === "string" ? item : null);
  return { ref: raw.ref, kind: raw.kind, id: text(raw.id), label: text(raw.label), userId: raw.userId, agentId: text(raw.agentId), connectionId: text(raw.connectionId), ...(typeof raw.run === "string" ? { run: raw.run } : {}), ...(raw.only === true ? { only: true } : {}), ...(raw.waits === true ? { waits: true } : {}) };
}

/** The workspace's own choice, off unless an admin switched it on. It sits beside the limits in the AI app settings. */
export async function aiMayContact(tenantId: string, client?: Queryable): Promise<boolean> {
  const row = await queryOne<{ on: boolean }>(`select coalesce("limits" -> 'mayContact' = 'true'::jsonb, false) as "on" from "McpWorkspaceSettings" where "tenantId" = $1`, [tenantId], client);
  return row?.on === true;
}

/** The AI app whose change would contact somebody now and has to wait for a person; null when nothing has to wait. */
export async function contactWaitsFor(tenantId: string | null | undefined, user?: Parameters<typeof currentAiOrigin>[0], client?: Queryable): Promise<AiOrigin | null> {
  const origin = currentAiOrigin(user);
  return origin && tenantId && !origin.released && !(await aiMayContact(tenantId, client)) ? origin : null;
}

/**
 * For what the worker starts by itself (a task that is late, a journey that takes in new people): the AI app that made
 * the record's last change. A person who changed it since, or confirmed the change, makes it theirs.
 * `madeWith`: what the record itself keeps, for one without a history.
 */
export async function aiOriginOfRecord(tenantId: string, entityType: string, entityId: string, madeWith: AiOrigin | null = null): Promise<AiOrigin | null> {
  const row = await queryOne<AuditedBy>(
    `select id, "userId", metadata from "AuditLog" where "tenantId" = $1 and "entityType" = $2 and "entityId" = $3 and action in ('CREATE', 'UPDATE', 'ASSIGN') order by "createdAt" desc, id desc limit 1`, [tenantId, entityType, entityId]);
  return row ? originOfRow(row) : madeWith;
}

type AuditedBy = { id: string; userId: string; metadata: { source?: ChangeSource; ai?: unknown; confirmed?: boolean } | null };
function originOfRow(row: AuditedBy): AiOrigin | null {
  if (row.metadata?.confirmed) return null;
  const made = readAiOrigin(row.metadata?.ai), source = row.metadata?.source;
  if (made) return { ...made, only: undefined, waits: undefined, run: undefined };
  return isAi(source) ? { ref: `audit:${row.id}`, kind: source!.kind as AiOrigin["kind"], id: source!.id ?? null, label: source!.label ?? null, userId: row.userId, agentId: source!.kind === "AI_AGENT" ? source!.id ?? null : null, connectionId: null } : null;
}

const BY_AI = `(metadata ? 'ai' or metadata -> 'source' ->> 'kind' in ('AI_APP', 'AI_AGENT')) and not coalesce(metadata -> 'confirmed' = 'true'::jsonb, false)`;

/**
 * For a journey that takes in new people by itself: for each of these, the AI app whose change of the last day brought
 * them in. That can be a change of the record or of anything about its lead: an activity, a task, a place on a list. A
 * person who changed the record after it makes it theirs. One look at the day for the whole batch, and none in a
 * workspace where no AI app was ever connected.
 */
export async function aiOriginsAround(tenantId: string, recordType: "LEAD" | "OPPORTUNITY", ids: readonly string[]): Promise<Map<string, AiOrigin>> {
  const found = new Map<string, AiOrigin>();
  if (!ids.length || !(await queryOne(`select 1 as yes where exists (select 1 from "McpConnection" where "tenantId" = $1) or exists (select 1 from "McpAgent" where "tenantId" = $1)`, [tenantId]))) return found;
  // The opposite of "by an AI app" has to be true for a change without metadata, which is a person's usual one.
  const byPerson = `not coalesce(${BY_AI.replaceAll("metadata", "p.metadata")}, false)`;
  const rows = await query<AuditedBy & { record: string }>(
    // Each AI change is listed under everything it is about, so that people are found by key and not one by one.
    `with person as (select r.id, ${recordType === "LEAD" ? "r.id" : `(select o."leadId" from "Opportunity" o where o."tenantId" = $1 and o.id = r.id)`} as lead from unnest($2::text[]) as r(id)),
       wanted as (select id as record, id as key from person union select id, lead from person where lead is not null),
       mark as materialized (select id, "userId", metadata, "createdAt", array[ "entityId", after ->> 'leadId', after ->> 'relatedLeadId', after ->> 'opportunityId' ]
           || case when "entityType" = 'LEAD_LIST' and jsonb_typeof(diff -> 'addedLeadIds') = 'array' then array(select jsonb_array_elements_text(diff -> 'addedLeadIds')) else '{}' end as keys
         from "AuditLog" where "tenantId" = $1 and "createdAt" > now() - interval '24 hours' and ${BY_AI}),
       about as (select mark.id, mark."userId", mark.metadata, mark."createdAt", unnest(mark.keys) as key from mark),
       theirs as materialized (select p."entityId" as record, max(p."createdAt") as at from "AuditLog" p
         where p."tenantId" = $1 and p."entityType" = $3 and p."entityId" = any($2::text[]) and p."createdAt" > now() - interval '24 hours' and p.action in ('CREATE', 'UPDATE') and ${byPerson} group by 1)
     select distinct on (w.record) w.record, a.id, a."userId", a.metadata from wanted w join about a on a.key = w.key left join theirs on theirs.record = w.record
      where theirs.at is null or theirs.at <= a."createdAt"
      order by w.record, a."createdAt" desc, a.id desc`, [tenantId, [...ids], recordType]);
  for (const row of rows) { const origin = originOfRow(row); if (origin) found.set(row.record, origin); }
  return found;
}

/** What the audit log keeps about it, beside the source: an automation's change that an AI app's change set off is marked too. */
export function aiAuditMark(source: ChangeSource | null | undefined): Record<string, unknown> | null {
  const now = store.getStore();
  if (!now) return null;
  if (now.origin) return { ai: keptOrigin(now.origin) };
  return isAi(source) ? { confirmed: true } : null;
}
