import { runWithTenantContext } from "@/lib/db/tenant-context";
import type { Queryable } from "@/lib/db/query";
import { UnsupportedFilterError } from "@/lib/query-filters";
import { toServerQuery } from "@/components/views/smart-view-server-query";
import { buildLeadWhere, countLeadAudienceForTenant, listLeadAudiencePageForTenant } from "@/lib/repositories/leads-postgres";
import { buildWhere as buildOpportunityWhere, countOpportunityAudienceForTenant, listOpportunityAudienceIdsForTenant } from "@/lib/repositories/opportunities-postgres";
import { listCustomFieldDefinitions } from "@/lib/repositories/custom-field-values-postgres";
import { fieldPermissionMap } from "@/lib/server/field-permissions";
import { normalizeRecipientForHash } from "@/lib/server/comm-suppression";
import { loadEffectivePurposes } from "@/lib/server/comm-preferences";
import { checkRecipientEligibility, type ConsentDecisionFact, type EligibilityDecision, type SuppressionReason } from "@/lib/communication-preferences/eligibility";
import type { ConsentPurpose } from "@/lib/communication-preferences/purposes";
import { buildTemplateFieldCatalogue, findTemplateField } from "@/lib/communication-templates/fields";
import { extractTemplateTokens, templateVariableListSchema } from "@/lib/communication-templates/variables";
import {
  legacyTokenFields,
  parseFilterAst,
  recordHidesField,
  recordModuleForSource,
  type AudienceFieldRef,
  type AudienceRecordModule,
  type AudienceSource,
  type FieldAccessMap,
  type FilterAst,
  type PermissionModule,
} from "@/lib/communication-audiences/definition";
import { entitySubjects, type AudienceCandidate, type EntityRef, type NormalizedAddress } from "@/lib/communication-audiences/dedupe";

// Communications P3 WP-3D: the audience's record reads and the bulk eligibility facts. Shared by the
// definition/preview service (communication-audiences.ts) and the expansion jobs
// (communication-audience-expansion.ts).
//
// Record reads reuse the CRM's own audience paths, so filters, @me/@myteam tokens, custom fields, phone
// normalisation, record scope (OWN/TEAM/ALL + shares) and the strict "a condition the server can't apply
// stops the send" rule are exactly the leads/opportunities lists' (leads-postgres.ts
// listLeadAudiencePageForTenant / countLeadAudienceForTenant, opportunities-postgres.ts
// listOpportunityAudienceIdsForTenant). Those functions use the ambient query path, so a job runs them
// inside runWithTenantContext for the execution owner (row-security scoped when ENFORCE_TENANT_RLS=true).
//
// The eligibility facts are WP-H's (comm-preferences.ts loadRecipientEligibilityFacts) read in bulk for a
// whole chunk: suppressions, the recipient registry, its links and the consent state, then the same pure
// checkRecipientEligibility. Subject keys are WP-H's: "r:<recipientId>" and "e:<TYPE>:<id>".
// Owner decision 14 Dec 2026 (do-not-contact flags): the Do not Email fact is read here too, in bulk: an
// address is refused DO_NOT_EMAIL (recorded under the OPTED_OUT exclusion reason) when the lead of ANY
// record sharing it (a lead, or an opportunity's linked lead) has Do not Email, or the person unsubscribed
// the address through a preference link. Purposes and recorded consent no longer refuse anyone.

export type AudienceUser = {
  id: string;
  tenantId?: string | null;
  roleId?: string | null;
  teamId?: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  isPartner?: boolean | null;
  isImpersonating?: boolean | null;
  impersonatedBy?: string | null;
  role?: { permissions?: unknown } | string | null;
  permissionTemplates?: Array<{ permissions?: unknown }> | null;
};

/** The repository functions' user shape (tenantId required, role permissions as `any`). */
type RepositoryUser = Parameters<typeof listLeadAudiencePageForTenant>[0];
function repoUser(user: AudienceUser): RepositoryUser {
  return { ...user, tenantId: user.tenantId ?? null } as RepositoryUser;
}

export function fieldAccessFor(user: AudienceUser): FieldAccessMap {
  return { leads: fieldPermissionMap(user as never, "leads"), opportunities: fieldPermissionMap(user as never, "opportunities") };
}

/** Normalises with P1's recipient-hash (comm-suppression.ts): the hash every Communications table uses. */
export function normalizeAddress(raw: unknown): NormalizedAddress | null {
  const recipient = normalizeRecipientForHash(raw);
  return recipient ? { normalized: recipient.normalized, hash: recipient.hash } : null;
}

// ---------------------------------------------------------------------------------------------
// Source resolution (frozen at submit)
// ---------------------------------------------------------------------------------------------
export class AudienceSourceError extends Error {
  constructor(readonly code: "AUDIENCE_SOURCE_NOT_FOUND" | "AUDIENCE_SOURCE_UNSUPPORTED", readonly field?: string) {
    super(code);
    this.name = "AudienceSourceError";
  }
}

export type ResolvedSource = { module: AudienceRecordModule; filters: FilterAst | null; staticListId: string | null };

/** The frozen filters of a source: a smart list's or saved view's filters copied, or the campaign's own. */
export async function resolveSource(tx: Queryable, tenantId: string, source: AudienceSource): Promise<ResolvedSource> {
  const recordModule = recordModuleForSource(source);
  if (source.type === "FILTER" || source.type === "OPPORTUNITY") return { module: recordModule, filters: source.filters, staticListId: null };
  if (source.type === "LEAD_LIST") {
    const list = (await tx.query<{ id: string; type: string; filters: unknown }>(
      `select id::text as id, type, filters from "LeadList" where "tenantId" = $1 and id::text = $2 limit 1`, [tenantId, source.leadListId])).rows[0];
    if (!list) throw new AudienceSourceError("AUDIENCE_SOURCE_NOT_FOUND");
    if (list.type !== "SMART") return { module: recordModule, filters: null, staticListId: list.id };
    const filters = parseFilterAst(list.filters);
    if (!filters) throw new AudienceSourceError("AUDIENCE_SOURCE_UNSUPPORTED");
    return { module: recordModule, filters, staticListId: null };
  }
  const view = (await tx.query<{ config: any }>(
    `select config from "CustomReport" where "tenantId" = $1 and id = $2 and "chartType" = 'SAVED_VIEW' and "deletedAt" is null limit 1`,
    [tenantId, source.savedViewId])).rows[0];
  if (!view) throw new AudienceSourceError("AUDIENCE_SOURCE_NOT_FOUND");
  const want = recordModule === "OPPORTUNITY" ? "OPPORTUNITIES" : "LEADS";
  const tabs: any[] = Array.isArray(view.config?.tabs) ? view.config.tabs : [];
  // No fallback to another module's tab: that would match the wrong records (marketing-journeys.ts).
  const tab = tabs.find(item => String(item?.module ?? "").toUpperCase() === want);
  if (!tab) throw new AudienceSourceError("AUDIENCE_SOURCE_UNSUPPORTED", want);
  const translated = toServerQuery(want, tab.filters);
  if (!translated.ok) throw new AudienceSourceError("AUDIENCE_SOURCE_UNSUPPORTED", translated.field);
  const filters = parseFilterAst(translated.group ? [translated.group] : []);
  if (!filters) throw new AudienceSourceError("AUDIENCE_SOURCE_UNSUPPORTED");
  return { module: recordModule, filters, staticListId: null };
}

/** True while the source the definition was frozen from still exists (a list or view can be deleted). */
export async function sourceStillExists(tx: Queryable, tenantId: string, source: AudienceSource): Promise<boolean> {
  if (source.type === "LEAD_LIST") return !!(await tx.query(`select 1 from "LeadList" where "tenantId" = $1 and id::text = $2`, [tenantId, source.leadListId])).rowCount;
  if (source.type === "SAVED_VIEW") {
    return !!(await tx.query(`select 1 from "CustomReport" where "tenantId" = $1 and id = $2 and "chartType" = 'SAVED_VIEW' and "deletedAt" is null`, [tenantId, source.savedViewId])).rowCount;
  }
  return true;
}

function ambient<T>(user: AudienceUser, work: () => Promise<T>): Promise<T> {
  return runWithTenantContext({ tenantId: user.tenantId ?? null, userId: user.id, roleId: user.roleId ?? null }, work);
}

function mapUnsupported(error: unknown): never {
  if (error instanceof UnsupportedFilterError || (error instanceof Error && error.name === "UnsupportedFilterError")) {
    throw new AudienceSourceError("AUDIENCE_SOURCE_UNSUPPORTED", (error as { field?: string }).field);
  }
  throw error;
}

/** Exact record count under the user's record scope, strict filters. */
export async function countAudienceRecords(user: AudienceUser, resolved: ResolvedSource): Promise<number> {
  return ambient(user, async () => {
    try {
      if (resolved.module === "OPPORTUNITY") return await countOpportunityAudienceForTenant(repoUser(user) as never, (resolved.filters ?? null) as never, true);
      return await countLeadAudienceForTenant(repoUser(user), { filters: (resolved.filters ?? null) as never, strictFilters: true, staticListId: resolved.staticListId });
    } catch (error) {
      return mapUnsupported(error);
    }
  });
}

/** One keyset page of record ids (and lead rows for leads) in id order, at most `limit` (≤ 1,000). */
export async function readLiveIds(user: AudienceUser, resolved: ResolvedSource, afterId: string | null, limit: number): Promise<{ ids: string[]; leads: Map<string, { email: string | null; updatedAt: unknown }> }> {
  return ambient(user, async () => {
    try {
      if (resolved.module === "OPPORTUNITY") {
        const ids = await listOpportunityAudienceIdsForTenant(repoUser(user) as never, (resolved.filters ?? null) as never, afterId, limit, true);
        return { ids, leads: new Map() };
      }
      const rows: Array<{ id: string; email: string | null; updatedAt: unknown }> = await listLeadAudiencePageForTenant(
        repoUser(user), { filters: (resolved.filters ?? null) as never, strictFilters: true, staticListId: resolved.staticListId }, afterId, limit);
      return { ids: rows.map(row => String(row.id)), leads: new Map(rows.map(row => [String(row.id), { email: row.email ?? null, updatedAt: row.updatedAt }])) };
    } catch (error) {
      return mapUnsupported(error);
    }
  });
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Visible, unmerged leads among `ids` (record scope of `user`), with the address and activity time. */
export async function hydrateLeads(tx: Queryable, user: AudienceUser, ids: readonly string[]): Promise<Map<string, { email: string | null; activityAt: string | null }>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const where = buildLeadWhere(repoUser(user), null);
  const values = [...where.values, unique];
  const rows = (await tx.query<{ id: string; email: string | null; updatedAt: unknown }>(
    `select id::text as id, email, "updatedAt" from "Lead" ${where.sql} and id::text = any($${values.length}::text[])`, values)).rows;
  return new Map(rows.map(row => [row.id, { email: row.email ?? null, activityAt: iso(row.updatedAt) }]));
}

/**
 * The leads behind opportunities the owner can see. Their address is the opportunity's own (owner decision,
 * 27 Dec 2026): read live, whether or not the owner could open the lead. Deleted and merged leads have none.
 */
async function leadsOfOpportunities(tx: Queryable, tenantId: string | null | undefined, ids: readonly string[]): Promise<Map<string, { email: string | null; activityAt: string | null }>> {
  if (!ids.length || !tenantId) return new Map();
  const rows = (await tx.query<{ id: string; email: string | null; updatedAt: unknown }>(
    `select id::text as id, email, "updatedAt" from "Lead" where "tenantId" = $1 and "deletedAt" is null and "mergedIntoId" is null and id = any($2::text[])`, [tenantId, [...new Set(ids)]])).rows;
  return new Map(rows.map(row => [row.id, { email: row.email ?? null, activityAt: iso(row.updatedAt) }]));
}

/**
 * Candidates for a page of record ids: visibility, address, activity and (opportunities) the per-type
 * field-permission check. A record that disappeared or left the owner's access is NOT_VISIBLE; for an
 * opportunity that is the opportunity's own access, never its lead's.
 */
export async function hydrateCandidates(tx: Queryable, user: AudienceUser, module: AudienceRecordModule, ids: readonly string[], refs: readonly AudienceFieldRef[], knownLeads?: Map<string, { email: string | null; updatedAt: unknown }>): Promise<AudienceCandidate[]> {
  if (!ids.length) return [];
  if (module === "LEAD") {
    // A live lead page already applied the owner's scope and filters; snapshot members are re-checked.
    const leads = knownLeads?.size
      ? new Map([...knownLeads].map(([id, row]) => [id, { email: row.email, activityAt: iso(row.updatedAt) }]))
      : await hydrateLeads(tx, user, ids);
    return ids.map(id => {
      const lead = leads.get(id);
      return { entityType: "LEAD", entityId: id, leadId: id, email: lead?.email ?? null, activityAt: lead?.activityAt ?? null, visible: !!lead };
    });
  }
  const where = buildOpportunityWhere(repoUser(user) as never, null);
  const values = [...where.values, [...new Set(ids)]];
  const opportunities = new Map((await tx.query<{ id: string; leadId: string; opportunityTypeId: string | null; updatedAt: unknown }>(
    `select id::text as id, "leadId"::text as "leadId", "opportunityTypeId", "updatedAt" from "Opportunity" ${where.sql}
       and "deletedAt" is null and id::text = any($${values.length}::text[])`, values)).rows.map(row => [row.id, row]));
  const leads = await leadsOfOpportunities(tx, user.tenantId, [...opportunities.values()].map(row => row.leadId));
  const typeAccess = new Map<string, Record<string, string>>();
  const accessFor = (typeId: string | null) => {
    const key = typeId ?? "";
    if (!typeAccess.has(key)) typeAccess.set(key, fieldPermissionMap(user as never, "opportunities", typeId));
    return typeAccess.get(key)!;
  };
  return ids.map(id => {
    const opportunity = opportunities.get(id);
    const lead = opportunity ? leads.get(opportunity.leadId) : undefined;
    const activity = [iso(opportunity?.updatedAt), lead?.activityAt ?? null].filter(Boolean).sort().at(-1) ?? null;
    return {
      entityType: "OPPORTUNITY",
      entityId: id,
      leadId: opportunity?.leadId ?? null,
      email: lead?.email ?? null,
      activityAt: activity,
      visible: !!opportunity && !!lead,
      fieldBlocked: opportunity ? recordHidesField(refs, accessFor(opportunity.opportunityTypeId)) : false,
    } satisfies AudienceCandidate;
  });
}

/** The linked lead of each opportunity id (snapshot members store it). */
export async function opportunityLeads(tx: Queryable, tenantId: string, ids: readonly string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = (await tx.query<{ id: string; leadId: string }>(
    `select id::text as id, "leadId"::text as "leadId" from "Opportunity" where "tenantId" = $1 and id::text = any($2::text[])`, [tenantId, [...new Set(ids)]])).rows;
  return new Map(rows.map(row => [row.id, row.leadId]));
}

// ---------------------------------------------------------------------------------------------
// Personalisation fields (templates' variable schemas + legacy body tokens)
// ---------------------------------------------------------------------------------------------
export async function personalisationFields(tx: Queryable, tenantId: string, input: { templateIds: readonly string[]; texts: readonly string[] }): Promise<Array<{ module: PermissionModule; key: string }>> {
  const out = new Map<string, { module: PermissionModule; key: string }>();
  const declared = new Set<string>();
  const templateIds = [...new Set(input.templateIds.filter(Boolean))];
  if (templateIds.length) {
    const rows = (await tx.query<{ id: string; variableSchema: unknown; subject: string | null; body: string | null; textBody: string | null; htmlBody: string | null }>(
      `select id, "variableSchema", subject, body, "textBody", "htmlBody" from "CommunicationTemplate" where "tenantId" = $1 and id = any($2::text[])`,
      [tenantId, templateIds])).rows;
    const [lead, opportunity] = await Promise.all([
      listCustomFieldDefinitions(tenantId, "LEAD", null, tx),
      listCustomFieldDefinitions(tenantId, "OPPORTUNITY", null, tx),
    ]);
    const catalogue = buildTemplateFieldCatalogue({ lead, opportunity });
    for (const row of rows) {
      const parsed = templateVariableListSchema.safeParse(Array.isArray(row.variableSchema) ? row.variableSchema : []);
      for (const variable of parsed.success ? parsed.data : []) {
        declared.add(variable.key);
        const field = findTemplateField(catalogue, variable.source, variable.fieldId);
        if (field?.permissionModule) out.set(`${field.permissionModule}:${field.key}`, { module: field.permissionModule, key: field.key });
      }
      // A pre-0187 template body may still use legacy {{tokens}}.
      for (const text of [row.subject, row.body, row.textBody]) {
        const keys = extractTemplateTokens(String(text ?? "")).keys.filter(key => !declared.has(key));
        for (const field of legacyTokenFields(keys)) out.set(`${field.module}:${field.key}`, field);
      }
    }
  }
  for (const text of input.texts) {
    const keys = extractTemplateTokens(String(text ?? "")).keys.filter(key => !declared.has(key));
    for (const field of legacyTokenFields(keys)) out.set(`${field.module}:${field.key}`, field);
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------------------------
// Purpose (Q8 consent purpose a campaign is checked against)
// ---------------------------------------------------------------------------------------------
/**
 * The requested purpose, or the workspace's first active MARKETING purpose (sort order). WP-3A versions
 * carry no purpose yet, so the default is frozen into the definition; null when nothing usable exists.
 */
export async function resolveCampaignPurpose(tx: Queryable, tenantId: string, requested: string | null | undefined): Promise<ConsentPurpose | null> {
  const purposes = await loadEffectivePurposes(tx as never, tenantId);
  if (requested) {
    const found = purposes.find(purpose => purpose.key === requested);
    return found && found.isActive ? found : null;
  }
  return [...purposes].filter(purpose => purpose.isActive && purpose.category === "MARKETING").sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))[0] ?? null;
}

// ---------------------------------------------------------------------------------------------
// Bulk eligibility (WP-H facts for a whole chunk)
// ---------------------------------------------------------------------------------------------
export type AddressEligibility = { decision: EligibilityDecision; recipientId: string | null };

const subjectForRecipient = (recipientId: string) => `r:${recipientId}`;
const subjectForEntity = (entityType: string, entityId: string) => `e:${entityType}:${entityId}`;

/**
 * The WP-H decision for each address of a chunk, with the consent decisions of the address's registry
 * recipient, its linked records (first 50, as the single loader) and EVERY record of this audience that
 * shares the address. Read-only; a fixed number of statements per chunk.
 */
export async function loadAddressEligibility(
  tx: Queryable,
  tenantId: string,
  purposeKey: string,
  groups: ReadonlyArray<{ hash: string; entities: readonly EntityRef[] }>,
  now: Date,
  purposes?: ConsentPurpose[],
): Promise<Map<string, AddressEligibility>> {
  const out = new Map<string, AddressEligibility>();
  if (!groups.length) return out;
  const effective = purposes ?? await loadEffectivePurposes(tx as never, tenantId);
  const purpose = effective.find(item => item.key === purposeKey) ?? null;
  const hashes = [...new Set(groups.map(group => group.hash))];
  const suppressions = (await tx.query<{ addressHash: string; reason: SuppressionReason; expiresAt: Date | null }>(
    `select "addressHash", reason, "expiresAt" from "CommunicationSuppressionEntry"
      where "tenantId" = $1 and channel = 'EMAIL' and "addressHash" = any($2::text[]) and "revokedAt" is null`, [tenantId, hashes])).rows;
  const recipients = (await tx.query<{ id: string; addressHash: string }>(
    `select id, "addressHash" from "CommunicationRecipient" where "tenantId" = $1 and channel = 'EMAIL' and "addressHash" = any($2::text[])`, [tenantId, hashes])).rows;
  const recipientByHash = new Map(recipients.map(row => [row.addressHash, row.id]));
  const recipientIds = recipients.map(row => row.id);
  const links = recipientIds.length ? (await tx.query<{ recipientId: string; entityType: string; entityId: string }>(
    `select "recipientId", "entityType", "entityId" from (
       select l."recipientId", l."entityType", l."entityId", row_number() over (partition by l."recipientId" order by l."createdAt") as n
         from "CommunicationRecipientLink" l where l."tenantId" = $1 and l."recipientId" = any($2::text[])) x
      where n <= 50`, [tenantId, recipientIds])).rows : [];
  const linksByRecipient = new Map<string, string[]>();
  for (const link of links) {
    const list = linksByRecipient.get(link.recipientId) ?? [];
    list.push(subjectForEntity(link.entityType, link.entityId));
    linksByRecipient.set(link.recipientId, list);
  }
  const subjectsByHash = new Map<string, string[]>();
  for (const group of groups) {
    const keys = new Set<string>(subjectsByHash.get(group.hash) ?? []);
    const recipientId = recipientByHash.get(group.hash);
    if (recipientId) {
      keys.add(subjectForRecipient(recipientId));
      for (const key of linksByRecipient.get(recipientId) ?? []) keys.add(key);
    }
    for (const subject of entitySubjects(group.entities)) keys.add(subjectForEntity(subject.entityType, subject.entityId));
    subjectsByHash.set(group.hash, [...keys]);
  }
  const allSubjects = [...new Set([...subjectsByHash.values()].flat())];
  const states = allSubjects.length ? (await tx.query<ConsentDecisionFact & { subjectKey: string }>(
    `select "subjectKey", "scopeKey", status, "occurredAt" from "CommunicationConsentState"
      where "tenantId" = $1 and channel = 'EMAIL' and "subjectKey" = any($2::text[])`, [tenantId, allSubjects])).rows : [];
  const statesBySubject = new Map<string, ConsentDecisionFact[]>();
  for (const state of states) {
    const list = statesBySubject.get(state.subjectKey) ?? [];
    list.push({ scopeKey: state.scopeKey, status: state.status, occurredAt: state.occurredAt });
    statesBySubject.set(state.subjectKey, list);
  }
  // Do not Email: the leads behind every record of the chunk, in one statement.
  const leadIdsByHash = new Map<string, string[]>();
  for (const group of groups) {
    const list = leadIdsByHash.get(group.hash) ?? [];
    for (const entity of group.entities) {
      const leadId = entity.type === "LEAD" ? entity.id : entity.leadId;
      if (leadId) list.push(String(leadId));
    }
    leadIdsByHash.set(group.hash, list);
  }
  const allLeadIds = [...new Set([...leadIdsByHash.values()].flat())];
  const flaggedLeads = new Set(allLeadIds.length ? (await tx.query<{ id: string }>(
    `select id from "Lead" where "tenantId" = $1 and id = any($2::text[]) and "doNotEmail" = true`, [tenantId, allLeadIds])).rows.map(row => String(row.id)) : []);
  for (const hash of hashes) {
    const decisions = (subjectsByHash.get(hash) ?? []).flatMap(key => statesBySubject.get(key) ?? []);
    const recipientId = recipientByHash.get(hash);
    const recipientOptedOut = !!recipientId && (statesBySubject.get(subjectForRecipient(recipientId)) ?? []).some(state => state.status === "OPTED_OUT");
    const doNotEmail = recipientOptedOut || (leadIdsByHash.get(hash) ?? []).some(leadId => flaggedLeads.has(leadId));
    const decision = checkRecipientEligibility(
      { scope: "TENANT", channel: "EMAIL", purposeKey },
      { recipientValid: true, suppressions: suppressions.filter(row => row.addressHash === hash), purpose, decisions, now, doNotEmail },
    );
    out.set(hash, { decision, recipientId: recipientByHash.get(hash) ?? null });
  }
  return out;
}
