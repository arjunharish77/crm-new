import { redactForLog } from "@/lib/log-redaction";
import { queryOneAsSystem } from "@/lib/db/query";
import { platformAuthEmailRoute, sendSignInAlertThroughIntent } from "@/lib/server/comm-platform-producer";
import { platformReplyTo, renderPlatformTemplate, type SignInAlert } from "@/lib/server/platform-email-templates";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { isSystemEmailConfigured, sendSystemEmail } from "@/lib/server/system-email";

// The email a person gets when somebody types wrong passwords or codes for their account (audit of January 2027,
// AUTH-06 and AUTH-15). One for each lock and at most three a day; one a day about wrong codes. Sent the way password
// resets and two-factor notices are.
const MOST_A_DAY = { LOCKED: 3, WRONG_CODES: 1 } as const;

async function send(userId: string, alert: SignInAlert) {
  const today = await checkRateLimit({ key: `sign-in-alert:${alert.kind === "LOCKED" ? "locked" : "codes"}:${userId}`, limit: MOST_A_DAY[alert.kind], windowSeconds: 24 * 60 * 60 });
  if (!today.allowed) return;
  if (platformAuthEmailRoute() === "intent") return void (await sendSignInAlertThroughIntent(userId, alert));
  if (!isSystemEmailConfigured()) return;
  const row = await queryOneAsSystem<{ email: string | null; name: string | null }>(
    `select email, name from "User" where id = $1 and "deletedAt" is null and status = 'ACTIVE' and password is not null`, [userId],
  );
  if (!row?.email) return;
  const rendered = renderPlatformTemplate("system.sign_in_alert", { name: row.name, alert });
  await sendSystemEmail({ to: row.email, subject: rendered.subject, text: rendered.text, html: rendered.html, replyTo: platformReplyTo() });
}

/** Not waited for: an answer that took longer for an account that exists would say that it does. */
export function tellAboutSignIn(userId: string, alert: SignInAlert): void {
  void send(userId, alert).catch((error) => console.error("[sign-in] notice failed", redactForLog(error instanceof Error ? error.message : "unknown error")));
}
