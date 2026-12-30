import { query } from "@/lib/db/query";
import { humanizeEnum } from "@/lib/display/status";
import { leadStatusKey, listLeadStatusesForTenant } from "@/lib/repositories/lead-statuses-postgres";
import type { Names } from "@/lib/server/designed-reports/fields";
import { templateAllows } from "@/lib/template-actions";

// The workspace's own words for the ids a report counts by: stages, types, people, teams. `options` is what
// this person may choose from (a type their role can't see isn't offered); `label` names whatever is stored.

export type Option = { id: string; label: string };
export type NameList = { label(id: string): string; order(id: string): number; options: Option[] };

const UNKNOWN: Record<Names, string> = {
  leadStatus: "Unknown status", stage: "A stage that was deleted", opportunityType: "A type that was deleted", activityType: "A type that was deleted", caseStatus: "A status that was deleted",
  casePriority: "A priority that was deleted", caseQueue: "A queue that was deleted", caseType: "A type that was deleted",
  program: "A programme that was deleted", intake: "An intake that was deleted or renamed", course: "A course that was deleted or renamed", applicationStage: "A stage that was deleted or renamed", person: "Someone not in this workspace", team: "A team that was deleted",
};

const listOf = (kind: Names, rows: Option[], offered: Option[] = rows, unknown?: (id: string) => string): NameList => {
  const names = new Map(rows.map((row) => [row.id, row.label]));
  const places = new Map(rows.map((row, index) => [row.id, index]));
  return { label: (id) => names.get(id) ?? unknown?.(id) ?? UNKNOWN[kind], order: (id) => places.get(id) ?? rows.length, options: offered };
};

const simple = (table: "CaseStatus" | "CasePriority" | "CaseQueue" | "CaseType", order: string) => (tenantId: string) =>
  query<Option>(`select id, name as label from "${table}" where "tenantId" = $1 order by ${order}, lower(name)`, [tenantId]);
const SIMPLE = { caseStatus: simple("CaseStatus", '"order"'), casePriority: simple("CasePriority", "level"), caseQueue: simple("CaseQueue", "1"), caseType: simple("CaseType", '"order"') };

// Programmes each have stages, intakes and courses of their own, often with the same names: over all programmes one goes by its name.
const BY_NAME = {
  applicationStage: ["ApplicationStage", 'min(n."isWon"::int + 2 * (n."isClosed" and not n."isWon")::int), min(n."order")'], intake: ["Intake", 'max(n."startDate") nulls last'], course: ["Course", "1"],
} as const;
const byName = (kind: keyof typeof BY_NAME, tenantId: string) => query<Option>(`select btrim(n.name) as id, btrim(n.name) as label from "${BY_NAME[kind][0]}" n where n."tenantId" = $1 group by btrim(n.name) order by ${BY_NAME[kind][1]}, lower(btrim(n.name)), 1`, [tenantId]);

async function load(user: any, kind: Names): Promise<NameList> {
  const tenantId = user.tenantId as string;
  switch (kind) {
    case "leadStatus": {
      const rows = (await listLeadStatusesForTenant({ id: user.id, tenantId }, { includeInactive: true })).map((row) => ({ id: row.key, label: row.label }));
      return listOf(kind, rows, rows, (id) => humanizeEnum(id));
    }
    case "opportunityType": {
      const rows = await query<Option>(`select id, name as label from "OpportunityType" where "tenantId" = $1 order by lower(name), id`, [tenantId]);
      return listOf(kind, rows, rows.filter((row) => templateAllows(user, "opportunities", "view", row.id)));
    }
    case "activityType": {
      const rows = await query<Option>(`select id, name as label from "ActivityType" where "tenantId" = $1 order by "order", lower(name), id`, [tenantId]);
      return listOf(kind, rows, rows.filter((row) => templateAllows(user, "activities", "view", row.id)));
    }
    case "stage": {
      const rows = await query<{ id: string; name: string; typeId: string; type: string }>(
        `select s.id, s.name, t.id as "typeId", t.name as type from "StageDefinition" s join "OpportunityType" t on t.id = s."opportunityTypeId" and t."tenantId" = s."tenantId"
          where s."tenantId" = $1 order by lower(t.name), t.id, s."order", s.id`, [tenantId]);
      // Two types can both have a "New": then the type says which one.
      const used = new Map<string, number>();
      for (const row of rows) used.set(row.name.toLowerCase(), (used.get(row.name.toLowerCase()) ?? 0) + 1);
      const named = rows.map((row) => ({ id: row.id, typeId: row.typeId, label: used.get(row.name.toLowerCase())! > 1 ? `${row.name} (${row.type})` : row.name }));
      return listOf(kind, named, named.filter((row) => templateAllows(user, "opportunities", "view", row.typeId)).map(({ id, label }) => ({ id, label })));
    }
    case "program":
      // Two universities can both have a "BBA": then the university says which one.
      return listOf(kind, await query<Option>(
        `select p.id, p.name || case when count(*) over (partition by lower(p.name)) > 1 then ' (' || coalesce(u.name, '') || ')' else '' end as label
           from "Program" p left join "University" u on u.id = p."universityId" and u."tenantId" = p."tenantId" where p."tenantId" = $1 order by lower(p.name), lower(u.name), p.id`, [tenantId]));
    case "applicationStage": case "intake": case "course":
      return listOf(kind, await byName(kind, tenantId));
    case "person": {
      const rows = await query<Option & { offered: boolean }>(
        `select u.id, coalesce(nullif(btrim(u.name), ''), 'No name') as label,
                (coalesce(u.status, 'ACTIVE') = 'ACTIVE' and u."deletedAt" is null and coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true') as offered
           from "User" u left join "Role" r on r.id = u."roleId" where u."tenantId" = $1 order by lower(u.name) nulls last, u.id`, [tenantId]);
      return listOf(kind, rows, rows.filter((row) => row.offered).map(({ id, label }) => ({ id, label })));
    }
    case "team":
      return listOf(kind, await query<Option>(`select id::text as id, name as label from "Team" where "tenantId" = $1 order by lower(name), id`, [tenantId]));
    default:
      return listOf(kind, await SIMPLE[kind](tenantId));
  }
}

/** Reads each list once, when it is first asked for. */
export function nameLists(user: any) {
  const loaded = new Map<Names, Promise<NameList>>();
  return (kind: Names) => {
    let list = loaded.get(kind);
    if (!list) loaded.set(kind, (list = load(user, kind)));
    return list;
  };
}
export type NameLists = ReturnType<typeof nameLists>;

/** The id a design means: the id itself, or the name exactly as the workspace writes it. */
export function resolveOption(list: NameList, kind: Names, value: string): { id: string } | { problem: string } {
  const byId = list.options.find((option) => option.id === (kind === "leadStatus" ? leadStatusKey(value) : value));
  if (byId) return { id: byId.id };
  const wanted = value.trim().toLowerCase();
  const byName = list.options.filter((option) => option.label.toLowerCase() === wanted);
  if (byName.length === 1) return { id: byName[0].id };
  if (byName.length > 1) return { problem: `"${value}" is the name of ${byName.length}; use the id` };
  // The people of a workspace aren't listed to somebody who guessed a name.
  if (kind === "person") return { problem: `there is nobody called "${value}" here; use a full name or an id from list_users` };
  const offered = list.options.slice(0, 40).map((option) => option.label);
  return { problem: `there is no "${value}"${offered.length ? `. It can be: ${offered.join(", ")}${list.options.length > offered.length ? ", and more" : ""}` : ""}` };
}
