import { randomUUID } from "crypto";
import { normalizeEmailAddress } from "@comm/contracts/recipient-hash";
import { queryAsSystem, queryOneAsSystem, executeAsSystem, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { writeAuditRow } from "@/lib/server/audit-write";
import { normalizeRecipientForHash, encodeSuppressionCursor, decodeSuppressionCursor, type NormalizedRecipient } from "@/lib/server/comm-suppression";
import { maskRecipient } from "@/lib/mask-recipient";
import {
  checkRecipientEligibility, isSignInCode, legacySendBlockedByPreferences,
  type ConsentDecisionFact, type ConsentStatus, type EligibilityDecision, type EligibilityFacts, type RefusalCode, type SuppressionReason,
} from "@/lib/communication-preferences/eligibility";
import {
  DEFAULT_PURPOSES, effectivePurposes, isLawfulBasis, isPreferenceChannel, validateBasisChange, validateNewPurpose, validatePurposePatch,
  type ConsentPurpose, type LawfulBasis, type PreferenceChannel, type PurposeCategory,
} from "@/lib/communication-preferences/purposes";
import { decodePreferenceToken, mintPreferenceToken, type PreferenceTokenPayload } from "@/lib/server/comm-preference-token";
import { clearUnsubscribeDoNotEmail, doNotEmailFact, flagsForEntity, recordFlagChanges, setDoNotEmailForAddress } from "@/lib/server/contact-flags";
import { FLAG_FOR_CHANNEL } from "@/lib/contact-flags";

// Communications P2 WP-H (P2_PLAN §7.4; spec §5, §6, §11): recipients, consent records, purposes,
// tenant suppression, the public preference flows, the eligibility loader and the legacy mirrors.
//
// Owner decision 14 December 2026 (P2 LEDGER, "simple do-not-contact flags"; supersedes Q8 for sending):
// a send is refused when the address is suppressed or the Do not Email flag holds (contact-flags.ts);
// purposes and recorded consent no longer decide anything. Unsubscribing (one-click or the page) records
// the person's opt-out (history, and a block for any address without a lead) and sets Do not Email on
// every lead of the workspace with the same address; the page offers an undo for the person's own
// unsubscribe. Hard bounces and complaints set the flag too (comm-projection.ts, mirrorLegacySuppression).
//
// Source of truth: the 0181 tables. The legacy writers (consent card, old unsubscribe links, the
// legacy suppression form and provider webhooks) mirror into them (mirrorLegacy*), and the legacy B10
// queue reads their negative facts (legacyPreferenceBlock), so both send paths see every opt-out.
//
// Addresses: one normalization and hash, P1's (packages/communication-contracts/src/recipient-hash.ts
// through comm-suppression.ts normalizeRecipientForHash). Logs and audit rows never carry an address:
// audit rows get the masked form and the domain only.
//
// Pools: tenant work runs in withTransaction(tenant context), so it is row-security scoped when
// ENFORCE_TENANT_RLS=true. Explicit *AsSystem calls are limited to: the platform suppression read
// (platform table), the workspace display name on the public page (Tenant, one row by the id inside
// an authenticated token), and the two cross-tenant worker jobs.

export type PreferenceActor = {
  id: string;
  tenantId: string | null;
  isTenantAdmin?: boolean;
  isPlatformAdmin?: boolean;
  isImpersonating?: boolean | null;
  impersonatedBy?: string | null;
};

export const PREFERENCE_ERROR_STATUS = {
  TENANT_CONTEXT_REQUIRED: 400,
  FORBIDDEN: 403,
  PURPOSE_NOT_FOUND: 404,
  PURPOSE_KEY_INVALID: 400,
  PURPOSE_KEY_TAKEN: 409,
  PURPOSE_LABEL_INVALID: 400,
  PURPOSE_DESCRIPTION_INVALID: 400,
  PURPOSE_CATEGORY_INVALID: 400,
  PURPOSE_SORT_INVALID: 400,
  PURPOSE_ACTIVE_INVALID: 400,
  BASIS_MODE_INVALID: 400,
  BASIS_UNCHANGED: 409,
  LAWFUL_BASIS_REQUIRED: 400,
  LAWFUL_BASIS_STATEMENT_REQUIRED: 400,
  ADDRESS_INVALID: 400,
  SUPPRESSION_NOT_FOUND: 404,
  SUPPRESSION_ALREADY_REVOKED: 409,
  SUPPRESSION_REASON_INVALID: 400,
  REVOKE_REASON_REQUIRED: 400,
  EXPIRY_INVALID: 400,
  SETTINGS_INVALID: 400,
  POSTAL_ADDRESS_INVALID: 400,
  CONSENT_INVALID: 400,
  EVIDENCE_REQUIRED: 400,
  QUERY_INVALID: 400,
} as const;
export type PreferenceErrorCode = keyof typeof PREFERENCE_ERROR_STATUS;

export const PREFERENCE_ERROR_MESSAGES: Record<PreferenceErrorCode, string> = {
  TENANT_CONTEXT_REQUIRED: "Open a workspace first.",
  FORBIDDEN: "Only workspace admins can change this.",
  PURPOSE_NOT_FOUND: "Purpose not found.",
  PURPOSE_KEY_INVALID: "Use 2-40 lowercase letters, digits or underscores, starting with a letter (for example product_news).",
  PURPOSE_KEY_TAKEN: "A purpose with this key already exists.",
  PURPOSE_LABEL_INVALID: "Enter a name of up to 80 characters.",
  PURPOSE_DESCRIPTION_INVALID: "Keep the description under 300 characters.",
  PURPOSE_CATEGORY_INVALID: "Choose Transactional, Business or Marketing.",
  PURPOSE_SORT_INVALID: "The order must be a whole number between 0 and 10000.",
  PURPOSE_ACTIVE_INVALID: "Choose on or off.",
  BASIS_MODE_INVALID: "Choose opt-in or opt-out.",
  BASIS_UNCHANGED: "The purpose already uses this setting.",
  LAWFUL_BASIS_REQUIRED: "Marketing without recorded consent needs a lawful basis other than consent (contract, legitimate interest or legal obligation).",
  LAWFUL_BASIS_STATEMENT_REQUIRED: "Explain the reason in 20 to 2000 characters. It is kept in the audit history.",
  ADDRESS_INVALID: "Enter a single valid email address.",
  SUPPRESSION_NOT_FOUND: "Suppression not found.",
  SUPPRESSION_ALREADY_REVOKED: "This suppression was already lifted.",
  SUPPRESSION_REASON_INVALID: "Admins can add manual suppressions only; bounces and complaints come from the provider.",
  REVOKE_REASON_REQUIRED: "Give a reason of 3 to 500 characters for lifting the suppression.",
  EXPIRY_INVALID: "The end date must be in the future.",
  SETTINGS_INVALID: "Links must start with https://, and the support address must be an email address.",
  POSTAL_ADDRESS_INVALID: "Enter the postal address in 5 to 500 characters, without < or >.",
  CONSENT_INVALID: "The consent record is incomplete or invalid.",
  EVIDENCE_REQUIRED: "Recorded consent needs evidence: the form, the import batch or a note on how it was given.",
  QUERY_INVALID: "The filter is invalid.",
};

export class PreferenceServiceError extends Error {
  constructor(public readonly code: PreferenceErrorCode) {
    super(code);
    this.name = "PreferenceServiceError";
  }
}

export const PREFERENCE_AUDIT = {
  PURPOSE_CREATED: "COMMUNICATION_PURPOSE_CREATED",
  PURPOSE_UPDATED: "COMMUNICATION_PURPOSE_UPDATED",
  PURPOSE_BASIS_CHANGED: "COMMUNICATION_PURPOSE_BASIS_CHANGED",
  SETTINGS_UPDATED: "COMMUNICATION_PREFERENCE_SETTINGS_UPDATED",
  SUPPRESSION_ADDED: "COMMUNICATION_SUPPRESSION_ADDED",
  SUPPRESSION_REVOKED: "COMMUNICATION_SUPPRESSION_REVOKED",
  CONSENT_RECORDED: "COMMUNICATION_CONSENT_RECORDED",
} as const;

type Tx = Queryable;
type ScopeKey = string;
export type SubjectRef = { entityType: string; entityId: string };

function requireTenant(actor: PreferenceActor): string {
  if (!actor?.id || !actor.tenantId) throw new PreferenceServiceError("TENANT_CONTEXT_REQUIRED");
  return actor.tenantId;
}
function requireAdmin(actor: PreferenceActor): string {
  const tenantId = requireTenant(actor);
  if (!actor.isTenantAdmin && !actor.isPlatformAdmin) throw new PreferenceServiceError("FORBIDDEN");
  return tenantId;
}
/** Lawful-basis overrides: Tenant Admins only (a platform admin must act inside the workspace as its admin). */
function requireTenantAdminOnly(actor: PreferenceActor): string {
  const tenantId = requireTenant(actor);
  if (!actor.isTenantAdmin) throw new PreferenceServiceError("FORBIDDEN");
  return tenantId;
}
function tenantContext(tenantId: string, userId = "") {
  return { id: userId, tenantId, roleId: null };
}
async function inTenant<T>(tenantId: string, userId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  return withTransaction(tenantContext(tenantId, userId), work);
}
function cleanText(value: unknown, max: number): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max + 1) : "";
}
function iso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
const subjectForRecipient = (recipientId: string) => `r:${recipientId}`;
const subjectForEntity = (ref: SubjectRef) => `e:${ref.entityType}:${ref.entityId}`;
function normalizeEntity(ref: SubjectRef | null | undefined): SubjectRef | null {
  if (!ref) return null;
  const entityType = String(ref.entityType ?? "").trim().toUpperCase();
  const entityId = String(ref.entityId ?? "").trim();
  if (!/^[A-Z_]{2,40}$/.test(entityType) || !entityId || entityId.length > 128) return null;
  return { entityType, entityId };
}
const LINKABLE = new Set(["LEAD", "OPPORTUNITY"]);
/** A pg result's rows (a result always has them; test doubles of a caller's transaction may not). */
function rowsOf<T>(result: { rows?: T[] } | null | undefined): T[] {
  return Array.isArray(result?.rows) ? result.rows : [];
}

/** Audit-safe view of an address: masked, plus the domain and a short hash prefix. Never the address. */
export function auditAddress(recipient: NormalizedRecipient) {
  return { address: maskRecipient(recipient.normalized), domain: recipient.domain, hashPrefix: recipient.hash.slice(0, 12) };
}

// ---------------------------------------------------------------------------------------------
// Building blocks (all take the caller's tenant transaction).
// ---------------------------------------------------------------------------------------------

export async function ensureRecipient(tx: Tx, tenantId: string, recipient: NormalizedRecipient, link?: { entity: SubjectRef | null; source: "SEND" | "CONSENT" | "IMPORT" | "FORM" | "ADMIN" | "MIGRATION" }): Promise<string> {
  const row = (await tx.query<{ id: string }>(
    `insert into "CommunicationRecipient" (id, "tenantId", channel, "addressHash", address, "addressDomain", "normalizationVersion")
     values ($1, $2, 'EMAIL', $3, $4, $5, 1)
     on conflict ("tenantId", channel, "addressHash") do update set "updatedAt" = "CommunicationRecipient"."updatedAt"
     returning id`,
    [randomUUID(), tenantId, recipient.hash, recipient.normalized, recipient.domain],
  )).rows[0];
  if (!row) throw new Error("COMM_RECIPIENT_UPSERT_FAILED");
  const entity = normalizeEntity(link?.entity);
  if (entity && LINKABLE.has(entity.entityType)) {
    await tx.query(
      `insert into "CommunicationRecipientLink" (id, "tenantId", "recipientId", "entityType", "entityId", source)
       values ($1, $2, $3, $4, $5, $6) on conflict ("tenantId", "recipientId", "entityType", "entityId") do nothing`,
      [randomUUID(), tenantId, row.id, entity.entityType, entity.entityId, link!.source],
    );
  }
  return row.id;
}

export type ConsentEventInput = {
  tenantId: string;
  subject: { recipientId: string } | { entity: SubjectRef };
  channel: PreferenceChannel;
  scopeKey: ScopeKey;
  status: ConsentStatus;
  source: "PREFERENCE_PAGE" | "ONE_CLICK" | "LEGACY_LINK" | "ADMIN" | "IMPORT" | "FORM" | "API" | "SYSTEM" | "LEGACY_ADMIN";
  actor: { kind: "RECIPIENT" | "SYSTEM" } | { kind: "USER"; userId: string };
  lawfulBasis?: LawfulBasis | null;
  policyVersion?: string | null;
  evidence?: Record<string, string>;
  occurredAt?: Date;
};

const SCOPE_PATTERN = /^(channel|category:(TRANSACTIONAL|BUSINESS|MARKETING)|purpose:[a-z][a-z0-9_]{1,39})$/;

/** Appends one consent event; the 0181 trigger updates "CommunicationConsentState". */
export async function recordConsentEvent(tx: Tx, input: ConsentEventInput): Promise<string> {
  if (!SCOPE_PATTERN.test(input.scopeKey) || !isPreferenceChannel(input.channel)) throw new PreferenceServiceError("CONSENT_INVALID");
  const id = randomUUID();
  let recipientId: string | null = null;
  let entity: SubjectRef | null = null;
  let subjectKey: string;
  if ("recipientId" in input.subject) {
    recipientId = input.subject.recipientId;
    subjectKey = subjectForRecipient(recipientId);
  } else {
    entity = normalizeEntity(input.subject.entity);
    if (!entity) throw new PreferenceServiceError("CONSENT_INVALID");
    subjectKey = subjectForEntity(entity);
  }
  await tx.query(
    `insert into "CommunicationConsentEvent"
       (id, "tenantId", "subjectKey", "recipientId", "entityType", "entityId", channel, "scopeKey", status, source, "actorKind", "actorUserId",
        "lawfulBasis", "policyVersion", evidence, "occurredAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [id, input.tenantId, subjectKey, recipientId, entity?.entityType ?? null, entity?.entityId ?? null, input.channel, input.scopeKey, input.status, input.source,
      input.actor.kind, input.actor.kind === "USER" ? input.actor.userId : null, input.lawfulBasis ?? null, input.policyVersion ?? null,
      JSON.stringify(input.evidence ?? {}), (input.occurredAt ?? new Date()).toISOString()],
  );
  return id;
}

export type SuppressionInput = {
  tenantId: string;
  recipient: NormalizedRecipient;
  recipientId?: string | null;
  reason: SuppressionReason;
  source: "PROVIDER_EVENT" | "ADMIN" | "PREFERENCE_PAGE" | "ONE_CLICK" | "SYSTEM" | "LEGACY_LINK" | "LEGACY_ADMIN" | "LEGACY_PROVIDER_EVENT";
  sourceRef?: string | null;
  note?: string | null;
  legacyReason?: string | null;
  expiresAt?: Date | null;
  createdBy?: string | null;
};

/** Adds an active suppression unless one exists for this address and reason. Idempotent. */
export async function addTenantSuppression(tx: Tx, input: SuppressionInput): Promise<{ id: string | null; created: boolean }> {
  const recipientId = input.recipientId ?? (await ensureRecipient(tx, input.tenantId, input.recipient));
  const sourceRef = input.sourceRef && /^[A-Za-z0-9._:-]{1,200}$/.test(input.sourceRef) ? input.sourceRef : null;
  const row = (await tx.query<{ id: string }>(
    `insert into "CommunicationSuppressionEntry"
       (id, "tenantId", channel, "addressHash", "recipientId", reason, source, "sourceRef", note, "legacyReason", "expiresAt", "createdBy")
     values ($1, $2, 'EMAIL', $3, $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict ("tenantId", channel, "addressHash", reason) where "revokedAt" is null do nothing
     returning id`,
    [randomUUID(), input.tenantId, input.recipient.hash, recipientId, input.reason, input.source, sourceRef, input.note ?? null,
      input.legacyReason ? input.legacyReason.slice(0, 80) : null, input.expiresAt ? input.expiresAt.toISOString() : null, input.createdBy ?? null],
  )).rows[0];
  return { id: row?.id ?? null, created: !!row };
}

export async function getPreferenceSettings(tx: Tx, tenantId: string) {
  const row = (await tx.query<{
    displayName: string | null; privacyPolicyUrl: string | null; acceptableUseUrl: string | null;
    supportEmail: string | null; supportUrl: string | null; policyVersion: string | null; postalAddress: string | null; updatedAt: Date | null;
  }>(
    `select "displayName", "privacyPolicyUrl", "acceptableUseUrl", "supportEmail", "supportUrl", "policyVersion", "postalAddress", "updatedAt"
     from "CommunicationPreferenceSettings" where "tenantId" = $1`, [tenantId])).rows[0];
  return {
    displayName: row?.displayName ?? null,
    privacyPolicyUrl: row?.privacyPolicyUrl ?? null,
    acceptableUseUrl: row?.acceptableUseUrl ?? null,
    supportEmail: row?.supportEmail ?? null,
    supportUrl: row?.supportUrl ?? null,
    policyVersion: row?.policyVersion ?? null,
    postalAddress: row?.postalAddress ?? null,
    updatedAt: iso(row?.updatedAt),
  };
}

/**
 * The workspace postal address for {{system.postal_address}} (WP-J's SendIntentDeps.postalAddress), from
 * Settings > Messaging > Email preferences. Null until a workspace admin sets it: WP-J then refuses block
 * templates with POSTAL_ADDRESS_REQUIRED.
 */
export async function getWorkspacePostalAddress(tx: Tx, tenantId: string): Promise<string | null> {
  const row = rowsOf(await tx.query<{ postalAddress: string | null }>(
    `select "postalAddress" from "CommunicationPreferenceSettings" where "tenantId" = $1`, [tenantId]))[0];
  const value = row?.postalAddress?.trim();
  return value ? value : null;
}

/** A postal address as typed (one or more lines): 5-500 characters, no markup or control characters. */
export function cleanPostalAddress(value: unknown): string | null | "INVALID" {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return "INVALID";
  const text = value.replace(/\r\n?/g, "\n").split("\n").map(line => line.trim()).filter(Boolean).join("\n");
  if (!text) return null;
  if (text.length < 5 || text.length > 500 || /[\u0000-\u0009\u000b-\u001f\u007f<>]/.test(text)) return "INVALID";
  return text;
}

type PurposeRow = ConsentPurpose & { id: string | null; lawfulBasisStatement?: string | null; lawfulBasisSetAt?: string | null };

async function loadPurposeRows(tx: Tx, tenantId: string): Promise<PurposeRow[]> {
  return (await tx.query<PurposeRow>(
    `select id, key, label, description, category, "consentMode", "lawfulBasis", "lawfulBasisStatement", "lawfulBasisSetAt", "isActive", "isDefault", "sortOrder"
     from "CommunicationConsentPurpose" where "tenantId" = $1`, [tenantId])).rows;
}

/** Stored purposes plus starter defaults not stored yet (read-only: safe in the claim-time recheck). */
export async function loadEffectivePurposes(tx: Tx, tenantId: string): Promise<ConsentPurpose[]> {
  return effectivePurposes(await loadPurposeRows(tx, tenantId));
}

/** Writes the starter purposes a workspace has no row for (new workspaces after 0181). */
export async function ensureDefaultPurposes(tx: Tx, tenantId: string) {
  for (const purpose of DEFAULT_PURPOSES) {
    await tx.query(
      `insert into "CommunicationConsentPurpose" (id, "tenantId", key, label, description, category, "consentMode", "isDefault", "sortOrder", "createdBy")
       values ($1, $2, $3, $4, $5, $6, $7, true, $8, 'system:defaults') on conflict ("tenantId", key) do nothing`,
      [randomUUID(), tenantId, purpose.key, purpose.label, purpose.description, purpose.category, purpose.consentMode, purpose.sortOrder],
    );
  }
}

async function subjectKeysForRecipient(tx: Tx, tenantId: string, recipientId: string | null, entity: SubjectRef | null): Promise<string[]> {
  const keys: string[] = [];
  if (recipientId) {
    keys.push(subjectForRecipient(recipientId));
    const links = rowsOf(await tx.query<{ entityType: string; entityId: string }>(
      `select "entityType", "entityId" from "CommunicationRecipientLink" where "tenantId" = $1 and "recipientId" = $2 order by "createdAt" limit 50`,
      [tenantId, recipientId]));
    for (const link of links) keys.push(subjectForEntity(link));
  }
  if (entity) keys.push(subjectForEntity(entity));
  return [...new Set(keys)];
}

async function loadDecisions(tx: Tx, tenantId: string, channel: PreferenceChannel, subjectKeys: string[]): Promise<ConsentDecisionFact[]> {
  if (!subjectKeys.length) return [];
  return rowsOf(await tx.query<{ scopeKey: string; status: ConsentStatus; occurredAt: Date }>(
    `select "scopeKey", status, "occurredAt" from "CommunicationConsentState"
     where "tenantId" = $1 and channel = $2 and "subjectKey" = any($3::text[])`,
    [tenantId, channel, subjectKeys]));
}

async function loadTenantSuppressions(tx: Tx, tenantId: string, hash: string) {
  return rowsOf(await tx.query<{ id: string; reason: SuppressionReason; source: string; expiresAt: Date | null }>(
    `select id, reason, source, "expiresAt" from "CommunicationSuppressionEntry"
     where "tenantId" = $1 and channel = 'EMAIL' and "addressHash" = $2 and "revokedAt" is null`,
    [tenantId, hash]));
}

// ---------------------------------------------------------------------------------------------
// Eligibility (WP-J calls this at enqueue and again at claim).
// ---------------------------------------------------------------------------------------------

export type EligibilityInput =
  | { scope: "TENANT"; tenantId: string; channel?: "EMAIL"; address: unknown; purposeKey: string | null | undefined; entity?: SubjectRef | null; /** Do not Email doesn't hold back a sign-in code. */ signInCode?: boolean }
  | { scope: "PLATFORM"; address: unknown };

/**
 * Reads every fact checkRecipientEligibility needs, in the caller's transaction (tenant scope) or on
 * the owner path (platform scope: the P1 "PlatformEmailSuppression" table). Read-only.
 */
export async function loadRecipientEligibilityFacts(input: EligibilityInput, tx?: Tx, now = new Date()): Promise<EligibilityFacts> {
  const recipient = normalizeRecipientForHash(input.address);
  if (input.scope === "PLATFORM") {
    if (!recipient) return { recipientValid: false, suppressions: [], purpose: null, decisions: [], now };
    // Platform table (owner path only, as comm-suppression.ts): a fixed read by the address hash.
    const rows = await queryAsSystem<{ reason: SuppressionReason }>(
      `select reason from public."PlatformEmailSuppression" where "addressHash" = $1 and "revokedAt" is null`, [recipient.hash], tx);
    return { recipientValid: true, suppressions: rows, purpose: null, decisions: [], now };
  }
  const work = async (client: Tx): Promise<EligibilityFacts> => {
    const purposes = await loadEffectivePurposes(client, input.tenantId);
    const purpose = input.purposeKey ? purposes.find(item => item.key === input.purposeKey) ?? null : null;
    if (!recipient) return { recipientValid: false, suppressions: [], purpose, decisions: [], now, doNotEmail: false };
    const suppressions = await loadTenantSuppressions(client, input.tenantId, recipient.hash);
    const found = (await client.query<{ id: string }>(
      `select id from "CommunicationRecipient" where "tenantId" = $1 and channel = 'EMAIL' and "addressHash" = $2`, [input.tenantId, recipient.hash])).rows[0];
    const subjects = await subjectKeysForRecipient(client, input.tenantId, found?.id ?? null, normalizeEntity(input.entity));
    const decisions = await loadDecisions(client, input.tenantId, input.channel ?? "EMAIL", subjects);
    // Owner decision 14 Dec 2026: the Do not Email fact (record flag / address flag / recipient opt-out).
    const doNotEmail = !input.signInCode && await doNotEmailFact(client, input.tenantId, { recipient, entity: normalizeEntity(input.entity) });
    return { recipientValid: true, suppressions, purpose, decisions, now, doNotEmail };
  };
  return tx ? work(tx) : inTenant(input.tenantId, "", work);
}

/**
 * A team member cleared Do not Email on a lead (owner decision 14 Dec 2026): the person's own unsubscribe
 * of that address (a recipient-level opt-out, which also refuses sends to the address) is reset, so the
 * lead can be emailed again. Records one RESET per current opt-out (source ADMIN, actor the user):
 * nothing is deleted. Suppressions (bounces, complaints, manual, legacy unsubscribes) are NOT lifted here;
 * a workspace admin lifts those in Settings > Messaging > Email preferences. Returns the RESETs written.
 */
export async function resetRecipientOptOutsForAddress(tx: Tx, tenantId: string, address: unknown, userId: string): Promise<number> {
  const recipient = normalizeRecipientForHash(address);
  if (!recipient) return 0;
  const found = rowsOf(await tx.query<{ id: string }>(
    `select id from "CommunicationRecipient" where "tenantId" = $1 and channel = 'EMAIL' and "addressHash" = $2`, [tenantId, recipient.hash]))[0];
  if (!found) return 0;
  const subject = subjectForRecipient(found.id);
  await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`comm-pref:${tenantId}:${subject}`]);
  const optOuts = rowsOf(await tx.query<{ scopeKey: string }>(
    `select "scopeKey" from "CommunicationConsentState" where "tenantId" = $1 and "subjectKey" = $2 and channel = 'EMAIL' and status = 'OPTED_OUT'`, [tenantId, subject]));
  for (const optOut of optOuts) {
    await recordConsentEvent(tx, {
      tenantId, subject: { recipientId: found.id }, channel: "EMAIL", scopeKey: optOut.scopeKey, status: "RESET", source: "ADMIN",
      actor: { kind: "USER", userId }, evidence: { via: "do_not_email_cleared" },
    });
  }
  return optOuts.length;
}

/** Loader + the pure decision, for callers that don't need the facts. */
export async function evaluateRecipientEligibility(input: EligibilityInput, tx?: Tx, now = new Date()): Promise<EligibilityDecision> {
  const facts = await loadRecipientEligibilityFacts(input, tx, now);
  return input.scope === "PLATFORM"
    ? checkRecipientEligibility({ scope: "PLATFORM", channel: "EMAIL" }, facts)
    : checkRecipientEligibility({ scope: "TENANT", channel: input.channel ?? "EMAIL", purposeKey: input.purposeKey }, facts);
}

/** The opaque links for one message (WP-J): mints a token and returns the RFC 8058 inputs. */
export async function issueRecipientToken(tx: Tx, input: { tenantId: string; address: unknown; purposeKey: string | null; entity?: SubjectRef | null }): Promise<string | null> {
  const recipient = normalizeRecipientForHash(input.address);
  if (!recipient) return null;
  const recipientId = await ensureRecipient(tx, input.tenantId, recipient, { entity: input.entity ?? null, source: "SEND" });
  return mintPreferenceToken({ tenantId: input.tenantId, recipientId, channel: "EMAIL", purposeKey: input.purposeKey });
}

// ---------------------------------------------------------------------------------------------
// Legacy B10 path: mirrors in, negative facts out.
// ---------------------------------------------------------------------------------------------

/**
 * The legacy queue's extra check (email only), at enqueue and again at claim: an active tenant
 * suppression (SUPPRESSED) or the Do not Email fact (DO_NOT_EMAIL), for every source. Never requires
 * consent. Every source is treated the same but one: Do not Email doesn't hold back a sign-in code.
 */
export async function legacyPreferenceBlock(tenantId: string, channel: string, address: string, sourceType: string | null | undefined, entity: SubjectRef | null, tx?: Tx): Promise<RefusalCode | null> {
  if (channel !== "EMAIL") return null;
  const recipient = normalizeRecipientForHash(address);
  if (!recipient) return null;
  const run = async (client: Tx) => {
    const suppressions = await loadTenantSuppressions(client, tenantId, recipient.hash);
    const doNotEmail = !isSignInCode(sourceType) && await doNotEmailFact(client, tenantId, { recipient, entity: normalizeEntity(entity) });
    return legacySendBlockedByPreferences({ recipientValid: true, suppressions, now: new Date(), doNotEmail });
  };
  return tx ? run(tx) : inTenant(tenantId, "", run);
}

function legacyReasonToReason(reason: string | null | undefined): SuppressionReason {
  const text = String(reason ?? "").toUpperCase();
  if (/COMPLAIN|SPAM/.test(text)) return "COMPLAINT";
  if (/BOUNCE/.test(text)) return "HARD_BOUNCE";
  if (/UNSUBSCRIBE|OPT_?OUT|STOP/.test(text)) return "UNSUBSCRIBE";
  return "MANUAL";
}

/** Legacy suppression writers (admin form, provider webhook, old unsubscribe link) mirror here. */
export async function mirrorLegacySuppression(input: { tenantId: string; address: string; legacyReason: string | null; source: "LEGACY_ADMIN" | "LEGACY_PROVIDER_EVENT" | "LEGACY_LINK"; expiresAt?: string | null; createdBy?: string | null }, tx?: Tx) {
  const recipient = normalizeRecipientForHash(input.address);
  if (!recipient) return { created: false };
  const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
  const reason = legacyReasonToReason(input.legacyReason);
  const run = async (client: Tx) => {
    const added = await addTenantSuppression(client, {
      tenantId: input.tenantId, recipient, reason, source: input.source,
      legacyReason: input.legacyReason, expiresAt: expiresAt && Number.isFinite(expiresAt.getTime()) ? expiresAt : null, createdBy: input.createdBy ?? null,
    });
    // Owner decision Q3/Q4 (14 Dec 2026): a hard bounce, a complaint or an unsubscribe reported by a legacy
    // provider, or an old unsubscribe link, sets Do not Email on every lead with the address. A manual
    // admin suppression doesn't (it still refuses every send as SUPPRESSED).
    const automatic = input.source === "LEGACY_LINK" ? "LEGACY_LINK"
      : input.source === "LEGACY_PROVIDER_EVENT" && reason === "HARD_BOUNCE" ? "HARD_BOUNCE"
        : input.source === "LEGACY_PROVIDER_EVENT" && reason === "COMPLAINT" ? "COMPLAINT"
          : input.source === "LEGACY_PROVIDER_EVENT" && reason === "UNSUBSCRIBE" ? "UNSUBSCRIBE" : null;
    if (automatic) {
      await setDoNotEmailForAddress(client, input.tenantId, recipient, {
        source: automatic, actor: { kind: automatic === "LEGACY_LINK" || automatic === "UNSUBSCRIBE" ? "RECIPIENT" : "SYSTEM" },
        sourceRef: added.id ? `suppression:${added.id}` : null,
      });
    }
    return added;
  };
  return tx ? run(tx) : inTenant(input.tenantId, input.createdBy ?? "", run);
}

/** The consent card (legacy per-record consent) mirrors here: channel-wide events on the record. */
export async function mirrorLegacyConsent(input: { tenantId: string; entityType: string; entityId: string; channel: string; status: "OPTED_IN" | "OPTED_OUT"; lawfulBasis?: string | null; source: "LEGACY_ADMIN" | "LEGACY_LINK"; actorUserId?: string | null }, tx?: Tx) {
  if (!isPreferenceChannel(input.channel)) return null; // PHONE stays with telephony's do-not-call list
  const entity = normalizeEntity({ entityType: input.entityType, entityId: input.entityId });
  if (!entity) return null;
  // A legacy opt-in counts as recorded consent only with lawful basis CONSENT; otherwise it just lifts an opt-out.
  const status: ConsentStatus = input.status === "OPTED_OUT" ? "OPTED_OUT" : input.lawfulBasis === "CONSENT" ? "OPTED_IN" : "RESET";
  const run = async (client: Tx) => {
    const eventId = await recordConsentEvent(client, {
      tenantId: input.tenantId, subject: { entity }, channel: input.channel as PreferenceChannel, scopeKey: "channel", status, source: input.source,
      actor: input.actorUserId ? { kind: "USER", userId: input.actorUserId } : { kind: "RECIPIENT" },
      lawfulBasis: isLawfulBasis(input.lawfulBasis) ? input.lawfulBasis : null, evidence: { via: "legacy" },
    });
    // Owner decision 14 Dec 2026: the record's lead flag follows (opt-out sets the channel's flag; a team
    // member's opt-in clears it). The consent card is gone; this keeps the old API and links consistent.
    const flag = FLAG_FOR_CHANNEL[input.channel as PreferenceChannel];
    const current = await flagsForEntity(client, input.tenantId, entity);
    const wanted = input.status === "OPTED_OUT";
    if (current && current[flag] !== wanted && (wanted || input.actorUserId)) {
      await client.query(`update "Lead" set "${flag}" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [input.tenantId, current.leadId, wanted]);
      await recordFlagChanges(client, input.tenantId, [{ leadId: current.leadId, flag, oldValue: !wanted, newValue: wanted }], {
        source: input.source === "LEGACY_LINK" ? "LEGACY_LINK" : "LEGACY_ADMIN",
        actor: input.actorUserId ? { kind: "USER", userId: input.actorUserId } : { kind: "RECIPIENT" },
        via: { entityType: entity.entityType as "LEAD" | "OPPORTUNITY", entityId: entity.entityId }, sourceRef: `consent:${eventId}`,
      });
    }
    return eventId;
  };
  return tx ? run(tx) : inTenant(input.tenantId, input.actorUserId ?? "", run);
}

// ---------------------------------------------------------------------------------------------
// Public preference page and one-click unsubscribe.
// ---------------------------------------------------------------------------------------------

export type PreferencePageView =
  | { state: "invalid" }
  | {
      state: "valid" | "expired";
      token: string;
      displayName: string;
      maskedAddress: string;
      channel: PreferenceChannel;
      /** The person is unsubscribed (their own opt-out is current). */
      unsubscribed: boolean;
      /** "I unsubscribed by mistake" is offered: their own unsubscribe is current and the link isn't expired. */
      canUndo: boolean;
      /** A hard bounce or complaint blocks delivery whatever the person chooses. */
      deliveryBlocked: boolean;
      links: { privacyPolicyUrl: string | null; acceptableUseUrl: string | null; supportEmail: string | null; supportUrl: string | null };
    };

type TokenContext = { payload: PreferenceTokenPayload; expired: boolean; token: string };

function openToken(token: string, now: Date): TokenContext | null {
  const decoded = decodePreferenceToken(token, { now });
  if (decoded.status === "invalid") return null;
  return { payload: decoded.payload, expired: decoded.status === "expired", token };
}

async function loadRecipientForToken(tx: Tx, payload: PreferenceTokenPayload) {
  return (await tx.query<{ id: string; address: string; addressHash: string; addressDomain: string }>(
    `select id, address, "addressHash", "addressDomain" from "CommunicationRecipient" where "tenantId" = $1 and id = $2`, [payload.tenantId, payload.recipientId])).rows[0] ?? null;
}

async function displayNameFor(tenantId: string, settingsName: string | null) {
  if (settingsName) return settingsName;
  // Public page: the workspace's own name, one row by the id inside an authenticated token.
  const tenant = await queryOneAsSystem<{ name: string }>(`select name from "Tenant" where id = $1`, [tenantId]);
  return tenant?.name?.trim() || "the sender";
}

/** The person's own current opt-outs of this address (any scope), with the event that made each. */
async function recipientOwnOptOuts(tx: Tx, tenantId: string, recipientId: string, channel: PreferenceChannel) {
  return rowsOf(await tx.query<{ scopeKey: string; eventId: string; actorKind: string }>(
    `select s."scopeKey", s."eventId", e."actorKind"
       from "CommunicationConsentState" s
       join "CommunicationConsentEvent" e on e."tenantId" = s."tenantId" and e.id = s."eventId"
      where s."tenantId" = $1 and s."subjectKey" = $2 and s.channel = $3 and s.status = 'OPTED_OUT'`,
    [tenantId, subjectForRecipient(recipientId), channel]));
}

/**
 * Review M-6: the suppression sources a person's own unsubscribe creates (the preference page, RFC 8058
 * one-click, the legacy per-message unsubscribe link). "I unsubscribed by mistake" may lift only these;
 * UNSUBSCRIBE suppressions from any other source (staff entries, the 0181 migration of legacy free-text
 * reasons, the old admin list, system) are never lifted by the recipient.
 */
export const RECIPIENT_UNSUBSCRIBE_SOURCES: readonly string[] = Object.freeze(["PREFERENCE_PAGE", "ONE_CLICK", "LEGACY_LINK"]);

/** Review M-6 (pure): may the person undo, given their opt-outs and the address's active suppressions? */
export function recipientCanUndoUnsubscribe(optOuts: ReadonlyArray<{ actorKind: string }>, suppressions: ReadonlyArray<{ reason: string; source: string }>): { unsubscribed: boolean; canUndo: boolean } {
  const unsubscribeRows = suppressions.filter(row => row.reason === "UNSUBSCRIBE");
  const own = unsubscribeRows.filter(row => RECIPIENT_UNSUBSCRIBE_SOURCES.includes(row.source));
  const unsubscribed = optOuts.length > 0 || unsubscribeRows.length > 0;
  // Only when everything that unsubscribes the address is the person's own: otherwise "undo" would lift
  // part of it and still leave the address blocked by an entry someone else made.
  const ownOnly = optOuts.every(row => row.actorKind === "RECIPIENT") && own.length === unsubscribeRows.length;
  return { unsubscribed, canUndo: unsubscribed && ownOnly };
}

/** What the page shows. Never throws for a bad token; GET never changes anything. */
export async function loadPreferencePage(token: string, now = new Date()): Promise<PreferencePageView> {
  const context = openToken(token, now);
  if (!context) return { state: "invalid" };
  const { payload } = context;
  const view = await inTenant(payload.tenantId, "", async tx => {
    const recipient = await loadRecipientForToken(tx, payload);
    if (!recipient) return null;
    const settings = await getPreferenceSettings(tx, payload.tenantId);
    const optOuts = await recipientOwnOptOuts(tx, payload.tenantId, recipient.id, payload.channel);
    const suppressions = await loadTenantSuppressions(tx, payload.tenantId, recipient.addressHash);
    return { recipient, settings, optOuts, suppressions };
  });
  if (!view) return { state: "invalid" };
  // A fresh link (renewable, E10) once the old one is a month old.
  const renewed = !context.expired && now.getTime() / 1000 - payload.issuedAt > 30 * 86_400
    ? mintPreferenceToken({ tenantId: payload.tenantId, recipientId: payload.recipientId, channel: payload.channel, purposeKey: payload.purposeKey, now })
    : token;
  const { unsubscribed, canUndo } = recipientCanUndoUnsubscribe(view.optOuts, view.suppressions);
  return {
    state: context.expired ? "expired" : "valid",
    token: renewed,
    displayName: await displayNameFor(payload.tenantId, view.settings.displayName),
    maskedAddress: maskRecipient(view.recipient.address),
    channel: payload.channel,
    unsubscribed,
    canUndo: !context.expired && canUndo,
    deliveryBlocked: view.suppressions.some(row => row.reason === "HARD_BOUNCE" || row.reason === "COMPLAINT"),
    links: { privacyPolicyUrl: view.settings.privacyPolicyUrl, acceptableUseUrl: view.settings.acceptableUseUrl, supportEmail: view.settings.supportEmail, supportUrl: view.settings.supportUrl },
  };
}

export type PreferenceWriteResult = { ok: false } | { ok: true; changed: number; expired: boolean; leadsChanged?: number };

async function lockSubject(tx: Tx, tenantId: string, subjectKey: string) {
  await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`comm-pref:${tenantId}:${subjectKey}`]);
}

/**
 * The person unsubscribes (one-click or the page): one channel-wide opt-out event (unless one is already
 * current) and Do not Email on every lead of the workspace with this address that doesn't have it yet
 * (history source UNSUBSCRIBE, actor RECIPIENT, reference = the opt-out event). Idempotent.
 */
async function unsubscribeRecipient(tx: Tx, payload: PreferenceTokenPayload, recipient: { id: string; address: string; addressHash: string; addressDomain: string }, source: "PREFERENCE_PAGE" | "ONE_CLICK", now: Date) {
  const settings = await getPreferenceSettings(tx, payload.tenantId);
  const current = (await tx.query<{ status: ConsentStatus; eventId: string }>(
    `select status, "eventId" from "CommunicationConsentState" where "tenantId" = $1 and "subjectKey" = $2 and channel = $3 and "scopeKey" = 'channel'`,
    [payload.tenantId, subjectForRecipient(payload.recipientId), payload.channel])).rows[0];
  let changed = 0;
  let eventId = current?.status === "OPTED_OUT" ? current.eventId : null;
  if (!eventId) {
    eventId = await recordConsentEvent(tx, {
      tenantId: payload.tenantId, subject: { recipientId: payload.recipientId }, channel: payload.channel, scopeKey: "channel", status: "OPTED_OUT", source,
      actor: { kind: "RECIPIENT" }, policyVersion: settings.policyVersion, evidence: { via: source === "ONE_CLICK" ? "rfc8058" : "preference_page" }, occurredAt: now,
    });
    changed += 1;
  }
  const leads = payload.channel === "EMAIL"
    ? await setDoNotEmailForAddress(tx, payload.tenantId, { normalized: recipient.address, domain: recipient.addressDomain, hash: recipient.addressHash }, {
      source: "UNSUBSCRIBE", actor: { kind: "RECIPIENT" }, sourceRef: `consent:${eventId}`,
    })
    : [];
  return { changed: changed + leads.length, leadsChanged: leads.length };
}

/**
 * RFC 8058 one-click (idempotent): the person is unsubscribed from ALL email of this workspace (owner
 * decision 14 Dec 2026: Do not Email, whatever purpose the link names). A repeat POST changes nothing
 * and still answers OK.
 */
export async function applyOneClickUnsubscribe(token: string, now = new Date()): Promise<PreferenceWriteResult> {
  const context = openToken(token, now);
  if (!context) return { ok: false };
  const { payload } = context;
  return inTenant(payload.tenantId, "", async tx => {
    const recipient = await loadRecipientForToken(tx, payload);
    if (!recipient) return { ok: false } as const;
    await lockSubject(tx, payload.tenantId, subjectForRecipient(payload.recipientId));
    const result = await unsubscribeRecipient(tx, payload, recipient, "ONE_CLICK", now);
    return { ok: true, changed: result.changed, leadsChanged: result.leadsChanged, expired: context.expired } as const;
  });
}

/**
 * The page's form (POST, works without JavaScript):
 *   action=unsubscribe (or the older unsubscribe_all): as one-click;
 *   action=undo: "I unsubscribed by mistake" — only while the link is not expired and only the person's
 *   OWN opt-outs (actor RECIPIENT; an opt-out recorded by a team member or a migration is never undone
 *   here). Writes a RESET for each, lifts their UNSUBSCRIBE suppressions (never a bounce, complaint or
 *   manual one) and clears Do not Email on the leads their unsubscribe set (contact-flags.ts).
 * Expired links can only unsubscribe.
 */
export async function applyPreferenceForm(token: string, form: { action: string; purposes?: string[] }, now = new Date()): Promise<PreferenceWriteResult> {
  const context = openToken(token, now);
  if (!context) return { ok: false };
  const { payload } = context;
  const action = form.action === "unsubscribe" || form.action === "unsubscribe_all" ? "unsubscribe" : form.action === "undo" ? "undo" : null;
  if (!action || (context.expired && action !== "unsubscribe")) return { ok: false };
  return inTenant(payload.tenantId, "", async tx => {
    const recipient = await loadRecipientForToken(tx, payload);
    if (!recipient) return { ok: false } as const;
    await lockSubject(tx, payload.tenantId, subjectForRecipient(payload.recipientId));
    if (action === "unsubscribe") {
      const result = await unsubscribeRecipient(tx, payload, recipient, "PREFERENCE_PAGE", now);
      return { ok: true, changed: result.changed, leadsChanged: result.leadsChanged, expired: context.expired } as const;
    }
    const optOuts = await recipientOwnOptOuts(tx, payload.tenantId, recipient.id, payload.channel);
    // Review M-6: the same rule as the page's canUndo (nothing changes when any part isn't the person's own).
    if (!recipientCanUndoUnsubscribe(optOuts, await loadTenantSuppressions(tx, payload.tenantId, recipient.addressHash)).canUndo) return { ok: true, changed: 0, expired: false } as const;
    const settings = await getPreferenceSettings(tx, payload.tenantId);
    let changed = 0;
    for (const optOut of optOuts) {
      await recordConsentEvent(tx, {
        tenantId: payload.tenantId, subject: { recipientId: payload.recipientId }, channel: payload.channel, scopeKey: optOut.scopeKey, status: "RESET",
        source: "PREFERENCE_PAGE", actor: { kind: "RECIPIENT" }, policyVersion: settings.policyVersion, evidence: { via: "preference_page_undo" }, occurredAt: now,
      });
      changed += 1;
    }
    const lifted = rowsOf(await tx.query<{ id: string }>(
      `update "CommunicationSuppressionEntry" set "revokedAt" = now(), "revokedBy" = 'recipient', "revokeReason" = 'Recipient undid their unsubscribe on the preference page'
        where "tenantId" = $1 and channel = 'EMAIL' and "addressHash" = $2 and reason = 'UNSUBSCRIBE' and "revokedAt" is null
          and source = any($3::text[]) returning id`,
      [payload.tenantId, recipient.addressHash, RECIPIENT_UNSUBSCRIBE_SOURCES]));
    changed += lifted.length;
    const refs = [...optOuts.map(row => `consent:${row.eventId}`), ...lifted.map(row => `suppression:${row.id}`)];
    const cleared = payload.channel === "EMAIL" ? await clearUnsubscribeDoNotEmail(tx, payload.tenantId, refs) : [];
    changed += cleared.length;
    return { ok: true, changed, leadsChanged: cleared.length, expired: false } as const;
  });
}

// ---------------------------------------------------------------------------------------------
// Admin: purposes, lawful-basis overrides, settings, suppression list, consent records.
// ---------------------------------------------------------------------------------------------

export async function listPurposesForTenant(actor: PreferenceActor) {
  const tenantId = requireAdmin(actor);
  return inTenant(tenantId, actor.id, async tx => {
    await ensureDefaultPurposes(tx, tenantId);
    const rows = await loadPurposeRows(tx, tenantId);
    const history = (await tx.query<{ purposeKey: string; fromMode: string; toMode: string; lawfulBasis: string | null; statement: string; actorUserId: string; createdAt: Date }>(
      `select "purposeKey", "fromMode", "toMode", "lawfulBasis", statement, "actorUserId", "createdAt"
       from "CommunicationPurposeBasisChange" where "tenantId" = $1 order by "createdAt" desc limit 100`, [tenantId])).rows;
    return {
      purposes: rows.sort((a, b) => a.sortOrder - b.sortOrder || a.key.localeCompare(b.key)).map(row => ({ ...row, lawfulBasisSetAt: iso(row.lawfulBasisSetAt) })),
      basisHistory: history.map(row => ({ ...row, createdAt: iso(row.createdAt) })),
    };
  });
}

export async function createPurposeForTenant(actor: PreferenceActor, input: Record<string, unknown>) {
  const tenantId = requireAdmin(actor);
  const parsed = validateNewPurpose(input);
  if (!parsed.ok) throw new PreferenceServiceError(parsed.code);
  return inTenant(tenantId, actor.id, async tx => {
    const id = randomUUID();
    const row = (await tx.query<{ id: string }>(
      `insert into "CommunicationConsentPurpose" (id, "tenantId", key, label, description, category, "consentMode", "sortOrder", "createdBy")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict ("tenantId", key) do nothing returning id`,
      [id, tenantId, parsed.value.key, parsed.value.label, parsed.value.description, parsed.value.category, parsed.value.consentMode, parsed.value.sortOrder, actor.id])).rows[0];
    if (!row) throw new PreferenceServiceError("PURPOSE_KEY_TAKEN");
    await writeAuditRow(actor, { action: PREFERENCE_AUDIT.PURPOSE_CREATED, entityType: "CommunicationConsentPurpose", entityId: id, after: parsed.value }, tx);
    return { id, ...parsed.value, isActive: true, isDefault: false, lawfulBasis: null };
  });
}

export async function updatePurposeForTenant(actor: PreferenceActor, id: string, input: Record<string, unknown>) {
  const tenantId = requireAdmin(actor);
  const parsed = validatePurposePatch(input);
  if (!parsed.ok) throw new PreferenceServiceError(parsed.code);
  return inTenant(tenantId, actor.id, async tx => {
    const before = (await tx.query<PurposeRow & { id: string }>(`select id, key, label, description, "isActive", "sortOrder" from "CommunicationConsentPurpose" where "tenantId" = $1 and id = $2 for update`, [tenantId, String(id)])).rows[0];
    if (!before) throw new PreferenceServiceError("PURPOSE_NOT_FOUND");
    const next = { label: parsed.value.label ?? before.label, description: parsed.value.description !== undefined ? parsed.value.description : before.description, isActive: parsed.value.isActive ?? before.isActive, sortOrder: parsed.value.sortOrder ?? before.sortOrder };
    await tx.query(`update "CommunicationConsentPurpose" set label = $3, description = $4, "isActive" = $5, "sortOrder" = $6, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
      [tenantId, before.id, next.label, next.description, next.isActive, next.sortOrder]);
    await writeAuditRow(actor, { action: PREFERENCE_AUDIT.PURPOSE_UPDATED, entityType: "CommunicationConsentPurpose", entityId: before.id,
      before: { label: before.label, description: before.description, isActive: before.isActive, sortOrder: before.sortOrder }, after: next, extraMetadata: { key: before.key } }, tx);
    return { id: before.id, key: before.key, ...next };
  });
}

/**
 * Switches a purpose between opt-in and opt-out (Tenant Admin only). The statement is stored
 * append-only in "CommunicationPurposeBasisChange" and in the audit log; a marketing purpose on
 * opt-out also keeps the current basis and statement on the purpose row (0181 check constraint).
 */
export async function changePurposeBasisForTenant(actor: PreferenceActor, id: string, input: Record<string, unknown>) {
  const tenantId = requireTenantAdminOnly(actor);
  return inTenant(tenantId, actor.id, async tx => {
    const purpose = (await tx.query<PurposeRow & { id: string }>(
      `select id, key, category, "consentMode", "lawfulBasis", "lawfulBasisStatement" from "CommunicationConsentPurpose" where "tenantId" = $1 and id = $2 for update`, [tenantId, String(id)])).rows[0];
    if (!purpose) throw new PreferenceServiceError("PURPOSE_NOT_FOUND");
    const parsed = validateBasisChange(purpose, input);
    if (!parsed.ok) throw new PreferenceServiceError(parsed.code);
    const { consentMode, lawfulBasis, statement, keepStatementOnPurpose } = parsed.value;
    await tx.query(
      `update "CommunicationConsentPurpose" set "consentMode" = $3, "lawfulBasis" = $4, "lawfulBasisStatement" = $5,
         "lawfulBasisSetBy" = $6, "lawfulBasisSetAt" = case when $5::text is null then null else now() end, "updatedAt" = now()
       where "tenantId" = $1 and id = $2`,
      [tenantId, purpose.id, consentMode, lawfulBasis, keepStatementOnPurpose ? statement : null, keepStatementOnPurpose ? actor.id : null]);
    const changeId = randomUUID();
    await tx.query(
      `insert into "CommunicationPurposeBasisChange" (id, "tenantId", "purposeId", "purposeKey", category, "fromMode", "toMode", "lawfulBasis", statement, "actorUserId")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [changeId, tenantId, purpose.id, purpose.key, purpose.category, purpose.consentMode, consentMode, lawfulBasis, statement, actor.id]);
    await writeAuditRow(actor, {
      action: PREFERENCE_AUDIT.PURPOSE_BASIS_CHANGED, entityType: "CommunicationConsentPurpose", entityId: purpose.id,
      before: { consentMode: purpose.consentMode, lawfulBasis: purpose.lawfulBasis }, after: { consentMode, lawfulBasis },
      extraMetadata: { key: purpose.key, category: purpose.category, statement, basisChangeId: changeId },
    }, tx);
    return { id: purpose.id, key: purpose.key, category: purpose.category, consentMode, lawfulBasis, basisChangeId: changeId };
  });
}

const HTTPS_URL = /^https:\/\/[^\s<>"]+$/;
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

export async function getPreferenceSettingsForTenant(actor: PreferenceActor) {
  const tenantId = requireAdmin(actor);
  return inTenant(tenantId, actor.id, tx => getPreferenceSettings(tx, tenantId));
}

export async function updatePreferenceSettingsForTenant(actor: PreferenceActor, input: Record<string, unknown>) {
  const tenantId = requireAdmin(actor);
  const field = (name: string, max: number, pattern?: RegExp) => {
    const value = cleanText(input[name], max);
    if (!value) return null;
    if (value.length > max || (pattern && !pattern.test(value))) throw new PreferenceServiceError("SETTINGS_INVALID");
    return value;
  };
  const next = {
    displayName: field("displayName", 120),
    privacyPolicyUrl: field("privacyPolicyUrl", 500, HTTPS_URL),
    acceptableUseUrl: field("acceptableUseUrl", 500, HTTPS_URL),
    supportEmail: field("supportEmail", 254, EMAIL),
    supportUrl: field("supportUrl", 500, HTTPS_URL),
    policyVersion: field("policyVersion", 64, /^[A-Za-z0-9._-]{1,64}$/),
  };
  // Older clients that don't send the postal address keep the stored one.
  const postalInput = input.postalAddress === undefined ? undefined : cleanPostalAddress(input.postalAddress);
  if (postalInput === "INVALID") throw new PreferenceServiceError("POSTAL_ADDRESS_INVALID");
  return inTenant(tenantId, actor.id, async tx => {
    const before = await getPreferenceSettings(tx, tenantId);
    const postalAddress: string | null = postalInput === undefined ? before.postalAddress : postalInput;
    await tx.query(
      `insert into "CommunicationPreferenceSettings" ("tenantId", "displayName", "privacyPolicyUrl", "acceptableUseUrl", "supportEmail", "supportUrl", "policyVersion", "postalAddress", "updatedBy")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict ("tenantId") do update set "displayName" = excluded."displayName", "privacyPolicyUrl" = excluded."privacyPolicyUrl",
         "acceptableUseUrl" = excluded."acceptableUseUrl", "supportEmail" = excluded."supportEmail", "supportUrl" = excluded."supportUrl",
         "policyVersion" = excluded."policyVersion", "postalAddress" = excluded."postalAddress", "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
      [tenantId, next.displayName, next.privacyPolicyUrl, next.acceptableUseUrl, next.supportEmail, next.supportUrl, next.policyVersion, postalAddress, actor.id]);
    const { updatedAt: _ignored, ...beforeValues } = before;
    await writeAuditRow(actor, { action: PREFERENCE_AUDIT.SETTINGS_UPDATED, entityType: "CommunicationPreferenceSettings", entityId: tenantId, before: beforeValues, after: { ...next, postalAddress } }, tx);
    return getPreferenceSettings(tx, tenantId);
  });
}

export type SuppressionListFilters = { state: "ACTIVE" | "REVOKED" | "ALL"; reason?: SuppressionReason; address?: string; limit: number; cursor?: { createdAt: string; id: string } };

export function parseSuppressionListQuery(params: URLSearchParams): SuppressionListFilters {
  const get = (name: string) => params.get(name)?.trim() || undefined;
  const filters: SuppressionListFilters = { state: "ACTIVE", limit: 50 };
  const state = get("state")?.toUpperCase();
  if (state) {
    if (state !== "ACTIVE" && state !== "REVOKED" && state !== "ALL") throw new PreferenceServiceError("QUERY_INVALID");
    filters.state = state;
  }
  const reason = get("reason")?.toUpperCase();
  if (reason) {
    if (!["HARD_BOUNCE", "COMPLAINT", "MANUAL", "UNSUBSCRIBE"].includes(reason)) throw new PreferenceServiceError("QUERY_INVALID");
    filters.reason = reason as SuppressionReason;
  }
  const limit = get("limit");
  if (limit !== undefined) {
    const value = Number(limit);
    if (!Number.isInteger(value) || value < 1 || value > 100) throw new PreferenceServiceError("QUERY_INVALID");
    filters.limit = value;
  }
  const cursor = get("cursor");
  if (cursor) {
    try {
      filters.cursor = decodeSuppressionCursor(cursor);
    } catch {
      throw new PreferenceServiceError("QUERY_INVALID");
    }
  }
  return filters;
}

/** One page of the workspace's suppressions, newest first, addresses MASKED. Exact search by address hash. */
export async function listSuppressionsForTenant(actor: PreferenceActor, filters: SuppressionListFilters) {
  const tenantId = requireAdmin(actor);
  const values: unknown[] = [tenantId];
  const clauses = [`s."tenantId" = $1`];
  if (filters.state === "ACTIVE") clauses.push(`s."revokedAt" is null`);
  if (filters.state === "REVOKED") clauses.push(`s."revokedAt" is not null`);
  if (filters.reason) { values.push(filters.reason); clauses.push(`s.reason = $${values.length}`); }
  if (filters.address) {
    const recipient = normalizeRecipientForHash(filters.address);
    if (!recipient) throw new PreferenceServiceError("ADDRESS_INVALID");
    values.push(recipient.hash);
    clauses.push(`s."addressHash" = $${values.length}`);
  }
  if (filters.cursor) {
    values.push(filters.cursor.createdAt, filters.cursor.id);
    clauses.push(`(s."createdAt", s.id) < ($${values.length - 1}::timestamptz, $${values.length})`);
  }
  const limit = Math.min(Math.max(Math.trunc(filters.limit) || 50, 1), 100);
  values.push(limit + 1);
  const rows = await inTenant(tenantId, actor.id, tx => tx.query<{
    id: string; address: string | null; reason: SuppressionReason; source: string; note: string | null; legacyReason: string | null;
    expiresAt: Date | null; createdAtCursor: string; createdBy: string | null; revokedAt: Date | null; revokedBy: string | null; revokeReason: string | null;
  }>(
    `select s.id, r.address, s.reason, s.source, s.note, s."legacyReason", s."expiresAt",
            to_char(s."createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAtCursor",
            s."createdBy", s."revokedAt", s."revokedBy", s."revokeReason"
       from "CommunicationSuppressionEntry" s
       left join "CommunicationRecipient" r on r."tenantId" = s."tenantId" and r.id = s."recipientId"
      where ${clauses.join(" and ")}
      order by s."createdAt" desc, s.id desc
      limit $${values.length}`, values).then(result => result.rows));
  const page = rows.slice(0, limit).map(row => ({
    id: row.id,
    address: row.address ? maskRecipient(row.address) : "(address not recorded)",
    reason: row.reason, source: row.source, note: row.note, legacyReason: row.legacyReason,
    expiresAt: iso(row.expiresAt), createdAt: row.createdAtCursor, createdBy: row.createdBy,
    revokedAt: iso(row.revokedAt), revokedBy: row.revokedBy, revokeReason: row.revokeReason,
    cursor: encodeSuppressionCursor(row.createdAtCursor, row.id),
  }));
  return { rows: page, nextCursor: rows.length > limit && page.length ? page[page.length - 1].cursor : null };
}

export async function addSuppressionForTenant(actor: PreferenceActor, input: { address?: unknown; reason?: unknown; note?: unknown; expiresAt?: unknown }) {
  const tenantId = requireAdmin(actor);
  const recipient = normalizeRecipientForHash(input.address);
  if (!recipient) throw new PreferenceServiceError("ADDRESS_INVALID");
  if (input.reason !== undefined && input.reason !== "MANUAL") throw new PreferenceServiceError("SUPPRESSION_REASON_INVALID");
  const note = cleanText(input.note, 500);
  if (note.length > 500) throw new PreferenceServiceError("CONSENT_INVALID");
  let expiresAt: Date | null = null;
  if (input.expiresAt) {
    expiresAt = new Date(String(input.expiresAt));
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) throw new PreferenceServiceError("EXPIRY_INVALID");
  }
  return inTenant(tenantId, actor.id, async tx => {
    const result = await addTenantSuppression(tx, { tenantId, recipient, reason: "MANUAL", source: "ADMIN", note: note || null, expiresAt, createdBy: actor.id });
    if (result.created && result.id) {
      await writeAuditRow(actor, { action: PREFERENCE_AUDIT.SUPPRESSION_ADDED, entityType: "CommunicationSuppressionEntry", entityId: result.id,
        after: { ...auditAddress(recipient), reason: "MANUAL", expiresAt: expiresAt?.toISOString() ?? null, note: note || null } }, tx);
    }
    return { id: result.id, created: result.created, address: maskRecipient(recipient.normalized), reason: "MANUAL" as const };
  });
}

export async function revokeSuppressionForTenant(actor: PreferenceActor, id: string, input: { reason?: unknown }) {
  const tenantId = requireAdmin(actor);
  const reason = cleanText(input.reason, 500);
  if (reason.length < 3 || reason.length > 500) throw new PreferenceServiceError("REVOKE_REASON_REQUIRED");
  return inTenant(tenantId, actor.id, async tx => {
    const row = (await tx.query<{ id: string; reason: SuppressionReason; revokedAt: Date | null; address: string | null }>(
      `select s.id, s.reason, s."revokedAt", r.address from "CommunicationSuppressionEntry" s
       left join "CommunicationRecipient" r on r."tenantId" = s."tenantId" and r.id = s."recipientId"
       where s."tenantId" = $1 and s.id = $2 for update of s`, [tenantId, String(id)])).rows[0];
    if (!row) throw new PreferenceServiceError("SUPPRESSION_NOT_FOUND");
    if (row.revokedAt) throw new PreferenceServiceError("SUPPRESSION_ALREADY_REVOKED");
    await tx.query(`update "CommunicationSuppressionEntry" set "revokedAt" = now(), "revokedBy" = $3, "revokeReason" = $4 where "tenantId" = $1 and id = $2`,
      [tenantId, row.id, actor.id, reason]);
    await writeAuditRow(actor, { action: PREFERENCE_AUDIT.SUPPRESSION_REVOKED, entityType: "CommunicationSuppressionEntry", entityId: row.id,
      before: { reason: row.reason, address: row.address ? maskRecipient(row.address) : null }, after: { revokedBy: actor.id, revokeReason: reason } }, tx);
    return { id: row.id, revoked: true };
  });
}

const EVIDENCE_KEYS: Record<string, number> = { formId: 128, formSubmissionId: 128, importBatchId: 128, documentRef: 200, note: 500 };

/** Records consent given outside the preference page (form, import, admin, API), with evidence. */
export async function recordConsentForTenant(actor: PreferenceActor, input: Record<string, unknown>) {
  const tenantId = requireAdmin(actor);
  const channel = String(input.channel ?? "EMAIL").toUpperCase();
  if (!isPreferenceChannel(channel)) throw new PreferenceServiceError("CONSENT_INVALID");
  const status = input.status;
  if (status !== "OPTED_IN" && status !== "OPTED_OUT" && status !== "RESET") throw new PreferenceServiceError("CONSENT_INVALID");
  const source = String(input.source ?? "ADMIN").toUpperCase();
  if (!["ADMIN", "IMPORT", "FORM", "API"].includes(source)) throw new PreferenceServiceError("CONSENT_INVALID");
  const scopeKey = typeof input.purposeKey === "string" && input.purposeKey ? `purpose:${input.purposeKey}`
    : typeof input.category === "string" && input.category ? `category:${input.category}` : "channel";
  if (!SCOPE_PATTERN.test(scopeKey)) throw new PreferenceServiceError("CONSENT_INVALID");
  const evidence: Record<string, string> = {};
  const rawEvidence = input.evidence && typeof input.evidence === "object" && !Array.isArray(input.evidence) ? input.evidence as Record<string, unknown> : {};
  for (const [key, value] of Object.entries(rawEvidence)) {
    const max = EVIDENCE_KEYS[key];
    const text = cleanText(value, max ?? 0);
    if (!max || !text || text.length > max) throw new PreferenceServiceError("CONSENT_INVALID");
    evidence[key] = text;
  }
  if (status === "OPTED_IN") {
    if (source === "IMPORT" && !evidence.importBatchId) throw new PreferenceServiceError("EVIDENCE_REQUIRED");
    if (source === "FORM" && !evidence.formId) throw new PreferenceServiceError("EVIDENCE_REQUIRED");
    if (!Object.keys(evidence).length) throw new PreferenceServiceError("EVIDENCE_REQUIRED");
  }
  const lawfulBasis = status === "OPTED_IN" ? "CONSENT" : isLawfulBasis(input.lawfulBasis) ? input.lawfulBasis : null;
  let occurredAt = new Date();
  if (input.occurredAt) {
    occurredAt = new Date(String(input.occurredAt));
    if (!Number.isFinite(occurredAt.getTime()) || occurredAt.getTime() > Date.now() + 60_000) throw new PreferenceServiceError("CONSENT_INVALID");
  }
  const entity = normalizeEntity(input.entityType || input.entityId ? { entityType: String(input.entityType ?? ""), entityId: String(input.entityId ?? "") } : null);
  const recipient = input.address !== undefined && input.address !== null && input.address !== "" ? normalizeRecipientForHash(input.address) : null;
  if (input.address && !recipient) throw new PreferenceServiceError("ADDRESS_INVALID");
  if (!recipient && !entity) throw new PreferenceServiceError("CONSENT_INVALID");
  if (channel !== "EMAIL" && recipient) throw new PreferenceServiceError("CONSENT_INVALID");
  return inTenant(tenantId, actor.id, async tx => {
    const settings = await getPreferenceSettings(tx, tenantId);
    const linkSource = source === "IMPORT" ? "IMPORT" : source === "FORM" ? "FORM" : "CONSENT";
    const subject = recipient ? { recipientId: await ensureRecipient(tx, tenantId, recipient, { entity, source: linkSource }) } : { entity: entity! };
    const eventId = await recordConsentEvent(tx, {
      tenantId, subject, channel, scopeKey, status, source: source as ConsentEventInput["source"], actor: { kind: "USER", userId: actor.id },
      lawfulBasis, policyVersion: settings.policyVersion, evidence, occurredAt,
    });
    await writeAuditRow(actor, { action: PREFERENCE_AUDIT.CONSENT_RECORDED, entityType: "CommunicationConsentEvent", entityId: eventId,
      after: { channel, scopeKey, status, source, evidence, ...(recipient ? auditAddress(recipient) : { entity }) } }, tx);
    return { id: eventId, channel, scopeKey, status, source };
  });
}

/** Consent history for an address or a record (newest first, at most 200). */
export async function consentHistoryForTenant(actor: PreferenceActor, input: { address?: unknown; entityType?: unknown; entityId?: unknown }) {
  const tenantId = requireAdmin(actor);
  const recipient = input.address ? normalizeRecipientForHash(input.address) : null;
  if (input.address && !recipient) throw new PreferenceServiceError("ADDRESS_INVALID");
  const entity = normalizeEntity(input.entityType ? { entityType: String(input.entityType), entityId: String(input.entityId ?? "") } : null);
  if (!recipient && !entity) throw new PreferenceServiceError("CONSENT_INVALID");
  return inTenant(tenantId, actor.id, async tx => {
    const found = recipient ? (await tx.query<{ id: string }>(`select id from "CommunicationRecipient" where "tenantId" = $1 and channel = 'EMAIL' and "addressHash" = $2`, [tenantId, recipient.hash])).rows[0] : undefined;
    const subjects = await subjectKeysForRecipient(tx, tenantId, found?.id ?? null, entity);
    if (!subjects.length) return { events: [] };
    const events = (await tx.query(
      `select id, "subjectKey", channel, "scopeKey", status, source, "actorKind", "actorUserId", "lawfulBasis", "policyVersion", evidence, "occurredAt", "recordedAt"
       from "CommunicationConsentEvent" where "tenantId" = $1 and "subjectKey" = any($2::text[]) order by "occurredAt" desc, "recordedAt" desc limit 200`,
      [tenantId, subjects])).rows;
    return { events: events.map(row => ({ ...row, subjectKey: String(row.subjectKey).startsWith("r:") ? "recipient" : row.subjectKey, occurredAt: iso(row.occurredAt), recordedAt: iso(row.recordedAt) })) };
  });
}

// ---------------------------------------------------------------------------------------------
// Worker jobs (cross-tenant, owner path; run under communications.processSuppressionExpiry).
// ---------------------------------------------------------------------------------------------

/** Expired tenant suppressions are REVOKED (recorded update), never deleted. */
export async function processDueTenantSuppressionExpiry(limit = 100) {
  const processed = await executeAsSystem(
    `update "CommunicationSuppressionEntry" set "revokedAt" = now(), "revokedBy" = 'system:expiry', "revokeReason" = 'Expired'
     where id = any(select id from "CommunicationSuppressionEntry" where "revokedAt" is null and "expiresAt" is not null and "expiresAt" <= now() order by "expiresAt" limit $1)`,
    [Math.min(Math.max(Math.trunc(limit) || 100, 1), 1000)],
  );
  return { processed };
}

/**
 * Finishes the 0181 migration for legacy suppressions SQL could not normalize (non-ASCII, IDN,
 * display names): normalizes them with the shared JS normalizer and adds the suppression; an address
 * that still doesn't normalize can never be sent to (eligibility refuses it) and is marked so.
 */
export async function resolveLegacyMigrationIssues(limit = 100) {
  const issues = await queryAsSystem<{ id: string; tenantId: string; legacyId: string; address: string | null; reason: string | null; expiresAt: Date | null; createdAt: Date | null }>(
    `select i.id, i."tenantId", i."legacyId", s.address, s.reason, s."expiresAt", (s."createdAt" at time zone 'UTC') as "createdAt"
     from "CommunicationPreferenceMigrationIssue" i
     left join "CommunicationSuppression" s on s.id = i."legacyId" and s."tenantId" = i."tenantId"
     where i.status = 'OPEN' and i.code = 'UNNORMALIZED' and i."legacyTable" = 'CommunicationSuppression'
     order by i."createdAt" limit $1`, [Math.min(Math.max(Math.trunc(limit) || 100, 1), 1000)]);
  let resolved = 0, invalid = 0;
  for (const issue of issues) {
    const parsed = issue.address ? normalizeEmailAddress(issue.address) : null;
    const recipient = parsed ? normalizeRecipientForHash(parsed.normalized) : null;
    if (!recipient) {
      await executeAsSystem(`update "CommunicationPreferenceMigrationIssue" set status = 'INVALID_ADDRESS', "resolvedAt" = now() where id = $1 and status = 'OPEN'`, [issue.id]);
      invalid += 1;
      continue;
    }
    await withTransaction(tenantContext(issue.tenantId), async tx => {
      await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`comm-pref-issue:${issue.id}`]);
      const recipientId = await ensureRecipient(tx, issue.tenantId, recipient);
      await tx.query(
        `insert into "CommunicationSuppressionEntry" (id, "tenantId", channel, "addressHash", "recipientId", reason, source, "legacyReason", "legacyRef", "expiresAt", "createdAt", "createdBy")
         values ($1, $2, 'EMAIL', $3, $4, $5, 'LEGACY_MIGRATION', $6, $7, $8, coalesce($9::timestamptz, now()), 'migration-0181')
         on conflict do nothing`,
        [randomUUID(), issue.tenantId, recipient.hash, recipientId, legacyReasonToReason(issue.reason), issue.reason ? issue.reason.slice(0, 80) : null,
          `CommunicationSuppression:${issue.legacyId}`, issue.expiresAt ? new Date(issue.expiresAt).toISOString() : null,
          issue.createdAt ? new Date(issue.createdAt).toISOString() : null]);
      await tx.query(`update "CommunicationPreferenceMigrationIssue" set status = 'RESOLVED', "resolvedAt" = now() where id = $1 and status = 'OPEN'`, [issue.id]);
    });
    resolved += 1;
  }
  return { resolved, invalid };
}

