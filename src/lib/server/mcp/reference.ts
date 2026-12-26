import { query } from "@/lib/db/query";
import { listCustomFieldDefinitions, type CustomFieldObject } from "@/lib/repositories/custom-field-values-postgres";
import { listLeadStatusesForTenant } from "@/lib/repositories/lead-statuses-postgres";
import type { McpCaller } from "@/lib/server/mcp/access";

// The workspace's own lists (people, teams, courses, statuses, custom fields) for AI apps. Only the columns
// an answer may use are read here: a person's email, phone and role never leave the database.

type User = McpCaller["user"];

export async function readLeadStatuses(user: User) {
  const rows = await listLeadStatusesForTenant({ id: user.id, tenantId: user.tenantId });
  return rows.map((row) => ({ key: row.key, label: row.label, category: row.category }));
}

export type Colleague = { id: string; name: string | null; teamId: string | null; team: string | null };

/** People who can work in this workspace now. Partner logins aren't colleagues and are left out. */
export function readColleagues(user: User): Promise<Colleague[]> {
  return query<Colleague>(
    `select u.id, nullif(btrim(u.name), '') as name, t.id::text as "teamId", t.name as team
       from "User" u left join "Team" t on t.id = u."teamId" and t."tenantId" = u."tenantId"
       left join "Role" r on r.id = u."roleId"
      where u."tenantId" = $1 and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and u."deletedAt" is null and coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true'
      order by lower(u.name) nulls last, u.id`, [user.tenantId]);
}

export function readTeams(user: User) {
  return query<{ id: string; name: string; leaderId: string | null }>(
    `select id::text as id, name, "leadId"::text as "leaderId" from "Team" where "tenantId" = $1 and "isActive" = true order by lower(name), id`, [user.tenantId]);
}

/** Custom fields in use: the ones every type shares, plus the given type's own. */
export function readCustomFields(user: User, object: CustomFieldObject, typeId: string | null) {
  return listCustomFieldDefinitions(user.tenantId, object, typeId);
}

// --- The course catalogue. Days are read as text: a date column has no time zone to shift it by. ---

export type CatalogueProgram = { id: string; name: string; level: string | null; durationMonths: number | null; description: string | null; universityId: string; university: string; city: string | null; country: string | null };

export function readPrograms(user: User): Promise<CatalogueProgram[]> {
  return query<CatalogueProgram>(
    `select p.id, p.name, p.level, p."durationMonths", p.description, u.id as "universityId", u.name as university, u.city, u.country
       from "Program" p join "University" u on u.id = p."universityId" and u."tenantId" = p."tenantId"
      where p."tenantId" = $1 and p."isActive" and u."isActive" order by lower(u.name), p."order", lower(p.name), p.id`, [user.tenantId]);
}

export async function readProgramDetails(user: User, programId: string) {
  const values = [user.tenantId, programId];
  const [courses, intakes, fees] = await Promise.all([
    query<{ id: string; name: string; code: string | null; description: string | null }>(
      `select id, name, code, description from "Course" where "tenantId" = $1 and "programId" = $2 and "isActive" order by "order", lower(name), id`, values),
    query<{ id: string; name: string; startDate: string | null; endDate: string | null; applicationDeadline: string | null; seats: number | null }>(
      `select id, name, "startDate"::text as "startDate", "endDate"::text as "endDate", "applicationDeadline"::text as "applicationDeadline", capacity as seats
         from "Intake" where "tenantId" = $1 and "programId" = $2 and "isActive" order by "startDate" nulls last, lower(name), id`, values),
    query<{ id: string; name: string; intakeId: string | null; currency: string | null; applicationFee: number | null; admissionFee: number | null; tuitionFeeTotal: number | null }>(
      `select id, name, "intakeId", currency, "applicationFee"::float8 as "applicationFee", "admissionFee"::float8 as "admissionFee", "tuitionFeeTotal"::float8 as "tuitionFeeTotal"
         from "FeePlan" where "tenantId" = $1 and "programId" = $2 and "isActive" order by "createdAt", id`, values),
  ]);
  return { courses, intakes, fees };
}
