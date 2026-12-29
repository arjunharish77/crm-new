import { query, queryOne, type Queryable } from "@/lib/db/query";
import type { CategoryConfig } from "@/lib/internal-tickets/category";
import { categoryPeople, queuePeople, skillsOf } from "@/lib/server/internal-tickets/categories";

// Who a ticket goes to: the category's people (users, teams, sales groups), or the team or sales group it was
// assigned to, by the category's method. The person it was raised by or for never gets it, as its handler reads the team
// notes; only while it is being raised, when they are the whole team and there is no note yet, does it stay with them.

export type ShareTicket = { id: string; categoryId: string; queueKind: string; queueId: string | null; raiserId: string | null; raisedForId: string | null; previousHandlerId?: string | null };
export type Candidate = { id: string; name: string; available: boolean; skills: unknown; weight: number; open: number; credit: number; lastAt: string | Date | null };
/** `empty`: nobody at all is there, whoever raised it. */
export type SharePick = { person: Candidate | null; why: "PICKED" | "PICKED_WITHOUT_SKILL" | "NOBODY" | "BY_HAND"; empty?: boolean };

const waitedLongest = (a: Candidate, b: Candidate) => (a.lastAt ? new Date(a.lastAt).getTime() : 0) - (b.lastAt ? new Date(b.lastAt).getTime() : 0) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

/** The choice itself, without the database. `previous` assigned it, so they only get it back when the team has nobody else. `own`: a one-person team may keep its own ticket. `credits` are the turns kept for a bigger share. */
export function pickHandler(people: Candidate[], sharing: CategoryConfig["sharing"], raisers: ReadonlyArray<string | null>, previous: string | null = null, own = false): SharePick & { credits: Map<string, number> } {
  const credits = new Map<string, number>();
  if (sharing.method === "NONE") return { person: null, why: "BY_HAND", credits };
  const others = people.filter((person) => !raisers.includes(person.id));
  const fresh = others.filter((person) => person.id !== previous);
  let free = (fresh.length ? fresh : others.length || !own ? others : people).filter((person) => !sharing.onlyAvailable || person.available);
  if (!free.length) return { person: null, why: "NOBODY", credits };
  let why: SharePick["why"] = "PICKED";
  if (sharing.method === "SKILL" && sharing.skill) {
    const wanted = sharing.skill.toLowerCase();
    const skilled = free.filter((person) => skillsOf(person.skills).some((skill) => skill.toLowerCase() === wanted));
    if (skilled.length) free = skilled; else why = "PICKED_WITHOUT_SKILL";
  }
  if (sharing.method === "FEWEST_OPEN") return { person: [...free].sort((a, b) => a.open - b.open || waitedLongest(a, b))[0], why, credits };
  if (sharing.method === "WEIGHTED") {
    // Everyone gains their share, the one with the most gets the ticket and pays for all.
    const total = free.reduce((sum, person) => sum + person.weight, 0);
    for (const person of free) credits.set(person.id, person.credit + person.weight);
    const person = [...free].sort((a, b) => credits.get(b.id)! - credits.get(a.id)! || waitedLongest(a, b))[0];
    credits.set(person.id, credits.get(person.id)! - total);
    return { person, why, credits };
  }
  return { person: [...free].sort(waitedLongest)[0], why, credits };
}

/** Everyone the ticket could go to, with what the methods look at. */
async function candidates(tenantId: string, ticket: ShareTicket, client: Queryable): Promise<Candidate[]> {
  const people = ticket.queueKind === "CATEGORY" ? await categoryPeople(tenantId, ticket.categoryId, client) : await queuePeople(tenantId, ticket.queueKind as "TEAM" | "GROUP", ticket.queueId ?? "", client);
  if (!people.length) return [];
  const facts = await query<{ id: string; open: number; credit: number | null; lastAt: Date | null }>(
    `select u.id, (select count(*)::int from "InternalTicket" t where t."tenantId" = $1 and t."handlerId" = u.id and t.status in ('OPEN', 'IN_PROGRESS', 'WAITING_RAISER')) as open, s.credit, s."lastAt"
       from unnest($3::text[]) as u(id) left join "InternalTicketShare" s on s."categoryId" = $2 and s."userId" = u.id`,
    [tenantId, ticket.categoryId, people.map((person) => person.id)], client);
  const byId = new Map(facts.map((row) => [row.id, row]));
  return people.map((person) => { const row = byId.get(person.id); return { ...person, open: row?.open ?? 0, credit: Number(row?.credit ?? 0), lastAt: row?.lastAt ?? null }; });
}

/** Remembers that this person got a ticket of the category, also when somebody chose them by hand. */
export async function countTurn(tenantId: string, categoryId: string, userId: string, client: Queryable) {
  await query(`insert into "InternalTicketShare" ("categoryId", "userId", "tenantId", "lastAt") values ($1,$2,$3,clock_timestamp()) on conflict ("categoryId", "userId") do update set "lastAt" = excluded."lastAt" returning "userId"`, [categoryId, userId, tenantId], client);
}

/** Chooses, and keeps whose turn it was. One at a time per category, so two tickets at once don't both go to the same person. */
export async function shareOut(tenantId: string, ticket: ShareTicket, sharing: CategoryConfig["sharing"], client: Queryable, own = false): Promise<SharePick> {
  await queryOne("select pg_advisory_xact_lock(hashtext($1))", [`internal-ticket-share:${ticket.categoryId}`], client);
  const people = await candidates(tenantId, ticket, client);
  const picked = pickHandler(people, sharing, [ticket.raiserId, ticket.raisedForId], ticket.previousHandlerId, own);
  for (const [userId, credit] of picked.credits) {
    await query(`insert into "InternalTicketShare" ("categoryId", "userId", "tenantId", credit) values ($1,$2,$3,$4) on conflict ("categoryId", "userId") do update set credit = excluded.credit returning "userId"`, [ticket.categoryId, userId, tenantId, credit], client);
  }
  if (picked.person) await countTurn(tenantId, ticket.categoryId, picked.person.id, client);
  return { person: picked.person, why: picked.why, empty: !people.some((person) => !sharing.onlyAvailable || person.available) };
}
