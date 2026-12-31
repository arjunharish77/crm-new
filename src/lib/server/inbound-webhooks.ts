import { assertModuleEnabled, assertTenantModule } from "@/lib/server/module-entitlements";
import { randomUUID, randomBytes, createHmac, timingSafeEqual } from "crypto";
import { query, queryOne, queryOneAsSystem, execute, jsonbParam } from "@/lib/db/query";
import { createAuditLog } from "@/lib/server/crm";
import { captureAnswer, captureStatus, leadBody } from "@/lib/server/capture/answer";
import { runCapture } from "@/lib/server/capture/capture";
import { ALL_FLAGS_EDITABLE, parseApiFlagFields } from "@/lib/contact-flag-intake";
import { prepareApiFlagIntake } from "@/lib/server/contact-flag-intake";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { readStoredSecret, resealStoredSecretOrNull, sealSecret, type SecretContext } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";
import { recordSecretReveal } from "@/lib/server/secret-access";

// G5: the signing secrets are sealed for their workspace (AAD); ref names the IntegrationSetting row.
function inboundSecretContext(tenantId: string, settingId?: string | null): SecretContext {
  return { purpose: "inbound_webhook.secret", tenantId, ref: credentialRef("inbound_webhook.secret", settingId) };
}
// Verification treats an unreadable secret as "not configured"; the failure itself is recorded
// (DECRYPT_FAILED + platform alert) by the crypto module.
function openInboundSecretOrNull(value: string | null | undefined, ctx: SecretContext) {
  try {
    return readStoredSecret(value, ctx);
  } catch {
    return null;
  }
}

type TenantUser = {
  id: string;
  tenantId: string | null;
  role?: { permissions?: any } | string | null;
};

const REPLAY_WINDOW_SECONDS = 5 * 60;
const ROTATION_GRACE_MS = 24 * 60 * 60 * 1000;

type InboundWebhookConfig = {
  currentSecret: string;
  previousSecret?: string | null;
  previousSecretExpiresAt?: string | null;
  // Not a secret: when the current secret was created or rotated (G5 §3.6 lastChangedAt).
  secretChangedAt?: string | null;
};

type InboundWebhookSettingRow = { id: string; config: InboundWebhookConfig; isActive: boolean; updatedAt?: string | Date | null };

async function getInboundWebhookSetting(tenantId: string) {
  return queryOne<InboundWebhookSettingRow>(
    `select id, config, "isActive", "updatedAt" from "IntegrationSetting" where type = 'INBOUND_WEBHOOK' and "tenantId" = $1 limit 1`,
    [tenantId],
  );
}

// Fixed pre-auth credential projection only. Ordinary admin settings reads stay scoped.
// A path tenant is not authority: only successful raw-body HMAC verification may enter its scope.
async function getInboundWebhookCredential(tenantId: string) {
  return queryOneAsSystem<{ tenantId: string; isActive: boolean; config: InboundWebhookConfig }>(
    `select s."tenantId", s."isActive", jsonb_build_object(
       'currentSecret', s.config->'currentSecret', 'previousSecret', s.config->'previousSecret',
       'previousSecretExpiresAt', s.config->'previousSecretExpiresAt') as config
     from "IntegrationSetting" s join "Tenant" t on t.id=s."tenantId" and t.status='ACTIVE'
     where s.type='INBOUND_WEBHOOK' and s."tenantId"=$1 limit 1`, [tenantId],
  );
}

function isoOrNull(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  return typeof value === "string" && value ? value : null;
}

// G5 §3.6 rule 1: what the settings screen may see. Never the secret or its ciphertext.
function inboundSettingsForBrowser(setting: InboundWebhookSettingRow | null) {
  const configured = !!setting?.config?.currentSecret;
  return {
    configured,
    lastChangedAt: configured ? isoOrNull(setting?.config?.secretChangedAt) ?? isoOrNull(setting?.updatedAt) : null,
    hasPreviousSecret: !!setting?.config?.previousSecret,
    previousSecretExpiresAt: setting?.config?.previousSecretExpiresAt ?? null,
    isActive: setting?.isActive ?? false,
  };
}

// Admin-facing read (G5 §3.6): `configured` and `lastChangedAt` only. The secret is shown in clear
// once by the create/rotate call, and afterwards only through the audited reveal. A read no longer
// creates a secret: "Create secret" on the screen does that, so the admin sees it once.
export async function getInboundWebhookSettingsForTenant(user: TenantUser) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  await assertTenantModule(user, "DATA_PLATFORM");
  return inboundSettingsForBrowser(await getInboundWebhookSetting(user.tenantId));
}

// Writes the REVEAL rows (SecretAccess + tenant AuditLog) for a display of the secret. Throws a
// stable code, so callers never show the secret unaudited.
async function recordInboundSecretReveal(user: TenantUser & { tenantId: string }, settingId: string, reason: "create" | "rotate" | "reveal") {
  try {
    await recordSecretReveal({ actor: user, purpose: "inbound_webhook.secret", tenantId: user.tenantId, rowId: settingId, field: "currentSecret", reason });
  } catch (error) {
    throw new Error("INBOUND_WEBHOOK_REVEAL_AUDIT_FAILED", { cause: error });
  }
}

// Creates the signing secret (when there is none) or rotates it. The answer is the only time the
// new secret is returned without pressing Reveal, so it is audited as REVEAL (reason create or
// rotate). If that audit row can't be written this throws INBOUND_WEBHOOK_REVEAL_AUDIT_FAILED; the
// new secret stands and Reveal shows it later.
export async function rotateInboundWebhookSecret(user: TenantUser) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  const tenantId = user.tenantId;
  await assertTenantModule(user, "DATA_PLATFORM");
  const existing = await getInboundWebhookSetting(tenantId);
  const now = new Date();
  const freshSecret = randomBytes(24).toString("hex");
  let saved: InboundWebhookSettingRow | null;
  let reason: "create" | "rotate";
  if (!existing) {
    const id = randomUUID();
    const config: InboundWebhookConfig = { currentSecret: sealSecret(freshSecret, inboundSecretContext(tenantId, id)), previousSecret: null, previousSecretExpiresAt: null, secretChangedAt: now.toISOString() };
    saved = await queryOne<InboundWebhookSettingRow>(
      `insert into "IntegrationSetting" (id, "tenantId", type, config, "isActive", "createdAt", "updatedAt")
       values ($1, $2, 'INBOUND_WEBHOOK', $3, true, $4, $4)
       returning id, config, "isActive", "updatedAt"`,
      [id, tenantId, config, now.toISOString()],
    );
    if (!saved) throw new Error("INBOUND_WEBHOOK_SETTING_CREATE_FAILED");
    reason = "create";
    await createAuditLog(user, "CREATE", "INBOUND_WEBHOOK_SECRET", saved.id, null, null, { action: "create" });
  } else {
    // G5: the outgoing secret is opened and re-sealed under the current key, never copied as ciphertext.
    const ctx = inboundSecretContext(tenantId, existing.id);
    const nextConfig: InboundWebhookConfig = {
      currentSecret: sealSecret(freshSecret, ctx),
      previousSecret: existing.config.currentSecret ? resealStoredSecretOrNull(existing.config.currentSecret, ctx) : null,
      previousSecretExpiresAt: new Date(now.getTime() + ROTATION_GRACE_MS).toISOString(),
      secretChangedAt: now.toISOString(),
    };
    saved = await queryOne<InboundWebhookSettingRow>(
      `update "IntegrationSetting" set config = $1, "updatedAt" = $2 where id = $3 returning id, config, "isActive", "updatedAt"`,
      [nextConfig, now.toISOString(), existing.id],
    );
    if (!saved) throw new Error("INBOUND_WEBHOOK_ROTATE_FAILED");
    reason = "rotate";
    await createAuditLog(user, "UPDATE", "INBOUND_WEBHOOK_SECRET", existing.id, null, null, { action: "rotate" });
  }
  await recordInboundSecretReveal({ ...user, tenantId }, saved.id, reason);
  return { ...inboundSettingsForBrowser(saved), currentSecret: freshSecret, created: reason === "create" };
}

// The audited Reveal: the current signing secret in clear, for the admin to paste into the sending
// tool. Access and the rate limit are checked by the route; the REVEAL rows are written before the
// value is returned, and a failure to write them means no value.
export async function revealInboundWebhookSecret(user: TenantUser): Promise<{ currentSecret: string; lastChangedAt: string | null }> {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  const tenantId = user.tenantId;
  await assertTenantModule(user, "DATA_PLATFORM");
  const setting = await getInboundWebhookSetting(tenantId);
  if (!setting?.config?.currentSecret) throw new Error("INBOUND_WEBHOOK_SECRET_NOT_SET");
  const currentSecret = openInboundSecretOrNull(setting.config.currentSecret, inboundSecretContext(tenantId, setting.id));
  if (!currentSecret) throw new Error("INBOUND_WEBHOOK_SECRET_UNREADABLE");
  await recordInboundSecretReveal({ ...user, tenantId }, setting.id, "reveal");
  return { currentSecret, lastChangedAt: inboundSettingsForBrowser(setting).lastChangedAt };
}

function hmacHex(secret: string, payload: string) {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

function safeEqualHex(a: string, b: string) {
  if (!/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false;
  const bufferA = Buffer.from(a, "hex");
  const bufferB = Buffer.from(b, "hex");
  if (bufferA.length !== bufferB.length) return false;
  return timingSafeEqual(bufferA, bufferB);
}

export type InboundWebhookAuthResult =
  | { ok: true; mode: "hmac" }
  | { ok: false; reason: "MISSING_SIGNATURE" | "STALE_TIMESTAMP" | "INVALID_SIGNATURE" | "NOT_CONFIGURED" };

// Signature covers `${timestamp}.${rawBody}`, not just the body -- binding the timestamp
// into the signed material (not just checking it separately) is what makes an old captured
// request unusable even if replayed verbatim: you can't forge a signature for a *new*
// timestamp without the secret. The old server-wide shared secret (WEBHOOK_SIGNING_SECRET) is
// no longer accepted: it let anyone holding it write into any workspace (round-2 plan S1).
// A turned-off webhook rejects everything (S14).
async function resolveInboundWebhookRequest(
  tenantId: string,
  rawBody: string,
  headers: { signature?: string | null; timestamp?: string | null },
): Promise<Exclude<InboundWebhookAuthResult, { ok: true }> | { ok: true; mode: "hmac"; tenantId: string }> {
  if (!headers.signature || !headers.timestamp) return { ok: false, reason: "MISSING_SIGNATURE" };
  const timestampSeconds = Number(headers.timestamp);
  if (!Number.isFinite(timestampSeconds)) return { ok: false, reason: "STALE_TIMESTAMP" };
  const nowSeconds = Date.now() / 1000;
  if (Math.abs(nowSeconds - timestampSeconds) > REPLAY_WINDOW_SECONDS) return { ok: false, reason: "STALE_TIMESTAMP" };

  if (!/^[0-9a-f]{64}$/i.test(headers.signature)) return { ok: false, reason: "INVALID_SIGNATURE" };
  const setting = await getInboundWebhookCredential(tenantId);
  if (!setting?.isActive || setting.tenantId !== tenantId) return { ok: false, reason: "NOT_CONFIGURED" };
  const ctx = inboundSecretContext(tenantId);
  const currentSecret = openInboundSecretOrNull(setting.config.currentSecret, ctx);
  if (!currentSecret) return { ok: false, reason: "NOT_CONFIGURED" };

  const signedPayload = `${headers.timestamp}.${rawBody}`;
  const expectedCurrent = hmacHex(currentSecret, signedPayload);
  if (safeEqualHex(expectedCurrent, headers.signature)) return { ok: true, mode: "hmac", tenantId: setting.tenantId };

  const previousSecret = openInboundSecretOrNull(setting.config.previousSecret, ctx);
  const previousExpiresAt = setting.config.previousSecretExpiresAt ? new Date(setting.config.previousSecretExpiresAt).getTime() : 0;
  if (previousSecret && previousExpiresAt > Date.now()) {
    const expectedPrevious = hmacHex(previousSecret, signedPayload);
    if (safeEqualHex(expectedPrevious, headers.signature)) return { ok: true, mode: "hmac", tenantId: setting.tenantId };
  }

  return { ok: false, reason: "INVALID_SIGNATURE" };
}

// Compatibility verifier: a result alone does not mutate ambient context or mint a session.
export async function verifyInboundWebhookRequest(tenantId: string, rawBody: string, headers: { signature?: string | null; timestamp?: string | null }): Promise<InboundWebhookAuthResult> {
  const auth = await resolveInboundWebhookRequest(tenantId, rawBody, headers);
  return auth.ok ? { ok: true, mode: "hmac" } : auth;
}

// Existing inbound credential only, not a new generic tenant-context API. Scope is derived from
// the saved exact setting AFTER proof. No user/role impersonation; domain functions still gate
// their own modules and resolve real attribution. This operation does not expose stored secrets.
export async function runVerifiedInboundWebhookRequest<T>(
  tenantId: string, rawBody: string, headers: { signature?: string | null; timestamp?: string | null }, work: () => Promise<T>,
): Promise<Exclude<InboundWebhookAuthResult, { ok: true }> | { ok: true; value: T }> {
  const auth = await resolveInboundWebhookRequest(tenantId, rawBody, headers);
  if (!auth.ok) return auth;
  const parent = getTenantContext();
  return runWithTenantContext({ tenantId: auth.tenantId, userId: null, roleId: null, requestId: parent?.requestId ?? null }, async () => ({ ok: true as const, value: await work() }));
}

export function validateInboundLeadPayload(body: any): string | null {
  if (!body || typeof body !== "object") return "Request body must be a JSON object";
  if (!body.name || typeof body.name !== "string" || !body.name.trim()) return "name is required and must be a non-empty string";
  if (body.email !== undefined && body.email !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(body.email))) {
    return "email must be a valid email address";
  }
  if (body.phone !== undefined && body.phone !== null && typeof body.phone !== "string") return "phone must be a string";
  // P3 WP-3M: the do-not-contact flags are optional JSON booleans (null / omitted = false for a new lead).
  const flags = parseApiFlagFields(body);
  if (flags.invalid.length) return `${flags.invalid.join(", ")} must be true or false`;
  return null;
}

async function recordInboundWebhookEvent(input: {
  tenantId: string;
  idempotencyKey?: string | null;
  status: "ACCEPTED" | "DUPLICATE" | "REJECTED" | "FAILED";
  payload: unknown;
  leadId?: string | null;
  errorMessage?: string | null;
}) {
  return execute(
    `insert into "InboundWebhookEvent" (id, "tenantId", "idempotencyKey", status, payload, "leadId", "errorMessage", "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [randomUUID(), input.tenantId, input.idempotencyKey ?? null, input.status, jsonbParam(input.payload), input.leadId ?? null, input.errorMessage ?? null, new Date().toISOString()],
  );
}

async function findDuplicateInboundEvent(tenantId: string, idempotencyKey: string) {
  return queryOne<{ id: string; status: string; "leadId": string | null }>(
    `select id, status, "leadId" from "InboundWebhookEvent" where "tenantId" = $1 and "idempotencyKey" = $2 limit 1`,
    [tenantId, idempotencyKey],
  );
}

// The whole capture flow, called by the unauthenticated inbound route after it's already
// read the raw body: schema validation -> idempotency-key dedupe -> create -> event log.
// Centralized here (not left inline in the route) so the "test payload" console below can
// exercise the exact same path a real external caller hits.
type InboundLeadResult = { duplicate: true; leadId: string | null } | { duplicate: false; leadId: string; lead: Record<string, any>; refused?: true };
export async function captureInboundLead(tenantId: string, body: any, idempotencyKey?: string | null): Promise<InboundLeadResult> {
  await assertModuleEnabled(tenantId, "DATA_PLATFORM");
  const validationError = validateInboundLeadPayload(body);
  if (validationError) {
    await recordInboundWebhookEvent({ tenantId, idempotencyKey, status: "REJECTED", payload: body, errorMessage: validationError });
    throw new Error(`VALIDATION:${validationError}`);
  }

  if (idempotencyKey) {
    const duplicate = await findDuplicateInboundEvent(tenantId, idempotencyKey);
    if (duplicate) {
      await recordInboundWebhookEvent({ tenantId, idempotencyKey: `${idempotencyKey}:dup:${randomUUID()}`, status: "DUPLICATE", payload: body });
      return { duplicate: true, leadId: duplicate.leadId ?? null };
    }
  }

  const owner = await queryOne<{ id: string; tenantId: string }>(
    `select id, "tenantId" from "User" where "tenantId" = $1 order by "createdAt" asc limit 1`,
    [tenantId],
  );
  if (!owner?.id) {
    await recordInboundWebhookEvent({ tenantId, idempotencyKey, status: "FAILED", payload: body, errorMessage: "No active tenant user found" });
    throw new Error("NO_TENANT_USER");
  }

  try {
    // P3 WP-3M: the signed inbound webhook is a workspace credential set up by an admin, so it may send the
    // four do-not-contact flags (validated above). History: USER (the webhook's actor), sourceRef inbound-webhook.
    const flags = prepareApiFlagIntake(body, ALL_FLAGS_EDITABLE, { source: "USER", actor: { kind: "USER", userId: owner.id }, sourceRef: "inbound-webhook" });
    // Somebody who is a lead already is updated by the workspace's capture rules (docs/crm/LEAD_SOURCES_PLAN.md). Of
    // their record only its id goes back: the webhook is there to send leads, not to read them.
    const { answer } = await runCapture({
      actor: { ...owner, changeSource: { kind: "INBOUND_WEBHOOK", label: "Inbound webhook" } }, origin: { way: "WEBHOOK" },
      lead: { values: { ...body, source: body.source ?? "Inbound Webhook" }, ...(flags.ok && flags.intake ? { contactFlags: flags.intake } : {}) },
      answer: ({ lead, settings }) => {
        const contactFlagResults = flags.ok ? flags.results() : null;
        return leadBody(lead!, settings, { connection: "WEBHOOK", mayRead: false, extra: contactFlagResults ? { contactFlagResults } : null });
      },
    });
    const refused = captureStatus(answer) === 409, lead = captureAnswer(answer);
    await recordInboundWebhookEvent({ tenantId, idempotencyKey, status: "ACCEPTED", payload: body, leadId: lead.id });
    return { duplicate: false, leadId: lead.id as string, lead, ...(refused ? { refused } : {}) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Lead creation failed";
    await recordInboundWebhookEvent({ tenantId, idempotencyKey, status: "FAILED", payload: body, errorMessage: message });
    throw error;
  }
}

export async function listInboundWebhookEventsForTenant(user: TenantUser, limit = 50) {
  if (!user.tenantId) return [];
  await assertTenantModule(user, "DATA_PLATFORM");
  return query<any>(
    `select id, "idempotencyKey", status, payload, "leadId", "errorMessage", "createdAt"
     from "InboundWebhookEvent" where "tenantId" = $1 order by "createdAt" desc limit $2`,
    [user.tenantId, Math.min(200, Math.max(1, limit))],
  );
}

// Dead-letter retry: re-runs the exact stored payload through the same capture path. Only
// FAILED events are retryable -- REJECTED (bad payload) would just fail validation again,
// ACCEPTED/DUPLICATE already have an outcome.
export async function retryInboundWebhookEvent(user: TenantUser, eventId: string) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  await assertTenantModule(user, "DATA_PLATFORM");
  const event = await queryOne<{ id: string; payload: any; status: string }>(
    `select id, payload, status from "InboundWebhookEvent" where id = $1 and "tenantId" = $2 limit 1`,
    [eventId, user.tenantId],
  );
  if (!event) throw new Error("INBOUND_WEBHOOK_EVENT_NOT_FOUND");
  if (event.status !== "FAILED") throw new Error("INBOUND_WEBHOOK_EVENT_NOT_RETRYABLE");
  await createAuditLog(user, "UPDATE", "INBOUND_WEBHOOK_EVENT", eventId, null, null, { action: "retry" });
  return captureInboundLead(user.tenantId, event.payload, `retry:${eventId}:${randomUUID()}`);
}

// Test payload console: computes the exact timestamp + HMAC signature an external caller
// would need for this payload against the tenant's current secret (so an admin can copy it
// into curl/Postman to verify their own signing implementation), AND actually runs the
// payload through the real capture path so the result shown is genuine, not simulated.
export async function sendTestInboundWebhookPayload(user: TenantUser, payload: Record<string, unknown>) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  await assertTenantModule(user, "DATA_PLATFORM");
  // No silent create: a secret nobody has seen would be useless to the caller (G5 §3.6).
  const setting = await getInboundWebhookSetting(user.tenantId);
  if (!setting?.config?.currentSecret) throw new Error("INBOUND_WEBHOOK_SECRET_MISSING");
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const rawBody = JSON.stringify(payload);
  const secret = readStoredSecret(setting.config.currentSecret, inboundSecretContext(user.tenantId, setting.id));
  if (!secret) throw new Error("INBOUND_WEBHOOK_SECRET_MISSING");
  const signature = hmacHex(secret, `${timestamp}.${rawBody}`);

  let result: Awaited<ReturnType<typeof captureInboundLead>> | null = null;
  let error: string | null = null;
  try {
    result = await captureInboundLead(user.tenantId, payload, `test:${randomUUID()}`);
  } catch (err) {
    error = err instanceof Error ? err.message : "Test payload failed";
  }

  return {
    request: {
      url: `/api/integrations/inbound/leads/${user.tenantId}`,
      headers: { "x-webhook-timestamp": timestamp, "x-webhook-signature": signature, "content-type": "application/json" },
      body: rawBody,
    },
    result,
    error,
  };
}
