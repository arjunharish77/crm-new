import { query } from "@/lib/db/query";
import { idsInChange } from "@/lib/display/audit";
import { hideLeadInText, isFieldHidden, maskHistoryValue } from "@/lib/server/record-privacy";
import { withReadableHistory } from "@/lib/server/merged-fields";
import { closeLinkedColumns } from "@/lib/server/open-links";

// One page of the workspace audit log for the screens (UI review 23 Dec 2026, S5): who did what to
// which record, by name. Same access as listAuditLogsForTenant: workspace admins see everyone's
// entries, anyone else only their own, whatever person they ask for.

type AuditViewer = { id: string; tenantId: string | null; isTenantAdmin?: boolean | null; isPlatformAdmin?: boolean | null; role?: unknown; permissionTemplates?: any[] | null };

export type AuditPageFilters = {
  userId?: string;
  actions?: string[];
  entityTypes?: string[];
  reviewStatus?: string;
  flagged?: boolean;
  legalHold?: boolean;
  dateFrom?: string;
  /** Up to, not including. */
  dateBefore?: string;
  page?: number;
  pageSize?: number;
};

export const AUDIT_PAGE_MAX = 100;
/** Counting stops here, so a large log doesn't slow every page. */
export const AUDIT_COUNT_LIMIT = 10_000;
/** The pick lists come from the newest entries. */
const OPTION_SAMPLE = 20_000;

const NAME_KEYS = ["name", "title", "subject", "displayName", "label", "applicationNumber", "filename", "originalFilename", "fromEmail", "domain", "email"] as const;

function isAdmin(user: AuditViewer) {
  return !!(user.isTenantAdmin || user.isPlatformAdmin);
}

function snapshotText(row: { before: any; after: any; diff: any }, keys: readonly string[]): string | null {
  for (const source of [row.after, row.before, row.diff]) {
    if (!source || typeof source !== "object") continue;
    for (const key of keys) if (typeof source[key] === "string" && source[key].trim()) return source[key].trim();
  }
  return null;
}

function whereFor(user: AuditViewer, filters: AuditPageFilters) {
  const values: unknown[] = [];
  const add = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const clauses = [user.tenantId ? `a."tenantId" = ${add(user.tenantId)}` : `a."tenantId" is null`];
  const userId = isAdmin(user) ? filters.userId : user.id;
  if (userId) clauses.push(`a."userId" = ${add(userId)}`);
  if (filters.actions?.length) clauses.push(`a.action = any(${add(filters.actions)}::text[])`);
  if (filters.entityTypes?.length) clauses.push(`a."entityType" = any(${add(filters.entityTypes)}::text[])`);
  if (filters.reviewStatus) clauses.push(`a."reviewStatus" = ${add(filters.reviewStatus)}`);
  if (filters.flagged) clauses.push(`a.flagged = true`);
  if (filters.legalHold) clauses.push(`a."legalHold" = true`);
  if (filters.dateFrom) clauses.push(`a."createdAt" >= ${add(filters.dateFrom)}`);
  if (filters.dateBefore) clauses.push(`a."createdAt" < ${add(filters.dateBefore)}`);
  return { values, where: clauses.join(" and ") };
}

// The record's current name, for entries whose saved change has none (a list edit, a deleted rule).
// Admins only: anyone else sees the name saved with their own change.
const LOOKUP = (id: string, table: string, column = "name") => `(select r.${column}::text from "${table}" r where r.id = ${id} and r."tenantId" = p."tenantId")`;
const RECORD_NAME = `case upper(p."entityType")
    when 'LEAD' then ${LOOKUP(`p."entityId"`, "Lead")}
    when 'OPPORTUNITY' then ${LOOKUP(`p."entityId"`, "Opportunity", "title")}
    when 'CASE' then ${LOOKUP(`p."entityId"`, "Case", "subject")}
    when 'APPLICATION' then ${LOOKUP(`p."entityId"`, "Application", `"applicationNumber"`)}
    when 'TASK' then ${LOOKUP(`p."entityId"`, "Task", "title")}
    when 'FORM' then ${LOOKUP(`p."entityId"`, "Form")}
    when 'USER' then ${LOOKUP(`p."entityId"`, "User")}
    when 'USER_PERMISSIONS' then ${LOOKUP(`p."entityId"`, "User")}
    when 'AGENT_AVAILABILITY' then ${LOOKUP(`p."entityId"`, "User")}
    when 'MCP_ACCESS' then ${LOOKUP(`p."entityId"`, "User")}
    when 'MCP_AGENT' then ${LOOKUP(`p."entityId"`, "McpAgent")}
    when 'MCP_CONNECTION' then (select x.name from "McpConnection" c join "McpApp" x on x.id = c."appId" where c.id = p."entityId" and c."tenantId" = p."tenantId")
    when 'MCP_PROMPT' then ${LOOKUP(`p."entityId"`, "McpPrompt", "title")}
    when 'ROLE' then ${LOOKUP(`p."entityId"`, "Role")}
    when 'BADGE' then ${LOOKUP(`p."entityId"`, "Badge")}
    when 'CUSTOM_REPORT' then ${LOOKUP(`p."entityId"`, "CustomReport")}
    when 'COMMUNICATION_TEMPLATE' then ${LOOKUP(`p."entityId"`, "CommunicationTemplate")}
    when 'MARKETING_CAMPAIGN' then ${LOOKUP(`p."entityId"`, "MarketingCampaign")}
    when 'MARKETING_JOURNEY' then ${LOOKUP(`p."entityId"`, "MarketingJourney")}
    when 'CALL_SCRIPT' then ${LOOKUP(`p."entityId"`, "CallScript")}
    when 'CALL_CAMPAIGN' then ${LOOKUP(`p."entityId"`, "CallCampaign")}
    when 'PORTAL' then ${LOOKUP(`p."entityId"`, "Portal")}
    when 'PORTAL_FEE' then ${LOOKUP(`p."entityId"`, "PortalFee")}
    when 'PORTAL_CHARGE' then ${LOOKUP(`p."entityId"`, "PortalCharge")}
    when 'PORTAL_DISCOUNT' then ${LOOKUP(`p."entityId"`, "PortalDiscount")}
    when 'PORTAL_PAYMENT_CONNECTION' then ${LOOKUP(`p."entityId"`, "PortalPaymentConnection")}
    when 'VOICE_BOT' then ${LOOKUP(`p."entityId"`, "VoiceBot")}
    when 'TEAM' then (select t.name from "Team" t where t.id::text = p."entityId" and t."tenantId" = p."tenantId")
    when 'PERMISSION_TEMPLATE' then (select t.name from "PermissionTemplate" t where t.id::text = p."entityId" and t."tenantId" = p."tenantId")
    when 'LEAD_LIST' then (select l.name from "LeadList" l where l.id::text = p."entityId" and l."tenantId" = p."tenantId")
    else null end`;

const LEAD_ID = `coalesce(p.after->>'leadId', p.before->>'leadId', case when upper(coalesce(p.after->>'entityType', p.before->>'entityType')) = 'LEAD' then coalesce(p.after->>'entityId', p.before->>'entityId') end)`;

export async function listAuditLogPage(user: AuditViewer, filters: AuditPageFilters = {}) {
  const pageSize = Math.min(AUDIT_PAGE_MAX, Math.max(1, Math.trunc(filters.pageSize || 25)));
  const lastPage = Math.max(1, Math.ceil(AUDIT_COUNT_LIMIT / pageSize));
  const page = Math.min(lastPage, Math.max(1, Math.trunc(filters.page || 1)));
  const { values, where } = whereFor(user, filters);
  const admin = isAdmin(user);

  const [rows, counted] = await Promise.all([
    query<any>(
      `select p.*, person.name as "userName", person.email as "userEmail",
              reviewer.name as "reviewerName", reviewer.email as "reviewerEmail",
              lead_ref.id as "relatedLeadId", lead_ref.name as "relatedLeadName",
              (select l.name from "Lead" l where l."tenantId" = p."tenantId" and l.id = ${LEAD_ID}) as "aboutLead",
              ${admin ? RECORD_NAME : "null"} as "currentName"
       from (
         select a.id, a."tenantId", a.action, a."entityType", a."entityId", a.before, a.after, a.diff, a.metadata, a."createdAt",
                a."userId", a."reviewStatus", a."reviewerId", a."reviewedAt", a."reviewNote", a.flagged, a."flagReason", a."legalHold"
         from "AuditLog" a
         where ${where}
         order by a."createdAt" desc, a.id desc
         limit $${values.length + 1} offset $${values.length + 2}
       ) p
       left join "User" person on person.id = p."userId" and person."tenantId" = p."tenantId"
       left join "User" reviewer on reviewer.id = p."reviewerId" and reviewer."tenantId" = p."tenantId"
       left join "Lead" lead_ref on upper(p."entityType") <> 'LEAD' and lead_ref."tenantId" = p."tenantId" and lead_ref."deletedAt" is null and lead_ref.id = ${LEAD_ID}
       order by p."createdAt" desc, p.id desc`,
      [...values, pageSize, (page - 1) * pageSize],
    ),
    query<{ count: number }>(`select count(*)::int as count from (select 1 from "AuditLog" a where ${where} limit ${AUDIT_COUNT_LIMIT}) c`, values),
  ]);

  const total = Number(counted[0]?.count ?? 0);
  const result = {
    // Saved changes, and the names shown with them, follow the field rules (23 Dec 2026).
    // A lead this person can't open isn't linked in what they did, and named only through an opportunity of theirs (27 Dec 2026).
    data: (await closeLinkedColumns(user as any, (await withReadableHistory(user as any, rows)).map((row) => ({ ...row, leadId: row.relatedLeadId })), { leadLink: ["relatedLeadId"], lead: ["relatedLeadName"] })).map((raw) => {
      const typeId = raw.entityType === "OPPORTUNITY" ? raw.after?.opportunityTypeId ?? raw.before?.opportunityTypeId : raw.after?.typeId ?? raw.before?.typeId;
      const mask = (value: any) => maskHistoryValue(user as any, raw.entityType, value, typeId ?? undefined, raw.aboutLead);
      const recordModule = raw.entityType === "LEAD" ? "leads" : raw.entityType === "OPPORTUNITY" ? "opportunities" : null;
      const nameHidden = recordModule ? isFieldHidden(user as any, recordModule, recordModule === "leads" ? "name" : "title", typeId ?? undefined) : false;
      return {
        ...raw,
        before: mask(raw.before), after: mask(raw.after), diff: mask(raw.diff), metadata: mask(raw.metadata),
        currentName: nameHidden ? null : hideLeadInText(user as any, raw.currentName, raw.aboutLead),
        relatedLeadName: isFieldHidden(user as any, "leads", "name") ? null : raw.relatedLeadName,
      };
    }).map((row) => ({
      id: row.id as string,
      action: row.action as string,
      entityType: row.entityType as string,
      entityId: row.entityId as string,
      createdAt: row.createdAt,
      // A platform admin or a removed account has no user in this workspace.
      user: { id: row.userId as string, name: row.userName || row.userEmail || "Someone outside this workspace", email: row.userEmail ?? "" },
      recordName: snapshotText(row, NAME_KEYS) ?? (row.currentName as string | null) ?? null,
      leadId: (row.relatedLeadId as string | null) ?? null,
      leadName: (row.relatedLeadName as string | null) ?? null,
      changes: { before: row.before, after: row.after, diff: row.diff },
      metadata: row.metadata,
      reviewStatus: row.reviewStatus,
      reviewer: row.reviewerId ? { name: row.reviewerName || row.reviewerEmail || "A former user", email: row.reviewerEmail ?? "" } : null,
      reviewedAt: row.reviewedAt,
      reviewNote: row.reviewNote,
      flagged: !!row.flagged,
      flagReason: row.flagReason,
      legalHold: !!row.legalHold,
    })),
    total,
    totalIsCapped: total >= AUDIT_COUNT_LIMIT,
    page,
    pageSize,
  };
  if (!admin) return result;
  const names = await namesInChanges(user, result.data.map((entry) => entry.changes));
  return { ...result, data: result.data.map((entry) => ({ ...entry, names: Object.fromEntries([...idsInChange(entry.changes)].flatMap((id) => (names.has(id) ? [[id, names.get(id)!]] : []))) })) };
}

// What a saved change points at by ID: people and the parts of the workspace's setup, which every admin can see.
// Never a lead or another record: whether this person may see its name is a question of its own.
const NAMED_TABLES = ["User", "Team", "SalesGroup", "Role", "PermissionTemplate", "OpportunityType", "StageDefinition", "ActivityType", "CaseQueue", "CaseStatus", "CaseType", "CasePriority", "LeadList", "Program", "ApplicationStage"];
const IDS_AT_ONCE = 1_000;

async function namesInChanges(user: AuditViewer, changes: unknown[]): Promise<Map<string, string>> {
  const found = new Set<string>();
  for (const change of changes) idsInChange(change, found);
  const ids = [...found].slice(0, IDS_AT_ONCE);
  if (!ids.length || !user.tenantId) return new Map();
  const rows = await query<{ id: string; name: string | null }>(
    NAMED_TABLES.map((table) => `select id::text as id, name from "${table}" where "tenantId"::text = $1 and id::text = any($2::text[])`).join(" union all "),
    [user.tenantId, ids]);
  return new Map(rows.flatMap((row) => (row.name ? [[row.id, row.name] as [string, string]] : [])));
}

/**
 * The pick lists: people (admins only), and the actions and record types that appear in the log. Admins also get how
 * many days the log is kept (`keptForDays`, null for no end date), and nothing else of the retention settings.
 */
export async function listAuditLogOptions(user: AuditViewer) {
  const { values, where } = whereFor(user, {});
  const admin = isAdmin(user);
  const [used, people, kept] = await Promise.all([
    query<{ action: string; entityType: string }>(
      `select distinct s.action, s."entityType" from (
         select a.action, a."entityType" from "AuditLog" a where ${where} order by a."createdAt" desc limit ${OPTION_SAMPLE}
       ) s`,
      values,
    ),
    admin && user.tenantId
      ? query<{ id: string; name: string | null; email: string }>(`select id, name, email from "User" where "tenantId" = $1 order by name nulls last, email`, [user.tenantId])
      : Promise.resolve([]),
    admin && user.tenantId
      ? query<{ days: number | null }>(`select "auditLogRetentionDays" as days from "DataRetentionPolicy" where "tenantId" = $1`, [user.tenantId])
      : null,
  ]);
  return {
    people: people.map((person) => ({ id: person.id, name: person.name || person.email })),
    actions: [...new Set(used.map((row) => row.action))],
    entityTypes: [...new Set(used.map((row) => row.entityType))],
    ...(kept ? { keptForDays: kept[0]?.days ?? null } : {}),
  };
}
