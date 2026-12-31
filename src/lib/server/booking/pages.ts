import { randomUUID } from "node:crypto";
import { z } from "zod";
import { bookingPath, bookingSettingsSchema, BOOKING_START, daysOffSchema, kindsOf, meetingUrlSchema, readBookingSettings, readDaysOff, slugFrom, slugSchema, type BookingSettings, type DayOff } from "@/lib/booking/settings";
import type { ChangeSource } from "@/lib/change-source";
import { execute, query, queryOne, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { writeAuditRow } from "@/lib/server/audit-write";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { signInTemplateId } from "@/lib/server/portals/codes";
import { publicAppOrigin } from "@/lib/server/public-app-url";
import { smsReady } from "@/lib/server/sms/code";
import { inTeamsSql } from "@/lib/server/team-lists";
import { whatsAppState } from "@/lib/server/whatsapp/access";
import { BookingError, bookingInputError, gone, isTwice } from "./errors";
import { forgetTimes } from "./times-kept";

// The booking pages of a workspace, and what booking knows of a person: their meeting link and the days they are off.
// An admin looks after all of it; everybody after their own (docs/crm/FIRST_CONTACT_PLAN.md, decision 8).

export type PageRow = { id: string; tenantId: string; kind: "PERSON" | "TEAM"; userId: string | null; teamId: string | null; name: string; slug: string; isActive: boolean; settings: BookingSettings; version: number };
export type BookingUser = { id: string; tenantId: string; isTenantAdmin?: boolean; isPlatformAdmin?: boolean; role?: unknown; [key: string]: unknown };
export const isBookingAdmin = (user: BookingUser) => !!(user.isTenantAdmin || user.isPlatformAdmin);

export const pageSource = (page: { name: string }): ChangeSource => ({ kind: "SYSTEM", id: null, label: `Booking page: ${page.name}`.slice(0, 200) });
const COLUMNS = `p.id, p."tenantId", p.kind, p."userId", p."teamId"::text as "teamId", p.name, p.slug, p."isActive", p.settings, p.version`;
const asPage = (row: PageRow): PageRow => ({ ...row, settings: readBookingSettings(row.settings) });
/** Somebody who can hold a booking: `u` is the person. Never a partner. */
export const CAN_HOST = `u.status = 'ACTIVE' and u."deletedAt" is null and not exists (select 1 from "Role" r where r.id = u."roleId" and r.permissions->>'isPartnerRole' = 'true')`;
export const PERSON_NAME = `coalesce(nullif(trim(u.name), ''), u.email)`;

export async function pageById(tenantId: string, id: string, client?: Queryable, lock = false): Promise<PageRow | null> {
  const row = await queryOne<PageRow>(`select ${COLUMNS} from "BookingPage" p where p."tenantId" = $1 and p.id = $2${lock ? " for update" : ""}`, [tenantId, id], client);
  return row && asPage(row);
}
/** Of these pages, the ones a student can use now: switched on, and with somebody or a team that is there. */
const IN_USE = `p."isActive" and (p.kind = 'TEAM' and exists (select 1 from "Team" t where t."tenantId" = p."tenantId" and t.id = p."teamId" and t."isActive") or p.kind = 'PERSON' and exists (select 1 from "User" u where u."tenantId" = p."tenantId" and u.id = p."userId" and ${CAN_HOST}))`;
export const activePages = async (tenantId: string, client?: Queryable) => (await query<PageRow>(`select ${COLUMNS} from "BookingPage" p where p."tenantId" = $1 and ${IN_USE} order by p.kind desc, p.name limit 500`, [tenantId], client)).map(asPage);
export async function pageOfPerson(tenantId: string, userId: string, client?: Queryable): Promise<PageRow | null> {
  const row = await queryOne<PageRow>(`select ${COLUMNS} from "BookingPage" p where p."tenantId" = $1 and p."userId" = $2 and ${IN_USE}`, [tenantId, userId], client);
  return row && asPage(row);
}
export async function pageOfTeams(tenantId: string, teamIds: string[], client?: Queryable): Promise<PageRow | null> {
  const row = teamIds.length ? await queryOne<PageRow>(`select ${COLUMNS} from "BookingPage" p where p."tenantId" = $1 and p."teamId"::text = any($2::text[]) and ${IN_USE} order by array_position($2::text[], p."teamId"::text), p."createdAt" limit 1`, [tenantId, teamIds], client) : null;
  return row && asPage(row);
}

export type OpenPage = PageRow & { workspace: string };
/** The page behind an address, for a visitor: null when there is none, it is off, or the workspace or its module is. The workspace isn't known yet, so the first look is the system's. */
export async function openPage(slug: string): Promise<OpenPage | null> {
  const address = slugSchema.safeParse(slug);
  if (!address.success) return null;
  const row = await queryOneAsSystem<PageRow & { workspace: string }>(`select ${COLUMNS}, t.name as workspace from "BookingPage" p join "Tenant" t on t.id = p."tenantId" and t.status = 'ACTIVE' where p.slug = $1 and p."isActive"`, [address.data]);
  if (!row) return null;
  const isOpen = await runInWorkspace(row.tenantId, async () => (await isModuleEnabledForTenant(row.tenantId, "TELEPHONY")) && !!(await queryOne(`select p.id from "BookingPage" p where p."tenantId" = $1 and p.id = $2 and ${IN_USE}`, [row.tenantId, row.id])));
  return isOpen ? { ...asPage(row), workspace: row.workspace } : null;
}

// ---- Which ways of proving who somebody is can be used ------------------------------------------------------------
export async function readyWays(tenantId: string): Promise<{ EMAIL: true; SMS: boolean; WHATSAPP: boolean }> {
  const [sms, whatsapp] = await Promise.all([
    smsReady(tenantId).catch(() => false),
    withTransaction({ id: "", tenantId }, async (tx) => (await whatsAppState(tx, tenantId)) === "ON" && !!(await signInTemplateId(tx, tenantId))).catch(() => false),
  ]);
  return { EMAIL: true, SMS: sms, WHATSAPP: whatsapp };
}
/** What the page asks for: the chosen ways that work now, else email. */
export async function waysOf(page: Pick<PageRow, "tenantId" | "settings">) {
  const chosen = page.settings.prove;
  if (chosen.every((way) => way === "EMAIL")) return chosen;
  const ready = await readyWays(page.tenantId), left = chosen.filter((way) => ready[way]);
  return left.length ? left : (["EMAIL"] as const).slice();
}

// ---- What booking knows of a person -----------------------------------------------------------------------------------
export type HostSettings = { userId: string; meetingUrl: string | null; daysOff: DayOff[] };
export async function hostSettings(tenantId: string, userId: string, client?: Queryable): Promise<HostSettings> {
  const row = await queryOne<{ meetingUrl: string | null; daysOff: unknown }>(`select "meetingUrl", "daysOff" from "BookingHost" where "tenantId" = $1 and "userId" = $2`, [tenantId, userId], client);
  return { userId, meetingUrl: row?.meetingUrl ?? null, daysOff: readDaysOff(row?.daysOff) };
}
const hostInput = z.strictObject({ meetingUrl: meetingUrlSchema.optional(), daysOff: daysOffSchema.optional() });
const checked = <T>(schema: z.ZodType<T>, raw: unknown): T => { const result = schema.safeParse(raw); if (!result.success) throw bookingInputError(result.error); return result.data; };
const assertOwnOrAdmin = (user: BookingUser, userId: string | null) => { if (!isBookingAdmin(user) && userId !== user.id) throw new BookingError("You can only change your own booking page.", 403); };
async function personOf(tenantId: string, userId: string, client?: Queryable) {
  const person = await queryOne<{ id: string; name: string }>(`select u.id, ${PERSON_NAME} as name from "User" u where u."tenantId" = $1 and u.id = $2 and ${CAN_HOST}`, [tenantId, userId], client);
  if (!person) throw new BookingError("This person can't take bookings. Choose somebody who works here.", 400, { fields: { userId: "Choose somebody else" } });
  return person;
}
export async function saveHost(user: BookingUser, userId: string, raw: unknown): Promise<HostSettings> {
  assertOwnOrAdmin(user, userId);
  const input = checked(hostInput, raw), { tenantId } = user;
  const saved = await withTransaction(user as never, async (tx) => {
    await personOf(tenantId, userId, tx);
    const before = await hostSettings(tenantId, userId, tx), next = { ...before, ...(input.meetingUrl !== undefined ? { meetingUrl: input.meetingUrl } : {}), ...(input.daysOff ? { daysOff: [...input.daysOff].sort((a, b) => a.from.localeCompare(b.from)) } : {}) };
    await execute(`insert into "BookingHost" ("tenantId", "userId", "meetingUrl", "daysOff", "updatedBy", "updatedAt") values ($1, $2, $3, $4, $5, now()) on conflict ("tenantId", "userId") do update set "meetingUrl" = excluded."meetingUrl", "daysOff" = excluded."daysOff", "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
      [tenantId, userId, next.meetingUrl, JSON.stringify(next.daysOff), user.id], tx);
    // Meetings ahead that had the old link take place behind the new one. The page to change a booking and the reminder show it.
    if (next.meetingUrl && before.meetingUrl && next.meetingUrl !== before.meetingUrl) await execute(`update "Booking" set "meetingUrl" = $4 where "tenantId" = $1 and "userId" = $2 and kind = 'MEETING' and status = 'BOOKED' and "endsAt" > now() and "meetingUrl" = $3`, [tenantId, userId, before.meetingUrl, next.meetingUrl], tx);
    await writeAuditRow(user as never, { action: "UPDATE", entityType: "BOOKING_HOST", entityId: userId, before: { daysOff: before.daysOff, meetingUrl: before.meetingUrl }, after: { daysOff: next.daysOff, meetingUrl: next.meetingUrl } }, tx);
    return next;
  });
  forgetTimes(tenantId);
  return saved;
}

// ---- The pages --------------------------------------------------------------------------------------------------------
export type PageShown = PageRow & { ownerName: string; address: string; coming: number; /** What keeps students from finding a time. */ problem: string | null };
const addressOf = (slug: string) => `${publicAppOrigin()}${bookingPath(slug)}`;
async function shown(tenantId: string, which: string, values: unknown[]): Promise<PageShown[]> {
  const rows = await query<PageRow & { ownerName: string; coming: number; people: number; linked: number }>(
    `select ${COLUMNS}, case when p.kind = 'TEAM' then coalesce(t.name, '') || case when t."isActive" then '' else ' (archived)' end else coalesce(${PERSON_NAME}, '') end as "ownerName",
        (select count(*)::int from "Booking" b where b."tenantId" = $1 and b."pageId" = p.id and b.status = 'BOOKED' and b."endsAt" > now()) as coming,
        (select count(*)::int from "User" u where u."tenantId" = $1 and ${CAN_HOST} and (u.id = p."userId" or p."teamId" is not null and ${inTeamsSql("u", "$1", `array[p."teamId"::text]`)})) as people,
        (select count(*)::int from "User" u join "BookingHost" h on h."tenantId" = $1 and h."userId" = u.id and h."meetingUrl" is not null where u."tenantId" = $1 and ${CAN_HOST} and (u.id = p."userId" or p."teamId" is not null and ${inTeamsSql("u", "$1", `array[p."teamId"::text]`)})) as linked
       from "BookingPage" p left join "Team" t on t."tenantId" = $1 and t.id = p."teamId" left join "User" u on u."tenantId" = $1 and u.id = p."userId" where p."tenantId" = $1 and ${which} order by p.kind desc, p.name, p.id limit 1000`, [tenantId, ...values]);
  return rows.map(({ people, linked, ...row }) => {
    const page = asPage(row as PageRow), meets = page.settings.kinds.MEETING.on;
    const problem = !people ? (page.kind === "TEAM" ? "Nobody in this team can take bookings" : "This person can't take bookings") : meets && !linked ? "No meeting link yet, so no online meetings are offered" : meets && linked < people ? `${linked} of ${people} people have a meeting link` : null;
    return { ...row, ...page, address: addressOf(page.slug), problem };
  });
}
export const listPages = (tenantId: string) => shown(tenantId, "true", []);
export const ownPage = async (tenantId: string, userId: string) => (await shown(tenantId, `p."userId" = $2`, [userId]))[0] ?? null;

export async function pageChoices(tenantId: string) {
  const [people, teams, opportunityTypes, ready] = await Promise.all([
    query<{ id: string; name: string }>(`select u.id, ${PERSON_NAME} as name from "User" u where u."tenantId" = $1 and ${CAN_HOST} order by 2 limit 2000`, [tenantId]),
    query<{ id: string; name: string }>(`select id::text as id, name from "Team" where "tenantId" = $1 and "isActive" order by name limit 1000`, [tenantId]),
    typeChoices(tenantId), readyWays(tenantId),
  ]);
  return { people, teams, opportunityTypes, ready };
}
export const typeChoices = (tenantId: string) => query<{ id: string; name: string }>(`select id, name from "OpportunityType" where "tenantId" = $1 and "isActive" order by name limit 500`, [tenantId]);

const text = { name: z.string().trim().min(1, "Type a name").max(120, "At most 120 characters"), slug: slugSchema, isActive: z.boolean(), settings: bookingSettingsSchema };
const createInput = z.strictObject({ kind: z.enum(["PERSON", "TEAM"]), userId: z.string().min(1).max(64).nullish(), teamId: z.string().uuid("Choose a team").nullish(), name: text.name.optional(), slug: text.slug.optional(), settings: text.settings.optional(), isActive: z.boolean().optional() });
const saveInput = z.strictObject({ version: z.number().int().positive(), name: text.name.optional(), slug: text.slug.optional(), isActive: z.boolean().optional(), settings: text.settings.optional() });
const slugTaken = (error: unknown) => (isTwice(error, "BookingPage_slug") ? new BookingError("This address is taken. Choose another one.", 409, { fields: { slug: "Taken" } }) : error);

async function assertSettings(tenantId: string, settings: BookingSettings | undefined, tx: Queryable) {
  if (settings?.opportunityTypeId && !(await queryOne(`select id from "OpportunityType" where "tenantId" = $1 and id = $2 and "isActive"`, [tenantId, settings.opportunityTypeId], tx))) throw new BookingError("This opportunity type isn't used any more. Choose another one.", 400, { fields: { "settings.opportunityTypeId": "Choose another one" } });
}
/** A person's page needs their link before it can offer online meetings. */
async function assertCanOpen(tenantId: string, page: Pick<PageRow, "kind" | "userId" | "isActive" | "settings">, tx: Queryable) {
  if (page.isActive && page.kind === "PERSON" && page.settings.kinds.MEETING.on && !(await hostSettings(tenantId, page.userId!, tx)).meetingUrl) throw new BookingError("Add the meeting link first, or offer phone calls only.", 400, { fields: { meetingUrl: "Needed for online meetings" } });
}
export async function createPage(user: BookingUser, raw: unknown): Promise<string> {
  const input = checked(createInput, raw), { tenantId } = user;
  if (input.kind === "TEAM" && !isBookingAdmin(user)) throw new BookingError("Only an admin can make a page for a team.", 403);
  if (input.kind === "PERSON") assertOwnOrAdmin(user, input.userId ?? null);
  try {
    return await withTransaction(user as never, async (tx) => {
      const owner = input.kind === "PERSON" ? await personOf(tenantId, input.userId ?? "", tx)
        : await queryOne<{ id: string; name: string }>(`select id::text as id, name from "Team" where "tenantId" = $1 and id::text = $2 and "isActive"`, [tenantId, input.teamId ?? ""], tx);
      if (!owner) throw new BookingError("Choose a team.", 400, { fields: { teamId: "Choose a team" } });
      if (input.kind === "PERSON" && (await queryOne(`select id from "BookingPage" where "tenantId" = $1 and "userId" = $2`, [tenantId, owner.id], tx))) throw new BookingError(`${owner.name} has a booking page already.`, 409, { fields: { userId: "Has a page already" } });
      await assertSettings(tenantId, input.settings, tx);
      const id = randomUUID(), settings = input.settings ?? BOOKING_START, name = input.name ?? owner.name.slice(0, 120), isActive = input.isActive ?? false;
      await assertCanOpen(tenantId, { kind: input.kind, userId: owner.id, isActive, settings }, tx);
      // An address nobody chose gets a few signs more when it is taken: the ones of other workspaces count too.
      const wanted = input.slug ?? slugFrom(name), isFree = input.slug || !(await queryOneAsSystem(`select id from "BookingPage" where slug = $1`, [wanted]));
      const slug = isFree ? wanted : `${wanted.slice(0, 53)}-${randomUUID().slice(0, 6)}`;
      await execute(`insert into "BookingPage" (id, "tenantId", kind, "userId", "teamId", name, slug, "isActive", settings, "createdBy") values ($1, $2, $3, $4, $5::uuid, $6, $7, $8, $9, $10)`, [id, tenantId, input.kind, input.kind === "PERSON" ? owner.id : null, input.kind === "TEAM" ? owner.id : null, name, slug, isActive, JSON.stringify(settings), user.id], tx);
      await writeAuditRow(user as never, { action: "CREATE", entityType: "BOOKING_PAGE", entityId: id, after: { name, slug, kind: input.kind, isActive } }, tx);
      return id;
    });
  } catch (error) { throw slugTaken(error); }
}
export async function savePage(user: BookingUser, id: string, raw: unknown): Promise<void> {
  const input = checked(saveInput, raw), { tenantId } = user;
  try {
    await withTransaction(user as never, async (tx) => {
      const before = await pageById(tenantId, id, tx, true);
      if (!before) throw gone();
      assertOwnOrAdmin(user, before.userId);
      if (before.version !== input.version) throw new BookingError("Somebody else changed this page. Reload it, then make your change again.", 409);
      const next = { ...before, name: input.name ?? before.name, slug: input.slug ?? before.slug, isActive: input.isActive ?? before.isActive, settings: input.settings ?? before.settings };
      if (next.settings.opportunityTypeId !== before.settings.opportunityTypeId) await assertSettings(tenantId, next.settings, tx);
      if (next.isActive && before.kind === "PERSON" && !before.isActive) await personOf(tenantId, before.userId!, tx);
      if (next.isActive && (!before.isActive || !before.settings.kinds.MEETING.on)) await assertCanOpen(tenantId, next, tx);
      await execute(`update "BookingPage" set name = $3, slug = $4, "isActive" = $5, settings = $6, version = version + 1, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, id, next.name, next.slug, next.isActive, JSON.stringify(next.settings)], tx);
      await writeAuditRow(user as never, { action: "UPDATE", entityType: "BOOKING_PAGE", entityId: id, before: { name: before.name, slug: before.slug, isActive: before.isActive, settings: before.settings }, after: { name: next.name, slug: next.slug, isActive: next.isActive, settings: next.settings } }, tx);
    });
  } catch (error) { throw slugTaken(error); }
  forgetTimes(tenantId);
}
/** Bookings made on it stay. */
export async function deletePage(user: BookingUser, id: string): Promise<void> {
  await withTransaction(user as never, async (tx) => {
    const before = await pageById(user.tenantId, id, tx, true);
    if (!before) return;
    assertOwnOrAdmin(user, before.userId);
    await execute(`delete from "BookingPage" where "tenantId" = $1 and id = $2`, [user.tenantId, id], tx);
    await writeAuditRow(user as never, { action: "DELETE", entityType: "BOOKING_PAGE", entityId: id, before: { name: before.name, slug: before.slug, kind: before.kind } }, tx);
  });
  forgetTimes(user.tenantId);
}
export const offersOf = (page: Pick<PageRow, "settings">) => kindsOf(page.settings).map((kind) => ({ kind, minutes: page.settings.kinds[kind].minutes }));
