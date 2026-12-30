import { DESIGN_RECORDS, type DesignOperator, type DesignRecords } from "@/lib/designed-report";
import { query } from "@/lib/db/query";
import { humanizeEnum } from "@/lib/display/status";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { choicesOf, OPERATORS } from "@/lib/server/designed-reports/check";
import { datasetStatus } from "@/lib/report-datasets";
import { closedReason, fieldCatalog, type FieldType } from "@/lib/server/designed-reports/fields";
import { nameLists } from "@/lib/server/designed-reports/names";
import { isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { workspaceDay } from "@/lib/server/reports/period";

// What the target window offers: names of statuses, stages, types, outcomes and badges, and for a custom target
// the fields of the records it counts.

export type Choice = { id: string; label: string };
export type TargetChoices = { statuses: Choice[]; stages: Choice[]; opportunityTypes: Choice[]; outcomes: Choice[]; badges: Choice[]; /** The kinds of record a custom target can count here. */ records: DesignRecords[]; rewards: boolean; today: string };

export async function targetChoices(user: any): Promise<TargetChoices> {
  const names = nameLists(user);
  const tenantId = user.tenantId as string;
  const [statuses, stages, types, outcomes, badges, rewards, timeZone] = await Promise.all([
    names("leadStatus"), names("stage"), names("opportunityType"),
    query<Choice>(`select id::text as id, name as label from "DispositionOutcome" where "tenantId" = $1 order by lower(name)`, [tenantId]),
    query<Choice>(`select id, name as label from "Badge" where "tenantId" = $1 order by lower(name)`, [tenantId]),
    isFeatureEnabledForTenant(tenantId, "gamificationEnabled"), getTenantTimeZone(tenantId),
  ]);
  return { statuses: statuses.options, stages: stages.options, opportunityTypes: types.options, outcomes, badges, records: DESIGN_RECORDS.filter((kind) => datasetStatus(user, kind) === "open"), rewards, today: workspaceDay(new Date(), timeZone) };
}

export type TargetField = { key: string; label: string; type: FieldType; operators: DesignOperator[]; options: Choice[] | null; /** Can decide the week or month. */ date: boolean; /** Can be added up. */ number: boolean };

export async function targetFields(user: any, records: DesignRecords): Promise<TargetField[]> {
  const names = nameLists(user);
  const { fields, custom } = await fieldCatalog(user.tenantId, records);
  const list: TargetField[] = [];
  for (const field of fields.values()) {
    if (closedReason(user, field)) continue;
    const filter = field.uses.includes("filter");
    const number = field.uses.includes("measure") && ["number", "money", "minutes"].includes(field.type);
    if (!filter && !number) continue;
    const codes = field.names ? null : field.codes ?? choicesOf(custom.get(field.key)?.options);
    list.push({
      key: field.key, label: field.label, type: field.type, operators: filter ? OPERATORS[field.type] ?? [] : [],
      options: field.names ? (await names(field.names)).options : codes?.length ? codes.map((code) => ({ id: code, label: field.codes ? humanizeEnum(code) : code })) : null,
      date: field.type === "date" && !field.join, number,
    });
  }
  return list;
}
