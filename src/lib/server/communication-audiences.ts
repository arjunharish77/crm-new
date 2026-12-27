import { randomUUID } from "crypto";
import { z } from "zod";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import type { Queryable } from "@/lib/db/query";
import { writeAuditRow } from "@/lib/server/audit-write";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { canUseModule } from "@/lib/module-access";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { CommGateError, evaluateCommunicationAction, loadTenantCommunicationGateSnapshot } from "@/lib/server/comm-gates";
import { campaignRoleRightsFor } from "@/lib/communication-campaigns/state-machine";
import { maskRecipient } from "@/lib/mask-recipient";
import {
  AUDIENCE_DEFINITION_SCHEMA,
  AUDIENCE_PREVIEW_MAX_SAMPLES,
  AUDIENCE_PREVIEW_SAMPLE_RECORDS,
  audienceDefinitionHash,
  audienceFieldRefs,
  audienceSourceSchema,
  emptyReasonCounts,
  fieldLabels,
  reasonForRefusal,
  refusedFields,
  resolveAudiencePolicy,
  sourceFromVersionAudience,
  type AudienceFieldRef,
  type AudienceSource,
  type ExclusionReason,
  type FrozenAudienceDefinition,
} from "@/lib/communication-audiences/definition";
import { mergeAddress, planChunk, groupChunk, type ExistingAddressRow } from "@/lib/communication-audiences/dedupe";
import {
  AudienceSourceError,
  countAudienceRecords,
  fieldAccessFor,
  hydrateCandidates,
  loadAddressEligibility,
  normalizeAddress,
  personalisationFields,
  readLiveIds,
  resolveCampaignPurpose,
  resolveSource,
  type AudienceUser,
} from "@/lib/server/communication-audience-records";

// Communications P3 WP-3D (P3_PLAN §6.4; spec §14 audiences): the frozen audience definition per campaign
// version, the field-permission validation (P3-F4: a filter or personalisation may never use a field the
// author can't see), the preview/count API and the campaign audience read. NOTHING HERE SENDS: no send
// intent, outbox row or recipient row is written by this file (the expansion jobs in
// communication-audience-expansion.ts write recipient rows; WP-3F dispatches).
//
// Access (preview, read): the WP-A gates and the WP-3A rights exactly as /api/communications/campaigns
// (COMMUNICATIONS_EMAIL + _BULK + _CAMPAIGNS, default off; "Email campaigns: Manage" to preview, Manage or
// Approve to read) plus the MARKETING module. The workspace always comes from the session; every statement
// names "tenantId" = the session's workspace and runs in withTransaction (row-security scoped when
// ENFORCE_TENANT_RLS=true). Addresses leave this file only masked.

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------
export const AUDIENCE_ERROR_STATUS = {
  INVALID_INPUT: 400,
  TENANT_CONTEXT_REQUIRED: 400,
  MODULE_DISABLED: 403,
  CAMPAIGN_NOT_FOUND: 404,
  VERSION_NOT_FOUND: 404,
  AUDIENCE_REQUIRED: 422,
  AUDIENCE_OPPORTUNITIES_NOT_OPEN: 422,
  AUDIENCE_SOURCE_NOT_FOUND: 422,
  AUDIENCE_SOURCE_UNSUPPORTED: 422,
  FIELD_NOT_PERMITTED: 422,
  PURPOSE_UNAVAILABLE: 422,
  RATE_LIMITED: 429,
} as const;
export type AudienceErrorCode = keyof typeof AUDIENCE_ERROR_STATUS;

export const AUDIENCE_ERROR_MESSAGES: Record<AudienceErrorCode, string> = {
  INVALID_INPUT: "Check the audience and try again.",
  TENANT_CONTEXT_REQUIRED: "Open a workspace first.",
  MODULE_DISABLED: "Marketing isn't turned on for this workspace.",
  CAMPAIGN_NOT_FOUND: "That email campaign doesn't exist.",
  VERSION_NOT_FOUND: "That campaign version doesn't exist.",
  AUDIENCE_REQUIRED: "Choose an audience made of CRM records.",
  AUDIENCE_OPPORTUNITIES_NOT_OPEN: "Your role doesn't include opportunities, so you can't send to them. Choose another audience.",
  AUDIENCE_SOURCE_NOT_FOUND: "That list or saved view no longer exists.",
  AUDIENCE_SOURCE_UNSUPPORTED: "This audience has a filter that can't be applied exactly, so it can't be used for email.",
  FIELD_NOT_PERMITTED: "This audience or its personalisation uses a field you can't see.",
  PURPOSE_UNAVAILABLE: "No active marketing consent purpose is set up for this workspace.",
  RATE_LIMITED: "Too many audience previews. Wait a minute and try again.",
};

export class AudienceServiceError extends Error {
  readonly status: number;
  constructor(readonly code: AudienceErrorCode, readonly details: { fields?: string[]; field?: string } = {}) {
    super(code);
    this.name = "AudienceServiceError";
    this.status = AUDIENCE_ERROR_STATUS[code];
  }
}

function fromSourceError(error: unknown): never {
  if (error instanceof AudienceSourceError) throw new AudienceServiceError(error.code, error.field ? { field: error.field } : {});
  throw error;
}

// ---------------------------------------------------------------------------------------------
// Access (as communication-campaigns.ts assertAccess)
// ---------------------------------------------------------------------------------------------
function requireTenant(user: AudienceUser): string {
  if (!user?.id || !user.tenantId) throw new AudienceServiceError("TENANT_CONTEXT_REQUIRED");
  return user.tenantId;
}

async function assertAccess(tx: Queryable, user: AudienceUser, need: "manage" | "read", now = new Date()) {
  const tenantId = requireTenant(user);
  const snapshot = await loadTenantCommunicationGateSnapshot(tx, tenantId);
  const actor = { kind: "USER" as const, isTenantAdmin: user.isTenantAdmin === true, isPartner: user.isPartner === true, rights: campaignRoleRightsFor(user) };
  const manage = evaluateCommunicationAction("communication.campaign.manage", snapshot, actor, { now });
  const result = need === "manage" ? manage : manage.allowed ? manage : evaluateCommunicationAction("communication.campaign.approve", snapshot, actor, { now });
  if (!result.allowed) throw new CommGateError(result.code);
  if (!(await isModuleEnabledForTenant(tenantId, "MARKETING", tx))) throw new AudienceServiceError("MODULE_DISABLED");
}

function inTenant<T>(user: AudienceUser, work: (tx: TransactionClient) => Promise<T>) {
  const tenantId = requireTenant(user);
  return withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null }, work);
}

function auditor(user: AudienceUser) {
  return { id: user.id, tenantId: user.tenantId ?? null, isPlatformAdmin: user.isPlatformAdmin === true, isImpersonating: user.isImpersonating ?? null, impersonatedBy: user.impersonatedBy ?? null };
}

// ---------------------------------------------------------------------------------------------
// Field-permission validation (P3-F4)
// ---------------------------------------------------------------------------------------------
export type AudienceValidation = {
  source: AudienceSource;
  module: FrozenAudienceDefinition["module"];
  filters: FrozenAudienceDefinition["filters"];
  staticListId: string | null;
  fields: AudienceFieldRef[];
};

/**
 * Resolves the source and refuses (FIELD_NOT_PERMITTED, listing "module.key" labels) when `user` can't read
 * a field the filter, the recipient address or the personalisation uses. Refused, never ignored.
 */
export async function validateAudienceFields(tx: Queryable, user: AudienceUser, source: AudienceSource, personalisation: { templateIds: readonly string[]; texts: readonly string[] }): Promise<AudienceValidation> {
  const tenantId = requireTenant(user);
  const resolved = await resolveSource(tx, tenantId, source).catch(fromSourceError);
  // Opportunities need their own part of the role, and never the Leads part (owner decision, 27 Dec 2026).
  if (resolved.module === "OPPORTUNITY" && !canUseModule(user as Parameters<typeof canUseModule>[0], "opportunities")) throw new AudienceServiceError("AUDIENCE_OPPORTUNITIES_NOT_OPEN");
  const personal = await personalisationFields(tx, tenantId, personalisation);
  const fields = audienceFieldRefs({ module: resolved.module, filters: resolved.filters, personalisation: personal });
  const refused = refusedFields(fields, fieldAccessFor(user));
  if (refused.length) throw new AudienceServiceError("FIELD_NOT_PERMITTED", { fields: fieldLabels(refused) });
  return { source, module: resolved.module, filters: resolved.filters, staticListId: resolved.staticListId, fields };
}

// ---------------------------------------------------------------------------------------------
// Frozen definition per campaign version
// ---------------------------------------------------------------------------------------------
type VersionContent = {
  audience?: { type?: unknown; config?: unknown; policy?: unknown } | null;
  caps?: { maxRecipients?: unknown } | null;
  schedule?: { recurrence?: unknown } | null;
  variants?: Array<{ templateId?: string | null; subject?: string | null }> | null;
  body?: string | null;
};

export type DefinitionRow = {
  id: string;
  campaignId: string;
  versionId: string;
  policy: "SNAPSHOT" | "DYNAMIC";
  policyForced: boolean;
  purposeKey: string;
  maxRecipients: number | null;
  definition: FrozenAudienceDefinition;
  definitionHash: string;
  permissionCheck: Record<string, unknown>;
  createdBy: string;
  createdAt: string | Date;
};

const DEFINITION_COLUMNS = `id, "campaignId", "versionId", policy, "policyForced", "purposeKey", "maxRecipients", definition, "definitionHash", "permissionCheck", "createdBy", "createdAt"`;

export async function loadDefinitionForVersion(tx: Queryable, tenantId: string, versionId: string): Promise<DefinitionRow | null> {
  return (await tx.query<DefinitionRow>(
    `select ${DEFINITION_COLUMNS} from "MarketingCampaignAudienceDefinition" where "tenantId" = $1 and "versionId" = $2`, [tenantId, versionId])).rows[0] ?? null;
}

function intOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.trunc(n) : null;
}

/**
 * Freezes the audience of one campaign version, in the caller's transaction (WP-3A submit should call this
 * right after it freezes the version; see the WP-3D report). Idempotent per version: an existing definition
 * is returned unchanged. Checks the field permissions of `user` (the submitter), resolves and copies the
 * source's filters, validates them strictly with an exact count under `user`'s record scope, applies Q9
 * (recurring = dynamic), freezes the consent purpose and the approved cap, and (SNAPSHOT) queues the
 * snapshot for the snapshot job. Writes one audit row.
 */
export async function freezeAudienceDefinition(tx: Queryable, user: AudienceUser, input: { campaignId: string; versionId: string; purposeKey?: string | null }): Promise<{ definition: DefinitionRow; recordCount: number | null; created: boolean; snapshotId: string | null }> {
  const tenantId = requireTenant(user);
  const version = (await tx.query<{ id: string; content: VersionContent }>(
    `select id, content from "MarketingCampaignVersion" where "tenantId" = $1 and "campaignId" = $2 and id = $3`,
    [tenantId, input.campaignId, input.versionId])).rows[0];
  if (!version) throw new AudienceServiceError("VERSION_NOT_FOUND");
  const existing = await loadDefinitionForVersion(tx, tenantId, version.id);
  if (existing) {
    // Idempotent, but never a way around the field check: the caller must be able to read every field too.
    const refused = refusedFields(existing.definition?.fields ?? [], fieldAccessFor(user));
    if (refused.length) throw new AudienceServiceError("FIELD_NOT_PERMITTED", { fields: fieldLabels(refused) });
    const snapshot = (await tx.query<{ id: string }>(`select id from "MarketingCampaignAudienceSnapshot" where "tenantId" = $1 and "versionId" = $2`, [tenantId, version.id])).rows[0];
    return { definition: existing, recordCount: null, created: false, snapshotId: snapshot?.id ?? null };
  }
  const content = version.content ?? {};
  const source = sourceFromVersionAudience(content.audience ?? null);
  if (!source) throw new AudienceServiceError("AUDIENCE_REQUIRED");
  const variants = Array.isArray(content.variants) ? content.variants : [];
  const validation = await validateAudienceFields(tx, user, source, {
    templateIds: variants.map(variant => variant?.templateId ?? "").filter(Boolean),
    texts: [String(content.body ?? ""), ...variants.map(variant => String(variant?.subject ?? ""))],
  });
  const purpose = await resolveCampaignPurpose(tx, tenantId, input.purposeKey ?? null);
  if (!purpose) throw new AudienceServiceError("PURPOSE_UNAVAILABLE");
  // Strict validation and the record count the approver sees.
  const recordCount = await countAudienceRecords(user, validation).catch(fromSourceError);
  const policy = resolveAudiencePolicy(content.audience?.policy, !!content.schedule?.recurrence);
  const definition: FrozenAudienceDefinition = {
    schemaVersion: AUDIENCE_DEFINITION_SCHEMA,
    source,
    module: validation.module,
    filters: validation.filters,
    staticListId: validation.staticListId,
    policy: policy.policy,
    policyForced: policy.forced,
    purposeKey: purpose.key,
    maxRecipients: intOrNull(content.caps?.maxRecipients),
    fields: validation.fields,
  };
  const definitionHash = audienceDefinitionHash(definition);
  const permissionCheck = { checkedBy: user.id, checkedAt: new Date().toISOString(), allowed: fieldLabels(validation.fields), recordCountAtFreeze: recordCount };
  const id = randomUUID();
  const inserted = (await tx.query<DefinitionRow>(
    `insert into "MarketingCampaignAudienceDefinition"
       (id, "tenantId", "campaignId", "versionId", "schemaVersion", "sourceType", "recordModule", policy, "policyForced", "purposeKey",
        "maxRecipients", definition, "definitionHash", "permissionCheck", "createdBy")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14::jsonb, $15)
     on conflict ("tenantId", "versionId") do nothing
     returning ${DEFINITION_COLUMNS}`,
    [id, tenantId, input.campaignId, version.id, AUDIENCE_DEFINITION_SCHEMA, source.type, definition.module, definition.policy, definition.policyForced,
      definition.purposeKey, definition.maxRecipients, JSON.stringify(definition), definitionHash, JSON.stringify(permissionCheck), user.id])).rows[0];
  if (!inserted) {
    // A concurrent submit froze it first: return that one.
    const winner = await loadDefinitionForVersion(tx, tenantId, version.id);
    if (!winner) throw new Error("AUDIENCE_DEFINITION_RACE");
    return { definition: winner, recordCount, created: false, snapshotId: null };
  }
  let snapshotId: string | null = null;
  if (definition.policy === "SNAPSHOT") {
    snapshotId = randomUUID();
    const snapshot = (await tx.query<{ id: string }>(
      `insert into "MarketingCampaignAudienceSnapshot" (id, "tenantId", "campaignId", "versionId", "definitionId", "recordModule")
       values ($1, $2, $3, $4, $5, $6) on conflict ("tenantId", "versionId") do nothing returning id`,
      [snapshotId, tenantId, input.campaignId, version.id, inserted.id, definition.module])).rows[0];
    snapshotId = snapshot?.id ?? null;
  }
  await writeAuditRow(auditor(user), {
    action: "COMM_CAMPAIGN_AUDIENCE_FROZEN",
    entityType: "MARKETING_CAMPAIGN",
    entityId: input.campaignId,
    after: { versionId: version.id, definitionId: inserted.id, definitionHash, sourceType: source.type, module: definition.module, policy: definition.policy, policyForced: definition.policyForced, purposeKey: definition.purposeKey, maxRecipients: definition.maxRecipients, recordCount, snapshotId },
  }, tx);
  return { definition: inserted, recordCount, created: true, snapshotId };
}

// ---------------------------------------------------------------------------------------------
// Preview / count API
// ---------------------------------------------------------------------------------------------
const recordId = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
export const audiencePreviewSchema = z.object({
  source: audienceSourceSchema,
  templateIds: z.array(recordId).max(4).optional(),
  subject: z.string().max(998).optional(),
  body: z.string().max(100_000).optional(),
  purposeKey: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/).optional(),
  samples: z.number().int().min(0).max(AUDIENCE_PREVIEW_MAX_SAMPLES).optional(),
}).strict();

export type AudiencePreview = {
  sourceType: AudienceSource["type"];
  module: FrozenAudienceDefinition["module"];
  purposeKey: string;
  totalRecords: number;
  sample: { records: number; complete: boolean; eligible: number; excluded: number; byReason: Record<ExclusionReason, number> };
  samples: Array<{ entityType: string; entityId: string; address: string | null; eligible: boolean; reason: ExclusionReason | null }>;
  fields: string[];
};

/**
 * The audience size (exact, under the caller's record scope) and an eligibility breakdown over the first
 * records (bounded: AUDIENCE_PREVIEW_SAMPLE_RECORDS), with masked samples. Read-only.
 */
export async function previewAudience(user: AudienceUser, body: unknown, now = new Date()): Promise<AudiencePreview> {
  const tenantId = requireTenant(user);
  const parsed = audiencePreviewSchema.safeParse(body);
  if (!parsed.success) throw new AudienceServiceError("INVALID_INPUT", { field: parsed.error.issues[0]?.path.map(String).join(".") || undefined });
  const input = parsed.data;
  const prepared = await inTenant(user, async tx => {
    await assertAccess(tx, user, "manage", now);
    const validation = await validateAudienceFields(tx, user, input.source, { templateIds: input.templateIds ?? [], texts: [input.subject ?? "", input.body ?? ""] });
    const purpose = await resolveCampaignPurpose(tx, tenantId, input.purposeKey ?? null);
    if (!purpose) throw new AudienceServiceError("PURPOSE_UNAVAILABLE");
    return { validation, purpose };
  });
  const limit = await checkRateLimit({ key: `comm-audience-preview:${tenantId}:${user.id}`, limit: 30, windowSeconds: 60 });
  if (!limit.allowed) throw new AudienceServiceError("RATE_LIMITED");
  const { validation, purpose } = prepared;
  const totalRecords = await countAudienceRecords(user, validation).catch(fromSourceError);
  const page = await readLiveIds(user, validation, null, AUDIENCE_PREVIEW_SAMPLE_RECORDS).catch(fromSourceError);
  return inTenant(user, async tx => {
    const candidates = await hydrateCandidates(tx, user, validation.module, page.ids, validation.fields, page.leads);
    const { groups } = groupChunk(candidates, normalizeAddress);
    const merged = groups.map(group => ({ hash: group.hash, entities: mergeAddress(null, group.entities).entities }));
    const eligibility = await loadAddressEligibility(tx, tenantId, purpose.key, merged, now);
    const plan = planChunk({
      candidates,
      normalize: normalizeAddress,
      existing: new Map<string, ExistingAddressRow>(),
      decide: group => {
        const decision = eligibility.get(group.hash)?.decision;
        return !decision || decision.allowed ? { allowed: true } : { allowed: false, reason: reasonForRefusal(decision.code) };
      },
    });
    const byReason = emptyReasonCounts();
    for (const exclusion of plan.recordExclusions) byReason[exclusion.reason] += 1;
    let eligible = 0;
    for (const write of plan.addressWrites) {
      if (write.eligible) eligible += 1;
      else if (write.reason) byReason[write.reason] += 1;
    }
    const want = input.samples ?? AUDIENCE_PREVIEW_MAX_SAMPLES;
    const samples: AudiencePreview["samples"] = [];
    for (const write of plan.addressWrites) {
      if (samples.length >= want) break;
      samples.push({ entityType: write.merge.winner.type, entityId: write.merge.winner.id, address: maskRecipient(write.normalized), eligible: write.eligible, reason: write.reason });
    }
    for (const exclusion of plan.recordExclusions) {
      if (samples.length >= want) break;
      samples.push({ entityType: exclusion.entityType, entityId: exclusion.entityId, address: null, eligible: false, reason: exclusion.reason });
    }
    return {
      sourceType: input.source.type,
      module: validation.module,
      purposeKey: purpose.key,
      totalRecords,
      sample: { records: candidates.length, complete: candidates.length >= totalRecords, eligible, excluded: candidates.length - eligible, byReason },
      samples,
      fields: fieldLabels(validation.fields),
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Campaign audience read (definition, snapshot, run expansion state)
// ---------------------------------------------------------------------------------------------
function iso(value: unknown): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function publicDefinition(row: DefinitionRow | null) {
  if (!row) return null;
  return {
    id: row.id,
    versionId: row.versionId,
    sourceType: row.definition?.source?.type ?? null,
    module: row.definition?.module ?? null,
    policy: row.policy,
    policyForced: row.policyForced,
    purposeKey: row.purposeKey,
    maxRecipients: row.maxRecipients,
    fields: fieldLabels(row.definition?.fields ?? []),
    definitionHash: row.definitionHash,
    checkedBy: (row.permissionCheck?.checkedBy as string | undefined) ?? null,
    recordCountAtFreeze: (row.permissionCheck?.recordCountAtFreeze as number | undefined) ?? null,
    createdAt: iso(row.createdAt),
  };
}

export async function getCampaignAudience(user: AudienceUser, campaignId: string, now = new Date()) {
  const tenantId = requireTenant(user);
  return inTenant(user, async tx => {
    await assertAccess(tx, user, "read", now);
    const campaign = (await tx.query<{ id: string; engine: string; currentVersionId: string | null; approvedVersionId: string | null }>(
      `select id, engine, "currentVersionId", "approvedVersionId" from "MarketingCampaign" where "tenantId" = $1 and id = $2`, [tenantId, campaignId])).rows[0];
    if (!campaign || campaign.engine !== "COMM_V1") throw new AudienceServiceError("CAMPAIGN_NOT_FOUND");
    const versionId = campaign.approvedVersionId ?? campaign.currentVersionId;
    const definition = versionId ? await loadDefinitionForVersion(tx, tenantId, versionId) : null;
    const snapshot = versionId ? (await tx.query<Record<string, any>>(
      `select id, status, "statusReason", "memberCount", "membershipHash", chunks, "startedAt", "completedAt"
         from "MarketingCampaignAudienceSnapshot" where "tenantId" = $1 and "versionId" = $2`, [tenantId, versionId])).rows[0] ?? null : null;
    const runs = (await tx.query<Record<string, any>>(
      `select id, "versionId", status, "statusReason", cursor, counts, reasons, "startedAt", "updatedAt"
         from "MarketingCampaignRun" where "tenantId" = $1 and "campaignId" = $2 order by "createdAt" desc limit 10`, [tenantId, campaignId])).rows;
    return {
      campaignId,
      versionId,
      definition: publicDefinition(definition),
      snapshot: snapshot ? {
        id: snapshot.id, status: snapshot.status, statusReason: snapshot.statusReason ?? null, memberCount: Number(snapshot.memberCount ?? 0),
        membershipHash: snapshot.membershipHash ?? null, chunks: Number(snapshot.chunks ?? 0), startedAt: iso(snapshot.startedAt), completedAt: iso(snapshot.completedAt),
      } : null,
      runs: runs.map(run => ({
        id: run.id, versionId: run.versionId, status: run.status, statusReason: run.statusReason ?? null,
        expansion: run.cursor && typeof run.cursor === "object" ? { phase: run.cursor.phase ?? null, chunks: run.cursor.chunks ?? 0, records: run.cursor.records ?? 0, eligible: run.cursor.eligible ?? 0 } : null,
        counts: run.counts ?? {}, reasons: run.reasons ?? {}, startedAt: iso(run.startedAt), updatedAt: iso(run.updatedAt),
      })),
    };
  });
}
