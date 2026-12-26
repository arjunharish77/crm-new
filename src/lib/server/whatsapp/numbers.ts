import { z } from "zod";
import type { Queryable } from "@/lib/db/query";
import { createAuditLog } from "@/lib/server/crm";
import { inTenant, isPartnerLogin, requireWhatsApp, WhatsAppError, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { defaultNumberFor, idList, mayStartFrom, numbersFor, templateOnNumber, type NumberPerson, type NumberRule } from "@/lib/whatsapp/blanks";

// Our WhatsApp numbers: who may start a chat from each one, each team's default number (W16), and which
// templates a number may send (W14). The rules are in src/lib/whatsapp/blanks.ts. Reading a chat follows
// its lead and replying in a chat that exists is never held to a team: only starting a new chat and
// choosing a number are.

export type NumberRow = NumberRule & { connectionId: string; phone: string; name: string | null };

/** Who a person is to the number rules: an admin uses every number, a partner login keeps its own rule (W7). */
export const numberPerson = (user: WhatsAppUser): NumberPerson => ({
  isAdmin: user.isTenantAdmin === true || user.isPlatformAdmin === true, isPartner: isPartnerLogin(user), teamId: user.teamId ? String(user.teamId) : null,
});

/** The numbers that can send now (active, on a connected account): the workspace's default first. */
export async function activeNumbers(tx: Queryable, tenantId: string): Promise<NumberRow[]> {
  const rows = (await tx.query<{ id: string; connectionId: string; phone: string; name: string | null; isDefault: boolean; teamIds: unknown; defaultForTeamIds: unknown }>(
    `select n.id, n."connectionId", n."displayPhone" as phone, n."verifiedName" as name, n."isDefault", n."teamIds", n."defaultForTeamIds"
       from public."WhatsAppNumber" n join public."WhatsAppConnection" c on c.id = n."connectionId" and c."tenantId" = n."tenantId" and c.status = 'ACTIVE'
      where n."tenantId" = $1 and n."isActive" order by n."isDefault" desc, n."createdAt", n."displayPhone"`, [tenantId])).rows;
  return rows.map((row) => ({ ...row, teamIds: idList(row.teamIds), defaultForTeamIds: idList(row.defaultForTeamIds) ?? [] }));
}

/** The numbers this person may start a chat from, the one their new chats start from first. */
export async function numbersForPerson(tx: Queryable, user: WhatsAppUser, tenantId: string): Promise<NumberRow[]> {
  const person = numberPerson(user);
  const all = await activeNumbers(tx, tenantId);
  const first = defaultNumberFor(person, all);
  return numbersFor(person, all).sort((a, b) => Number(b.id === first) - Number(a.id === first));
}

/**
 * The number a new chat starts from. With a chosen number: that one, when it can send and this person's
 * team may use it. Without: their team's default, else the workspace's (W16).
 */
export async function numberForNewChat(tx: Queryable, user: WhatsAppUser, tenantId: string, numberId: string | null): Promise<string> {
  const person = numberPerson(user);
  const all = await activeNumbers(tx, tenantId);
  if (!numberId) {
    const standard = defaultNumberFor(person, all);
    if (!standard) throw new WhatsAppError(all.length ? "NUMBER_NOT_FOR_TEAM" : "NO_NUMBER");
    return standard;
  }
  const chosen = all.find((number) => number.id === numberId);
  if (!chosen) throw new WhatsAppError("NO_NUMBER");
  if (!mayStartFrom(person, chosen)) throw new WhatsAppError("NUMBER_NOT_FOR_TEAM");
  return chosen.id;
}

const ids = z.array(z.string().min(1).max(100)).max(500);
const numberChange = z.object({ teamIds: ids.nullable().optional(), defaultForTeamIds: ids.optional() }).strict();
const templatesChange = z.object({ templateIds: ids }).strict();
const parse = <T>(schema: z.ZodType<T>, input: unknown): T => {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new WhatsAppError("REQUEST_INVALID");
  return parsed.data;
};

/** The workspace's teams, for the settings screen. */
export async function listTeams(tx: Queryable, tenantId: string): Promise<Array<{ id: string; name: string }>> {
  return (await tx.query<{ id: string; name: string }>(`select id::text as id, name from "Team" where "tenantId" = $1 and coalesce("isActive", true) order by name, id`, [tenantId])).rows;
}

/**
 * Admins: which teams may start chats from a number (`teamIds`: null for everyone), and for which teams
 * it is the default number for new chats. A team has one default: naming it here takes it from the
 * number that had it. A team that may no longer use the number stops having it as its default.
 */
export async function updateNumber(user: WhatsAppUser, numberId: string, input: unknown) {
  const data = parse(numberChange, input);
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "admin");
    const row = (await tx.query<{ id: string; teamIds: unknown; defaultForTeamIds: unknown; isActive: boolean }>(
      `select id, "teamIds", "defaultForTeamIds", "isActive" from public."WhatsAppNumber" where "tenantId" = $1 and id = $2 for update`, [tenantId, numberId])).rows[0];
    if (!row || !row.isActive) throw new WhatsAppError("NOT_FOUND");
    const teamIds = data.teamIds === undefined ? idList(row.teamIds) : data.teamIds === null ? null : [...new Set(data.teamIds)];
    const asked = data.defaultForTeamIds === undefined ? idList(row.defaultForTeamIds) ?? [] : [...new Set(data.defaultForTeamIds)];
    const named = [...new Set([...(data.teamIds ?? []), ...(data.defaultForTeamIds ?? [])])];
    if (named.length) {
      const known = new Set((await tx.query<{ id: string }>(`select id::text as id from "Team" where "tenantId" = $1 and id::text = any($2::text[])`, [tenantId, named])).rows.map((team) => team.id));
      if (named.some((id) => !known.has(id))) throw new WhatsAppError("TEAM_NOT_FOUND");
    }
    // A team's default number is one that team may use.
    if (data.defaultForTeamIds !== undefined && teamIds && asked.some((id) => !teamIds.includes(id))) throw new WhatsAppError("TEAM_DEFAULT_NOT_ALLOWED");
    const defaults = teamIds ? asked.filter((id) => teamIds.includes(id)) : asked;
    await tx.query(`update public."WhatsAppNumber" set "teamIds" = $3::jsonb, "defaultForTeamIds" = $4::jsonb, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
      [tenantId, numberId, teamIds ? JSON.stringify(teamIds) : null, JSON.stringify(defaults)]);
    if (defaults.length) {
      await tx.query(
        `update public."WhatsAppNumber" n set "defaultForTeamIds" = coalesce((select jsonb_agg(x) from jsonb_array_elements_text(n."defaultForTeamIds") x where not (x = any($3::text[]))), '[]'::jsonb), "updatedAt" = now()
          where n."tenantId" = $1 and n.id <> $2 and exists (select 1 from jsonb_array_elements_text(n."defaultForTeamIds") x where x = any($3::text[]))`, [tenantId, numberId, defaults]);
    }
    await createAuditLog(user as never, "UPDATE", "WHATSAPP_NUMBER", numberId, { teamIds: idList(row.teamIds), defaultForTeamIds: idList(row.defaultForTeamIds) ?? [] }, { teamIds, defaultForTeamIds: defaults }, { teamIds, defaultForTeamIds: defaults }, tx as never);
    return { id: numberId, teamIds, defaultForTeamIds: defaults };
  });
}

/** What the "Templates of this number" window shows: every template of the number's account, and whether this number may send it. */
export async function numberTemplates(user: WhatsAppUser, numberId: string) {
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "admin");
    const number = (await tx.query<{ id: string; connectionId: string }>(`select id, "connectionId" from public."WhatsAppNumber" where "tenantId" = $1 and id = $2`, [tenantId, numberId])).rows[0];
    if (!number) throw new WhatsAppError("NOT_FOUND");
    const rows = (await tx.query<{ id: string; connectionId: string; name: string; language: string; status: string; category: string; numberIds: unknown }>(
      `select id, "connectionId", name, language, status, category, "numberIds" from public."WhatsAppTemplate" where "tenantId" = $1 and "connectionId" = $2 and status <> 'REMOVED' order by name, language`, [tenantId, number.connectionId])).rows;
    return { templates: rows.map((row) => ({ id: row.id, name: row.name, language: row.language, status: row.status, category: row.category, onNumber: templateOnNumber(row, number) })) };
  });
}

/**
 * Admins, from a number: the templates this number may send, several at once. `templateIds` is the
 * whole list for the number; templates of the account that aren't in it stop being usable on it.
 * A template that ends up on every number of its account goes back to "every number".
 */
export async function setNumberTemplates(user: WhatsAppUser, numberId: string, input: unknown) {
  const data = parse(templatesChange, input);
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "admin");
    const number = (await tx.query<{ id: string; connectionId: string }>(`select id, "connectionId" from public."WhatsAppNumber" where "tenantId" = $1 and id = $2 and "isActive"`, [tenantId, numberId])).rows[0];
    if (!number) throw new WhatsAppError("NOT_FOUND");
    const siblings = (await tx.query<{ id: string }>(`select id from public."WhatsAppNumber" where "tenantId" = $1 and "connectionId" = $2 and "isActive" order by "createdAt", id`, [tenantId, number.connectionId])).rows.map((row) => row.id);
    const rows = (await tx.query<{ id: string; connectionId: string; numberIds: unknown }>(
      `select id, "connectionId", "numberIds" from public."WhatsAppTemplate" where "tenantId" = $1 and "connectionId" = $2 and status <> 'REMOVED' for update`, [tenantId, number.connectionId])).rows;
    const wanted = new Set(data.templateIds);
    const known = new Set(rows.map((row) => row.id));
    if (data.templateIds.some((id) => !known.has(id))) throw new WhatsAppError("TEMPLATE_UNAVAILABLE");
    const added: string[] = [], removed: string[] = [];
    for (const row of rows) {
      const has = templateOnNumber(row, number), want = wanted.has(row.id);
      if (has === want) continue;
      const current = idList(row.numberIds) ?? siblings;
      const next = want ? [...new Set([...current, number.id])] : current.filter((id) => id !== number.id);
      const everywhere = siblings.every((id) => next.includes(id));
      await tx.query(`update public."WhatsAppTemplate" set "numberIds" = $3::jsonb, "updatedBy" = $4, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, row.id, everywhere ? null : JSON.stringify(next), user.id]);
      (want ? added : removed).push(row.id);
    }
    if (added.length || removed.length) await createAuditLog(user as never, "UPDATE", "WHATSAPP_NUMBER", numberId, null, null, { templatesAdded: added.slice(0, 200), templatesRemoved: removed.slice(0, 200) }, tx as never);
    return { added: added.length, removed: removed.length };
  });
}
