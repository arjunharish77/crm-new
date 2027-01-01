// Communications P1 WP-12A: the WP-5 implementation of WP-10's PlatformIntentProducer
// (platform-email-dispatch.ts), plus the two existing platform emails (P1-4.2 password reset,
// P1-4.3 MFA-change notice) on the same intent path behind PLATFORM_AUTH_EMAIL_ROUTE.
//
// enqueue (inside the caller's transaction, no network I/O):
//   createPlatformMessageIntent writes one PlatformMessageIntent; its route (SMTP or SES) is chosen
//   ONCE there from PlatformCommunicationSettings, so a message is never sent by both paths.
//   - SES route                  -> initialStatus QUEUED; the communications service sends it.
//   - new SMTP-routed intent     -> initialStatus null; afterCommit sends it once through the existing
//                                   system SMTP account, then records markPlatformIntentSmtpResult.
//   - SUPPRESSED recipient       -> NOT_SENT, errorCode SUPPRESSED; nothing is sent by any route.
//   - duplicate key, same request -> the existing intent's state; no second send.
//   There is no fallback: a failed SMTP send is FAILED, an SES problem is handled by the service and
//   the claim/outcome operations (never handed to SMTP). The plan allows no SMTP fallback here.
//
// cancel (inside the caller's transaction): a still-QUEUED intent becomes CANCELLED with its sealed
//   payload cleared, in one statement. SENDING rows are left alone ON PURPOSE: the service has claimed
//   them and may already be talking to SES; changing them would race the fence, and cancelling cannot
//   recall a message in flight anyway. The link inside such a message is already invalid (the caller
//   ended the token in the same transaction), so a late delivery only shows a refused link. Unknown
//   and terminal keys match no row (safe to call repeatedly).
//
// Restricted tenant transactions (invitations under ENFORCE_TENANT_RLS): the restricted role cannot
//   read the platform tables, so the read-only lookups (existing key, route, suppression) run on the
//   CRM owner pool while the INSERT/UPDATE stay on the caller's client, permitted only by the
//   migration 0176 AUTH_INVITE policies. In owner/legacy transactions everything uses the client.
//
// Nothing here logs a recipient, subject, body, link or token: only a purpose and a code.
import { queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { getPool } from "@/lib/db/pool";
import { redactForLog } from "@/lib/log-redaction";
import { createPlatformMessageIntent, markPlatformIntentSmtpResult, platformIntentCategory, type CreatePlatformIntentResult } from "@/lib/server/comm-intents";
import { withPlatformOwnerTransaction } from "@/lib/server/comm-operation-support";
import {
  disabledPlatformProducer,
  invitationEmailMode,
  invitationProducer as configuredInvitationProducer,
  registerPlatformIntentProducer,
  type PlatformEmailHandoff,
  type PlatformEmailOutcome,
  type PlatformEmailRequest,
  type PlatformIntentProducer,
} from "@/lib/server/platform-email-dispatch";
import { platformReplyTo, renderPlatformTemplate, type MfaChange, type SignInAlert } from "@/lib/server/platform-email-templates";
import { isSystemEmailConfigured, sendSystemEmail } from "@/lib/server/system-email";

const CANCEL_KEY = /^[A-Za-z0-9._:-]{8,200}$/;
/** P1-4.3: a security notice is worth sending for a day at most (the SYSTEM maximum). */
export const MFA_NOTICE_TTL_MS = 24 * 3600_000;

type Dependencies = {
  /** Read-only CRM owner access for restricted callers (tests inject a fake). */
  ownerReader?: Queryable;
  sendSystemEmail?: typeof sendSystemEmail;
  isSystemEmailConfigured?: typeof isSystemEmailConfigured;
  markSmtpResult?: typeof markPlatformIntentSmtpResult;
};

/**
 * Whether `client` already sees every platform row (superuser, BYPASSRLS or the table owner): then the
 * lookups run on it. A restricted tenant role gets the owner pool for reads instead. Catalogs are
 * schema-qualified so a temporary object cannot change the answer.
 */
async function seesPlatformRows(client: Queryable): Promise<boolean> {
  const result = await client.query<{ sees: boolean }>(
    `select (r.rolsuper or r.rolbypassrls or pg_catalog.pg_has_role(current_user, c.relowner, 'MEMBER')) as sees
       from pg_catalog.pg_roles r, pg_catalog.pg_class c
      where r.rolname = current_user and c.oid = 'public."PlatformMessageIntent"'::pg_catalog.regclass`,
  );
  return result.rows[0]?.sees === true;
}

function deliveryOf(status: string): PlatformEmailOutcome["status"] {
  if (status === "SENT") return "SENT";
  if (status === "FAILED") return "FAILED";
  if (status === "QUEUED" || status === "SENDING" || status === "UNKNOWN_ACCEPTANCE") return "QUEUED";
  return "NOT_SENT"; // SUPPRESSED, CANCELLED, EXPIRED
}

/** Maps an intent result to WP-10's handoff. Exported for unit tests. */
export function handoffForIntent(result: CreatePlatformIntentResult, request: PlatformEmailRequest, deps: Dependencies = {}): PlatformEmailHandoff {
  if (result.duplicate) {
    // The first caller owns any send. Report the stored state; never send again.
    const status = deliveryOf(result.status);
    return { route: "INTENT", initialStatus: status, afterCommit: async () => ({ status }) };
  }
  if (result.status === "SUPPRESSED") {
    return { route: "INTENT", initialStatus: "NOT_SENT", afterCommit: async () => ({ status: "NOT_SENT", errorCode: "SUPPRESSED" }) };
  }
  if (result.route === "SES" || !result.smtp) {
    return { route: "INTENT", initialStatus: "QUEUED", afterCommit: async () => ({ status: "QUEUED" }) };
  }
  // A new SMTP-routed intent: exactly one send after the commit, then its result on the intent.
  const content = result.smtp;
  const send = deps.sendSystemEmail ?? sendSystemEmail;
  const configured = deps.isSystemEmailConfigured ?? isSystemEmailConfigured;
  const mark = deps.markSmtpResult ?? markPlatformIntentSmtpResult;
  let outcome: Promise<PlatformEmailOutcome> | null = null;
  const run = async (): Promise<PlatformEmailOutcome> => {
    let result_: PlatformEmailOutcome;
    if (!configured()) {
      result_ = { status: "FAILED", errorCode: "SYSTEM_EMAIL_NOT_CONFIGURED" };
    } else {
      try {
        await send({ to: request.recipient, subject: content.subject, text: content.text, html: content.html, replyTo: platformReplyTo() });
        result_ = { status: "SENT" };
      } catch {
        const purpose = request.purpose;
        console.error("PLATFORM_INTENT_SMTP_FAILED", redactForLog({ purpose }));
        result_ = { status: "FAILED", errorCode: "SMTP_SEND_FAILED" };
      }
    }
    try {
      await mark(result.id, result_.status === "SENT", undefined, result_.errorCode);
    } catch {
      // The send (if any) already happened; the row stays QUEUED on route SMTP, which nothing claims,
      // and the expiry job ends it. Never retried here.
      const purpose = request.purpose;
      console.error("PLATFORM_INTENT_SMTP_RESULT_NOT_RECORDED", redactForLog({ purpose }));
    }
    return result_;
  };
  // Called twice, it still sends once.
  return { route: "INTENT", initialStatus: null, afterCommit: () => (outcome ??= run()) };
}

export function createCommPlatformIntentProducer(deps: Dependencies = {}): PlatformIntentProducer {
  return {
    name: "comm-intent",
    async enqueue(client, request) {
      const platformReader = (await seesPlatformRows(client)) ? undefined : (deps.ownerReader ?? (getPool() as unknown as Queryable));
      const result = await createPlatformMessageIntent({
        purpose: request.purpose,
        subjectUserId: request.subjectUserId,
        subjectTenantId: request.subjectTenantId,
        recipient: request.recipient,
        rendered: { subject: request.rendered.subject, html: request.rendered.html, text: request.rendered.text },
        templateId: request.rendered.templateId,
        templateVersion: request.rendered.templateVersion,
        expiresAt: request.expiresAt,
        // AUTH_* intents never outlive their token; the caller's expiresAt is the token's expiry.
        tokenExpiresAt: platformIntentCategory(request.purpose) === "AUTHENTICATION" ? request.expiresAt : null,
        idempotencyKey: request.idempotencyKey,
      }, client, undefined, { platformReader });
      return handoffForIntent(result, request, deps);
    },
    async cancel(client, idempotencyKey) {
      if (typeof idempotencyKey !== "string" || !CANCEL_KEY.test(idempotencyKey)) return;
      await client.query(
        `update "PlatformMessageIntent"
            set status = 'CANCELLED', "sealedPayload" = null, "errorCode" = 'SUPERSEDED', "updatedAt" = clock_timestamp()
          where "idempotencyKey" = $1 and status = 'QUEUED'`,
        [idempotencyKey],
      );
    },
  };
}

export const commPlatformIntentProducer = createCommPlatformIntentProducer();

// ---------------------------------------------------------------------------------------------
// Invitations (PLATFORM_INVITATION_EMAIL=intent): lazy registration.
// ---------------------------------------------------------------------------------------------
// The producer is registered the first time an invitation producer is asked for while the mode is
// "intent", in the same module graph as the caller, rather than from instrumentation.ts at start-up:
// Next.js compiles instrumentation separately from route handlers, so module state set there is not
// guaranteed to be the instance a route reads, and a missed registration would silently behave as
// "off". Lazy registration also loads nothing when the mode is off, and works the same in scripts and
// tests. platform-email-dispatch.ts keeps its rule: "intent" with nothing registered stays off.
let registered = false;

function ensureRegistered() {
  if (registered || invitationEmailMode() !== "intent") return;
  registerPlatformIntentProducer(commPlatformIntentProducer);
  registered = true;
}

/** platform-email-dispatch's invitationProducer(), registering the WP-5 producer first when the mode is "intent". */
export function invitationProducer(): PlatformIntentProducer {
  ensureRegistered();
  return configuredInvitationProducer();
}

/** For the admin UI: whether an invitation created now would actually be emailed. */
export function invitationEmailAvailable() {
  return invitationProducer().name !== disabledPlatformProducer.name;
}

// ---------------------------------------------------------------------------------------------
// P1-4.2 / P1-4.3: reset link and MFA notice.
// ---------------------------------------------------------------------------------------------
// PLATFORM_AUTH_EMAIL_ROUTE (default smtp): smtp = exactly today's behaviour (direct SMTP send after
// the token write); intent = token (if any) and intent in one CRM owner transaction, the send (SMTP
// route only) after the commit. Any other value means smtp.
export type PlatformAuthEmailRoute = "smtp" | "intent";

export function platformAuthEmailRoute(): PlatformAuthEmailRoute {
  return String(process.env.PLATFORM_AUTH_EMAIL_ROUTE ?? "").trim().toLowerCase() === "intent" ? "intent" : "smtp";
}

/**
 * Whether the forgot-password request should run at all (POST). Smtp mode: only with the SMTP
 * account, as today. Intent mode: always; the intent's route decides, and an SMTP-routed intent
 * without the account is recorded FAILED (G-3). The reply stays the same either way.
 */
export function passwordResetMayRun(): boolean {
  return platformAuthEmailRoute() === "intent" || isSystemEmailConfigured();
}

/**
 * Whether "Forgot password?" is offered (GET). Smtp mode: the SMTP account, as today. Intent mode
 * without SMTP: only when every new intent goes to SES (route SES; a canary still needs SMTP for
 * everyone else). A pre-auth read of the platform singleton on the owner pool; errors answer false.
 */
export async function passwordResetAvailable(): Promise<boolean> {
  if (isSystemEmailConfigured()) return true;
  if (platformAuthEmailRoute() !== "intent") return false;
  try {
    const row = await queryOneAsSystem<{ systemEmailRoute: string }>(`select "systemEmailRoute" from "PlatformCommunicationSettings" where id = 'singleton'`);
    return row?.systemEmailRoute === "SES";
  } catch {
    return false;
  }
}

/**
 * Runs `work` in one short CRM owner transaction (platform users included, D23) and, after the commit,
 * the single send the handoff allows. `work` returns null when there is nothing to send.
 */
export async function enqueuePlatformEmailInOwnTransaction(
  work: (tx: Queryable, producer: PlatformIntentProducer) => Promise<PlatformEmailHandoff | null>,
  producer: PlatformIntentProducer = commPlatformIntentProducer,
): Promise<PlatformEmailOutcome | null> {
  const handoff = await withPlatformOwnerTransaction(tx => work(tx, producer));
  if (!handoff) return null;
  return handoff.afterCommit();
}

/** Idempotency key and expiry of an MFA notice: one per user, change and minute (p1-4 P1-4.3). */
export function mfaNoticeKey(userId: string, change: MfaChange, nowMs: number = Date.now()) {
  const bucket = Math.floor(nowMs / 60_000);
  // Deterministic per bucket, so a repeat within the minute hashes the same and is a duplicate.
  return { idempotencyKey: `mfa:${userId}:${change}:${bucket}`, expiresAt: new Date(bucket * 60_000 + MFA_NOTICE_TTL_MS) };
}

/** P1-4.3 on the intent path. Best effort like today: the caller ignores failures. */
export async function notifyMfaChangeThroughIntent(userId: string, change: MfaChange, producer: PlatformIntentProducer = commPlatformIntentProducer) {
  return enqueuePlatformEmailInOwnTransaction(async (tx, chosen) => {
    const row = (await tx.query<{ id: string; tenantId: string | null; email: string | null; name: string | null }>(
      `select id, "tenantId", email, name from "User" where id = $1 and "deletedAt" is null`, [userId],
    )).rows[0];
    if (!row?.email) return null;
    const { idempotencyKey, expiresAt } = mfaNoticeKey(row.id, change);
    const rendered = renderPlatformTemplate("system.mfa_change", { name: row.name, change });
    return chosen.enqueue(tx, {
      purpose: "SYSTEM_SECURITY_NOTICE", subjectUserId: row.id, subjectTenantId: row.tenantId,
      recipient: row.email.trim().toLowerCase(), rendered, expiresAt, idempotencyKey,
    });
  }, producer);
}

/** The notice about wrong passwords or codes at sign-in on the intent path (sign-in-notices.ts decides how often). */
export async function sendSignInAlertThroughIntent(userId: string, alert: SignInAlert, producer: PlatformIntentProducer = commPlatformIntentProducer) {
  return enqueuePlatformEmailInOwnTransaction(async (tx, chosen) => {
    const row = (await tx.query<{ id: string; tenantId: string | null; email: string | null; name: string | null }>(
      `select id, "tenantId", email, name from "User" where id = $1 and "deletedAt" is null and status = 'ACTIVE' and password is not null`, [userId],
    )).rows[0];
    if (!row?.email) return null;
    const bucket = Math.floor(Date.now() / 60_000);
    return chosen.enqueue(tx, {
      purpose: "SYSTEM_SECURITY_NOTICE", subjectUserId: row.id, subjectTenantId: row.tenantId,
      recipient: row.email.trim().toLowerCase(), rendered: renderPlatformTemplate("system.sign_in_alert", { name: row.name, alert }),
      expiresAt: new Date(bucket * 60_000 + MFA_NOTICE_TTL_MS), idempotencyKey: `sign-in:${row.id}:${alert.kind}:${bucket}`,
    });
  }, producer);
}
