import { query, queryOne, type Queryable } from "@/lib/db/query";
import { isAway, type PersonState } from "@/lib/first-call/people";
import { loadAgentLimits } from "@/lib/server/agent-limits";
import { inTeamsSql } from "@/lib/server/team-lists";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import type { CallRow } from "./store";

// Who may be asked to make a first call, and who of them is free right now (owner's decision 16): Online, in working
// hours, under their limits, using the CRM, and not on a call.

export type Person = { id: string; name: string; state: PersonState; lastAsked: Date | null; isOwner: boolean };

/** Calls that somebody is on. One that never got an end from the phone system doesn't hold them for ever: half an hour while it rings, two hours once it was answered. */
export const ON_CALL_SQL = `(exists (select 1 from "TelephonyCallLog" c where c."tenantId" = u."tenantId" and c."agentId" = u.id and c."endedAt" is null and c.status in ('dialing', 'ringing', 'answered') and c."startedAt" > now() - case when c.status = 'answered' then interval '2 hours' else interval '30 minutes' end)
  or exists (select 1 from "FirstCall" f where f."tenantId" = u."tenantId" and f."takenBy" = u.id and f."endedAt" is null and f.status = 'CALLING' and f."takenAt" > now() - interval '30 minutes'))`;
export const ASKED_SQL = `exists (select 1 from "FirstCallOffer" o where o."tenantId" = u."tenantId" and o."userId" = u.id and o.status = 'OPEN' and o.kind <> 'ALL' and o."firstCallId" <> $3)`;

type Row = { id: string; name: string; status: string | null; seen: Date | null; lastAsked: Date | null; onCall: boolean; asked: boolean };
const PERSON_SQL = `select u.id, coalesce(nullif(u.name, ''), u.email) as name, a.status, greatest(a."lastSeenAt", a."lastStatusChangeAt") as seen,
    (select max(o."offeredAt") from "FirstCallOffer" o where o."tenantId" = u."tenantId" and o."userId" = u.id) as "lastAsked", ${ON_CALL_SQL} as "onCall", ${ASKED_SQL} as asked
  from "User" u left join "AgentAvailability" a on a."tenantId" = u."tenantId" and a."userId" = u.id
 where u."tenantId" = $1 and u.status = 'ACTIVE' and u."deletedAt" is null and not exists (select 1 from "Role" r where r.id = u."roleId" and r.permissions->>'isPartnerRole' = 'true')`;

/** The owner now: of the opportunity when the rule is for one, else of the lead. */
export async function ownerNow(tx: Queryable | undefined, call: Pick<CallRow, "tenantId" | "leadId" | "opportunityId" | "ownerOf">): Promise<string | null> {
  const row = call.ownerOf === "OPPORTUNITY" && call.opportunityId
    ? await queryOne<{ ownerId: string | null }>(`select "ownerId" from "Opportunity" where "tenantId" = $1 and id = $2`, [call.tenantId, call.opportunityId], tx)
    : await queryOne<{ ownerId: string | null }>(`select "ownerId" from "Lead" where "tenantId" = $1 and id = $2`, [call.tenantId, call.leadId], tx);
  return row?.ownerId ?? null;
}

/** Everybody the rule names, whether they are free or not, in the order in which they are asked. */
export async function peopleFor(tx: Queryable | undefined, call: Pick<CallRow, "id" | "tenantId" | "leadId" | "opportunityId" | "ownerOf" | "settings" | "takenBy" | "firstOwnerId">, awayAfter: number, now = new Date()): Promise<Person[]> {
  const { tenantId, settings: { people } } = call, ownerId = (await ownerNow(tx, call)) ?? call.firstOwnerId;
  const values: unknown[] = [tenantId, null, call.id];
  let who: string;
  if (people.from === "PEOPLE") { values[1] = people.userIds; who = "u.id = any($2::text[])"; }
  else {
    // The team of the owner; without an owner or a team there is nobody but the owner to ask.
    const teamId = people.from === "TEAM" ? people.teamId : ownerId ? (await queryOne<{ teamId: string | null }>(`select "teamId"::text as "teamId" from "User" where "tenantId" = $1 and id = $2`, [tenantId, ownerId], tx))?.teamId ?? null : null;
    values[1] = teamId ? [teamId] : [];
    who = inTeamsSql("u", "$1", "$2");
  }
  const withOwner = ownerId && (people.ownerFirst || people.from === "OWNER_TEAM");
  if (withOwner) values.push(ownerId);
  const rows = await query<Row>(`${PERSON_SQL} and (${who}${withOwner ? " or u.id = $4" : ""}) limit 300`, values, tx);
  const limits = await loadAgentLimits(tenantId, rows.map((row) => row.id), tx, now);
  const stateOf = (row: Row): PersonState =>
    row.status !== "ONLINE" ? (row.status === "BREAK" ? "BREAK" : "OFFLINE") : row.onCall ? "ON_CALL" : limits.reasonFor(row.id) ? "LIMIT" : isAway(row.seen, awayAfter, now) ? "AWAY" : row.asked ? "ASKED" : "FREE";
  // Whoever called them last goes first, then the owner, then the one who waited longest.
  const rank = (id: string) => (id === call.takenBy ? 0 : people.ownerFirst && id === ownerId ? 1 : 2);
  const asked = (row: { lastAsked: Date | null }) => (row.lastAsked ? new Date(row.lastAsked).getTime() : 0);
  return rows.map((row) => ({ id: row.id, name: row.name, state: stateOf(row), lastAsked: row.lastAsked, isOwner: row.id === ownerId }))
    .sort((one, two) => rank(one.id) - rank(two.id) || asked(one) - asked(two) || (one.id < two.id ? -1 : 1));
}

/** Who hears that nobody has called: the lead of the team that is asked, else the owner's manager, else the admins. */
export async function managersOf(tx: Queryable, call: Pick<CallRow, "tenantId" | "leadId" | "opportunityId" | "ownerOf" | "settings" | "firstOwnerId">): Promise<string[]> {
  const { tenantId, settings: { people } } = call, ownerId = (await ownerNow(tx, call)) ?? call.firstOwnerId;
  const found = await queryOne<{ id: string }>(
    `select u.id from "User" u where u."tenantId" = $1 and u.status = 'ACTIVE' and u."deletedAt" is null and u.id in (
        select t."leadId"::text from "Team" t where t."tenantId" = $1 and t.id::text = coalesce($2::text, (select o."teamId"::text from "User" o where o."tenantId" = $1 and o.id = $3))
        union select o."managerId"::text from "User" o where o."tenantId" = $1 and o.id = $3 and o."managerId" is not null)
      order by (select 1 from "Team" t where t."tenantId" = $1 and t."leadId"::text = u.id limit 1) nulls last limit 1`, [tenantId, people.from === "TEAM" ? people.teamId : null, ownerId], tx);
  if (found) return [found.id];
  const admins = await query<{ id: string }>(`select u.id from "User" u join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.status = 'ACTIVE' and u."deletedAt" is null and ${TENANT_ADMIN_ROLE_SQL} order by u."createdAt" limit 5`, [tenantId], tx);
  return admins.map((admin) => admin.id);
}
