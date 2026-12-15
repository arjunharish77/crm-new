// Communications P2 WP-J: the delivery of WP-G's Reply-To confirmation link
// (setReplyToConfirmationHook). Registered when this module is imported (the Reply-To route imports it).
//
// Which path, and why: a PLATFORM SYSTEM message ("Unnatify <notifications@notify.unnatify.com>"),
// written as one "PlatformMessageIntent" (purpose SYSTEM_SECURITY_NOTICE: a mailbox-ownership
// confirmation is a security notice; template id system.reply_to_confirm v1), not a tenant send:
//   1. the link is a one-time security token. Tenant sends are sealed into a WP-K snapshot that the
//      workspace's admins can open later (readSentSnapshot hides only unsubscribe links), so the admin
//      who asked could confirm a mailbox they don't own, which is exactly what WP-G forbids. A
//      platform intent's payload is sealed with platform scope, never readable by a tenant, and is
//      cleared at acceptance;
//   2. it works while the workspace is still being set up (no sender, no READY configuration set, no
//      credits needed), and platform system mail is metered, not billed (Q9);
//   3. it goes through the platform route chosen once per intent (PlatformCommunicationSettings:
//      SMTP today, SES when the owner switches), with platform suppression, like every platform mail.
// Dark-safe: the hook runs only after WP-G's requestReplyToConfirmation committed a PENDING row, which
// needs COMMUNICATIONS_EMAIL on and a workspace admin (WP-A sender.manage) - off for every workspace
// today; the SES route sends only with the communications service on. Never logs the address or link.
import { randomUUID } from "node:crypto";
import type { Queryable } from "@/lib/db/query";
import { redactForLog } from "@/lib/log-redaction";
import { createPlatformMessageIntent, PLATFORM_SYSTEM_MAX_TTL_MS } from "@/lib/server/comm-intents";
import { handoffForIntent } from "@/lib/server/comm-platform-producer";
import { withPlatformOwnerTransaction } from "@/lib/server/comm-operation-support";
import { setReplyToConfirmationHook, type ReplyToConfirmationMessage } from "@/lib/server/comm-senders";
import { escapeHtml, platformAppBaseUrl } from "@/lib/server/platform-email-templates";

export const REPLY_TO_CONFIRM_TEMPLATE_ID = "system.reply_to_confirm";
export const REPLY_TO_CONFIRM_TEMPLATE_VERSION = 1;

/** The message (pure). The link is the WP-G URL (token in the fragment) on the app's own host. */
export function renderReplyToConfirmation(input: { workspaceName: string | null; confirmUrl: string; expiresAt: Date }) {
  const base = platformAppBaseUrl().replace(/\/$/, "");
  if (!input.confirmUrl.startsWith(`${base}/reply-to/confirm#token=`)) throw new Error("REPLY_TO_CONFIRM_LINK_INVALID");
  // eslint-disable-next-line no-control-regex
  const workspace = String(input.workspaceName ?? "").replace(/[\u0000-\u001f\u007f-\u009f{}]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "A workspace";
  const until = input.expiresAt.toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const subject = "Confirm this address for replies";
  const text = [
    "Hi,",
    "",
    `${workspace} on Unnatify wants replies to some of its emails to come to this address.`,
    "If that's fine, open this link and press Confirm:",
    input.confirmUrl,
    "",
    `The link works once and until ${until}. If you didn't expect this, ignore this email: nothing changes.`,
  ].join("\n");
  const html = `<p>Hi,</p><p>${escapeHtml(workspace)} on Unnatify wants replies to some of its emails to come to this address.</p>`
    + `<p><a href="${escapeHtml(input.confirmUrl)}">Confirm this address</a></p>`
    + `<p>The link works once and until ${escapeHtml(until)}. If you didn't expect this, ignore this email: nothing changes.</p>`;
  return { subject, text, html };
}

type Deps = { ownerTransaction: <T>(work: (tx: Queryable) => Promise<T>) => Promise<T> };

/** The hook: one platform intent per request, in its own owner transaction; any SMTP send after commit. */
export function createReplyToConfirmationHook(deps: Deps = { ownerTransaction: withPlatformOwnerTransaction }) {
  return async (message: ReplyToConfirmationMessage): Promise<"QUEUED" | "NOT_SENT"> => {
    const prepared = await deps.ownerTransaction(async tx => {
      const row = (await tx.query<{ requestedBy: string; workspaceName: string | null }>(
        `select r."requestedBy", t.name as "workspaceName" from "CommunicationReplyToAddress" r join "Tenant" t on t.id = r."tenantId"
          where r."tenantId" = $1 and r.id = $2 and r.state = 'PENDING'`, [message.tenantId, message.replyToId])).rows[0];
      if (!row) return null;
      const rendered = renderReplyToConfirmation({ workspaceName: row.workspaceName, confirmUrl: message.confirmUrl, expiresAt: message.expiresAt });
      const expiresAt = new Date(Math.min(message.expiresAt.getTime(), Date.now() + PLATFORM_SYSTEM_MAX_TTL_MS));
      const request = {
        purpose: "SYSTEM_SECURITY_NOTICE" as const,
        subjectUserId: row.requestedBy,
        subjectTenantId: message.tenantId,
        recipient: message.address,
        rendered: { ...rendered, templateId: REPLY_TO_CONFIRM_TEMPLATE_ID, templateVersion: REPLY_TO_CONFIRM_TEMPLATE_VERSION },
        expiresAt,
        // A new link (resend) is a new message; the same link is never queued twice.
        idempotencyKey: `reply-to:${message.replyToId}:${randomUUID()}`,
      };
      const result = await createPlatformMessageIntent({
        purpose: request.purpose, subjectUserId: request.subjectUserId, subjectTenantId: request.subjectTenantId, recipient: request.recipient,
        rendered, templateId: REPLY_TO_CONFIRM_TEMPLATE_ID, templateVersion: REPLY_TO_CONFIRM_TEMPLATE_VERSION, expiresAt, tokenExpiresAt: null,
        idempotencyKey: request.idempotencyKey,
      }, tx);
      return { result, request };
    });
    if (!prepared) return "NOT_SENT";
    const handoff = handoffForIntent(prepared.result, prepared.request as never);
    const outcome = handoff.initialStatus ?? (await handoff.afterCommit()).status;
    if (outcome === "QUEUED" || outcome === "SENT") return "QUEUED";
    if (outcome === "FAILED") console.error("COMM_REPLY_TO_CONFIRMATION_NOT_SENT", redactForLog({ code: "SEND_FAILED" }));
    return "NOT_SENT";
  };
}

setReplyToConfirmationHook(createReplyToConfirmationHook());
