import type { Queryable } from "@/lib/db/query";
import { redactForLog } from "@/lib/log-redaction";
import { isSystemEmailConfigured, sendSystemEmail } from "@/lib/server/system-email";
import { platformReplyTo, type PlatformEmailPurpose, type RenderedPlatformEmail } from "@/lib/server/platform-email-templates";

// Communications P1 WP-10: how a platform authentication/system email leaves the CRM, as an
// injectable interface. WP-10 does not depend on WP-5's internals (src/lib/server/comm-intents*):
// WP-5 (or the WP-12 cutover) registers a producer that writes a sealed "PlatformMessageIntent" in
// the caller's transaction; until then invitations either are not sent at all (the default) or go
// through the existing SMTP account exactly like today's reset email.
//
// Invariants for every producer (spec §9; LEDGER Q7):
// - `enqueue` runs inside the caller's transaction and does no network I/O. It either records the
//   message for later sending or schedules one send for after the commit. Never both: one message,
//   one route, chosen once (no dual send).
// - `afterCommit` performs at most one send. A failure is reported, never retried through another
//   route here (SMTP fallback is decided by the intent path only for confirmed pre-send failures).
// - Nothing logs the request: `rendered` and `recipient` carry a one-time link and an address.

export type PlatformEmailRequest = {
  purpose: PlatformEmailPurpose;
  subjectUserId: string;
  subjectTenantId: string | null;
  recipient: string;
  rendered: RenderedPlatformEmail;
  expiresAt: Date;
  // Stable per message, e.g. "invite:<tokenId>"; lets the intent path de-duplicate and cancel.
  idempotencyKey: string;
};

export type PlatformEmailOutcome = { status: "NOT_SENT" | "QUEUED" | "SENT" | "FAILED"; errorCode?: string };

export type PlatformEmailHandoff = {
  route: "DISABLED" | "SMTP" | "INTENT";
  // What to record before commit (QUEUED for an intent, NOT_SENT when disabled, null = decided after commit).
  initialStatus: PlatformEmailOutcome["status"] | null;
  afterCommit: () => Promise<PlatformEmailOutcome>;
};

export interface PlatformIntentProducer {
  readonly name: string;
  enqueue(client: Queryable, request: PlatformEmailRequest): Promise<PlatformEmailHandoff>;
  // Stop a not-yet-sent message (resend or revoke of an invitation, a newer reset link). Must be
  // safe to call for a key that was never queued or was already sent.
  cancel(client: Queryable, idempotencyKey: string): Promise<void>;
}

export const disabledPlatformProducer: PlatformIntentProducer = {
  name: "disabled",
  async enqueue() {
    return { route: "DISABLED", initialStatus: "NOT_SENT", afterCommit: async () => ({ status: "NOT_SENT" }) };
  },
  async cancel() {},
};

// Today's path (decision 16, SYSTEM_SMTP_*): one SMTP send after the commit, with the platform
// Reply-To when one is configured. The From stays SYSTEM_EMAIL_FROM: the SMTP account can only send
// as its own address. Errors are reduced to a code; the message and its link are never logged.
export const smtpPlatformProducer: PlatformIntentProducer = {
  name: "smtp",
  async enqueue(_client, request) {
    return {
      route: "SMTP",
      initialStatus: null,
      afterCommit: async () => {
        if (!isSystemEmailConfigured()) return { status: "FAILED", errorCode: "SYSTEM_EMAIL_NOT_CONFIGURED" };
        try {
          await sendSystemEmail({
            to: request.recipient,
            subject: request.rendered.subject,
            text: request.rendered.text,
            html: request.rendered.html,
            replyTo: platformReplyTo(),
          });
          return { status: "SENT" };
        } catch {
          // Only the purpose: never the address, the subject, the body or the link.
          const purpose = request.purpose;
          console.error("PLATFORM_EMAIL_SMTP_FAILED", redactForLog({ purpose }));
          return { status: "FAILED", errorCode: "SMTP_SEND_FAILED" };
        }
      },
    };
  },
  async cancel() {},
};

let registeredIntentProducer: PlatformIntentProducer | null = null;
let testProducer: PlatformIntentProducer | null = null;

// WP-5/WP-12 hook: the communications intent path registers itself here at start-up.
export function registerPlatformIntentProducer(producer: PlatformIntentProducer | null) {
  registeredIntentProducer = producer;
}

export function setPlatformProducerForTests(producer: PlatformIntentProducer | null) {
  testProducer = producer;
}

// PLATFORM_INVITATION_EMAIL (default off): how invitation emails are sent.
//   off     invitations are created and stored (status NOT_SENT) but no email leaves the CRM;
//   smtp    one send through SYSTEM_SMTP_* after the commit (today's reset-email path);
//   intent  a sealed PlatformMessageIntent through the producer WP-5 registers (WP-12 cutover).
//           Treated as off while no producer is registered.
export type InvitationEmailMode = "off" | "smtp" | "intent";

export function invitationEmailMode(): InvitationEmailMode {
  const value = String(process.env.PLATFORM_INVITATION_EMAIL ?? "").trim().toLowerCase();
  return value === "smtp" || value === "intent" ? value : "off";
}

export function invitationProducer(): PlatformIntentProducer {
  if (testProducer) return testProducer;
  const mode = invitationEmailMode();
  if (mode === "smtp" && isSystemEmailConfigured()) return smtpPlatformProducer;
  if (mode === "intent" && registeredIntentProducer) return registeredIntentProducer;
  return disabledPlatformProducer;
}

// For the admin UI: whether an invitation created now would actually be emailed.
export function invitationEmailAvailable() {
  return invitationProducer().name !== disabledPlatformProducer.name;
}
