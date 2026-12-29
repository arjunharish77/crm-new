import { randomUUID } from "crypto";
import { jsonbParam, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import {
  categoryInputSchema, DEFAULT_WORKING_HOURS, minutesForPriority, readCategoryConfig, STARTING_CATEGORIES, TICKET_PRIORITIES, VISIBILITY_STRICTNESS, workingHoursSchema,
  type CategoryConfig, type CategoryInput, type TargetKind, type TicketPriority, type TicketVisibility, type WorkingHours,
} from "@/lib/internal-tickets/category";
import type { RaiseCategory, SettingsCategory, TicketPerson, TicketPersonChoice } from "@/lib/internal-tickets/types";
import { createAuditLog } from "@/lib/repositories/leads-postgres";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { isTicketAdmin, assertTicketsOpen, canRaiseTickets, type TicketUser } from "@/lib/server/internal-tickets/access";
import { cleanInput } from "@/lib/server/internal-tickets/clean";
import { TicketError, ticketInputError } from "@/lib/server/internal-tickets/errors";
import { ticketLeadFields } from "@/lib/server/internal-tickets/lead-card";
import { actorUserId } from "@/lib/server/system-actor";

export type CategoryRow = { id: string; name: string; description: string | null; position: number; isActive: boolean; visibility: TicketVisibility; config: CategoryConfig };

const COLUMNS = `c.id, c.name, c.description, c."position", c."isActive", c."visibility", c."config"`;
const read = (row: any): CategoryRow => ({ ...row, config: readCategoryConfig(row.config) });
const inTransaction = <T>(user: TicketUser, tenantId: string, work: (tx: TransactionClient) => Promise<T>) =>
  withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null } as any, work);

/** The settings row and the starting categories, the first time anyone uses the module in a workspace. */
export async function ensureTicketSetup(user: TicketUser, tenantId: string) {
  if (await queryOne(`select "tenantId" from "InternalTicketSettings" where "tenantId" = $1`, [tenantId])) return;
  await inTransaction(user, tenantId, async (tx) => {
    const first = await queryOne(`insert into "InternalTicketSettings" ("tenantId") values ($1) on conflict do nothing returning "tenantId"`, [tenantId], tx);
    if (!first) return;
    for (const [position, category] of STARTING_CATEGORIES.entries()) {
      await query(
        `insert into "InternalTicketCategory" (id, "tenantId", name, description, "position", "config", "createdBy") values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing returning id`,
        [randomUUID(), tenantId, category.name, category.description, position, jsonbParam(readCategoryConfig({})), actorUserId(user)], tx);
    }
  });
}

export async function ticketWorkingHours(tenantId: string, client?: Queryable): Promise<{ hours: WorkingHours; timeZone: string }> {
  const row = await queryOne<any>(`select "workingDays", "dayStart", "dayEnd", holidays from "InternalTicketSettings" where "tenantId" = $1`, [tenantId], client);
  const parsed = workingHoursSchema.safeParse(row ?? DEFAULT_WORKING_HOURS);
  return { hours: parsed.success ? parsed.data : DEFAULT_WORKING_HOURS, timeZone: await getTenantTimeZone(tenantId, client) };
}

/** `held`: nobody can change it until the transaction ends. */
export async function getCategory(tenantId: string, id: string, client?: Queryable, held = false): Promise<CategoryRow | null> {
  const row = await queryOne<any>(`select ${COLUMNS} from "InternalTicketCategory" c where c."tenantId" = $1 and c.id = $2${held ? " for share of c" : ""}`, [tenantId, id], client);
  return row ? read(row) : null;
}

const NOT_PARTNER = `coalesce((select r.permissions ->> 'isPartnerRole' from "Role" r where r.id = u."roleId"), 'false') <> 'true'`;
/** The order permission templates are laid over the role in (module-access.ts): the sales groups', the role's, the person's own. */
export const templateRank = `(case when pt.id in (select g."permissionTemplateId" from "SalesGroup" g join "SalesGroupMember" m on m."groupId" = g.id where m."userId" = u.id) then 1
  when pt.id = (select r."permissionTemplateId" from "Role" r where r.id = u."roleId") then 2 else 3 end)`;
// The last one that says something about Internal Tickets decides, as in canUseModule; an admin is never shut out.
const CLOSED_TO_THEM = `coalesce((select r.permissions -> 'modules' ->> 'admin' from "Role" r where r.id = u."roleId"), '') <> 'full' and coalesce(
  (select pt.permissions -> 'modules' ->> 'internalTickets' from "PermissionTemplate" pt where pt."tenantId" = u."tenantId" and pt."isActive" and pt.permissions -> 'modules' ->> 'internalTickets' in ('none', 'false', 'read', 'write', 'full') and (
    pt.id = u."permissionTemplateId" or pt.id = (select r."permissionTemplateId" from "Role" r where r.id = u."roleId")
    or pt.id in (select g."permissionTemplateId" from "SalesGroup" g join "SalesGroupMember" m on m."groupId" = g.id where m."userId" = u.id)) order by ${templateRank} desc limit 1),
  (select r.permissions -> 'modules' ->> 'internalTickets' from "Role" r where r.id = u."roleId"), '') in ('none', 'false')`;
/** Somebody who can work on tickets: in this workspace, active, not a partner, and the module isn't closed to them. */
export const ACTIVE_STAFF_SQL = `u."deletedAt" is null and u.status = 'ACTIVE' and ${NOT_PARTNER} and not (${CLOSED_TO_THEM})`;
export const nameSql = `coalesce(nullif(trim(u.name), ''), u.email)`;

/** Everyone a category's tickets can go to, each once with their biggest share. */
export async function categoryPeople(tenantId: string, categoryId: string, client?: Queryable) {
  return query<{ id: string; name: string; available: boolean; skills: unknown; weight: number }>(
    `select u.id, ${nameSql} as name, coalesce(u."isAvailableForAssignment", true) as available, u.skills, max(t.weight)::int as weight
       from "InternalTicketCategoryTarget" t
       join "User" u on u."tenantId" = t."tenantId" and (
         (t.kind = 'USER' and u.id = t."targetId") or (t.kind = 'TEAM' and u."teamId"::text = t."targetId")
         or (t.kind = 'GROUP' and exists (select 1 from "SalesGroupMember" m where m."tenantId" = t."tenantId" and m."groupId" = t."targetId" and m."userId" = u.id)))
      where t."tenantId" = $1 and t."categoryId" = $2 and ${ACTIVE_STAFF_SQL}
      group by u.id order by lower(${nameSql}), u.id`, [tenantId, categoryId], client);
}
/** The members of a team or sales group a ticket was assigned to. */
export async function queuePeople(tenantId: string, kind: "TEAM" | "GROUP", id: string, client?: Queryable) {
  const member = kind === "TEAM" ? `u."teamId"::text = $2` : `exists (select 1 from "SalesGroupMember" m where m."tenantId" = $1 and m."groupId" = $2 and m."userId" = u.id)`;
  return query<{ id: string; name: string; available: boolean; skills: unknown; weight: number }>(
    `select u.id, ${nameSql} as name, coalesce(u."isAvailableForAssignment", true) as available, u.skills, 1 as weight from "User" u where u."tenantId" = $1 and ${member} and ${ACTIVE_STAFF_SQL} order by lower(${nameSql}), u.id`,
    [tenantId, id], client);
}
export async function teamName(tenantId: string, kind: string, id: string | null, client?: Queryable): Promise<string | null> {
  if (!id || kind === "CATEGORY") return null;
  const table = kind === "TEAM" ? '"Team"' : '"SalesGroup"';
  return (await queryOne<{ name: string }>(`select name from ${table} where "tenantId" = $1 and id::text = $2`, [tenantId, id], client))?.name ?? null;
}

// --- For raising a ticket ---

export async function raiseCategories(user: TicketUser): Promise<RaiseCategory[]> {
  const tenantId = await assertTicketsOpen(user);
  await ensureTicketSetup(user, tenantId);
  const rows = (await query<any>(`select ${COLUMNS} from "InternalTicketCategory" c where c."tenantId" = $1 and c."isActive" order by c."position", lower(c.name)`, [tenantId])).map(read);
  return rows.map(({ config, ...row }) => ({
    id: row.id, name: row.name, description: row.description, visibility: row.visibility, questions: config.questions,
    raiserChooses: config.raiserChooses, needsApproval: config.approval.mode !== "OFF", workingHours: config.deadlines.workingHours,
    solveMinutes: Object.fromEntries(TICKET_PRIORITIES.map((priority) => [priority, minutesForPriority(config.deadlines.solveMinutes, priority, config.deadlines)])) as Record<TicketPriority, number | null>,
  }));
}

/** The people the raiser may pick from: that category's own, and only where the category allows picking. */
export async function peopleToChoose(user: TicketUser, categoryId: string): Promise<TicketPersonChoice[]> {
  const tenantId = await assertTicketsOpen(user);
  const category = await getCategory(tenantId, categoryId);
  if (!category?.isActive || !category.config.raiserChooses || !canRaiseTickets(user)) return [];
  return (await categoryPeople(tenantId, categoryId)).filter((person) => person.id !== user.id).map(({ id, name, available }) => ({ id, name, away: !available }));
}

/** Active staff by name: to raise a ticket for a colleague, to mention, and to add as a follower. */
export async function ticketColleagues(user: TicketUser, search: string | null): Promise<TicketPerson[]> {
  const tenantId = await assertTicketsOpen(user);
  return query<TicketPerson>(
    `select u.id, ${nameSql} as name from "User" u where u."tenantId" = $1 and u.id <> $2 and ${ACTIVE_STAFF_SQL} and ($3::text is null or ${nameSql} ilike '%' || $3 || '%') order by lower(${nameSql}), u.id limit 50`,
    [tenantId, user.id, search?.trim() ? search.trim().replace(/[\\%_]/g, "\\$&") : null]);
}

// --- Settings (admins only) ---

async function settingsUser(user: TicketUser): Promise<string> {
  const tenantId = await assertTicketsOpen(user);
  if (!isTicketAdmin(user)) throw new Error("FORBIDDEN");
  return tenantId;
}

export async function readTicketSettings(user: TicketUser) {
  const tenantId = await settingsUser(user);
  await ensureTicketSetup(user, tenantId);
  const [categories, { hours, timeZone }, users, teams, groups, leadFields] = await Promise.all([
    settingsCategories(tenantId),
    ticketWorkingHours(tenantId),
    query<TicketPerson & { away: boolean; skills: unknown }>(`select u.id, ${nameSql} as name, not coalesce(u."isAvailableForAssignment", true) as away, u.skills from "User" u where u."tenantId" = $1 and ${ACTIVE_STAFF_SQL} order by lower(${nameSql}), u.id`, [tenantId]),
    query<TicketPerson & { people: number }>(`select t.id::text as id, t.name, (select count(*)::int from "User" u where u."tenantId" = $1 and u."teamId" = t.id and ${ACTIVE_STAFF_SQL}) as people from "Team" t where t."tenantId" = $1 and t."isActive" order by lower(t.name)`, [tenantId]),
    query<TicketPerson & { people: number }>(`select g.id, g.name, (select count(distinct u.id)::int from "SalesGroupMember" m join "User" u on u.id = m."userId" where m."tenantId" = $1 and m."groupId" = g.id and ${ACTIVE_STAFF_SQL}) as people from "SalesGroup" g where g."tenantId" = $1 and g."isActive" order by lower(g.name)`, [tenantId]),
    ticketLeadFields(tenantId),
  ]);
  const skills = [...new Set(users.flatMap((person) => skillsOf(person.skills)))].sort((a, b) => a.localeCompare(b));
  return { categories, workingHours: hours, timeZone, people: users.map(({ id, name, away }) => ({ id, name, away })), teams, groups, skills, leadFields };
}
export type TicketSettings = Awaited<ReturnType<typeof readTicketSettings>>;

/** User.skills is kept as { heading: [skill, …] }. */
export function skillsOf(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  return Object.values(value as Record<string, unknown>).flat().map((skill) => String(skill).trim()).filter(Boolean);
}

async function settingsCategories(tenantId: string, id: string | null = null, client?: Queryable): Promise<SettingsCategory[]> {
  const rows = await query<any>(
    `select ${COLUMNS},
            (select count(*)::int from "InternalTicket" t where t."tenantId" = $1 and t."categoryId" = c.id) as tickets,
            (select count(*)::int from "InternalTicket" t where t."tenantId" = $1 and t."categoryId" = c.id and t.status in ('WAITING_APPROVAL', 'OPEN', 'IN_PROGRESS', 'WAITING_RAISER', 'RESOLVED')) as "openTickets",
            coalesce((select json_agg(json_build_object('kind', x.kind, 'targetId', x."targetId", 'weight', x.weight, 'name',
                case x.kind when 'USER' then (select ${nameSql} from "User" u where u."tenantId" = $1 and u.id = x."targetId" and u."deletedAt" is null)
                            when 'TEAM' then (select name from "Team" where "tenantId" = $1 and id::text = x."targetId")
                            else (select name from "SalesGroup" where "tenantId" = $1 and id = x."targetId") end) order by x.kind, x."targetId")
               from "InternalTicketCategoryTarget" x where x."tenantId" = $1 and x."categoryId" = c.id), '[]'::json) as targets,
            coalesce((select json_agg(json_build_object('id', u.id, 'name', ${nameSql}, 'role', p.role) order by lower(${nameSql}))
               from "InternalTicketCategoryPerson" p join "User" u on u.id = p."userId" and u."deletedAt" is null where p."tenantId" = $1 and p."categoryId" = c.id), '[]'::json) as people
       from "InternalTicketCategory" c where c."tenantId" = $1 and ($2::text is null or c.id = $2) order by c."position", lower(c.name)`,
    [tenantId, id], client);
  return rows.map(({ people, targets, ...row }) => {
    const of = (role: string) => people.filter((person: any) => person.role === role).map((person: any) => ({ id: person.id, name: person.name }));
    // A person or team that was deleted stays out of the list; saving the category drops it.
    return { ...read(row), tickets: row.tickets, openTickets: row.openTickets, targets: targets.filter((entry: any) => entry.name), named: of("NAMED"), approvers: of("APPROVER") };
  });
}

/** Refuses people, teams and lead fields that aren't this workspace's. */
async function assertOwnChoices(tenantId: string, input: ReturnType<typeof categoryInputSchema.parse>, client: Queryable) {
  const ids = (kind: TargetKind) => input.targets.filter((entry) => entry.kind === kind).map((entry) => entry.targetId);
  const userIds = [...new Set([...ids("USER"), ...input.namedUserIds, ...input.approverIds])];
  const found = await queryOne<{ users: number; teams: number; groups: number }>(
    `select (select count(*)::int from "User" u where u."tenantId" = $1 and u.id = any($2::text[]) and u."deletedAt" is null and ${NOT_PARTNER}) as users,
            (select count(*)::int from "Team" where "tenantId" = $1 and id::text = any($3::text[])) as teams,
            (select count(*)::int from "SalesGroup" where "tenantId" = $1 and id = any($4::text[])) as groups`,
    [tenantId, userIds, ids("TEAM"), ids("GROUP")], client);
  if (found?.users !== userIds.length || found.teams !== new Set(ids("TEAM")).size || found.groups !== new Set(ids("GROUP")).size) throw new TicketError("Someone or a team you chose isn't in this workspace any more. Reload the page and try again.");
  const known = new Set((await ticketLeadFields(tenantId, client)).map((field) => field.key));
  const unknown = [...input.config.leadCardFields, ...input.config.questions.map((question) => question.leadField).filter((field): field is string => !!field)].find((field) => !known.has(field));
  if (unknown) throw new TicketError("One of the lead details you chose doesn't exist any more. Reload the page and try again.");
}

export async function saveTicketCategory(user: TicketUser, id: string | null, value: CategoryInput | unknown): Promise<SettingsCategory> {
  const tenantId = await settingsUser(user);
  await ensureTicketSetup(user, tenantId);
  const parsed = categoryInputSchema.safeParse(cleanInput(value));
  if (!parsed.success) throw ticketInputError(parsed.error);
  const input = parsed.data;
  return inTransaction(user, tenantId, async (tx) => {
    const before = id ? (await settingsCategories(tenantId, id, tx))[0] : null;
    if (id && !before) throw new TicketError("This category doesn't exist any more.", 404);
    if (id) await query(`select id from "InternalTicketCategory" where "tenantId" = $1 and id = $2 for no key update`, [tenantId, id], tx);
    await assertOwnChoices(tenantId, input, tx);
    if (await queryOne(`select id from "InternalTicketCategory" where "tenantId" = $1 and lower(name) = lower($2) and id <> $3`, [tenantId, input.name, id ?? ""], tx)) throw new TicketError("There is already a category with this name.", 400, { name: "There is already a category with this name." });
    const categoryId = id ?? randomUUID();
    await query(
      `insert into "InternalTicketCategory" (id, "tenantId", name, description, "position", "isActive", "visibility", "config", "createdBy")
       values ($1, $2, $3, $4, (select coalesce(max("position") + 1, 0) from "InternalTicketCategory" where "tenantId" = $2), $5, $6, $7, $8)
       on conflict (id) do update set name = excluded.name, description = excluded.description, "isActive" = excluded."isActive", "visibility" = excluded."visibility", "config" = excluded."config", "updatedAt" = now()
       returning id`,
      [categoryId, tenantId, input.name, input.description || null, input.isActive, input.visibility, jsonbParam(input.config), actorUserId(user)], tx);
    await query(`delete from "InternalTicketCategoryTarget" where "tenantId" = $1 and "categoryId" = $2 returning id`, [tenantId, categoryId], tx);
    for (const entry of new Map(input.targets.map((one) => [`${one.kind}:${one.targetId}`, one])).values()) {
      await query(`insert into "InternalTicketCategoryTarget" (id, "tenantId", "categoryId", kind, "targetId", weight) values ($1,$2,$3,$4,$5,$6) returning id`, [randomUUID(), tenantId, categoryId, entry.kind, entry.targetId, entry.weight], tx);
    }
    await query(`delete from "InternalTicketCategoryPerson" where "tenantId" = $1 and "categoryId" = $2 returning id`, [tenantId, categoryId], tx);
    for (const [role, people] of [["NAMED", input.namedUserIds], ["APPROVER", input.approverIds]] as const) {
      for (const userId of new Set(people)) await query(`insert into "InternalTicketCategoryPerson" (id, "tenantId", "categoryId", "userId", role) values ($1,$2,$3,$4,$5) returning id`, [randomUUID(), tenantId, categoryId, userId, role], tx);
    }
    // Stricter takes its tickets along; more open is for new tickets only.
    if (before && VISIBILITY_STRICTNESS[input.visibility] > VISIBILITY_STRICTNESS[before.visibility]) {
      const looser = (Object.keys(VISIBILITY_STRICTNESS) as TicketVisibility[]).filter((entry) => VISIBILITY_STRICTNESS[entry] < VISIBILITY_STRICTNESS[input.visibility]);
      await query(`update "InternalTicket" set "visibility" = $3 where "tenantId" = $1 and "categoryId" = $2 and "visibility" = any($4::text[]) returning id`, [tenantId, categoryId, input.visibility, looser], tx);
    }
    const after = (await settingsCategories(tenantId, categoryId, tx))[0];
    // Who may open private tickets is recorded by name in the change log.
    await createAuditLog({ ...user, tenantId } as any, before ? "UPDATE" : "CREATE", "INTERNAL_TICKET_CATEGORY", categoryId, before ? forLog(before) : null, forLog(after), null, tx);
    return after;
  });
}
const forLog = ({ tickets: _tickets, openTickets: _open, named, approvers, targets, ...rest }: SettingsCategory) => ({
  ...rest, named: named.map((person) => person.name), approvers: approvers.map((person) => person.name), sharedOutTo: targets.map((entry) => entry.name),
});

/** A category with tickets can't be deleted, only switched off: its tickets need it. */
export async function deleteTicketCategory(user: TicketUser, id: string) {
  const tenantId = await settingsUser(user);
  await inTransaction(user, tenantId, async (tx) => {
    const before = (await settingsCategories(tenantId, id, tx))[0];
    if (!before) throw new TicketError("This category doesn't exist any more.", 404);
    if (before.tickets) throw new TicketError(`${before.name} has ${before.tickets === 1 ? "1 ticket" : `${before.tickets} tickets`}, so it can't be deleted. Switch it off instead: nobody can raise a new one in it.`, 409);
    await query(`delete from "InternalTicketCategory" where "tenantId" = $1 and id = $2 returning id`, [tenantId, id], tx);
    await createAuditLog({ ...user, tenantId } as any, "DELETE", "INTERNAL_TICKET_CATEGORY", id, forLog(before), null, null, tx);
  });
}

export async function orderTicketCategories(user: TicketUser, ids: unknown) {
  const tenantId = await settingsUser(user);
  if (!Array.isArray(ids) || ids.length > 500 || ids.some((id) => typeof id !== "string")) throw new TicketError("Send the categories in their new order.");
  await query(`update "InternalTicketCategory" c set "position" = n.at - 1 from unnest($2::text[]) with ordinality as n(id, at) where c."tenantId" = $1 and c.id = n.id returning c.id`, [tenantId, ids]);
}

export async function saveTicketWorkingHours(user: TicketUser, value: unknown): Promise<WorkingHours> {
  const tenantId = await settingsUser(user);
  await ensureTicketSetup(user, tenantId);
  const parsed = workingHoursSchema.safeParse(value);
  if (!parsed.success) throw ticketInputError(parsed.error);
  const { hours: before } = await ticketWorkingHours(tenantId);
  const { workingDays, dayStart, dayEnd, holidays } = parsed.data;
  await query(`update "InternalTicketSettings" set "workingDays" = $2, "dayStart" = $3, "dayEnd" = $4, holidays = $5, "updatedBy" = $6, "updatedAt" = now() where "tenantId" = $1 returning "tenantId"`,
    [tenantId, workingDays, dayStart, dayEnd, jsonbParam(holidays), user.id]);
  await createAuditLog({ ...user, tenantId } as any, "UPDATE", "INTERNAL_TICKET_HOURS", tenantId, before, parsed.data, null).catch(() => undefined);
  return parsed.data;
}
