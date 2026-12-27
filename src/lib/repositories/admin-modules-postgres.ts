import { isPhoneCountry, isPhoneDisplayFormat, phoneCountry, PhoneValidationError, type CountryCode, type PhoneDisplayFormat } from "@/lib/phone";
import { randomUUID } from "crypto";
import { execute, query, queryOne, jsonbParam, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { writeAuditRow, type AuditWriter } from "@/lib/server/audit-write";
import { requireTenantId } from "@/lib/server/tenant-guard";

type TenantUser = {
  id: string;
  tenantId: string | null;
};

type GeneralSettings = {
  companyName: string;
  timezone: string;
  currency: string;
  language: string;
  dateFormat: string;
  defaultPhoneCountry: CountryCode;
  phoneDisplayFormat: PhoneDisplayFormat;
};

function asUuidOrNull(value: unknown) {
  const text = typeof value === "string" ? value : "";
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text) ? text : null;
}

function cleanPatch(input: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

async function insertReturning<T>(table: string, row: Record<string, unknown>, returning: string, client?: Queryable) {
  const columns = Object.keys(row);
  const values = columns.map((column) => row[column]);
  const result = await queryOne<T & Record<string, unknown>>(
    `insert into "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")}) returning ${returning}`,
    values,
    client,
  );
  if (!result) throw new Error(`${table.toUpperCase()}_INSERT_FAILED`);
  return result as T;
}

async function updateReturning<T>(
  table: string,
  patch: Record<string, unknown>,
  whereSql: string,
  whereValues: unknown[],
  returning: string,
  client?: Queryable,
) {
  const cleaned = cleanPatch(patch);
  const columns = Object.keys(cleaned);
  if (!columns.length) throw new Error(`${table.toUpperCase()}_EMPTY_UPDATE`);
  const values = columns.map((column) => cleaned[column]);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  const shiftedWhere = whereSql.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + values.length}`);
  const result = await queryOne<T & Record<string, unknown>>(
    `update "${table}" set ${assignments} ${shiftedWhere} returning ${returning}`,
    values.concat(whereValues),
    client,
  );
  if (!result) throw new Error(`${table.toUpperCase()}_NOT_FOUND`);
  return result as T;
}

async function usersById(tenantId: string, userIds: string[]) {
  if (!userIds.length) return new Map<string, any>();
  const users = await query<any>(
    'select id, name, email from "User" where "tenantId"::text = $1 and id::text = any($2::text[])',
    [tenantId, userIds.map(String)],
  );
  return new Map(users.map((user) => [user.id, user]));
}

// A team's people come from two lists (owner decision, 27 Dec 2026: show both): those whose main team it
// is ("User"."teamId", set on the user's account; it decides record access) and those added on the
// team's page ("TeamMember"). Main-team people first, then by name.
async function membersByTeam(tenantId: string, teamIds: string[]) {
  const byTeam = new Map<string, any[]>(teamIds.map((id) => [id, []]));
  if (!teamIds.length) return byTeam;
  const [listed, main] = await Promise.all([
    query<any>('select id, "teamId", "userId", role, "joinedAt" from "TeamMember" where "tenantId"::text = $1 and "teamId"::text = any($2::text[])', [tenantId, teamIds]),
    query<any>('select id, name, email, "teamId" from "User" where "tenantId"::text = $1 and "teamId"::text = any($2::text[]) and "deletedAt" is null', [tenantId, teamIds]),
  ]);
  const userMap = await usersById(tenantId, [...new Set(listed.map((member) => member.userId).filter(Boolean))]);
  const mainTeamOf = new Map(main.map((person) => [person.id, String(person.teamId)]));
  for (const member of listed) {
    const person = userMap.get(member.userId);
    if (person) byTeam.get(String(member.teamId))?.push({ ...member, user: person, isMainTeam: mainTeamOf.get(member.userId) === String(member.teamId), isListed: true });
  }
  for (const { teamId, ...person } of main) {
    const members = byTeam.get(String(teamId));
    if (members?.some((member) => member.userId === person.id)) continue;
    members?.push({ id: `main-${person.id}`, teamId, userId: person.id, role: null, joinedAt: null, user: person, isMainTeam: true, isListed: false });
  }
  for (const members of byTeam.values()) {
    members.sort((a, b) => Number(b.isMainTeam) - Number(a.isMainTeam) || String(a.user.name ?? "").localeCompare(String(b.user.name ?? "")));
  }
  return byTeam;
}

export async function listTeamsForTenant(user: TenantUser) {
  const tenantId = requireTenantId(user);
  const teams = await query<any>(
    'select id, name, description, "leadId", department, "workingHours", timezone, "isActive", "defaultRoleId", "defaultSalesGroupId", "createdAt", "updatedAt" from "Team" where "tenantId"::text = $1 order by "createdAt" desc',
    [tenantId],
  );
  const byTeam = await membersByTeam(tenantId, teams.map((team) => String(team.id)));

  return teams.map((team) => {
    const members = byTeam.get(String(team.id)) ?? [];
    return { ...team, members, memberCount: members.length, _count: { members: members.length } };
  });
}

// Gap checklist Module 17's "embedded analytics surfaces" sub-item ("partner/counselor/team
// mini dashboards") -- the previously-missing per-team detail page needs a single-team fetch,
// which didn't exist before (only the tenant-wide list did).
export async function getTeamForTenant(user: TenantUser, teamId: string) {
  const tenantId = requireTenantId(user);
  const team = await queryOne<any>(
    'select id, name, description, "leadId", department, "workingHours", timezone, "isActive", "defaultRoleId", "defaultSalesGroupId", "createdAt", "updatedAt" from "Team" where "tenantId"::text = $1 and id::text = $2 limit 1',
    [tenantId, teamId],
  );
  if (!team) return null;
  const members = (await membersByTeam(tenantId, [String(team.id)])).get(String(team.id)) ?? [];
  return { ...team, members, memberCount: members.length, _count: { members: members.length } };
}

export async function createTeamForTenant(user: TenantUser, input: Record<string, unknown>, client?: Queryable) {
  const tenantId = requireTenantId(user);
  const now = new Date().toISOString();
  const data = await insertReturning<any>("Team", {
    id: randomUUID(),
    tenantId,
    name: String(input.name ?? "").trim(),
    description: input.description ? String(input.description) : null,
    leadId: asUuidOrNull(input.leadId),
    department: input.department ? String(input.department) : null,
    workingHours: input.workingHours ?? null,
    timezone: input.timezone ? String(input.timezone) : "UTC",
    isActive: input.isActive !== false,
    defaultRoleId: input.defaultRoleId || null,
    defaultSalesGroupId: input.defaultSalesGroupId || null,
    createdAt: now,
    updatedAt: now,
  }, 'id, name, description, "leadId", department, "workingHours", timezone, "isActive", "defaultRoleId", "defaultSalesGroupId", "createdAt", "updatedAt"', client);
  return { ...data, memberCount: 0, _count: { members: 0 }, members: [] };
}

export async function updateTeamForTenant(user: TenantUser, id: string, input: Record<string, unknown>, client?: Queryable) {
  const tenantId = requireTenantId(user);
  const payload: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  for (const key of ["name", "description", "leadId", "department", "workingHours", "timezone", "isActive", "defaultRoleId", "defaultSalesGroupId"]) {
    if (key in input) payload[key] = input[key] || null;
  }
  if ("leadId" in payload) payload.leadId = asUuidOrNull(payload.leadId);
  return updateReturning<any>(
    "Team",
    payload,
    'where "tenantId"::text = $1 and id::text = $2',
    [tenantId, id],
    'id, name, description, "leadId", department, "workingHours", timezone, "isActive", "defaultRoleId", "defaultSalesGroupId", "createdAt", "updatedAt"',
    client,
  );
}

export async function deleteTeamForTenant(user: TenantUser, id: string, client?: Queryable) {
  const tenantId = requireTenantId(user);
  const remove = async (tx: Queryable) => {
    await tx.query('delete from "TeamMember" where "tenantId"::text = $1 and "teamId"::text = $2', [tenantId, id]);
    const deleted = await tx.query('delete from "Team" where "tenantId"::text = $1 and id::text = $2', [tenantId, id]);
    if (client && deleted.rowCount !== 1) throw new Error("TEAM_DELETE_NOT_PERSISTED");
  };
  if (client) await remove(client); else await withTransaction(user, remove);
}

export async function addTeamMemberForTenant(user: TenantUser, teamId: string, memberInput: { userId: string; role?: string }, client?: Queryable) {
  const tenantId = requireTenantId(user);
  // Both the team and the person must belong to this workspace (foreign keys alone don't check
  // that), and someone already on the team is a clear error rather than a unique-index failure.
  const add = async (tx: Queryable) => {
    const team = await queryOne<{ id: string }>('select id from "Team" where "tenantId"::text = $1 and id::text = $2', [tenantId, teamId], tx);
    if (!team) throw new Error("TEAM_NOT_FOUND");
    const person = await queryOne<{ id: string; name: string | null }>('select id, name from "User" where "tenantId"::text = $1 and id::text = $2', [tenantId, memberInput.userId], tx);
    if (!person) throw new Error("USER_NOT_FOUND");
    const existing = await queryOne<{ id: string }>('select id from "TeamMember" where "tenantId"::text = $1 and "teamId"::text = $2 and "userId"::text = $3', [tenantId, teamId, memberInput.userId], tx);
    if (existing) throw new Error("ALREADY_TEAM_MEMBER");
    const member = await insertReturning<any>("TeamMember", {
      id: randomUUID(),
      tenantId,
      teamId,
      userId: memberInput.userId,
      role: memberInput.role ?? "MEMBER",
      joinedAt: new Date().toISOString(),
    }, 'id, "teamId", "userId", role, "joinedAt"', tx);
    await writeAuditRow(user as AuditWriter, { action: "TEAM_MEMBER_ADDED", entityType: "TEAM_MEMBER", entityId: memberInput.userId, after: { name: person.name, teamId } }, tx);
    return member;
  };
  return client ? add(client) : withTransaction(user, add);
}

export async function removeTeamMemberForTenant(user: TenantUser, teamId: string, userId: string, client?: Queryable) {
  const tenantId = requireTenantId(user);
  const remove = async (tx: Queryable) => {
    const removed = await queryOne<{ name: string | null }>(
      `delete from "TeamMember" tm where tm."tenantId"::text = $1 and tm."teamId"::text = $2 and tm."userId"::text = $3
       returning (select u.name from "User" u where u.id = tm."userId" and u."tenantId" = tm."tenantId") as name`,
      [tenantId, teamId, userId], tx,
    );
    // Someone who wasn't on the team: nothing changed, so there is nothing to log.
    if (removed) await writeAuditRow(user as AuditWriter, { action: "TEAM_MEMBER_REMOVED", entityType: "TEAM_MEMBER", entityId: userId, before: { name: removed.name, teamId } }, tx);
  };
  if (client) await remove(client); else await withTransaction(user, remove);
}

export async function listSalesGroupsForTenant(user: TenantUser) {
  const tenantId = requireTenantId(user);
  const [groups, members] = await Promise.all([
    query<any>(
      'select id, name, description, "managerId", "permissionTemplateId", "isActive", "createdAt", "updatedAt" from "SalesGroup" where "tenantId" = $1 order by "createdAt" desc',
      [tenantId],
    ),
    query<any>('select id, "groupId", "userId", role, "joinedAt" from "SalesGroupMember" where "tenantId" = $1', [tenantId]),
  ]);
  const userMap = await usersById(tenantId, [...new Set(members.map((member) => member.userId).filter(Boolean))]);

  return groups.map((group) => {
    const groupMembers = members
      .filter((member) => member.groupId === group.id)
      .map((member) => ({ ...member, user: userMap.get(member.userId) ?? null }))
      .filter((member) => member.user);
    return { ...group, members: groupMembers, _count: { members: groupMembers.length } };
  });
}

// The routing lists (territories, skills, ...) are jsonb; a bare array would be sent as a Postgres
// array literal, so they go through jsonbParam.
const SALES_GROUP_LIST_COLUMNS = new Set(["territories", "zipCodes", "states", "countries", "skills", "languages", "productLines"]);
function jsonbListOrNull(value: unknown) {
  return value === undefined || value === null ? null : jsonbParam(value);
}

export async function createSalesGroupForTenant(user: TenantUser, input: Record<string, unknown>) {
  const tenantId = requireTenantId(user);
  const now = new Date().toISOString();
  return insertReturning<any>("SalesGroup", {
    id: randomUUID(),
    tenantId,
    name: String(input.name ?? "").trim(),
    description: input.description ? String(input.description) : null,
    managerId: input.managerId ? String(input.managerId) : null,
    permissionTemplateId: asUuidOrNull(input.permissionTemplateId),
    territories: jsonbListOrNull(input.territories),
    zipCodes: jsonbListOrNull(input.zipCodes),
    states: jsonbListOrNull(input.states),
    countries: jsonbListOrNull(input.countries),
    skills: jsonbListOrNull(input.skills),
    languages: jsonbListOrNull(input.languages),
    productLines: jsonbListOrNull(input.productLines),
    maxLeadsPerMember: Number(input.maxLeadsPerMember ?? 50),
    workingHours: input.workingHours ?? null,
    timezone: input.timezone ? String(input.timezone) : "UTC",
    isActive: input.isActive !== false,
    createdAt: now,
    updatedAt: now,
  }, 'id, name, description, "managerId", "permissionTemplateId", "isActive", "createdAt", "updatedAt"');
}

export async function updateSalesGroupForTenant(user: TenantUser, id: string, input: Record<string, unknown>) {
  const tenantId = requireTenantId(user);
  const payload: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  for (const key of [
    "name",
    "description",
    "managerId",
    "permissionTemplateId",
    "territories",
    "zipCodes",
    "states",
    "countries",
    "skills",
    "languages",
    "productLines",
    "workingHours",
    "timezone",
    "isActive",
  ]) {
    if (key in input) payload[key] = key === "permissionTemplateId" ? asUuidOrNull(input[key]) : SALES_GROUP_LIST_COLUMNS.has(key) ? jsonbListOrNull(input[key]) : input[key];
  }
  if ("maxLeadsPerMember" in input) payload.maxLeadsPerMember = Number(input.maxLeadsPerMember ?? 50);
  return updateReturning<any>("SalesGroup", payload, 'where "tenantId" = $1 and id = $2', [tenantId, id], 'id, name, description, "managerId", "permissionTemplateId", "isActive", "createdAt", "updatedAt"');
}

export async function deleteSalesGroupForTenant(user: TenantUser, id: string) {
  const tenantId = requireTenantId(user);
  await execute('delete from "SalesGroup" where "tenantId" = $1 and id = $2', [tenantId, id]);
}

export async function addSalesGroupMemberForTenant(
  user: TenantUser,
  groupId: string,
  memberInput: { userId: string; role?: string },
) {
  const tenantId = requireTenantId(user);
  return insertReturning<any>("SalesGroupMember", {
    id: randomUUID(),
    groupId,
    userId: memberInput.userId,
    tenantId,
    role: memberInput.role ?? "MEMBER",
    joinedAt: new Date().toISOString(),
  }, 'id, "groupId", "userId", role, "joinedAt"');
}

export async function removeSalesGroupMemberForTenant(user: TenantUser, groupId: string, userId: string) {
  const tenantId = requireTenantId(user);
  await execute('delete from "SalesGroupMember" where "tenantId" = $1 and "groupId" = $2 and "userId" = $3', [tenantId, groupId, userId]);
}

function getGeneralSettingsFromFeatureFlags(featureFlags: unknown): Omit<GeneralSettings, "companyName"> {
  const settings =
    featureFlags &&
    typeof featureFlags === "object" &&
    !Array.isArray(featureFlags) &&
    "generalSettings" in featureFlags &&
    featureFlags.generalSettings &&
    typeof featureFlags.generalSettings === "object" &&
    !Array.isArray(featureFlags.generalSettings)
      ? (featureFlags.generalSettings as Record<string, unknown>)
      : {};

  return {
    timezone: typeof settings.timezone === "string" && settings.timezone.trim() ? settings.timezone : "Asia/Kolkata",
    currency: typeof settings.currency === "string" ? settings.currency : "INR",
    // No translations exist yet; English only until they do.
    language: "en",
    dateFormat: "dd/MM/yyyy",
    defaultPhoneCountry: phoneCountry(settings.defaultPhoneCountry),
    phoneDisplayFormat: isPhoneDisplayFormat(settings.phoneDisplayFormat) ? settings.phoneDisplayFormat : "DASHED",
  };
}

export async function getGeneralSettingsForTenant(user: TenantUser): Promise<GeneralSettings> {
  const tenantId = requireTenantId(user);
  const [tenant, config] = await Promise.all([
    queryOne<{ name: string }>('select name from "Tenant" where id = $1 limit 1', [tenantId]),
    queryOne<{ featureFlags: Record<string, unknown> | null }>('select "featureFlags" from "TenantConfig" where "tenantId" = $1 limit 1', [tenantId]),
  ]);
  return { companyName: tenant?.name ?? "", ...getGeneralSettingsFromFeatureFlags(config?.featureFlags) };
}

export async function updateGeneralSettingsForTenant(user: TenantUser, input: Record<string, unknown>) {
  const tenantId = requireTenantId(user);
  const now = new Date().toISOString();
  const tenantName = String(input.companyName ?? "").trim();
  const existingConfig = await queryOne<{ id: string; featureFlags: Record<string, unknown> | null }>(
    'select id, "featureFlags" from "TenantConfig" where "tenantId" = $1 limit 1',
    [tenantId],
  );
  const featureFlags =
    existingConfig?.featureFlags && typeof existingConfig.featureFlags === "object" && !Array.isArray(existingConfig.featureFlags)
      ? { ...existingConfig.featureFlags }
      : {};
  if (input.defaultPhoneCountry !== undefined && !isPhoneCountry(input.defaultPhoneCountry)) throw new PhoneValidationError("Select a valid default phone country.");
  if (input.phoneDisplayFormat !== undefined && !isPhoneDisplayFormat(input.phoneDisplayFormat)) throw new PhoneValidationError("Select a valid phone display format.");
  const previousGeneral = getGeneralSettingsFromFeatureFlags(featureFlags);
  featureFlags.generalSettings = {
    timezone: typeof input.timezone === "string" && input.timezone.trim() ? input.timezone : "Asia/Kolkata",
    currency: String(input.currency ?? "INR"),
    language: "en",
    dateFormat: "dd/MM/yyyy",
    defaultPhoneCountry: input.defaultPhoneCountry ?? previousGeneral.defaultPhoneCountry,
    phoneDisplayFormat: input.phoneDisplayFormat ?? previousGeneral.phoneDisplayFormat,
  };

  await withTransaction(user, async (tx) => {
    if (tenantName) {
      await tx.query('update "Tenant" set name = $1, "updatedAt" = $2 where id = $3', [tenantName, now, tenantId]);
    }
    if (existingConfig?.id) {
      await tx.query('update "TenantConfig" set "featureFlags" = $1 where "tenantId" = $2 and id = $3', [
        featureFlags,
        tenantId,
        existingConfig.id,
      ]);
    } else {
      await tx.query('insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)', [
        randomUUID(),
        tenantId,
        featureFlags,
      ]);
    }
  });

  return getGeneralSettingsForTenant(user);
}
