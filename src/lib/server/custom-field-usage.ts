import { query, queryOne } from "@/lib/db/query";
import { namesField, permissionsNameField, recordOf, type FieldUsage, type NamedField } from "@/lib/custom-field-usage";
import { usedBy, type UseKind } from "@/lib/used-by";
import { requireTenantId } from "@/lib/server/tenant-guard";

// Where a custom field is used, asked before an admin deletes it. Deleting is still allowed: this
// only tells. Everything that is set up in the workspace and can name a field is looked at; what is
// over (a finished campaign), deleted or in the archive isn't. A person's own list columns aren't
// either: a column of a deleted field simply isn't shown.

type Row = { name: string | null; record?: string | null; text: string | null };
type Source = { kind: UseKind; sql: string; bare?: boolean };

// $1 = the workspace, $2 = a pattern with the key or the field's id, $3 = the person asking. Each
// gives the name (null when only its owner may see it), what records it is about when that is
// known, and what it holds; `namesField` then decides.
const SOURCES: Source[] = [
  { kind: "form", sql: `select t.name, null as record, concat_ws(' ', t.fields, t.config, t.draft) as text from "Form" t where t."tenantId" = $1 and t."deletedAt" is null` },
  { kind: "automation", bare: true, sql: `select t.name, null as record, concat_ws(' ', t.trigger, t.steps, t.workflow, t.draft) as text from "AutomationV2" t
      where t."tenantId" = $1 and t."deletedAt" is null and not exists (select 1 from "MarketingJourney" j where j."tenantId" = t."tenantId" and j."automationId" = t.id)` },
  { kind: "journey", bare: true, sql: `select t.name, null as record, concat_ws(' ', t."audienceConfig", a.trigger, a.steps, a.workflow, a.draft) as text from "MarketingJourney" t
      left join "AutomationV2" a on a."tenantId" = t."tenantId" and a.id = t."automationId" where t."tenantId" = $1 and t.status <> 'ARCHIVED'` },
  { kind: "list", sql: `select t.name, 'LEAD' as record, t.filters::text as text from "LeadList" t where t."tenantId"::text = $1` },
  { kind: "report", sql: `select t.name, null as record, concat_ws(' ', t.config, t.draft) as text from "CustomReport" t
      where t."tenantId" = $1 and t."deletedAt" is null and not coalesce(t."isArchived", false) and t."chartType" is distinct from 'SAVED_VIEW'` },
  { kind: "dashboardCard", sql: `select case when t.visibility = 'PRIVATE' and t."userId" is distinct from $3 then null else t.title end as name, null as record, t.config::text as text from "DashboardWidget" t where t."tenantId" = $1` },
  { kind: "metric", bare: true, sql: `select t.name, null as record, concat_ws(' ', t.filters, to_json(t."groupByField"), to_json(t."aggregateField")) as text from "Metric" t where t."tenantId" = $1` },
  { kind: "target", sql: `select t.name, null as record, d.definition::text as text from "Target" t
      join lateral (select definition from "TargetDefinition" d where d."tenantId" = t."tenantId" and d."targetId" = t.id order by d."createdAt" desc limit 1) d on true
      where t."tenantId"::text = $1 and t."archivedAt" is null` },
  { kind: "campaign", sql: `select t.name, null as record, concat_ws(' ', t.subject, t.body, t."audienceConfig", t.tokens, t."abTest", d.definition) as text from "MarketingCampaign" t
      left join lateral (select definition from "MarketingCampaignAudienceDefinition" d where d."tenantId"::text = t."tenantId"::text and d."campaignId"::text = t.id::text order by d."createdAt" desc limit 1) d on true
      where t."tenantId" = $1 and t.status not in ('COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED')` },
  { kind: "callCampaign", sql: `select t.name, t.module as record, t."audienceConfig"::text as text from "CallCampaign" t where t."tenantId" = $1 and t.status <> 'COMPLETED'` },
  { kind: "template", sql: `select t.name, null as record, concat_ws(' ', t.subject, t.body, t."htmlBody", t."textBody", t."variableSchema", t.metadata) as text from "CommunicationTemplate" t where t."tenantId" = $1 and t."isActive"` },
  { kind: "whatsappTemplate", sql: `select t.name, null as record, t.variables::text as text from "WhatsAppTemplate" t where t."tenantId"::text = $1 and not coalesce(t."isHidden", false)` },
  { kind: "stage", sql: `select concat_ws(' › ', ot.name, t.name) as name, 'OPPORTUNITY' as record, t.rules::text as text from "StageDefinition" t
      left join "OpportunityType" ot on ot."tenantId" = t."tenantId" and ot.id = t."opportunityTypeId" where t."tenantId" = $1 and t."archivedAt" is null` },
  { kind: "stage", sql: `select concat_ws(' › ', p.name, t.name) as name, 'APPLICATION' as record, t."requiredFieldIds"::text as text from "ApplicationStage" t
      left join "Program" p on p."tenantId" = t."tenantId" and p.id = t."programId" where t."tenantId" = $1` },
  { kind: "outcome", sql: `select t.label as name, t."targetEntity" as record, t."targetField" as text from "DispositionField" t where t."tenantId" = $1 and t."isActive"` },
  { kind: "assignmentRule", bare: true, sql: `select t.name, t."entityType" as record, concat_ws(' ', to_json(t."territoryField"), (select string_agg(to_json(c.field)::text, ' ') from "DistributionCondition" c where c."tenantId" = t."tenantId" and c."ruleId" = t.id)) as text
      from "AssignmentRule" t where t."tenantId" = $1 and t."deletedAt" is null` },
  { kind: "scoringRule", bare: true, sql: `select t.name, 'LEAD' as record, t."fieldKey" as text from "LeadScoringRule" t where t."tenantId" = $1 and t."deletedAt" is null` },
  { kind: "recommendedAction", bare: true, sql: `select t.name, null as record, concat_ws(' ', t."eligibilityConditions", t."actionConfig") as text from "NextBestActionRule" t where t."tenantId" = $1 and t."deletedAt" is null` },
  { kind: "exportRule", bare: true, sql: `select t."fieldKey" as name, t."moduleName" as record, t."fieldKey" as text from "ExportSensitiveFieldRule" t where t."tenantId" = $1` },
  { kind: "importTemplate", bare: true, sql: `select t.name, t.module as record, t.mapping::text as text from "ImportTemplate" t where t."tenantId" = $1 and t."deletedAt" is null` },
  { kind: "exportTemplate", bare: true, sql: `select t.name, t."moduleName" as record, concat_ws(' ', t.filters, t.columns) as text from "ExportTemplate" t where t."tenantId" = $1 and t."deletedAt" is null` },
  { kind: "integration", sql: `select t.name, null as record, concat_ws(' ', t."endpointUrl", t.config) as text from "ExternalIntegration" t where t."tenantId" = $1` },
  { kind: "voiceBot", sql: `select t.name, null as record, t.config::text as text from "VoiceBot" t where t."tenantId" = $1 and t."archivedAt" is null` },
  // Questions whose answers go to it (the draft and the live and test versions), and the fields people see.
  { kind: "portal", sql: `select t.name, null as record, concat_ws(' ', t.draft, t.settings, v.documents) as text from "Portal" t
      left join lateral (select string_agg(v.document::text, ' ') as documents from "PortalVersion" v where v."tenantId" = t."tenantId" and v.id in (t."liveVersionId", t."stagingVersionId")) v on true where t."tenantId" = $1 and t.status <> 'ARCHIVED'` },
  { kind: "captureRules", sql: `select 'Leads' as name, 'LEAD' as record, (t.settings -> 'lead')::text as text from "CaptureSetting" t where t."tenantId" = $1
      union all select ot.name, 'OPPORTUNITY', o.value::text from "CaptureSetting" t cross join lateral jsonb_each(coalesce(t.settings -> 'opportunity', '{}'::jsonb)) o
        join "OpportunityType" ot on ot."tenantId" = t."tenantId" and ot.id = o.key where t."tenantId" = $1` },
  { kind: "firstCallRule", bare: true, sql: `select t.name, t.module as record, t.conditions::text as text from "FirstCallRule" t where t."tenantId" = $1` },
  { kind: "leadSource", sql: `select t.name, null as record, t.settings::text as text from "CaptureSource" t where t."tenantId" = $1 and t."archivedAt" is null` },
  // The details of a lead a ticket shows, and the ones its questions start with.
  { kind: "ticketCategory", bare: true, sql: `select t.name, 'LEAD' as record, concat_ws(' ', jsonb_path_query_array(t.config, '$.leadCardFields'), jsonb_path_query_array(t.config, '$.questions[*].leadField')) as text from "InternalTicketCategory" t where t."tenantId" = $1` },
];

// The lists of fields an admin chose for the record pages and the call outcome window.
const LAYOUT_PARTS = [
  ["leadDetails", "Lead details", "LEAD"], ["opportunityDetails", "Opportunity details", "OPPORTUNITY"],
  ["dispositionLead", "Call outcome window", "LEAD"], ["dispositionOpportunity", "Call outcome window", "OPPORTUNITY"],
] as const;

const TABLES = { LEAD: "Lead", OPPORTUNITY: "Opportunity", ACTIVITY: "Activity", APPLICATION: "Application" } as const;

const patternOf = (field: NamedField) => [field.key, field.id].map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");

export async function getCustomFieldUsageForTenant(user: { id: string; tenantId?: string | null }, id: string): Promise<FieldUsage> {
  const tenantId = requireTenantId(user);
  const row = await queryOne<{ id: string; key: string; objectId: string; object: string }>(
    `select fd.id, fd.key, fd."objectId", od.name as object from "FieldDefinition" fd join "ObjectDefinition" od on od."tenantId" = fd."tenantId" and od.id = fd."objectId"
      where fd."tenantId" = $1 and fd.id = $2 and fd."isCustom" = true and fd."deletedAt" is null`, [tenantId, id]);
  const record = recordOf(row?.object);
  if (!row || !record) throw new Error("CUSTOM_FIELD_NOT_FOUND");
  const field: NamedField = { id: row.id, key: row.key, record };

  const found = new Map<UseKind, Array<string | null>>();
  const add = (kind: UseKind, name: string | null) => found.set(kind, [...(found.get(kind) ?? []), name]);

  for (const source of SOURCES) {
    const rows = await query<Row>(
      `select name, record, text from (${source.sql}) s where s.text ~ $2 and ($3::text is not null) order by name nulls last`,
      [tenantId, patternOf(field), user.id]);
    for (const item of rows) if (namesField(item.text, field, { record: item.record, bare: source.bare })) add(source.kind, item.name);
  }

  // A view is several tabs, each on its own records. Somebody else's private view counts without its name.
  const views = await query<{ name: string; shown: boolean; config: any }>(
    `select name, coalesce("isPublic", false) or "createdBy" = $3 as shown, config from "CustomReport"
      where "tenantId" = $1 and "chartType" = 'SAVED_VIEW' and "deletedAt" is null and not coalesce("isArchived", false) and config::text ~ $2 order by name`,
    [tenantId, patternOf(field), user.id]);
  for (const view of views) {
    const { tabs, ...rest } = view.config ?? {};
    const parts = Array.isArray(tabs) && tabs.length ? tabs : [rest];
    if (parts.some((tab: any) => namesField(JSON.stringify(tab), field, { record: tab?.module ?? rest.module }))) add("view", view.shown ? view.name : null);
  }

  for (const table of ["PermissionTemplate", "Role"] as const) {
    const rows = await query<{ name: string; fields: unknown }>(
      `select name, permissions -> 'fieldPermissions' as fields from "${table}" where "tenantId"::text = $1 and jsonb_typeof(permissions -> 'fieldPermissions') = 'object' order by name`, [tenantId]);
    for (const item of rows) if (permissionsNameField(item.fields, field)) add(table === "Role" ? "role" : "permissionTemplate", item.name);
  }

  const children = await query<{ label: string }>(
    `select fd.label from "FieldDependencyRule" d join "FieldDefinition" fd on fd."tenantId" = d."tenantId" and fd.id = d."targetFieldId" and fd."deletedAt" is null
      where d."tenantId" = $1 and d."sourceFieldId" = $2 order by fd.label`, [tenantId, id]);
  for (const child of children) add("dependentField", child.label);

  const layout = await queryOne<{ layout: Record<string, unknown> | null }>(`select "featureFlags" -> 'recordLayout' as layout from "TenantConfig" where "tenantId" = $1`, [tenantId]);
  for (const [part, name, about] of LAYOUT_PARTS) if (namesField(JSON.stringify(layout?.layout?.[part] ?? null), field, { record: about })) add("layout", name);

  const [values, twin] = await Promise.all([
    queryOne<{ count: number }>(
      `select count(*)::int as count from "CustomFieldValue" v
        where v."tenantId" = $1 and v."fieldDefinitionId" = $2
          and (nullif(v."valueString", '') is not null or v."valueNumber" is not null or v."valueBoolean" is not null or v."valueDate" is not null or coalesce(jsonb_typeof(v."valueJson"), 'null') <> 'null')
          and exists (select 1 from "${TABLES[record]}" r where r."tenantId" = $1 and r.id = v."recordId"${record === "APPLICATION" ? "" : ' and r."deletedAt" is null'})`, [tenantId, id]),
    queryOne(`select 1 from "FieldDefinition" where "tenantId" = $1 and key = $2 and id <> $3 and "isCustom" = true and "deletedAt" is null limit 1`, [tenantId, row.key, id]),
  ]);

  return {
    records: values?.count ?? 0,
    sharedKey: !!twin,
    uses: usedBy(found),
  };
}
