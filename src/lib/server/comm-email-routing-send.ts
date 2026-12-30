import { createHash } from "node:crypto";
import {
  intentClassification,
  legacyEntryRouteFor,
  type EmailRouting,
  type LegacyEmailRouteDecision,
} from "@/lib/communication-routing/email-routing";
import { isSignInCode } from "@/lib/communication-preferences/eligibility";
import { createSendIntent, SendIntentError, type SendIntentActor, type SendIntentCode, type SendIntentUser } from "@/lib/server/comm-send-intent";
import { isSystemActor } from "@/lib/server/system-actor";

// Communications P2 WP-N (P2_PLAN §7.10, Q14): a legacy email producer (queueCommunicationForTenant
// caller, the report delivery queue) whose workspace is routed to SES sends through WP-J's ONE intent
// path (createSendIntent; system runs through enqueueWorkflowSendIntent's WORKFLOW entry point), never
// through the B10 SMTP/HTTP path. Loaded lazily by communications.ts only for routed messages.
//
// Mapping (src/lib/communication-routing/email-routing.ts LEGACY_EMAIL_ROUTES): the source decides the
// entry point, the actor kind, the category and the purpose. A person's send (composer, AI draft, case
// macro) is INDIVIDUAL as that person, re-read from the database when the caller passed only an id; all
// other producers are system runs (WORKFLOW, or CAMPAIGN for legacy campaign steps). The legacy sender
// and provider ids are ignored: the WP-G resolver picks the permitted default sender.
//
// Content: the legacy text the producer already rendered (legacy tokens, snippets, template
// governance) goes in as ad-hoc subject + text; a new-model template goes in by id (WP-3B renders it
// with permitted fields). WP-J's renderer refuses text that still holds an unresolved {{token}}
// (TEMPLATE_VARIABLE_INVALID): it is never sent with a raw placeholder.
//
// Refusals: a recipient-level refusal (suppressed, opted out, consent missing, invalid address) is
// returned as a SUPPRESSED result with its code, like the legacy path's SUPPRESSED row, so automations
// and campaign launches carry on (the intent path writes no row for a refusal). Every other refusal
// (feature off, no sender, configuration set not ready, credits, paused, invalid content) is thrown as
// the SendIntentError: it is never retried through the legacy connector.

export const RECIPIENT_LEVEL_REFUSALS: ReadonlySet<SendIntentCode> = new Set<SendIntentCode>([
  "SUPPRESSED", "DO_NOT_EMAIL", "OPTED_OUT", "CONSENT_REQUIRED", "RECIPIENT_INVALID", "PURPOSE_REQUIRED", "PURPOSE_UNKNOWN", "PURPOSE_INACTIVE", "NO_ELIGIBLE_RECIPIENTS",
]);

export type LegacyEmailForIntent = {
  tenantId: string;
  user: { id?: string | null; tenantId?: string | null } & Record<string, unknown>;
  /** Already normalized (lower-case address). */
  recipient: string;
  subject: string | null;
  body: string;
  /** A new-model template (blocks / rich text / custom HTML / declared variables): sent by id. */
  templateId?: string | null;
  sourceType?: string | null;
  sourceId?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  /** The producer's declared category / purpose (the automation node's emailCategory / purposeKey). */
  hint?: { category?: unknown; purposeKey?: unknown } | null;
  idempotencyKey?: string | null;
  /** P3 WP-3N: the automation (or journey's automation) that sent it, so WP-3J routing rules can test the workflow. */
  automationId?: string | null;
  /**
   * Review I-3: the producer's own step identity when it has one (a legacy campaign's step order, a
   * delayed fallback's source message), so a retried producer derives the same idempotency key.
   */
  producerStep?: string | null;
  /** The record fields already merged into `subject` and `body` (merged-fields.ts); left out when not known. */
  mergedFields?: string[] | null;
  /** A portal's own choice of one of the workspace's verified senders. */
  senderId?: string | null;
  /** Review I-3: the legacy scheduledAt (ISO) when it is in the future: the intent's "not before". */
  notBefore?: string | null;
};

export type RoutedEmailResult = {
  id: string | null;
  tenantId: string;
  channel: "EMAIL";
  recipient: string;
  subject: null;
  body: "";
  status: "QUEUED" | "SUPPRESSED";
  dispatcher: "COMM_SERVICE";
  routeReason: LegacyEmailRouteDecision["reason"];
  refusal: SendIntentCode | null;
  duplicate: boolean;
  sourceType: string | null;
  sourceId: string | null;
  entityType: string | null;
  entityId: string | null;
};

export type RoutedSendDeps = {
  createSendIntent: typeof createSendIntent;
  loadUser: (userId: string) => Promise<(SendIntentUser & { status?: string | null; deletedAt?: string | null }) | null>;
};

const defaultDeps: RoutedSendDeps = {
  createSendIntent,
  loadUser: async (userId: string) => {
    const { getActingUserById } = await import("@/lib/server/acting-user");
    return (await getActingUserById(userId)) as never;
  },
};

const RECORD_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,180}$/;

/**
 * Review I-3: a stable idempotency key for a routed legacy message, derived from the producer's own
 * identity (source type + source id + record + step + recipient), when the producer gave none and has
 * a step identity. The routed intent commits in its own transactions (createSendIntent cannot join the
 * caller's: phase B writes the sealed snapshot to storage between two transactions), so a caller that
 * rolls back after the intent committed (the legacy launch's per-recipient transaction) and then
 * retries reaches the SAME key: WP-J answers the message it already queued (duplicate) instead of
 * queueing a second one. Producers without a natural identity (a person's composer send) get none.
 */
export function routedLegacyIdempotencyKey(input: Pick<LegacyEmailForIntent, "idempotencyKey" | "sourceType" | "sourceId" | "entityType" | "entityId" | "recipient" | "producerStep">): string | null {
  if (input.idempotencyKey && IDEMPOTENCY_KEY.test(input.idempotencyKey)) return input.idempotencyKey;
  if (!input.producerStep || !input.sourceType || !input.sourceId) return null;
  const identity = JSON.stringify(["routed-legacy.v1", String(input.sourceType).toUpperCase(), String(input.sourceId),
    String(input.entityType ?? "").toUpperCase(), String(input.entityId ?? ""), String(input.producerStep), String(input.recipient).trim().toLowerCase()]);
  return `lg.${createHash("sha256").update(identity).digest("hex").slice(0, 40)}`;
}
export const ROUTED_SUBJECT_MAX = 300;

/** The person who asked, with role and permissions from the database (never trusted from the caller). */
async function sendingUser(input: LegacyEmailForIntent, deps: RoutedSendDeps): Promise<SendIntentUser> {
  const given = input.user;
  if (given.role && typeof given.isTenantAdmin === "boolean" && given.tenantId === input.tenantId) return given as unknown as SendIntentUser;
  const loaded = await deps.loadUser(String(given.id));
  if (!loaded || loaded.tenantId !== input.tenantId || loaded.deletedAt || (loaded.status && loaded.status !== "ACTIVE")) throw new SendIntentError("FORBIDDEN");
  return loaded;
}

export async function sendLegacyEmailThroughCommunications(
  input: LegacyEmailForIntent,
  routing: Pick<EmailRouting, "marketingPurposeKey">,
  decision: Extract<LegacyEmailRouteDecision, { route: "COMM_SERVICE" }>,
  overrides: Partial<RoutedSendDeps> = {},
): Promise<RoutedEmailResult> {
  const deps = { ...defaultDeps, ...overrides };
  const route = legacyEntryRouteFor(input.sourceType);
  const { category, purposeKey } = intentClassification(route, routing, input.hint);
  const entityType = String(input.entityType ?? "").toUpperCase();
  const record = (entityType === "LEAD" || entityType === "OPPORTUNITY") && input.entityId && RECORD_ID.test(String(input.entityId))
    ? { entityType: entityType as "LEAD" | "OPPORTUNITY", entityId: String(input.entityId) }
    : undefined;
  const subject = (input.subject ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, ROUTED_SUBJECT_MAX) || "(no subject)";
  const idempotencyKey = routedLegacyIdempotencyKey(input);
  const body: Record<string, unknown> = {
    category,
    purposeKey,
    recipients: [{ to: input.recipient, ...(record ? { record } : {}) }],
    ...(input.templateId ? { templateId: input.templateId } : { subject, text: input.body }),
    ...(input.senderId && RECORD_ID.test(input.senderId) ? { senderId: input.senderId } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    // Review I-3: a delayed producer's send time (WORKFLOW / CAMPAIGN only; WP-J refuses it for a person).
    ...(input.notBefore ? { notBefore: input.notBefore } : {}),
  };

  let entryPoint: string = route.entryPoint;
  let actor: SendIntentActor;
  if (route.actor === "USER" && !isSystemActor(input.user as { id?: string | null })) {
    actor = { kind: "USER", user: await sendingUser(input, deps) };
  } else {
    actor = { kind: "WORKFLOW", tenantId: input.tenantId, ...(input.automationId && RECORD_ID.test(input.automationId) ? { automationId: input.automationId } : {}) };
    if (entryPoint === "INDIVIDUAL") entryPoint = "WORKFLOW";
  }

  const result = (status: RoutedEmailResult["status"], id: string | null, refusal: SendIntentCode | null, duplicate = false): RoutedEmailResult => ({
    id, tenantId: input.tenantId, channel: "EMAIL", recipient: input.recipient, subject: null, body: "", status, dispatcher: "COMM_SERVICE",
    routeReason: decision.reason, refusal, duplicate,
    sourceType: input.sourceType ?? null, sourceId: input.sourceId ?? null, entityType: input.entityType ?? null, entityId: input.entityId ?? null,
  });
  // Only for text the producer filled itself: a template's fields are worked out by the intent.
  const create = (intent: typeof body) => (input.templateId || !input.mergedFields
    ? deps.createSendIntent(entryPoint, actor, intent)
    : deps.createSendIntent(entryPoint, actor, intent, {}, { mergedFields: input.mergedFields, ...(isSignInCode(input.sourceType) ? { signInCode: true } : {}) }));
  try {
    let accepted: Awaited<ReturnType<typeof createSendIntent>>;
    try {
      accepted = await create(body);
    } catch (error) {
      // Review I-2: WP-J binds a record to its own email (RECIPIENT_RECORD_MISMATCH). A system producer that
      // names a record but writes to another address (an automation's "notify the sales team about this
      // lead" step) is sent WITHOUT the record: no timeline entry on, no record fields from, and no Do not
      // Email decision taken from a record that is not the recipient's (with no record, Do not Email is
      // checked on every lead with the address). A person's send keeps the refusal (the composer already
      // requires the record's own address). Nothing was written by the refused call, so the retry is safe.
      if (!(error instanceof SendIntentError && error.code === "RECIPIENT_RECORD_MISMATCH" && actor.kind === "WORKFLOW" && record)) throw error;
      accepted = await create({ ...body, recipients: [{ to: input.recipient }] });
    }
    const message = accepted.messages[0];
    if (!message) return result("SUPPRESSED", null, accepted.refused[0]?.code ?? "NO_ELIGIBLE_RECIPIENTS");
    return result("QUEUED", message.messageRef, null, message.duplicate);
  } catch (error) {
    if (error instanceof SendIntentError && RECIPIENT_LEVEL_REFUSALS.has(error.code)) return result("SUPPRESSED", null, error.code);
    throw error;
  }
}
