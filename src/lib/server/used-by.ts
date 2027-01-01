import { query, queryOne } from "@/lib/db/query";
import { assertMayChangeSavedViewById, isSavedViewAdmin } from "@/lib/repositories/views-postgres";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { usedBy, type DeletableThing, type UsedBy, type UseKind } from "@/lib/used-by";

// What is set up with a team, a playbook, an app … asked before an admin deletes it. An automation
// whose playbook or app is gone skips that step without a word, so the window says it first. It only
// tells; what the database itself refuses to delete is still refused.

const THINGS: Record<DeletableThing, { sql: string; pattern?: (value: string) => string }> = {
  team: { sql: `select id as value from "Team" where "tenantId"::text = $1 and id::text = $2` },
  salesGroup: { sql: `select id as value from "SalesGroup" where "tenantId"::text = $1 and id::text = $2` },
  permissionTemplate: { sql: `select id as value from "PermissionTemplate" where "tenantId"::text = $1 and id::text = $2` },
  callScript: { sql: `select id as value from "CallScript" where "tenantId" = $1 and id = $2` },
  outcomeGroup: { sql: `select id as value from "DispositionGroup" where "tenantId" = $1 and id = $2` },
  outcome: { sql: `select id as value from "DispositionOutcome" where "tenantId" = $1 and id = $2` },
  playbook: { sql: `select id as value from "TaskPlaybook" where "tenantId" = $1 and id = $2` },
  activityType: { sql: `select id as value from "ActivityType" where "tenantId" = $1 and id = $2` },
  integration: { sql: `select id as value from "ExternalIntegration" where "tenantId" = $1 and id = $2` },
  // A text writes a snippet by its key.
  snippet: { sql: `select key as value from "MarketingSnippet" where "tenantId" = $1 and id = $2`, pattern: (key) => `\\{\\{\\s*snippet:${key}\\s*\\}\\}` },
  // Asked with the installation's id; a setup names the app.
  app: { sql: `select "appId" as value from "TenantAppInstall" where "tenantId" = $1 and id = $2` },
};

// $1 = the workspace, $2 = the person asking. Each row's whole content is searched, so a setting added
// later is found too. Left out: what is over, deleted or in the archive. The name is null when only its
// owner may see it.
const OWN_NAME = (alias: string, name: string, hidden: string) => `case when ${hidden} then null else ${alias}.${name} end`;
export const SETUPS: Array<[UseKind, string]> = [
  ["person", `select t.name, jsonb_build_array(t."permissionTemplateId", (select string_agg(m."teamId"::text, ' ') from "TeamMember" m where m."tenantId"::text = t."tenantId" and m."userId" = t.id),
      (select string_agg(g."groupId"::text, ' ') from "SalesGroupMember" g where g."tenantId"::text = t."tenantId" and g."userId" = t.id))::text as text from "User" t where t."tenantId" = $1 and t."deletedAt" is null and t.status <> 'INACTIVE'`],
  ["role", `select t.name, to_jsonb(t."permissionTemplateId")::text as text from "Role" t where t."tenantId" = $1`],
  ["salesGroup", `select t.name, to_jsonb(t."permissionTemplateId")::text as text from "SalesGroup" t where t."tenantId" = $1`],
  ["team", `select t.name, to_jsonb(t."defaultSalesGroupId")::text as text from "Team" t where t."tenantId"::text = $1`],
  ["agent", `select t.name, to_jsonb(t."permissionTemplateId")::text as text from "McpAgent" t where t."tenantId"::text = $1 and t."isActive"`],
  ["automation", `select t.name, concat_ws(' ', t.trigger, t.steps, t.workflow, t.draft) as text from "AutomationV2" t
      where t."tenantId" = $1 and t."deletedAt" is null and not exists (select 1 from "MarketingJourney" j where j."tenantId" = t."tenantId" and j."automationId" = t.id)`],
  ["journey", `select t.name, concat_ws(' ', to_jsonb(t), a.trigger, a.steps, a.workflow, a.draft) as text from "MarketingJourney" t
      left join "AutomationV2" a on a."tenantId" = t."tenantId" and a.id = t."automationId" where t."tenantId" = $1 and t.status <> 'ARCHIVED'`],
  ["campaign", `select t.name, concat_ws(' ', to_jsonb(t), d.definition, (select string_agg(to_jsonb(s)::text, ' ') from "MarketingCampaignStep" s where s."tenantId"::text = t."tenantId" and s."campaignId"::text = t.id)) as text from "MarketingCampaign" t
      left join lateral (select definition from "MarketingCampaignAudienceDefinition" d where d."tenantId"::text = t."tenantId" and d."campaignId"::text = t.id order by d."createdAt" desc limit 1) d on true
      where t."tenantId" = $1 and t.status not in ('COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED')`],
  ["callCampaign", `select t.name, to_jsonb(t)::text as text from "CallCampaign" t where t."tenantId" = $1 and t.status <> 'COMPLETED'`],
  ["form", `select t.name, to_jsonb(t)::text as text from "Form" t where t."tenantId" = $1 and t."deletedAt" is null`],
  ["list", `select t.name, t.filters::text as text from "LeadList" t where t."tenantId"::text = $1`],
  ["view", `select ${OWN_NAME("t", "name", `not coalesce(t."isPublic", false) and t."createdBy" is distinct from $2`)} as name, t.config::text as text from "CustomReport" t
      where t."tenantId" = $1 and t."chartType" = 'SAVED_VIEW' and t."deletedAt" is null and not coalesce(t."isArchived", false)`],
  ["report", `select t.name, concat_ws(' ', t.config, t.draft) as text from "CustomReport" t
      where t."tenantId" = $1 and t."chartType" is distinct from 'SAVED_VIEW' and t."deletedAt" is null and not coalesce(t."isArchived", false)`],
  ["dashboardCard", `select ${OWN_NAME("t", "title", `t.visibility = 'PRIVATE' and t."userId" is distinct from $2`)} as name, concat_ws(' ', t."sharedWithTeamId", t.config) as text from "DashboardWidget" t where t."tenantId" = $1`],
  ["metric", `select t.name, to_jsonb(t)::text as text from "Metric" t where t."tenantId" = $1`],
  ["target", `select t.name, concat_ws(' ', d.definition, (select string_agg(n."subjectId"::text, ' ') from "TargetNumber" n where n."tenantId" = t."tenantId" and n."targetId" = t.id)) as text from "Target" t
      left join lateral (select definition from "TargetDefinition" d where d."tenantId" = t."tenantId" and d."targetId" = t.id order by d."createdAt" desc limit 1) d on true
      where t."tenantId"::text = $1 and t."archivedAt" is null`],
  ["template", `select t.name, concat_ws(' ', t.subject, t.body, t."htmlBody", t."textBody", t."designJson", t.metadata) as text from "CommunicationTemplate" t where t."tenantId" = $1 and t."isActive"`],
  ["whatsappNumber", `select coalesce(nullif(t."verifiedName", ''), t."displayPhone") as name, concat_ws(' ', t."teamIds", t."defaultForTeamIds") as text from "WhatsAppNumber" t where t."tenantId"::text = $1 and t."isActive"`],
  ["assignmentRule", `select t.name, concat_ws(' ', t."targetGroupId", (select string_agg(c.value::text, ' ') from "DistributionCondition" c where c."tenantId" = t."tenantId" and c."ruleId" = t.id)) as text
      from "AssignmentRule" t where t."tenantId" = $1 and t."deletedAt" is null`],
  ["recommendedAction", `select t.name, to_jsonb(t)::text as text from "NextBestActionRule" t where t."tenantId" = $1 and t."deletedAt" is null`],
  ["pointsRule", `select t.name, to_jsonb(t)::text as text from "GamificationRule" t where t."tenantId" = $1 and t."deletedAt" is null`],
  ["voiceBot", `select t.name, concat_ws(' ', t."activityTypeId", t.config) as text from "VoiceBot" t where t."tenantId" = $1 and t."archivedAt" is null`],
  ["leadSource", `select t.name, t.settings::text as text from "CaptureSource" t where t."tenantId" = $1 and t."archivedAt" is null`],
  ["firstCallRule", `select t.name, concat_ws(' ', t."opportunityTypeId", t.settings, t.conditions) as text from "FirstCallRule" t where t."tenantId" = $1`],
  ["bookingPage", `select t.name, concat_ws(' ', t."teamId", t.settings) as text from "BookingPage" t where t."tenantId" = $1`],
  ["ticketCategory", `select t.name, (select string_agg(x."targetId", ' ') from "InternalTicketCategoryTarget" x where x."tenantId" = t."tenantId" and x."categoryId" = t.id) as text from "InternalTicketCategory" t where t."tenantId" = $1`],
];

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export async function getUsedByForTenant(user: { id: string; tenantId?: string | null }, thing: DeletableThing, id: string): Promise<UsedBy> {
  const tenantId = requireTenantId(user);
  const row = await queryOne<{ value: string }>(THINGS[thing].sql, [tenantId, id]);
  if (!row) throw new Error("THING_NOT_FOUND");
  const pattern = (THINGS[thing].pattern ?? ((value: string) => value))(escaped(String(row.value)));
  return usedBy(await setupsThatName(tenantId, user.id, pattern, SETUPS));
}

// What reads a view each time it runs or is opened.
const VIEW_READERS: UseKind[] = ["automation", "journey", "campaign", "callCampaign", "report", "dashboardCard", "pointsRule"];

/** What reads this view, for its owner or an admin. Only an admin is told the names: an owner may not be allowed to see a campaign. */
export async function getViewUsedByForTenant(user: Parameters<typeof assertMayChangeSavedViewById>[0], id: string): Promise<UsedBy> {
  const tenantId = requireTenantId(user);
  await assertMayChangeSavedViewById(user, id);
  const uses = usedBy(await setupsThatName(tenantId, user.id, escaped(id), SETUPS.filter(([kind]) => VIEW_READERS.includes(kind))));
  return isSavedViewAdmin(user) ? uses : uses.map((use) => ({ ...use, names: [] }));
}

async function setupsThatName(tenantId: string, userId: string, pattern: string, setups: typeof SETUPS) {
  const found = new Map<UseKind, Array<string | null>>();
  for (const [kind, sql] of setups) {
    const rows = await query<{ name: string | null }>(`select name from (${sql}) s where text ~ $3 and $2::text is not null order by name nulls last`, [tenantId, userId, pattern]);
    if (rows.length) found.set(kind, rows.map((item) => item.name));
  }
  return found;
}
