import { query, queryOne, type Queryable } from "@/lib/db/query";
import { LIST_VIEWS, type FirstCallDetail, type FirstCallList, type FirstCallView, type ListView, type Named, type OfferView } from "@/lib/first-call/view";
import { canOpenLinked, openRecordIds } from "@/lib/server/open-links";
import { HIDDEN_NAME, hiddenContactFields, hideContactsInText, isFieldHidden } from "@/lib/server/record-privacy";
import { inTeamsSql } from "@/lib/server/team-lists";
import { assertStaff, isFirstCallAdmin, looksAfterSql, managesSql, OWNER_SQL, seesSql, type Staff } from "./access";
import { peopleFor } from "./people";
import { callById, FirstCallError, loadCallSettings, type CallRow, type OfferRow } from "./store";

// First calls as the screens show them: the list, the offer window, one of them with its history, and those of a lead.
// Rights and hidden fields are applied here. Somebody who is asked for a student they can't open sees the name and where
// they come from, as in a call campaign, not the record.

const PAGE = 50, ENDED_DAYS = 30;
const NAME = `coalesce(nullif(trim(u.name), ''), u.email)`;
type Joined = CallRow & { name: string | null; phone: string | null; source: string | null; title: string | null; typeId: string | null; typeName: string | null; ownerId: string | null; ownerName: string | null; takenName: string | null; manages: boolean };
const select = (user: Staff) => `select f.*, l.name, coalesce((select nullif(trim(b.phone), '') from "Booking" b where b."tenantId" = $1 and b.id = f."bookingId"), l.phone) as phone, l.source, d.title, d."opportunityTypeId" as "typeId", ot.name as "typeName", ow.id as "ownerId", ow.name as "ownerName",
    (select ${NAME} from "User" u where u."tenantId" = $1 and u.id = f."takenBy") as "takenName", ${managesSql(user)} as manages
  from "FirstCall" f join "Lead" l on l."tenantId" = $1 and l.id = f."leadId" left join "Opportunity" d on d."tenantId" = $1 and d.id = f."opportunityId" left join "OpportunityType" ot on ot."tenantId" = $1 and ot.id = d."opportunityTypeId"
  left join lateral (select u.id, ${NAME} as name from "User" u where u."tenantId" = $1 and u.id = ${OWNER_SQL}) ow on true`;

const iso = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString() : null);

async function shown(user: Staff, rows: Joined[], client?: Queryable): Promise<FirstCallView[]> {
  if (!rows.length) return [];
  const [leads, opportunities, offers] = await Promise.all([
    openRecordIds(user as never, "LEAD", rows.map((row) => row.leadId)), openRecordIds(user as never, "OPPORTUNITY", rows.map((row) => row.opportunityId)),
    query<OfferRow & { userName: string }>(`select o.*, ${NAME} as "userName" from "FirstCallOffer" o join "User" u on u."tenantId" = $1 and u.id = o."userId" where o."tenantId" = $1 and o."firstCallId" = any($2::text[]) and o.status = 'OPEN' order by o."offeredAt", o.id`, [user.tenantId, rows.map((row) => row.id)], client),
  ]);
  const hidden = hiddenContactFields(user as never), sourceHidden = isFieldHidden(user as never, "leads", "source");
  return rows.map((row) => {
    const asked = offers.filter((offer) => offer.firstCallId === row.id), own = asked.find((offer) => offer.userId === user.id), canOpen = leads.has(row.leadId), seesPhone = canOpen || (row.takenBy === user.id && row.status === "CALLING");
    const title = row.title && !isFieldHidden(user as never, "opportunities", "title", row.typeId ?? undefined) ? hideContactsInText(user as never, row.title) : null;
    return {
      id: row.id, start: row.start, how: row.settings.how ?? "ACCEPT", status: row.status, ruleName: row.ruleName,
      person: { name: hidden.name ? HIDDEN_NAME : hideContactsInText(user as never, row.name?.trim() || "No name"), source: sourceHidden ? null : row.source, about: [row.typeName, title].filter(Boolean).join(" · ") || null },
      phone: seesPhone && !hidden.phone ? row.phone : null, phoneHidden: !!row.phone && (hidden.phone || !seesPhone),
      leadId: canOpen ? row.leadId : null, opportunityId: row.opportunityId && opportunities.has(row.opportunityId) ? row.opportunityId : null,
      owner: row.ownerId ? { id: row.ownerId, name: row.ownerName! } : null, taken: row.takenBy ? { id: row.takenBy, name: row.takenName ?? "Someone who has left" } : null, takenAt: iso(row.takenAt),
      tryNo: row.tryNo, tries: row.settings.tries?.length ?? 0, nextAt: iso(row.nextAt), openSince: iso(row.openSince)!, createdAt: iso(row.createdAt)!, firstTakenAt: iso(row.firstTakenAt), endedAt: iso(row.endedAt), endReason: row.endReason, endNote: hideContactsInText(user as never, row.endNote),
      asked: asked.map((offer) => ({ id: offer.userId, name: offer.userName, kind: offer.kind, expiresAt: iso(offer.expiresAt) })),
      notes: hideContactsInText(user as never, row.botNotes?.summary ?? null), mayReport: row.status === "CALLING" && (row.takenBy === user.id || row.manages), callLogId: row.status === "CALLING" && row.takenBy === user.id ? row.callLogId : null, mine: own ? { offerId: own.id, kind: own.kind, expiresAt: iso(own.expiresAt) } : null,
      canManage: row.manages, canStop: row.manages || row.ownerId === user.id,
    };
  });
}

const VIEWS: Record<ListView, string> = {
  NOW: `f."endedAt" is null and (f.status <> 'WAITING' or f."nextAt" <= now())`, LATER: `f."endedAt" is null and f.status = 'WAITING' and f."nextAt" > now()`,
  ENDED: `f."endedAt" > now() - interval '${ENDED_DAYS} days'`,
};
const ORDER: Record<ListView, string> = { NOW: `f."openSince", f.id`, LATER: `f."nextAt", f.id`, ENDED: `f."endedAt" desc, f.id` };

export async function listFirstCalls(user: Staff, params: URLSearchParams): Promise<FirstCallList> {
  const tenantId = await assertStaff(user), values: unknown[] = [tenantId, user.id], where = [`f."tenantId" = $1`, seesSql(user)];
  const teamId = params.get("teamId");
  if (teamId) {
    values.push(teamId);
    const inTeam = (person: string) => `exists (select 1 from "User" u where u."tenantId" = $1 and u.id = ${person} and ${inTeamsSql("u", "$1", `array[$${values.length}::text]`)})`;
    where.push(`(${inTeam(OWNER_SQL)} or ${inTeam(`f."takenBy"`)} or (f.settings->'people'->>'from' = 'TEAM' and f.settings->'people'->>'teamId' = $${values.length}))`);
  }
  const base = where.join(" and "), view = LIST_VIEWS.find((one) => one === params.get("view")) ?? "NOW", page = Math.max(1, Math.min(10_000, Math.floor(Number(params.get("page"))) || 1));
  const [rows, counts, teams, below] = await Promise.all([
    query<Joined>(`${select(user)} where ${base} and ${VIEWS[view]} order by ${ORDER[view]} limit ${PAGE} offset ${(page - 1) * PAGE}`, values),
    queryOne<Record<ListView, number>>(`select ${LIST_VIEWS.map((key) => `count(*) filter (where ${VIEWS[key]})::int as "${key}"`).join(", ")} from "FirstCall" f where ${base} and (f."endedAt" is null or f."endedAt" > now() - interval '${ENDED_DAYS} days')`, values),
    query<Named>(`select t.id::text as id, t.name from "Team" t where t."tenantId" = $1 and t."isActive" and exists (select 1 from "User" u where u."tenantId" = $1 and u.id <> $2 and ${looksAfterSql(user)} and ${inTeamsSql("u", "$1", "array[t.id::text]")}) order by t.name limit 500`, [tenantId, user.id]),
    isFirstCallAdmin(user) ? null : queryOne(`select u.id from "User" u where u."tenantId" = $1 and u.id <> $2 and ${looksAfterSql(user)} limit 1`, [tenantId, user.id]),
  ]);
  return { calls: await shown(user, rows), counts: counts!, page, pageSize: PAGE, now: new Date().toISOString(), teams, manages: isFirstCallAdmin(user) || !!below };
}

/** For the call center page: how many this person sees waiting now. */
export async function waitingNow(user: Staff): Promise<number> {
  const tenantId = await assertStaff(user);
  return (await queryOne<{ count: number }>(`select count(*)::int as count from "FirstCall" f where f."tenantId" = $1 and ${VIEWS.NOW} and ${seesSql(user)}`, [tenantId, user.id]))?.count ?? 0;
}

/** What this person is asked for right now: the offer window. The one that ends first comes first. */
export async function myOffers(user: Staff): Promise<{ calls: FirstCallView[]; now: string }> {
  const tenantId = await assertStaff(user);
  const rows = await query<Joined>(
    `${select(user)} join "FirstCallOffer" mine on mine."tenantId" = $1 and mine."firstCallId" = f.id and mine."userId" = $2 and mine.status = 'OPEN' and (mine."expiresAt" is null or mine."expiresAt" > now())
      where f."tenantId" = $1 and f."endedAt" is null order by mine."expiresAt" nulls last, mine."offeredAt" limit 20`, [tenantId, user.id]);
  return { calls: await shown(user, rows), now: new Date().toISOString() };
}

const gone = () => new FirstCallError("This call isn't there any more.", 404);
/** One this person sees in the list, or one of a lead they can open: its page shows it too. */
async function visible(user: Staff, id: string): Promise<Joined> {
  const row = await queryOne<Joined & { sees: boolean }>(`${select(user).replace(" as manages", ` as manages, ${seesSql(user)} as sees`)} where f."tenantId" = $1 and f.id = $3`, [user.tenantId, user.id, id]);
  if (!row || !(row.sees || (await canOpenLinked(user as never, "LEAD", row.leadId)))) throw gone();
  return row;
}

async function offersOf(tenantId: string, id: string): Promise<OfferView[]> {
  const rows = await query<OfferRow & { userName: string; giver: string | null }>(
    `select o.*, ${NAME} as "userName", (select coalesce(nullif(trim(g.name), ''), g.email) from "User" g where g."tenantId" = $1 and g.id = o."givenBy") as giver from "FirstCallOffer" o join "User" u on u."tenantId" = $1 and u.id = o."userId" where o."tenantId" = $1 and o."firstCallId" = $2 order by o."offeredAt", o.id limit 500`, [tenantId, id]);
  return rows.map((row) => ({ id: row.id, person: { id: row.userId, name: row.userName }, kind: row.kind, status: row.status, tryNo: row.tryNo, offeredAt: iso(row.offeredAt)!, answeredAt: iso(row.answeredAt), seen: !!row.seenAt, givenBy: row.giver }));
}

/** One first call with who was asked, and for a manager also who could be. */
export async function firstCallDetail(user: Staff, id: string): Promise<FirstCallDetail> {
  const tenantId = await assertStaff(user), row = await visible(user, id), [[call], offers] = await Promise.all([shown(user, [row]), offersOf(tenantId, id)]);
  const people = row.manages && !row.endedAt ? await candidates(user, id) : [];
  return { call, offers, people };
}

async function candidates(user: Staff, id: string) {
  const call = await callById(user.tenantId, id);
  if (!call) return [];
  const { awayAfter } = await loadCallSettings(user.tenantId), people = await peopleFor(undefined, call, awayAfter);
  if (!people.some((person) => person.id === user.id)) {
    const [self] = await peopleFor(undefined, { ...call, settings: { ...call.settings, people: { from: "PEOPLE", teamId: null, userIds: [user.id], ownerFirst: false } } }, awayAfter);
    if (self) people.push(self);
  }
  const order = (state: string) => (state === "FREE" ? 0 : state === "AWAY" ? 1 : 2);
  return people.sort((one, two) => order(one.state) - order(two.state)).map((person) => ({ id: person.id, name: person.name, state: person.state, isOwner: person.isOwner }));
}

/** For giving: the person who asks must look after this first call, and the colleague must be one who could be asked for it. */
export async function assertMayGive(user: Staff, id: string, toUserId: string): Promise<void> {
  await assertStaff(user);
  if (!(await visible(user, id)).manages) throw new FirstCallError("Only a manager or an admin can give this call to somebody.", 403);
  if (!(await candidates(user, id)).some((person) => person.id === toUserId)) throw new FirstCallError("This person isn't among those who are asked for this call.", 400, { fields: { userId: "Choose somebody from the list" } });
}
export async function assertMayStop(user: Staff, id: string): Promise<void> {
  await assertStaff(user);
  const row = await visible(user, id);
  if (!row.manages && row.ownerId !== user.id) throw new FirstCallError("Only the owner, a manager or an admin can stop this call.", 403);
}

/** The first calls of a lead, for its page: the newest first, with who was asked. Whoever can open the lead sees them. */
export async function firstCallsOfLead(user: Staff, leadId: string): Promise<{ calls: Array<FirstCallView & { offers: OfferView[] }>; now: string }> {
  const tenantId = await assertStaff(user);
  if (!(await canOpenLinked(user as never, "LEAD", leadId))) throw new FirstCallError("You can't open this lead.", 404);
  const rows = await query<Joined>(`${select(user)} where f."tenantId" = $1 and f."leadId" = $3 order by f."createdAt" desc limit 5`, [tenantId, user.id, leadId]), calls = await shown(user, rows);
  return { calls: await Promise.all(calls.map(async (call) => ({ ...call, offers: await offersOf(tenantId, call.id) }))), now: new Date().toISOString() };
}
