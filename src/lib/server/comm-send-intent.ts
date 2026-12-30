// Communications P2 WP-J (P2_PLAN §7.6, E15; spec §4, §6, §9, §11, §14): THE guarded send intent.
// One policy function for every tenant business email on the Communications (SES) path:
//   INDIVIDUAL  a user sends one email (UI: POST /api/communications/messages)
//   BULK        a user sends one email to a bounded list (POST /api/communications/messages/bulk;
//               at most SEND_INTENT_BULK_MAX recipients; P3 adds campaigns)
//   WORKFLOW    an automation step (enqueueWorkflowSendIntent; the run is a system actor)
//   API         an authorised workspace API key (POST /api/v1/communications/messages)
//   CAMPAIGN    P3 WP-3F campaign chunks (communication-campaign-execution.ts; system actor; optional
//               `campaign` field: run + variant on the row, the version's tracking/UTM to the link policy)
// Every request names its entry point; an unknown one is refused (ENTRY_POINT_UNKNOWN), and every row
// stores it so the claim re-checks the same features (comm-rows.ts entryPointOf fails closed).
//
// Order (the spec §4 chain, then the writes):
//   A. pre-flight, one tenant transaction:
//      WP-A gate + action (emergency stop, tenant active, entry point features, action permission)
//      -> idempotency (a repeated key with the same request answers its existing messages)
//      -> WP-G sender (resolveSenderWithRoutingNow: explicit choice, else P3 WP-3J's first matching
//         routing rule, else the permitted default; verified domain), the decision stored on each row
//      -> WP-F the workspace's own configuration set for the profile is READY
//      -> template (existing approval policy + WP-3B send blockers, purpose must match)
//      -> per recipient: record visibility, WP-H eligibility (suppression; the Do not Email flag, owner decision 14 Dec 2026), the
//         preference token (WP-H issueRecipientToken: the recipient registry row is the only write here)
//      -> render with permitted fields only (WP-3B renderTemplateVariables; values from the CRM's
//         rows through the actor's field permissions; hidden -> declared default or refused)
//      -> marketing: RFC 8058 List-Unsubscribe + List-Unsubscribe-Post and a visible footer link
//   B. WP-K writeSentSnapshot per message (sealed with G5; outside any transaction: it does storage
//      I/O and its own two short transactions). messageRef = the outbox id, chosen here.
//   C. ONE tenant transaction: gate, sender and recipient eligibility re-checked (closes the race with
//      A), P3 WP-3K checkSendingAllowance (enforced reputation + warm-up daily cap, under its lock,
//      before any credit), WP-I reserveCredits (intentRef = the outbox id), the outbox row
//      (dispatcher COMM_SERVICE, every 0188 link), WP-3B markTemplateVersionUsed. Any refusal rolls
//      back everything in C.
//   The WP-A gate gets the category (and, once known, the sender's domain), so a RESTRICTED workspace
//   or domain still lets transactional and business mail through (P3 WP-3K contract §4.2).
//   If C does not commit (refusal, conflict, error) the snapshots written in B are expired at once
//   (expiresAt moves to now; the WP-K retention job deletes their objects), so nothing is half-written:
//   no message, no reservation, and no live snapshot without a message.
// Answer: 202 with one opaque message reference per accepted recipient. Nothing is sent here: the
// communications service claims the row (COMM_TENANT_DISPATCH_ENABLED, default off).
//
// Refusals are stable codes (SEND_INTENT_STATUS); no recipient address, content or token is logged.
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Queryable } from "@/lib/db/query";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { appBaseUrlString } from "@/lib/app-url";
import {
  COMMUNICATION_ENTRY_POINTS,
  decideTenantCommunicationGate,
  type CommunicationAction,
  type CommunicationActor,
  type CommunicationEntryPoint,
} from "@/lib/communication-gates/registry";
import { evaluateCommunicationAction, loadTenantCommunicationGateSnapshot } from "@/lib/server/comm-gates";
import { resolveSenderWithRoutingNow, type SenderRoutingInput } from "@/lib/server/comm-senders";
import type { RoutingDecision } from "@/lib/communication-senders/resolve";
import { evaluateRecipientEligibility, getPreferenceSettings, getWorkspacePostalAddress, issueRecipientToken } from "@/lib/server/comm-preferences";
import { buildPreferenceLinks, type PreferenceLinks } from "@/lib/communication-preferences/list-unsubscribe";
import { reserveCreditsBulk } from "@/lib/server/comm-credits";
import { checkSendingAllowance } from "@/lib/server/comm-reputation";
import { writeSentSnapshot } from "@/lib/server/comm-sent-snapshots";
import { assertNoAttachments, SnapshotError, type SentSnapshotInput } from "@/lib/communication-snapshots/format";
import { effectiveModuleLevels } from "@/lib/module-access";
import { hideContactsInText, isFieldHidden } from "@/lib/server/record-privacy";
import { mergedFieldsPayload, mergedVariableFields } from "@/lib/server/merged-fields";
import { addOpenLeadClause, applyRecordScopeClause } from "@/lib/server/record-scope";
import { getTenantFeatureFlags } from "@/lib/server/admin";
import { tenantProfileForCategory } from "@/lib/server/comm-rows";
import {
  renderTemplateVariables,
  templateVariableListSchema,
  TemplateVariableError,
  type SystemPlaceholder,
  type TemplateVariable,
  type VariableValue,
} from "@/lib/communication-templates/variables";
import { STANDARD_TEMPLATE_FIELDS, findTemplateField } from "@/lib/communication-templates/fields";
import { templateVersionSendBlockers } from "@/lib/communication-templates/content";
import { markTemplateVersionUsed } from "@/lib/server/communication-template-catalogue";
import { prepareEmailForDelivery, templateHtmlForDelivery } from "@/lib/communication-html/template-pipeline";
import { sanitizeEmailHtml } from "@/lib/communication-html/sanitizer";
import type { ClickTrackingHook } from "@/lib/communication-html/click-tracking";
import { trackMessageHtml } from "@/lib/communication-html/message-tracking";
import type { CatalogueEntry } from "@/lib/communication-analytics/link-catalogue";
import { buildClickTrackingHook, trackingMode } from "@/lib/server/comm-tracking-token";
import { normalizeRecipientForHash } from "@/lib/server/comm-suppression";

// ---------------------------------------------------------------------------------------------
// Codes
// ---------------------------------------------------------------------------------------------
export const SEND_INTENT_STATUS = {
  INVALID_REQUEST: 400,
  ENTRY_POINT_UNKNOWN: 400,
  RECIPIENT_COUNT_INVALID: 400,
  ATTACHMENTS_DISABLED: 422,
  HTML_NOT_SUPPORTED: 422,
  TENANT_CONTEXT_REQUIRED: 400,
  // WP-A gate / action
  FORBIDDEN: 403,
  FEATURE_DISABLED: 403,
  TRIAL_EXPIRED: 403,
  TENANT_INACTIVE: 403,
  ACTION_UNAVAILABLE: 409,
  COMMUNICATIONS_PAUSED: 503,
  // records and rendering
  RECORD_NOT_FOUND: 404,
  TEMPLATE_NOT_FOUND: 404,
  TEMPLATE_NOT_SENDABLE: 409,
  TEMPLATE_PURPOSE_MISMATCH: 409,
  APPROVAL_REQUIRED: 409,
  TEMPLATE_VARIABLE_INVALID: 422,
  // WP-G sender / WP-F configuration set
  SENDER_REQUIRED: 409,
  SENDER_NOT_FOUND: 409,
  SENDER_INACTIVE: 409,
  SENDER_NOT_PERMITTED: 403,
  SENDER_NOT_OWNER: 403,
  SENDER_CATEGORY_NOT_ALLOWED: 409,
  PERSONAL_SENDERS_DISABLED: 409,
  PERSONAL_SENDER_ADDRESS_CHANGED: 409,
  SENDER_ADDRESS_BELONGS_TO_USER: 409,
  DOMAIN_UNVERIFIED: 409,
  REPLY_TO_UNVERIFIED: 409,
  UNSUPPORTED_CHANNEL: 400,
  CATEGORY_INVALID: 400,
  // P3 WP-3J: the recipients of one bulk send / campaign chunk match different routing rules.
  SENDER_ROUTING_AMBIGUOUS: 409,
  CONFIGURATION_SET_NOT_READY: 409,
  // WP-H recipients
  RECIPIENT_INVALID: 422,
  // Review I-2: a recipient that names a record must be that record's own email (an opportunity: its lead's).
  RECIPIENT_RECORD_MISMATCH: 422,
  // Review fix (22 Dec 2026, finding 5): the same address twice in one request (e.g. two duplicate leads).
  DUPLICATE_RECIPIENT: 422,
  // Review fix (22 Dec 2026, finding 6): the rendered email (subject, HTML, text, variables and tracked links filled
  // in) is over SEND_INTENT_RENDERED_MAX_BYTES; it would fail every send, so it is refused when created.
  MESSAGE_TOO_LARGE: 422,
  SUPPRESSED: 422,
  // Owner decision 14 Dec 2026: the lead's Do not Email flag (or the person's unsubscribe) refuses every email.
  DO_NOT_EMAIL: 422,
  PURPOSE_REQUIRED: 422,
  PURPOSE_UNKNOWN: 422,
  PURPOSE_INACTIVE: 422,
  OPTED_OUT: 422,
  CONSENT_REQUIRED: 422,
  NO_ELIGIBLE_RECIPIENTS: 422,
  // WP-I credits
  INSUFFICIENT_CREDITS: 409,
  POSTPAID_CAP_REACHED: 409,
  QUOTA_EXCEEDED: 409,
  PRICE_NOT_CONFIGURED: 409,
  // P3 WP-3K reputation (enforced state) and the Q13 warm-up daily marketing cap
  REPUTATION_PAUSED: 409,
  REPUTATION_RESTRICTED: 409,
  DOMAIN_REPUTATION_PAUSED: 409,
  DOMAIN_REPUTATION_RESTRICTED: 409,
  DAILY_CAP_EXCEEDED: 429,
  DOMAIN_DAILY_CAP_EXCEEDED: 429,
  // A new-model template's footer prints {{system.postal_address}}: no workspace postal address yet.
  POSTAL_ADDRESS_REQUIRED: 409,
  // writes
  IDEMPOTENCY_KEY_REUSED: 409,
  SNAPSHOT_STORAGE_FAILED: 503,
  LINKS_UNAVAILABLE: 503,
} as const;
export type SendIntentCode = keyof typeof SEND_INTENT_STATUS;

export class SendIntentError extends Error {
  readonly status: number;
  constructor(readonly code: SendIntentCode, readonly refused?: RecipientRefusal[]) {
    super(code);
    this.name = "SendIntentError";
    this.status = SEND_INTENT_STATUS[code];
  }
}

export type RecipientRefusal = { index: number; code: SendIntentCode };

/** Review fix (22 Dec 2026, finding 6): the largest rendered email accepted (subject + HTML + text, UTF-8 bytes). */
export const SEND_INTENT_RENDERED_MAX_BYTES = 1_500_000;
export function renderedEmailBytes(rendered: { subject: string; html?: string | null; text?: string | null }): number {
  return Buffer.byteLength(rendered.subject ?? "", "utf8") + Buffer.byteLength(rendered.html ?? "", "utf8") + Buffer.byteLength(rendered.text ?? "", "utf8");
}

// ---------------------------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------------------------
export const SEND_INTENT_ENTRY_POINTS = ["INDIVIDUAL", "BULK", "WORKFLOW", "API", "CAMPAIGN"] as const satisfies readonly CommunicationEntryPoint[];
export const SEND_INTENT_BULK_MAX = 100;
export const SEND_INTENT_DEFAULT_TTL_SECONDS = 3 * 86_400;
/** Review I-3: how far ahead a system producer may schedule a message (legacy drip steps). */
export const SEND_INTENT_NOT_BEFORE_MAX_SECONDS = 90 * 86_400;
const BUSINESS_CATEGORIES = ["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "MARKETING"] as const;
export type SendIntentCategory = (typeof BUSINESS_CATEGORIES)[number];

const recordRef = z.strictObject({ entityType: z.enum(["LEAD", "OPPORTUNITY"]), entityId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/) });
export const sendIntentRequestSchema = z.strictObject({
  category: z.enum(BUSINESS_CATEGORIES),
  purposeKey: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/),
  senderId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/).optional(),
  templateId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/).optional(),
  subject: z.string().min(1).max(300).optional(),
  text: z.string().min(1).max(256 * 1024).optional(),
  // Ad-hoc HTML is not accepted from any request (it would bypass the template sanitizer); HTML comes
  // from a template. The one exception is the server's own record email composer (manual-email.ts),
  // which passes `SendIntentOptions.composerHtml`: that fragment is sanitized HERE (loadContent).
  html: z.string().max(512 * 1024).optional(),
  variables: templateVariableListSchema.optional(),
  recipients: z.array(z.strictObject({ to: z.string().min(3).max(320), record: recordRef.optional() })).min(1).max(SEND_INTENT_BULK_MAX),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{8,180}$/).optional(),
  attachments: z.array(z.unknown()).optional(),
  expiresInSeconds: z.number().int().min(300).max(7 * 86_400).optional(),
  // Review I-3: "not before" for a system producer's delayed message (the routed legacy path's
  // scheduledAt: legacy drip steps, delayed fallbacks). WORKFLOW / CAMPAIGN entry points only; at most
  // SEND_INTENT_NOT_BEFORE_MAX_SECONDS ahead. The row's nextAttemptAt is this time (the claim discovery
  // waits for it) and its expiry counts from it (expiresAt = notBefore + TTL). Not part of the request
  // hash: a retried producer whose delay was recomputed answers its existing message.
  notBefore: z.iso.datetime({ offset: true }).optional(),
  // P3 WP-3F: the campaign run this message belongs to (CAMPAIGN entry point only). Stored on the outbox
  // row in transaction C (0186 campaignRunId / campaignVariantKey), and the version's tracking choice (Q7:
  // on by default for marketing; the author may turn it off) and UTM defaults go to WP-3C's link policy.
  campaign: z.strictObject({
    runId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/),
    variantKey: z.string().regex(/^[A-E]$/), // WP-3I: up to 5 variants (A-E)
    trackingMode: z.enum(["ON", "OFF"]).optional(),
    utm: z.record(z.string().regex(/^utm_(source|medium|campaign|term|content)$/), z.string().max(200)).optional(),
  }).optional(),
});
export type SendIntentRequest = z.infer<typeof sendIntentRequestSchema>;

/** The caller, from the authenticated context only (never from the body). */
export type SendIntentUser = {
  id: string;
  tenantId: string | null;
  teamId?: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  isPartner?: boolean | null;
  isImpersonating?: boolean | null;
  role?: { permissions?: unknown } | string | null;
  permissionTemplates?: Array<{ permissions?: unknown }> | null;
};
export type SendIntentActor =
  | { kind: "USER"; user: SendIntentUser }
  /**
   * An automation run (system actor); the workflow's author was checked when it was saved.
   * P3 WP-3J: `automationId` (optional) lets routing rules test the workflow.
   */
  | { kind: "WORKFLOW"; tenantId: string; automationId?: string }
  | { kind: "API_KEY"; tenantId: string; apiKeyId: string };

export type SendIntentAccepted = {
  status: 202;
  entryPoint: CommunicationEntryPoint;
  messages: Array<{ index: number; messageRef: string; duplicate: boolean }>;
  refused: RecipientRefusal[];
};

export type SendIntentDeps = {
  writeSnapshot: typeof writeSentSnapshot;
  expireSnapshots: (tenantId: string, messageRefs: string[]) => Promise<void>;
  baseUrl: () => string;
  /**
   * The workspace's postal address for {{system.postal_address}} (block / rich-text / custom-HTML
   * footers, WP-3C), from Settings > Messaging > Email preferences (migration 0197). Until a workspace
   * admin sets it, it answers null and such a template is refused POSTAL_ADDRESS_REQUIRED rather than
   * sent without it.
   */
  postalAddress: (tx: Queryable, tenantId: string) => Promise<string | null>;
};

/**
 * Server-side options a route never takes from a request body.
 * composerHtml: the record email composer (manual-email.ts, piece 2) built `html` on the server from
 * its structured editor document. Only for one person's INDIVIDUAL send; the fragment is sanitized
 * again here with the shared sanitizer and placed in the custom-HTML shell (WP-3C pipeline), with the
 * caller's `text` as the plain-text part. Without this option `html` is refused (HTML_NOT_SUPPORTED).
 * mergedFields: which record fields a producer already merged into its own subject and text
 * (merged-fields.ts; left out: not known, or typed by a person). A template's are worked out here.
 * signInCode: a portal's sign-in code, which Do not Email doesn't hold back (comm-rows.ts knows it again by its key).
 */
export type SendIntentOptions = { composerHtml?: boolean; mergedFields?: string[] | null; signInCode?: boolean };

const defaultDeps: SendIntentDeps = {
  writeSnapshot: writeSentSnapshot,
  expireSnapshots: expireUnlinkedSnapshots,
  baseUrl: () => appBaseUrlString(),
  postalAddress: (tx, tenantId) => getWorkspacePostalAddress(tx, tenantId),
};

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------
function tenantOf(actor: SendIntentActor): string {
  const tenantId = actor.kind === "USER" ? actor.user.tenantId : actor.tenantId;
  if (!tenantId) throw new SendIntentError("TENANT_CONTEXT_REQUIRED");
  return tenantId;
}

function actionFor(entryPoint: CommunicationEntryPoint): CommunicationAction | null {
  switch (entryPoint) {
    case "INDIVIDUAL": return "communication.send";
    case "BULK": return "communication.bulk_send";
    case "WORKFLOW": return "communication.workflow_send";
    case "API": return "communication.api_send";
    default: return null;
  }
}

function actorKindFor(actor: SendIntentActor): "USER" | "WORKFLOW" | "API" {
  return actor.kind === "USER" ? "USER" : actor.kind === "WORKFLOW" ? "WORKFLOW" : "API";
}

function requestHash(entryPoint: string, input: SendIntentRequest, index: number): string {
  const recipient = input.recipients[index];
  const canonical = JSON.stringify([
    "wpj.v1", entryPoint, input.category, input.purposeKey, input.senderId ?? null, input.templateId ?? null, input.subject ?? null,
    input.text ?? null, input.variables ?? null, recipient.to.trim().toLowerCase(), recipient.record ?? null, input.expiresInSeconds ?? null,
    // P3 WP-3F: only when present, so hashes of requests without a campaign are unchanged.
    ...(input.campaign ? [input.campaign] : []),
    // Piece 2 composer HTML: likewise only when present.
    ...(input.html !== undefined ? [{ html: input.html }] : []),
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Review M-4: every entry point has its own idempotency-key namespace. The caller's key is stored as
 * `<namespace>:<key>`, so an API key holder (namespace `api`) can never pre-occupy a campaign chunk's
 * key (`cmp`), a workflow step's key (`wf`) or a legacy producer's key (LEGACY rows store raw keys and
 * never start with one of these namespaces followed by `:`). Callers that look rows up by key
 * (communication-campaign-execution.ts) use storedIntentIdempotencyKey.
 */
export const SEND_INTENT_KEY_NAMESPACES: Readonly<Record<CommunicationEntryPoint, string>> = Object.freeze({
  INDIVIDUAL: "ui", BULK: "bulk", WORKFLOW: "wf", API: "api", CAMPAIGN: "cmp",
});

export function storedIntentIdempotencyKey(entryPoint: CommunicationEntryPoint, key: string): string {
  return `${SEND_INTENT_KEY_NAMESPACES[entryPoint]}:${key}`;
}

function keyFor(entryPoint: CommunicationEntryPoint, input: SendIntentRequest, index: number): string | null {
  if (!input.idempotencyKey) return null;
  return storedIntentIdempotencyKey(entryPoint, input.recipients.length === 1 ? input.idempotencyKey : `${input.idempotencyKey}:${index}`);
}

/**
 * Review I-2: a recipient that names a record must be that record's own email address (for an
 * opportunity, its linked lead's), compared with P1's recipient-hash normalisation. A record without
 * a usable email matches nothing. This binds Do not Email, timeline attribution and the template's
 * record fields to the person who actually receives the message.
 */
export function recipientMatchesRecordEmail(to: string, lead: Record<string, unknown> | null): boolean {
  const wanted = normalizeRecipientForHash(to);
  const own = normalizeRecipientForHash(typeof lead?.email === "string" ? lead.email : null);
  return !!wanted && !!own && wanted.hash === own.hash;
}

/** Phase C re-check of the binding (the lead's email may have changed since phase A). Workspace-wide read. */
async function recordEmailNow(tx: Queryable, tenantId: string, record: { entityType: "LEAD" | "OPPORTUNITY"; entityId: string }): Promise<Record<string, unknown> | null> {
  const row = (await tx.query<{ email: string | null }>(
    record.entityType === "LEAD"
      ? `select l.email from "Lead" l where l."tenantId" = $1 and l.id = $2 and l."deletedAt" is null`
      : `select l.email from "Opportunity" o join "Lead" l on l."tenantId" = o."tenantId" and l.id = o."leadId" and l."deletedAt" is null
          where o."tenantId" = $1 and o.id = $2 and o."deletedAt" is null`,
    [tenantId, record.entityId])).rows[0];
  return row ? { email: row.email } : null;
}

function gateCode(code: string): SendIntentCode {
  if (code in SEND_INTENT_STATUS) return code as SendIntentCode;
  return "FORBIDDEN";
}

/**
 * WP-A at intent: the action (permission + features + stop) for user / API key actors; features for
 * system actors. P3 WP-3K: with the category (RESTRICTED still lets transactional/business mail
 * through) and, once the sender is resolved, its domain. `domainId: undefined` = the sender is not
 * resolved yet: domain-scoped reputation refusals are left to the second call (`deferDomain`), so the
 * strictest-domain rule never refuses a sender whose own domain is fine.
 */
async function checkGate(
  tx: Queryable,
  tenantId: string,
  entryPoint: CommunicationEntryPoint,
  actor: SendIntentActor,
  recordModule: "leads" | "opportunities" | undefined,
  message: { category: SendIntentCategory; domainId?: string; deferDomain?: boolean },
) {
  const reputation = { category: message.category, domainId: message.domainId ?? null };
  const deferred = (code: string) => message.deferDomain === true && code.startsWith("DOMAIN_REPUTATION_");
  const snapshot = await loadTenantCommunicationGateSnapshot(tx, tenantId);
  const action = actionFor(entryPoint);
  let communicationActor: CommunicationActor | null = null;
  if (actor.kind === "USER" && action) {
    if (actor.user.isPartner || (actor.user.isPlatformAdmin && !actor.user.isTenantAdmin)) throw new SendIntentError("FORBIDDEN");
    communicationActor = {
      kind: "USER",
      isTenantAdmin: actor.user.isTenantAdmin === true,
      isPartner: false,
      moduleLevels: effectiveModuleLevels(actor.user as Parameters<typeof effectiveModuleLevels>[0]),
    };
  } else if (actor.kind === "API_KEY" && action) {
    communicationActor = { kind: "API_KEY", apiAccessEnabled: (await getTenantFeatureFlags(tenantId, tx)).apiAccessEnabled === true };
  }
  if (actor.kind === "USER" && entryPoint !== "INDIVIDUAL" && entryPoint !== "BULK") throw new SendIntentError("FORBIDDEN");
  if (actor.kind === "API_KEY" && entryPoint !== "API") throw new SendIntentError("FORBIDDEN");
  if (actor.kind === "WORKFLOW" && entryPoint !== "WORKFLOW" && entryPoint !== "CAMPAIGN") throw new SendIntentError("FORBIDDEN");
  if (communicationActor && action) {
    const result = evaluateCommunicationAction(action, snapshot, communicationActor, { recordModule, ...reputation });
    if (!result.allowed && !deferred(result.code)) throw new SendIntentError(gateCode(result.code));
    return;
  }
  // System actors (workflow run, P3 campaign execution): stop, tenant, the entry point's features, reputation.
  const decision = decideTenantCommunicationGate(snapshot, { features: COMMUNICATION_ENTRY_POINTS[entryPoint], ...reputation });
  if (!decision.ok && !deferred(decision.code)) throw new SendIntentError(gateCode(decision.code === "FEATURE_UNAVAILABLE" ? "ACTION_UNAVAILABLE" : decision.code));
}

type ResolvedSender = { senderId: string; fromName: string; fromAddress: string; replyTo: string | null; domainId: string; domain: string; routing: RoutingDecision };

/**
 * WP-G sender with P3 WP-3J routing: explicit choice -> first matching routing rule -> permitted default
 * -> SENDER_REQUIRED. `routing` carries the message context the rules may test (entry point, each
 * recipient's record as loaded through the actor's scope, campaign run, workflow, purpose).
 */
async function resolveSender(tx: Queryable, tenantId: string, input: SendIntentRequest, actor: SendIntentActor, routing: SenderRoutingInput): Promise<ResolvedSender> {
  const senderActor = actor.kind === "USER"
    ? { kind: "USER" as const, userId: actor.user.id, isTenantAdmin: actor.user.isTenantAdmin, isPartner: actor.user.isPartner, isImpersonating: actor.user.isImpersonating }
    : { kind: "AUTOMATION" as const, source: actor.kind === "WORKFLOW" ? "WORKFLOW" as const : "API" as const };
  const { resolution: resolved, decision } = await resolveSenderWithRoutingNow(tx as TransactionClient, { tenantId, channel: "EMAIL", category: input.category, requestedSenderId: input.senderId ?? null, actor: senderActor, routing });
  if (!resolved.ok) throw new SendIntentError(gateCode(resolved.code));
  const { senderId, fromName, fromAddress, replyTo, domainId, domain } = resolved.sender;
  return { senderId, fromName, fromAddress, replyTo, domainId, domain, routing: { reason: decision.reason, ruleId: decision.ruleId, ruleVersion: decision.ruleVersion } };
}

async function assertConfigurationSetReady(tx: Queryable, tenantId: string, domainId: string, category: SendIntentCategory) {
  const profile = tenantProfileForCategory(category);
  const row = (await tx.query<{ state: string | null }>(
    `select cs.state from "CommunicationDomain" d
       join "CommunicationSesTenant" st on st."tenantId" = d."tenantId" and st.id = d."sesTenantId"
       left join "CommunicationConfigurationSet" cs on cs."tenantId" = d."tenantId" and cs."sesTenantId" = st.id and cs.profile = $3
      where d."tenantId" = $1 and d.id = $2`, [tenantId, domainId, profile])).rows[0];
  if (row?.state !== "READY") throw new SendIntentError("CONFIGURATION_SET_NOT_READY");
}

/**
 * `pipeline`: a new-model template (blocks / rich text / custom HTML, P3 WP-3C). Its stored HTML
 * already carries the compliance footer (unsubscribe + preference links + postal address), so it is
 * rendered through WP-3C's templateHtmlForDelivery + prepareEmailForDelivery (link policy, then
 * variables in send mode) and WP-J adds NO footer of its own. Plain templates and ad-hoc content get
 * WP-J's footer link for marketing.
 */
type TemplateSource = { templateId: string | null; subject: string; text: string; html: string | null; variables: TemplateVariable[]; pipeline: boolean };

async function loadContent(tx: Queryable, tenantId: string, input: SendIntentRequest, composerHtml = false): Promise<TemplateSource> {
  if (!input.templateId) {
    if (input.html !== undefined && !composerHtml) throw new SendIntentError("HTML_NOT_SUPPORTED");
    if (!input.subject || !input.text) throw new SendIntentError("INVALID_REQUEST");
    if (input.html !== undefined) {
      // Piece 2 composer: sanitized here again (shared sanitizer, custom-HTML shell), then the WP-3C
      // delivery pipeline like any HTML template. No variables: composer content holds no placeholders.
      if (input.variables !== undefined || !sanitizeEmailHtml(input.html).html) throw new SendIntentError("INVALID_REQUEST");
      const html = templateHtmlForDelivery({ editorType: "custom_html", htmlBody: input.html, textBody: input.text });
      if (!html) throw new SendIntentError("INVALID_REQUEST");
      return { templateId: null, subject: input.subject, text: input.text, html, variables: [], pipeline: true };
    }
    return { templateId: null, subject: input.subject, text: input.text, html: null, variables: input.variables ?? [], pipeline: false };
  }
  if (input.subject !== undefined || input.text !== undefined || input.html !== undefined || input.variables !== undefined) throw new SendIntentError("INVALID_REQUEST");
  const row = (await tx.query<{
    channel: string; subject: string | null; body: string | null; textBody: string | null; htmlBody: string | null; editorType: string | null;
    variableSchema: unknown; purpose: string | null; approvalStatus: string | null; isActive: boolean | null; sanitizerVersion: string | null;
    designJson: unknown; required: boolean;
  }>(
    `select t.channel, t.subject, t.body, t."textBody", t."htmlBody", t."editorType", t."variableSchema", t.purpose, t."approvalStatus",
            t."isActive", t."sanitizerVersion", t."designJson",
            coalesce((select m."requireTemplateApproval" from "MessagingSettings" m where m."tenantId" = t."tenantId"), false) as required
       from "CommunicationTemplate" t where t."tenantId" = $1 and t.id = $2`, [tenantId, input.templateId])).rows[0];
  if (!row || row.channel !== "EMAIL") throw new SendIntentError("TEMPLATE_NOT_FOUND");
  const blockers = templateVersionSendBlockers(row, { approvalRequired: row.required });
  if (blockers.includes("TEMPLATE_NOT_APPROVED") || blockers.includes("TEMPLATE_REJECTED")) throw new SendIntentError("APPROVAL_REQUIRED");
  if (blockers.length) throw new SendIntentError("TEMPLATE_NOT_SENDABLE");
  if (row.purpose !== input.category) throw new SendIntentError("TEMPLATE_PURPOSE_MISMATCH");
  const variables = templateVariableListSchema.safeParse(row.variableSchema ?? []);
  if (!variables.success || !row.subject) throw new SendIntentError("TEMPLATE_NOT_SENDABLE");
  const editorType = row.editorType ?? "plain";
  if (editorType === "plain") {
    return { templateId: input.templateId, subject: row.subject, text: row.textBody ?? row.body ?? "", html: null, variables: variables.data, pipeline: false };
  }
  // WP-3C: the stored, approved HTML (custom HTML sanitized again here).
  const html = templateHtmlForDelivery({ editorType, htmlBody: row.htmlBody, textBody: row.textBody });
  if (!html) throw new SendIntentError("TEMPLATE_NOT_SENDABLE");
  return { templateId: input.templateId, subject: row.subject, text: row.textBody ?? row.body ?? "", html, variables: variables.data, pipeline: true };
}

type RecordFacts = { lead: Record<string, unknown> | null; opportunity: Record<string, unknown> | null; owner: { name: string | null; email: string | null } | null; /** The opportunity's lead is one this person can't open. */ leadClosed?: boolean };

/** Loads the record the message is about, through the actor's record scope (users) or the workspace (system actors). */
async function loadRecord(tx: Queryable, tenantId: string, record: { entityType: "LEAD" | "OPPORTUNITY"; entityId: string } | undefined, actor: SendIntentActor): Promise<RecordFacts> {
  if (!record) return { lead: null, opportunity: null, owner: null };
  const table = record.entityType === "LEAD" ? `"Lead"` : `"Opportunity"`;
  const clauses = [`r."tenantId" = $1`, `r.id = $2`, `r."deletedAt" is null`];
  const values: unknown[] = [tenantId, record.entityId];
  if (actor.kind === "USER") applyRecordScopeClause(clauses, values, { id: actor.user.id, tenantId, teamId: actor.user.teamId ?? null, role: actor.user.role as never }, record.entityType, 1, "r");
  const row = (await tx.query<Record<string, unknown>>(`select r.* from ${table} r where ${clauses.join(" and ")}`, values)).rows[0];
  if (!row) throw new SendIntentError("RECORD_NOT_FOUND");
  let lead: Record<string, unknown> | null = record.entityType === "LEAD" ? row : null;
  const opportunity = record.entityType === "OPPORTUNITY" ? row : null;
  let leadClosed = false;
  if (opportunity) {
    // The opportunity's phone and email are its lead's, whether or not this person can open that lead (owner
    // decision, 27 Dec 2026). The lead's other fields are for people who can.
    const open: string[] = [], given: unknown[] = [tenantId, opportunity.leadId];
    if (actor.kind === "USER") addOpenLeadClause(open, given, { ...actor.user, tenantId } as never, "l");
    const found = (await tx.query<Record<string, unknown>>(`select l.*${open.length ? `, (${open.join(" and ")}) as "leadOpen"` : ""} from "Lead" l where l."tenantId" = $1 and l.id = $2 and l."deletedAt" is null`, given)).rows[0];
    if (found) {
      const { leadOpen, ...fields } = found;
      lead = fields;
      leadClosed = open.length > 0 && leadOpen !== true;
    }
  }
  const ownerId = (row.ownerId as string | null) ?? null;
  const owner = ownerId ? (await tx.query<{ name: string | null; email: string | null }>(`select name, email from "User" where "tenantId" = $1 and id = $2`, [tenantId, ownerId])).rows[0] ?? null : null;
  return { lead, opportunity, owner, ...(leadClosed ? { leadClosed } : {}) };
}

function printable(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") return null;
  const text = String(value).trim();
  return text || null;
}

/**
 * Permitted-field values for one message (WP-3B field catalogue). A field the acting user may not
 * read (Role / PermissionTemplate field permissions) arrives as hidden, so the renderer uses the
 * declared default or refuses (TEMPLATE_VARIABLE_UNAVAILABLE): its value never reaches the message.
 * Custom fields are not read on this path yet (hidden: default or refusal) - P3 WP-3C/WP-3F.
 * `shown`: the values are for the person's own eyes (a preview, the composer). An opportunity's lead they
 * can't open then keeps its fields, except the name, phone and email the opportunity has too (owner decision,
 * 27 Dec 2026); the message itself is filled as usual.
 */
function variableValues(variables: readonly TemplateVariable[], facts: RecordFacts, tenantName: string | null, actor: SendIntentActor, shown = false): Record<string, VariableValue> {
  const user = actor.kind === "USER" ? actor.user : null;
  // Opportunity fields are hidden per type: the record's own type decides, not only the workspace-wide rule.
  const typeId = facts.opportunity ? (facts.opportunity.opportunityTypeId as string | null) ?? null : undefined;
  const hidden = (module: "leads" | "opportunities", key: string) => (user ? isFieldHidden(user as never, module, key, module === "leads" ? null : typeId) : false);
  const values: Record<string, VariableValue> = {};
  for (const variable of variables) {
    const field = findTemplateField(STANDARD_TEMPLATE_FIELDS, variable.source, variable.fieldId);
    const closed = shown && !!field && facts.leadClosed === true && field.source === "lead" && !["name", "email", "phone"].includes(field.key);
    if (!field || field.custom || closed || (field.permissionModule && hidden(field.permissionModule, field.key))) {
      values[variable.key] = { state: "hidden" };
      continue;
    }
    let value: string | null = null;
    if (field.source === "lead") value = printable(facts.lead?.[field.key]);
    else if (field.source === "opportunity") value = printable(facts.opportunity?.[field.key]);
    else if (field.source === "owner") value = printable(field.key === "name" ? facts.owner?.name : facts.owner?.email);
    else if (field.source === "tenant") value = printable(tenantName);
    // A name with a number in it that this person may not see is treated like a hidden name.
    const readable = user ? hideContactsInText(user as never, value) : value;
    values[variable.key] = value === null ? { state: "empty" } : field.permissionModule && readable !== value ? { state: "hidden" } : { state: "value", value };
  }
  return values;
}

/**
 * Piece 2 (record email composer): a simple template's variable values for one record, exactly as a
 * send would resolve them (the actor's record scope and field permissions; hidden fields stay hidden, and
 * so do the fields of a lead they can't open).
 * Throws SendIntentError("RECORD_NOT_FOUND") for a record outside the actor's scope.
 */
export async function templateVariableValuesForRecord(
  tx: Queryable,
  tenantId: string,
  record: { entityType: "LEAD" | "OPPORTUNITY"; entityId: string },
  actor: Extract<SendIntentActor, { kind: "USER" }>,
  variables: readonly TemplateVariable[],
): Promise<Record<string, VariableValue>> {
  const facts = await loadRecord(tx, tenantId, record, actor);
  const tenantName = (await tx.query<{ name: string | null }>(`select name from "Tenant" where id = $1`, [tenantId])).rows[0]?.name ?? null;
  return variableValues(variables, facts, tenantName, actor, true);
}

type Rendered = { subject: string; text: string; html: string | null; footerText: string | null; footerHtml: string | null };

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** P3 WP-3F: the campaign version's link settings (undefined = WP-3C's defaults: Q7 tracking on for marketing, no UTM). */
type CampaignLinkSettings = { tracking?: boolean; utm?: Record<string, string> } | null;

function render(source: TemplateSource, values: Record<string, VariableValue>, links: PreferenceLinks | null, marketing: boolean, category: SendIntentCategory, postalAddress: string | null, campaignLinks: CampaignLinkSettings = null, clickTracking: ClickTrackingHook | null = null, trackAllPurposes = false): Rendered {
  const system: Partial<Record<SystemPlaceholder, string>> = links ? { "system.unsubscribe_url": links.oneClickUrl, "system.preference_url": links.preferencePageUrl } : {};
  if (postalAddress) system["system.postal_address"] = postalAddress;
  try {
    if (source.pipeline && source.html !== null) {
      if (!postalAddress && /\{\{\s*system\.postal_address\s*\}\}/.test(`${source.html}\n${source.text}`)) throw new SendIntentError("POSTAL_ADDRESS_REQUIRED");
      // P3 WP-3C: link policy (no-track on unsubscribe/preference and non-marketing links, UTM), then
      // variables in send mode with the WP-H links as system values. The template's own footer is the
      // only one: nothing is appended here.
      const prepared = prepareEmailForDelivery({
        templateHtml: source.html, textBody: source.text, subject: source.subject, purpose: category,
        ...(campaignLinks?.tracking !== undefined ? { tracking: campaignLinks.tracking } : {}),
        ...(campaignLinks?.utm ? { utm: campaignLinks.utm } : {}),
        variables: source.variables, values, mode: "send", system,
        // P3 WP-3L: bound to this tenant and message; null while COMM_CLICK_TRACKING is off. Only
        // MARKETING links the plan marked TRACKED are rewritten (never no-track / unsubscribe links).
        ...(clickTracking ? { clickTracking } : {}),
        // 22 Dec 2026: workspace mail tracked after rendering keeps its web links unmarked here.
        ...(trackAllPurposes ? { trackAllPurposes: true } : {}),
      });
      const subject = prepared.subject ?? "";
      if (!subject.trim() || !prepared.text.trim()) throw new SendIntentError("TEMPLATE_VARIABLE_INVALID");
      return { subject, text: prepared.text, html: prepared.html, footerText: null, footerHtml: null };
    }
    const subject = renderTemplateVariables(source.subject, { variables: source.variables, values, mode: "send", context: "header" }).output;
    let text = renderTemplateVariables(source.text, { variables: source.variables, values, mode: "send", context: "text", allowSystem: true, system }).output;
    let html = source.html === null ? null : renderTemplateVariables(source.html, { variables: source.variables, values, mode: "send", context: "html", allowSystem: true, system }).output;
    let footerText: string | null = null;
    let footerHtml: string | null = null;
    // Spec §11 / RFC 8058: marketing always shows a way out, besides the List-Unsubscribe header.
    if (marketing && links) {
      if (!text.includes(links.preferencePageUrl) && !text.includes(links.oneClickUrl)) {
        footerText = `To stop these emails or change your choices: ${links.preferencePageUrl}`;
        text = `${text}\n\n--\n${footerText}`;
      }
      if (html !== null && !html.includes(escapeHtml(links.preferencePageUrl)) && !html.includes(escapeHtml(links.oneClickUrl))) {
        footerHtml = `<p style="font-size:12px;color:#5f6368"><a href="${escapeHtml(links.preferencePageUrl)}">Unsubscribe or change your email preferences</a></p>`;
        html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${footerHtml}</body>`) : `${html}${footerHtml}`;
      }
    }
    if (!subject.trim() || !text.trim()) throw new SendIntentError("TEMPLATE_VARIABLE_INVALID");
    return { subject, text, html, footerText, footerHtml };
  } catch (error) {
    if (error instanceof TemplateVariableError) throw new SendIntentError("TEMPLATE_VARIABLE_INVALID");
    throw error;
  }
}

/** The per-message renderer, exported for unit tests (P3 WP-3F: campaign tracking / UTM reach WP-3C's link policy). */
export { render as renderSendIntentContent };
export type { CampaignLinkSettings, TemplateSource as SendIntentTemplateSource };

/** Compensation for phase C not committing: expiresAt moves to now (WP-K allows earlier only); retention deletes the objects. */
export async function expireUnlinkedSnapshots(tenantId: string, messageRefs: string[]): Promise<void> {
  if (!messageRefs.length) return;
  await withTransaction({ id: "", tenantId }, async tx => {
    await tx.query(
      `update "CommunicationSentSnapshot" set "expiresAt" = now()
        where "tenantId" = $1 and "messageRef" = any($2::text[]) and "expiresAt" > now()
          and not exists (select 1 from "CommunicationOutbox" o where o."tenantId" = $1 and o.id = "CommunicationSentSnapshot"."messageRef")`,
      [tenantId, messageRefs]);
  });
}

function refusalOfEligibility(code: string): SendIntentCode {
  return code in SEND_INTENT_STATUS ? (code as SendIntentCode) : "CONSENT_REQUIRED";
}

type Prepared = {
  index: number;
  messageRef: string;
  key: string | null;
  hash: string;
  to: string;
  record: { entityType: "LEAD" | "OPPORTUNITY"; entityId: string } | null;
  basis: "OPT_OUT_BASIS" | "RECORDED_CONSENT" | "LAWFUL_BASIS";
  snapshot: SentSnapshotInput;
  /** What this email tracks (22 Dec 2026), recorded on the outbox row; its links' catalogue (scope MESSAGE). */
  tracking: { opens: boolean; clicks: boolean; catalogue: CatalogueEntry[] };
  /** The fields its text was filled from (merged-fields.ts), so that a person who may not see one doesn't read it here. */
  mergedFields: string[] | null;
};

class RollbackIntent extends Error {
  constructor(readonly code: SendIntentCode | "CONCURRENT_DUPLICATE", readonly refused?: RecipientRefusal[]) {
    super(code);
  }
}

/** Existing messages for the request's idempotency keys (a repeat answers them; a different request is refused). */
async function existingByKey(tx: Queryable, tenantId: string, entryPoint: CommunicationEntryPoint, input: SendIntentRequest) {
  if (!input.idempotencyKey) return null;
  const keys = input.recipients.map((_, index) => keyFor(entryPoint, input, index)!);
  const rows = (await tx.query<{ id: string; idempotencyKey: string; requestHash: string }>(
    `select id, "idempotencyKey", "requestHash" from "CommunicationOutbox" where "tenantId" = $1 and "idempotencyKey" = any($2::text[])`, [tenantId, keys])).rows;
  if (!rows.length) return null;
  const byKey = new Map(rows.map(row => [row.idempotencyKey, row]));
  const messages: SendIntentAccepted["messages"] = [];
  for (let index = 0; index < keys.length; index += 1) {
    const row = byKey.get(keys[index]);
    if (!row) continue;
    if (row.requestHash !== requestHash(entryPoint, input, index)) throw new SendIntentError("IDEMPOTENCY_KEY_REUSED");
    messages.push({ index, messageRef: row.id, duplicate: true });
  }
  return messages;
}

// ---------------------------------------------------------------------------------------------
// The policy function
// ---------------------------------------------------------------------------------------------
/**
 * THE policy path for every caller (E15). Throws SendIntentError with a stable code on refusal;
 * resolves 202 with a message reference per accepted recipient.
 */
export async function createSendIntent(
  entryPointInput: string,
  actor: SendIntentActor,
  raw: unknown,
  overrides: Partial<SendIntentDeps> = {},
  options: SendIntentOptions = {},
): Promise<SendIntentAccepted> {
  const deps = { ...defaultDeps, ...overrides };
  if (!(SEND_INTENT_ENTRY_POINTS as readonly string[]).includes(entryPointInput)) throw new SendIntentError("ENTRY_POINT_UNKNOWN");
  const entryPoint = entryPointInput as CommunicationEntryPoint;
  const tenantId = tenantOf(actor);
  const parsed = sendIntentRequestSchema.safeParse(raw);
  if (!parsed.success) throw new SendIntentError("INVALID_REQUEST");
  const input = parsed.data;
  try {
    assertNoAttachments(input.attachments);
  } catch (error) {
    if (error instanceof SnapshotError) throw new SendIntentError(error.code === "ATTACHMENTS_DISABLED" ? "ATTACHMENTS_DISABLED" : "INVALID_REQUEST");
    throw error;
  }
  if (entryPoint !== "BULK" && entryPoint !== "CAMPAIGN" && input.recipients.length !== 1) throw new SendIntentError("RECIPIENT_COUNT_INVALID");
  if (input.campaign && entryPoint !== "CAMPAIGN") throw new SendIntentError("INVALID_REQUEST");
  // Piece 2: composer HTML only for one person's own individual send.
  const composerHtml = options.composerHtml === true && entryPoint === "INDIVIDUAL" && actor.kind === "USER";
  if (options.composerHtml === true && !composerHtml) throw new SendIntentError("INVALID_REQUEST");
  // Review I-3: only system producers schedule (the routed legacy path); users and API keys send now.
  let notBeforeMs: number | null = null;
  if (input.notBefore !== undefined) {
    if (entryPoint !== "WORKFLOW" && entryPoint !== "CAMPAIGN") throw new SendIntentError("INVALID_REQUEST");
    notBeforeMs = Date.parse(input.notBefore);
    if (!Number.isFinite(notBeforeMs) || notBeforeMs > Date.now() + SEND_INTENT_NOT_BEFORE_MAX_SECONDS * 1000) throw new SendIntentError("INVALID_REQUEST");
  }
  const campaignLinks: CampaignLinkSettings = input.campaign
    ? { ...(input.campaign.trackingMode ? { tracking: input.campaign.trackingMode === "ON" } : {}), ...(input.campaign.utm ? { utm: input.campaign.utm } : {}) }
    : null;
  const recordModules = new Set(input.recipients.map(item => item.record?.entityType === "OPPORTUNITY" ? "opportunities" : item.record ? "leads" : null));
  const recordModule = recordModules.size === 1 ? ([...recordModules][0] ?? undefined) as "leads" | "opportunities" | undefined : undefined;
  const userContext = { id: actor.kind === "USER" ? actor.user.id : "", tenantId };
  const marketing = input.category === "MARKETING";

  // ---- A. pre-flight ----
  const pre = await withTransaction(userContext, async tx => {
    await checkGate(tx, tenantId, entryPoint, actor, recordModule, { category: input.category, deferDomain: true });
    const duplicates = await existingByKey(tx, tenantId, entryPoint, input);
    if (duplicates && duplicates.length === input.recipients.length) return { duplicates } as const;
    if (duplicates?.length) throw new SendIntentError("IDEMPOTENCY_KEY_REUSED");
    // P3 WP-3J: each recipient's record is loaded first (through the actor's record scope), so the
    // routing rules see only records this actor may use; the same facts render the message below.
    const recordFacts: RecordFacts[] = [];
    for (const recipient of input.recipients) recordFacts.push(await loadRecord(tx, tenantId, recipient.record, actor));
    const routing: SenderRoutingInput = {
      entryPoint,
      records: recordFacts.map(facts => ({ lead: facts.lead, opportunity: facts.opportunity })),
      campaignRunId: input.campaign?.runId ?? null,
      automationId: actor.kind === "WORKFLOW" ? (actor.automationId ?? null) : null,
      purposeKey: input.purposeKey,
    };
    const sender = await resolveSender(tx, tenantId, input, actor, routing);
    // P3 WP-3K: the exact domain's reputation state now that the sender (and its domain) is known.
    await checkGate(tx, tenantId, entryPoint, actor, recordModule, { category: input.category, domainId: sender.domainId });
    await assertConfigurationSetReady(tx, tenantId, sender.domainId, input.category);
    const content = await loadContent(tx, tenantId, input, composerHtml);
    const settings = await getPreferenceSettings(tx, tenantId);
    const postalAddress = content.pipeline ? await deps.postalAddress(tx, tenantId) : null;
    const tenantName = (await tx.query<{ name: string | null }>(`select name from "Tenant" where id = $1`, [tenantId])).rows[0]?.name ?? null;
    const refused: RecipientRefusal[] = [];
    const prepared: Prepared[] = [];
    // Review fix (22 Dec 2026, finding 5): one email per address per request. The first occurrence is kept;
    // a repeat (case, IDN and surrounding spaces normalised) is refused as DUPLICATE_RECIPIENT, so nobody gets
    // two identical emails and no second credit is reserved. Campaign audiences already de-duplicate.
    const seenAddresses = new Set<string>();
    for (let index = 0; index < input.recipients.length; index += 1) {
      const recipient = input.recipients[index];
      const record = recipient.record ?? null;
      const facts = recordFacts[index];
      const addressKey = normalizeRecipientForHash(recipient.to)?.hash ?? null;
      if (addressKey && seenAddresses.has(addressKey)) {
        refused.push({ index, code: "DUPLICATE_RECIPIENT" });
        continue;
      }
      if (addressKey) seenAddresses.add(addressKey);
      // Review I-2: the record must be the recipient's own (before eligibility, so the record's flags are the person's).
      if (record && !recipientMatchesRecordEmail(recipient.to, facts.lead)) {
        refused.push({ index, code: "RECIPIENT_RECORD_MISMATCH" });
        continue;
      }
      const eligibility = await evaluateRecipientEligibility({ scope: "TENANT", tenantId, channel: "EMAIL", address: recipient.to, purposeKey: input.purposeKey, entity: record, signInCode: options.signInCode }, tx);
      if (!eligibility.allowed) {
        refused.push({ index, code: refusalOfEligibility(eligibility.code) });
        continue;
      }
      if (eligibility.basis === "PLATFORM") throw new SendIntentError("INVALID_REQUEST");
      const to = recipient.to.trim().toLowerCase();
      let links: PreferenceLinks | null = null;
      const token = await issueRecipientToken(tx, { tenantId, address: to, purposeKey: input.purposeKey, entity: record });
      if (!token) {
        refused.push({ index, code: "RECIPIENT_INVALID" });
        continue;
      }
      try {
        links = buildPreferenceLinks({ baseUrl: deps.baseUrl(), token, allowInsecureBase: process.env.NODE_ENV !== "production" });
      } catch {
        throw new SendIntentError("LINKS_UNAVAILABLE");
      }
      // P3 WP-3L: the message id is chosen before rendering so the tracking hook is bound to it (inert
      // while COMM_CLICK_TRACKING is off). Campaigns: the campaign pipeline rewrites their links against
      // the campaign-variant catalogue, as before. Every other workspace email to leads (owner decisions
      // 22 Dec 2026: one-to-one, automation/workflow, bulk, API) is tracked after rendering, against a
      // catalogue of its own final HTML (scope MESSAGE, written with the outbox row below). Platform
      // sign-in/system mail never goes through this function. A text-only email carries no tracking.
      const messageRef = randomUUID();
      let campaignTracking: ClickTrackingHook | null = null;
      let messageHook: ClickTrackingHook | null = null;
      try {
        const hook = buildClickTrackingHook({ tenantId, messageId: messageRef, baseUrl: deps.baseUrl() });
        if (input.campaign) campaignTracking = marketing && content.pipeline ? hook : null;
        else messageHook = hook;
      } catch {
        throw new SendIntentError("LINKS_UNAVAILABLE");
      }
      const values = variableValues(content.variables, facts, tenantName, actor);
      const mergedFields = content.templateId || content.variables.length
        ? mergedVariableFields(content.variables, [content.subject, content.text, content.html], record?.entityType, values)
        : options.mergedFields ?? null;
      const rendered = render(content, values, links, marketing, input.category, postalAddress, campaignLinks, campaignTracking, !!messageHook);
      let tracking: Prepared["tracking"] = { opens: false, clicks: false, catalogue: [] };
      if (messageHook && rendered.html) {
        const mode = trackingMode();
        const tracked = trackMessageHtml(rendered.html, { purpose: input.category, hook: messageHook, tracking: { clicks: mode !== "off", opens: mode === "on" } });
        rendered.html = tracked.html;
        tracking = { opens: tracked.pixel, clicks: tracked.rewritten > 0, catalogue: tracked.catalogue };
      }
      if (renderedEmailBytes(rendered) > SEND_INTENT_RENDERED_MAX_BYTES) {
        refused.push({ index, code: "MESSAGE_TOO_LARGE" });
        continue;
      }
      prepared.push({
        index, messageRef, key: keyFor(entryPoint, input, index), hash: requestHash(entryPoint, input, index), to, record, basis: eligibility.basis, tracking, mergedFields,
        snapshot: {
          tenantId,
          messageRef,
          category: input.category,
          record,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          headers: {
            from: `${sender.fromName} <${sender.fromAddress}>`,
            to: [to],
            replyTo: sender.replyTo ? [sender.replyTo] : [],
            ...(marketing ? { listUnsubscribe: links.headers["List-Unsubscribe"], listUnsubscribePost: links.headers["List-Unsubscribe-Post"] } : {}),
          },
          compliance: {
            unsubscribe: marketing ? "ONE_CLICK" : "NONE",
            footerText: rendered.footerText,
            footerHtml: rendered.footerHtml,
            postalAddress: content.pipeline ? postalAddress : null,
            senderIdentityId: sender.senderId,
            sendingDomain: sender.domain,
            consentBasis: eligibility.basis,
            policyVersion: settings.policyVersion,
          },
          template: content.templateId ? { templateId: content.templateId, versionId: content.templateId } : null,
          attachments: [],
          createdBy: actor.kind === "USER" ? actor.user.id : null,
        },
      });
    }
    return { sender, content, prepared, refused, routing } as const;
  });
  if ("duplicates" in pre) return { status: 202, entryPoint, messages: pre.duplicates ?? [], refused: [] };
  const { sender, content, prepared, refused, routing } = pre;
  if (!prepared.length) {
    const only = refused.length === 1 && input.recipients.length === 1 ? refused[0].code : "NO_ELIGIBLE_RECIPIENTS";
    throw new SendIntentError(only, refused);
  }

  // ---- B. sealed snapshots (outside any transaction) ----
  const written: string[] = [];
  const snapshots = new Map<string, { snapshotId: string; sha256: string }>();
  try {
    for (const item of prepared) {
      const snapshot = await deps.writeSnapshot(item.snapshot);
      written.push(item.messageRef);
      snapshots.set(item.messageRef, { snapshotId: snapshot.snapshotId, sha256: snapshot.sha256 });
    }
  } catch (error) {
    // Includes a message whose write failed half-way (a PENDING row): expiring a missing row is a no-op.
    await deps.expireSnapshots(tenantId, prepared.map(item => item.messageRef)).catch(() => undefined);
    if (error instanceof SnapshotError) throw new SendIntentError(error.code === "SNAPSHOT_STORAGE_FAILED" ? "SNAPSHOT_STORAGE_FAILED" : "INVALID_REQUEST");
    throw error;
  }

  // ---- C. one transaction: re-check, reserve, write ----
  const ttl = input.expiresInSeconds ?? SEND_INTENT_DEFAULT_TTL_SECONDS;
  try {
    const accepted = await withTransaction(userContext, async tx => {
      await checkGate(tx, tenantId, entryPoint, actor, recordModule, { category: input.category, domainId: sender.domainId });
      const again = await resolveSender(tx, tenantId, input, actor, routing);
      if (again.senderId !== sender.senderId || again.fromAddress !== sender.fromAddress || again.fromName !== sender.fromName || again.replyTo !== sender.replyTo
        || again.routing.ruleId !== sender.routing.ruleId || again.routing.ruleVersion !== sender.routing.ruleVersion) {
        throw new RollbackIntent("SENDER_INACTIVE");
      }
      await assertConfigurationSetReady(tx, tenantId, sender.domainId, input.category);
      const messages: SendIntentAccepted["messages"] = [];
      const lateRefused: RecipientRefusal[] = [];
      const eligible: Prepared[] = [];
      for (const item of prepared) {
        if (item.record && !recipientMatchesRecordEmail(item.to, await recordEmailNow(tx, tenantId, item.record))) {
          lateRefused.push({ index: item.index, code: "RECIPIENT_RECORD_MISMATCH" });
          continue;
        }
        const eligibility = await evaluateRecipientEligibility({ scope: "TENANT", tenantId, channel: "EMAIL", address: item.to, purposeKey: input.purposeKey, entity: item.record, signInCode: options.signInCode }, tx);
        if (!eligibility.allowed) lateRefused.push({ index: item.index, code: refusalOfEligibility(eligibility.code) });
        else eligible.push(item);
      }
      if (!eligible.length) throw new RollbackIntent(lateRefused.length === 1 && input.recipients.length === 1 ? lateRefused[0].code : "NO_ELIGIBLE_RECIPIENTS", lateRefused);
      // P3 WP-3K / Q13: enforced reputation and the rolling 24-hour warm-up cap, for exactly the rows
      // about to be written, under the workspace allowance lock, BEFORE any credit is reserved. The
      // allowance lock comes before the ledger lock here, as in WP-3F's chunks (one lock order).
      const allowance = await checkSendingAllowance(tx, { tenantId, category: input.category, count: eligible.length, domainId: sender.domainId, lock: true });
      if (!allowance.ok) throw new RollbackIntent(gateCode(allowance.code));
      // P3 WP-3F §4 (owner-approved 2026-12-14): one all-or-nothing bulk reservation for the
      // transaction's eligible rows instead of a reserveCredits call per row (same contract: ledger lock,
      // Q10 order, fail closed, one reservation per intentRef; ~20 ms vs ~300 ms for 100 rows).
      const bulk = await reserveCreditsBulk(tx, { tenantId, category: input.category, items: eligible.map(item => ({ intentRef: item.messageRef, recipients: 1 })) });
      if (!bulk.ok) throw new RollbackIntent(bulk.code);
      const reservationByRef = new Map(bulk.reservations.map(entry => [entry.intentRef, entry.reservationId]));
      for (const item of eligible) {
        const reservation = { reservationId: reservationByRef.get(item.messageRef) };
        if (!reservation.reservationId) throw new Error("CREDIT_RESERVATION_MISSING"); // invariant: bulk returns one per intentRef
        const snapshot = snapshots.get(item.messageRef)!;
        const inserted = await tx.query<{ id: string }>(
          `insert into "CommunicationOutbox"
             (id, "tenantId", channel, "senderIdentityId", "templateId", recipient, subject, body, payload, status, "nextAttemptAt",
              "sourceType", "sourceId", "entityType", "entityId", "createdBy", dispatcher, "idempotencyKey", "requestHash", category, "expiresAt",
              "entryPoint", "actorKind", "snapshotId", "contentSha256", "sendingDomainId", "consentPurposeKey", "consentBasis", "creditReservationId",
              "campaignRunId", "campaignVariantKey", "routingRuleId", "routingRuleVersion", "routingReason", "notBefore")
           values ($1, $2, 'EMAIL', $3, $4, $5, $30, '', $29::jsonb, 'QUEUED', greatest(clock_timestamp(), coalesce($28::timestamptz, clock_timestamp())),
              $6, $7, $8, $9, $10, 'COMM_SERVICE', $11, $12, $13, greatest(clock_timestamp(), coalesce($28::timestamptz, clock_timestamp())) + make_interval(secs => $14::int),
              $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28::timestamptz)
           on conflict ("tenantId", "idempotencyKey") where "idempotencyKey" is not null do nothing
           returning id`,
          [item.messageRef, tenantId, sender.senderId, content.templateId, item.to,
            `COMM_${entryPoint}`, actor.kind === "API_KEY" ? actor.apiKeyId : null, item.record?.entityType ?? null, item.record?.entityId ?? null,
            actor.kind === "USER" ? actor.user.id : null, item.key, item.key ? item.hash : null, input.category, ttl,
            entryPoint, actorKindFor(actor), snapshot.snapshotId, snapshot.sha256, sender.domainId, input.purposeKey, item.basis, reservation.reservationId,
            input.campaign?.runId ?? null, input.campaign?.variantKey ?? null,
            // P3 WP-3J: the routing decision (rule id + version when a rule chose the sender, and why).
            sender.routing.ruleId, sender.routing.ruleVersion, sender.routing.reason,
            // Review I-3: not before (database clock decides "now"; the expiry counts from the later of the two).
            notBeforeMs === null ? null : new Date(notBeforeMs).toISOString(),
            // 22 Dec 2026: what the email tracks, so the reports and the click redirect know.
            JSON.stringify({
              ...(item.tracking.opens || item.tracking.clicks
                ? { openTracking: item.tracking.opens, clickTracking: item.tracking.clicks, ...(item.tracking.catalogue.length ? { linkCatalogue: "MESSAGE" } : {}) }
                : {}),
              ...mergedFieldsPayload(item.mergedFields),
            }),
            // The subject as sent, so the lead's Activity tab can show it on the email's line (owner, 25 Dec
            // 2026). The body stays only in the sealed copy.
            item.snapshot.subject]);
        if (!inserted.rows[0]) throw new RollbackIntent("CONCURRENT_DUPLICATE");
        // The email's own link catalogue (0208 scope MESSAGE): the only redirect targets its tokens may use.
        for (const entry of item.tracking.catalogue) {
          await tx.query(
            `insert into "CommunicationLinkCatalogue"
               (id, "tenantId", "scopeKind", "scopeId", "variantKey", "templateId", "linkKey", kind, label, "sanitizedUrl", "redirectBase", tracked, decision)
             values ($1, $2, 'MESSAGE', $3, '-', $4, $5, $6, $7, $8, $9, $10, $11)
             on conflict ("tenantId", "scopeKind", "scopeId", "variantKey", "linkKey") do nothing`,
            [`lc_${randomUUID().replace(/-/g, "")}`, tenantId, item.messageRef, content.templateId ?? null, entry.linkKey, entry.kind,
              entry.label, entry.sanitizedUrl, entry.redirectBase, entry.tracked, entry.decision]);
        }
        messages.push({ index: item.index, messageRef: item.messageRef, duplicate: false });
      }
      if (content.templateId) await markTemplateVersionUsed(tx as TransactionClient, tenantId, content.templateId);
      return { messages, lateRefused };
    });
    const linked = new Set(accepted.messages.map(item => item.messageRef));
    const unlinked = prepared.map(item => item.messageRef).filter(ref => !linked.has(ref));
    if (unlinked.length) await deps.expireSnapshots(tenantId, unlinked).catch(() => undefined);
    return { status: 202, entryPoint, messages: accepted.messages, refused: [...refused, ...accepted.lateRefused].sort((a, b) => a.index - b.index) };
  } catch (error) {
    await deps.expireSnapshots(tenantId, prepared.map(item => item.messageRef)).catch(() => undefined);
    if (error instanceof RollbackIntent) {
      if (error.code === "CONCURRENT_DUPLICATE") {
        // A concurrent request with the same key committed first: answer it (or refuse a different request).
        const duplicates = await withTransaction(userContext, tx => existingByKey(tx, tenantId, entryPoint, input));
        if (duplicates && duplicates.length === input.recipients.length) return { status: 202, entryPoint, messages: duplicates, refused: [] };
        throw new SendIntentError("IDEMPOTENCY_KEY_REUSED");
      }
      throw new SendIntentError(error.code, error.refused ? [...refused, ...error.refused] : undefined);
    }
    throw error;
  }
}

/** The workflow / automation caller (system actor). WP-N wires the automation engine's send_email node to it. */
export function enqueueWorkflowSendIntent(tenantId: string, raw: unknown, overrides: Partial<SendIntentDeps> = {}) {
  return createSendIntent("WORKFLOW", { kind: "WORKFLOW", tenantId }, raw, overrides);
}
