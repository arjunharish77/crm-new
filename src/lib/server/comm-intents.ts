// Communications P1 WP-5, p1-2 Task P1-2.3: the platform intent producer (P0 §2 "CRM -> durable
// intent"; G2 §6; D23). Authentication and system mail become a platform-scope
// public."PlatformMessageIntent" row: never a null-tenant CommunicationOutbox row, never a tenant
// business send, and no business entitlement, module flag or trial state is read here.
//
// - The caller passes ITS transaction client, so the token row it just wrote and the intent commit
//   (or roll back) together. That client must be on the CRM owner path (the platform table has row
//   security with no policy, so the restricted tenant role is refused: fail closed).
// - Idempotent: the idempotency key identifies one operation, the request hash (SHA-256 of the
//   normalized request) proves a repeat is the same operation. Same key + same hash returns the
//   existing intent; same key + different hash throws IDEMPOTENCY_KEY_REUSED.
// - The route (SMTP or SES) is chosen ONCE here from PlatformCommunicationSettings, so a message can
//   never be sent by both paths (spec §9 "never dual-send").
// - route SES: the rendered email is sealed (purpose platform_message.payload, platform scope, the
//   intent id bound inside the sealed JSON) and only the fenced `payload` operation opens it. It is
//   cleared on acceptance, on any terminal status and at expiry.
// - route SMTP (until the cutover): nothing is sealed; the caller gets the rendered email back, sends
//   it through the existing system-email path AFTER commit, then calls markPlatformIntentSmtpResult.
// - A suppressed recipient (active PlatformEmailSuppression) gives a SUPPRESSED intent with no payload
//   and nothing to send. The HTTP caller already answers with a constant message (no enumeration).
import { createHash, randomUUID } from "node:crypto";
import { normalizeEmailAddress, recipientHash } from "@comm/contracts/recipient-hash";
import { queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { credentialRef } from "@/lib/server/secret-locations";
import { encryptSecretAtRest } from "@/lib/server/secret-encryption";

export const PLATFORM_INTENT_PURPOSES = ["AUTH_PASSWORD_RESET", "AUTH_INVITE", "SYSTEM_SECURITY_NOTICE"] as const;
export type PlatformIntentPurpose = (typeof PLATFORM_INTENT_PURPOSES)[number];
export type PlatformIntentCategory = "AUTHENTICATION" | "SYSTEM";
export type PlatformIntentRoute = "SMTP" | "SES";

export const PLATFORM_PAYLOAD_PURPOSE = "platform_message.payload" as const;
/** SYSTEM intents live at most this long (p1-2 P1-2.3). AUTHENTICATION intents: at most the token's expiry. */
export const PLATFORM_SYSTEM_MAX_TTL_MS = 24 * 3600_000;
/** Generous bound on the sealed JSON so the 400 000-character column check is never the failure. */
export const PLATFORM_RENDERED_MAX_CHARS = 250_000;

export type PlatformRenderedEmail = { subject: string; html: string; text: string };

export type CreatePlatformIntentInput = {
  purpose: PlatformIntentPurpose;
  subjectUserId: string;
  /** Attribution only (never authorization). */
  subjectTenantId: string | null;
  recipient: string;
  rendered: PlatformRenderedEmail;
  templateId: string;
  templateVersion: number;
  expiresAt: Date;
  /** Required for AUTHENTICATION purposes: the reset/invite token's own expiry (the intent never outlives it). */
  tokenExpiresAt?: Date | null;
  idempotencyKey: string;
};

export type CreatePlatformIntentResult = {
  id: string;
  route: PlatformIntentRoute;
  status: "QUEUED" | "SUPPRESSED" | string;
  /** True when the key already existed with the same request: nothing was written. */
  duplicate: boolean;
  /** Only for a NEW, not suppressed, SMTP-routed intent: what the caller sends after commit. */
  smtp: PlatformRenderedEmail | null;
};

export class PlatformIntentError extends Error {
  constructor(readonly code:
    | "PLATFORM_INTENT_INVALID"
    | "PLATFORM_INTENT_EXPIRY_INVALID"
    | "IDEMPOTENCY_KEY_REUSED"
    | "PLATFORM_INTENT_NOT_FOUND") {
    super(code);
    this.name = "PlatformIntentError";
  }
}

const RECIPIENT = /^[^@\s]{1,64}@[^@\s]{1,253}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,200}$/;
const TEMPLATE_ID = /^[a-z][a-z0-9_.-]{1,79}$/;
const ROW_ID = /^[A-Za-z0-9._:-]{1,64}$/;

export function platformIntentCategory(purpose: PlatformIntentPurpose): PlatformIntentCategory {
  return purpose.startsWith("AUTH_") ? "AUTHENTICATION" : "SYSTEM";
}

/**
 * Lower case, trimmed; null when it isn't one plain address (no display name, no list, no CR/LF) or
 * the shared contracts normalization (recipient-hash.ts) can't key it (review M-2: an address that
 * can't be hashed like the suppression writer hashes it could never be matched against suppression).
 * The stored form stays lower-case/trimmed: 0176's invitation policy compares it with the user's email.
 */
export function normalizePlatformRecipient(value: string): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized.length < 3 || normalized.length > 320 || !RECIPIENT.test(normalized)) return null;
  if (!normalizeEmailAddress(normalized)) return null;
  return normalized;
}

/**
 * Review M-2: the ONE suppression key, identical to the suppression writer and the event intake
 * (packages/communication-contracts/src/recipient-hash.ts: IDN domain to punycode, trailing dot
 * removed, then SHA-256). Every suppression check and write goes through it.
 */
export function platformAddressHash(address: string): string {
  const parsed = normalizeEmailAddress(address);
  // Unreachable for intents (normalizePlatformRecipient refuses such addresses); kept total for old rows.
  return recipientHash(parsed ? parsed.normalized : address.trim().toLowerCase());
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** SHA-256 of the normalized request (P0 invariant 2). The rendered content is part of it. */
export function platformIntentRequestHash(input: CreatePlatformIntentInput, recipient: string): string {
  return createHash("sha256").update(canonical({
    purpose: input.purpose,
    subjectUserId: input.subjectUserId,
    subjectTenantId: input.subjectTenantId ?? null,
    recipient,
    rendered: { subject: input.rendered.subject, html: input.rendered.html, text: input.rendered.text },
    templateId: input.templateId,
    templateVersion: input.templateVersion,
    expiresAt: input.expiresAt.toISOString(),
  }), "utf8").digest("hex");
}

/** The sealed plaintext binds the intent id, so a payload copied onto another row is refused on open. */
export function sealPlatformPayload(intentId: string, rendered: PlatformRenderedEmail): string {
  return encryptSecretAtRest(
    JSON.stringify({ v: 1, intent: intentId, subject: rendered.subject, html: rendered.html, text: rendered.text }),
    { purpose: PLATFORM_PAYLOAD_PURPOSE, tenantId: null, ref: credentialRef(PLATFORM_PAYLOAD_PURPOSE, intentId) },
  );
}

function validate(input: CreatePlatformIntentInput, now: Date): { recipient: string; category: PlatformIntentCategory } {
  const fail = (): never => { throw new PlatformIntentError("PLATFORM_INTENT_INVALID"); };
  if (!input || !(PLATFORM_INTENT_PURPOSES as readonly string[]).includes(input.purpose)) fail();
  if (typeof input.subjectUserId !== "string" || !ROW_ID.test(input.subjectUserId)) fail();
  if (input.subjectTenantId !== null && (typeof input.subjectTenantId !== "string" || !ROW_ID.test(input.subjectTenantId))) fail();
  const recipient = normalizePlatformRecipient(input.recipient) ?? fail();
  const rendered = input.rendered;
  if (!rendered || typeof rendered.subject !== "string" || typeof rendered.html !== "string" || typeof rendered.text !== "string") fail();
  if (!rendered.subject.trim() || rendered.subject.length > 998 || /[\r\n]/.test(rendered.subject)) fail();
  if (rendered.html.length + rendered.text.length + rendered.subject.length > PLATFORM_RENDERED_MAX_CHARS) fail();
  if (typeof input.templateId !== "string" || !TEMPLATE_ID.test(input.templateId)) fail();
  if (!Number.isInteger(input.templateVersion) || input.templateVersion < 1 || input.templateVersion > 100_000) fail();
  if (typeof input.idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(input.idempotencyKey)) fail();
  const category = platformIntentCategory(input.purpose);
  const expiresAt = input.expiresAt;
  if (!(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) throw new PlatformIntentError("PLATFORM_INTENT_EXPIRY_INVALID");
  if (category === "AUTHENTICATION") {
    const token = input.tokenExpiresAt;
    if (!(token instanceof Date) || Number.isNaN(token.getTime()) || expiresAt.getTime() > token.getTime()) throw new PlatformIntentError("PLATFORM_INTENT_EXPIRY_INVALID");
  } else if (expiresAt.getTime() > now.getTime() + PLATFORM_SYSTEM_MAX_TTL_MS) {
    throw new PlatformIntentError("PLATFORM_INTENT_EXPIRY_INVALID");
  }
  return { recipient, category };
}

type Settings = { systemEmailRoute: "SMTP" | "SES_CANARY" | "SES"; canaryUserIds: string[] };

async function readSettings(client: Queryable): Promise<Settings> {
  const result = await client.query<Settings>(
    `select "systemEmailRoute", "canaryUserIds" from "PlatformCommunicationSettings" where id = 'singleton'`,
  );
  return result.rows[0] ?? { systemEmailRoute: "SMTP", canaryUserIds: [] };
}

/** True when the subject may use SES while the route is SES_CANARY: an active platform admin or an allowlisted user. */
export async function isPlatformCanarySubject(client: Queryable, settings: Settings, subjectUserId: string): Promise<boolean> {
  if (settings.canaryUserIds.includes(subjectUserId)) return true;
  const admin = await client.query(
    `select 1 from "PlatformAdmin" p join "User" u on u.id = p."userId"
     where p."userId" = $1 and p."isActive" = true and u."deletedAt" is null limit 1`, [subjectUserId],
  );
  return (admin.rowCount ?? 0) > 0;
}

export async function choosePlatformRoute(client: Queryable, subjectUserId: string): Promise<PlatformIntentRoute> {
  const settings = await readSettings(client);
  if (settings.systemEmailRoute === "SES") return "SES";
  if (settings.systemEmailRoute === "SES_CANARY" && await isPlatformCanarySubject(client, settings, subjectUserId)) return "SES";
  return "SMTP";
}

export async function isPlatformRecipientSuppressed(client: Queryable, normalizedRecipient: string): Promise<boolean> {
  const result = await client.query(
    `select 1 from "PlatformEmailSuppression" where "addressHash" = $1 and "revokedAt" is null limit 1`,
    [platformAddressHash(normalizedRecipient)],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Creates (or finds, for a repeat) one platform intent in the caller's transaction. Never opens its
 * own connection. See the file header for the rules.
 */
export async function createPlatformMessageIntent(
  input: CreatePlatformIntentInput,
  client: Queryable,
  now: Date = new Date(),
  // WP-12A: a restricted tenant transaction (the invitation path under ENFORCE_TENANT_RLS) cannot
  // read the platform tables. Its producer passes the CRM owner pool here for the read-only lookups
  // (existing key, route, suppression); the INSERT still runs on `client`, inside the caller's
  // transaction, allowed only by the 0176 AUTH_INVITE policy. Omitted: everything uses `client`.
  options: { platformReader?: Queryable } = {},
): Promise<CreatePlatformIntentResult> {
  if (!client) throw new PlatformIntentError("PLATFORM_INTENT_INVALID");
  const reader = options.platformReader ?? client;
  const { recipient, category } = validate(input, now);
  const requestHash = platformIntentRequestHash(input, recipient);

  const existing = await findByKey(reader, input.idempotencyKey);
  if (existing) return repeatOf(existing, requestHash);

  const route = await choosePlatformRoute(reader, input.subjectUserId);
  const suppressed = await isPlatformRecipientSuppressed(reader, recipient);
  const id = randomUUID();
  const status = suppressed ? "SUPPRESSED" : "QUEUED";
  const sealed = !suppressed && route === "SES" ? sealPlatformPayload(id, input.rendered) : null;
  const inserted = await client.query<{ id: string }>(
    `insert into "PlatformMessageIntent"
       (id, purpose, category, "subjectUserId", "subjectTenantId", recipient, route, status, "expiresAt", "sealedPayload",
        "templateId", "templateVersion", "idempotencyKey", "requestHash", "errorCode", "nextAttemptAt")
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, clock_timestamp())
     on conflict ("idempotencyKey") do nothing
     returning id`,
    [id, input.purpose, category, input.subjectUserId, input.subjectTenantId ?? null, recipient, route, status, input.expiresAt.toISOString(),
      sealed, input.templateId, input.templateVersion, input.idempotencyKey, requestHash, suppressed ? "SUPPRESSED" : null],
  );
  if (!inserted.rows[0]) {
    // A concurrent transaction committed the same key between our read and insert.
    const winner = await findByKey(reader, input.idempotencyKey);
    if (!winner) throw new PlatformIntentError("PLATFORM_INTENT_NOT_FOUND");
    return repeatOf(winner, requestHash);
  }
  return { id, route, status, duplicate: false, smtp: !suppressed && route === "SMTP" ? { ...input.rendered } : null };
}

type KeyRow = { id: string; route: PlatformIntentRoute; status: string; requestHash: string };

async function findByKey(client: Queryable, key: string): Promise<KeyRow | null> {
  const result = await client.query<KeyRow>(
    `select id, route, status, "requestHash" from "PlatformMessageIntent" where "idempotencyKey" = $1`, [key],
  );
  return result.rows[0] ?? null;
}

function repeatOf(row: KeyRow, requestHash: string): CreatePlatformIntentResult {
  if (row.requestHash !== requestHash) throw new PlatformIntentError("IDEMPOTENCY_KEY_REUSED");
  // A repeat never hands out the SMTP content again: the first caller owns that send.
  return { id: row.id, route: row.route, status: row.status, duplicate: true, smtp: null };
}

/**
 * The SMTP path's result, recorded by the caller after its post-commit send. Only a QUEUED
 * SMTP-routed intent changes; anything else (repeat, already expired) is a no-op returning false.
 * Without a client it runs on the CRM owner pool (platform table).
 */
export async function markPlatformIntentSmtpResult(id: string, accepted: boolean, client?: Queryable, errorCode: string = "SMTP_SEND_FAILED"): Promise<boolean> {
  if (typeof id !== "string" || !ROW_ID.test(id)) throw new PlatformIntentError("PLATFORM_INTENT_INVALID");
  // WP-12A: the failure code (e.g. SYSTEM_EMAIL_NOT_CONFIGURED when no SMTP account is set).
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(errorCode)) throw new PlatformIntentError("PLATFORM_INTENT_INVALID");
  const row = await queryOneAsSystem<{ id: string }>(
    `update "PlatformMessageIntent"
        set status = case when $2::boolean then 'SENT' else 'FAILED' end,
            "acceptedAt" = case when $2::boolean then clock_timestamp() else null end,
            "errorCode" = case when $2::boolean then null else $3::text end,
            attempts = least(attempts + 1, 100), "updatedAt" = clock_timestamp()
      where id = $1 and route = 'SMTP' and status = 'QUEUED'
      returning id`,
    [id, accepted, errorCode], client,
  );
  return !!row;
}
