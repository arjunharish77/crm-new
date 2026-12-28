import { quotaTone } from "@/lib/communication-reports/health";

// What is wrong with sending email, in one list (28 Dec 2026, G-10): the notices to Super Admins
// (lib/server/email-alerts.ts) and the 5-minute server check (ops-metrics.ts) read the same rules.
// Pure: it judges the numbers of getCommunicationsPlatformHealth(). No workspace, address or content.

export type EmailProblemCode =
  | "STATE_UNREADABLE" | "SERVICE_SILENT" | "PART_SILENT" | "SENDING_PAUSED" | "SIGN_IN_WAITING" | "EMAIL_WAITING" | "OWN_SERVER_WAITING"
  | "LIMIT_NEAR" | "REPORTS_WAITING" | "SETUP_WAITING" | "NEEDS_DECISION" | "NO_ANSWER" | "REPORTS_SET_ASIDE" | "CREDITS_DIFFER";

export type EmailProblem = {
  code: EmailProblemCode;
  /** People aren't getting email, or soon won't: also told to the outside monitor, which reaches a phone. */
  urgent: boolean;
  title: string;
  message: string;
};

type Stuck = { unknownAcceptanceOverAnHour: number; needsManualDecision: number } | null;
/** The part of the platform's email health that is judged here. */
export type EmailHealthNumbers = {
  emergencyStop?: boolean | null;
  service: { readable: boolean; installed?: boolean; heartbeats: Array<{ worker?: string; status: string }> | null };
  queues: Array<{ key?: string; count?: number | null; oldestAgeMs: number | null }>;
  signInExpired?: number | null;
  quota?: { usagePercent: number | null; accountPaused?: boolean } | null;
  quarantine: { projectionQuarantined: number | null; projectionFailed: number | null };
  stuck: { tenant: Stuck; platform: Stuck };
  reconciliation: { mismatchCount: number } | null;
};

/** Email normally leaves within seconds; a quarter of an hour isn't a busy moment any more. */
export const EMAIL_WAIT_ALERT_MS = 15 * 60_000;
const LIMIT_URGENT_PERCENT = 95;

const PARTS: Record<string, string> = {
  "comm-sender": "the part that sends email",
  "comm-events": "the part that receives delivery reports",
  "comm-provisioner": "the part that sets up domains",
};

const some = (count: number, one: string, many: string) => `${count.toLocaleString("en-IN")} ${count === 1 ? one : many}`;
const minutes = (ms: number) => {
  const total = Math.floor(ms / 60_000);
  return total < 120 ? `${total} minutes` : `${Math.floor(total / 60)} hours`;
};

/** While a Super Admin's emergency stop is on, workspace email waits on purpose. */
export function waitingQueues(health: EmailHealthNumbers) {
  return health.emergencyStop ? health.queues.filter((queue) => queue.key !== "tenantIntents" && queue.key !== "legacyOutbox") : health.queues;
}

export function emailProblems(health: EmailHealthNumbers): EmailProblem[] {
  const found: EmailProblem[] = [];
  const add = (code: EmailProblemCode, urgent: boolean, title: string, message: string) => { found.push({ code, urgent, title, message }); };

  if (!health.service.readable && health.service.installed) {
    add("STATE_UNREADABLE", true, "The state of the email service can't be read", "The CRM may not read the email service's own tables, so it can't tell if email leaves. The database rights of the CRM's sign-in need a look.");
  }
  const beats = health.service.heartbeats ?? [];
  const silent = beats.filter((beat) => beat.status === "DOWN");
  if (beats.length && silent.length === beats.length) {
    add("SERVICE_SILENT", true, "The email service has stopped answering", "It hasn't reported in for more than 5 minutes. Emails, sign-in emails included, wait until it runs again.");
  } else if (silent.length) {
    const parts = silent.map((beat) => PARTS[beat.worker ?? ""] ?? "one part");
    add("PART_SILENT", silent.some((beat) => beat.worker === "comm-sender"), "Part of the email service has stopped answering",
      `Not reporting in for more than 5 minutes: ${[...new Set(parts)].join(", ")}.`);
  }

  if (health.quota?.accountPaused) {
    add("SENDING_PAUSED", true, "Amazon has paused email sending", "Amazon refused the last emails because sending is paused for the whole account. Look at the account in Amazon SES.");
  }

  const queues = waitingQueues(health);
  const waiting = (key: string) => {
    const queue = queues.find((item) => item.key === key);
    return queue && queue.oldestAgeMs !== null && queue.oldestAgeMs >= EMAIL_WAIT_ALERT_MS ? { count: queue.count ?? 1, age: minutes(queue.oldestAgeMs) } : null;
  };
  const signIn = waiting("platformIntents");
  const expired = health.signInExpired ?? 0;
  if (!signIn && expired) add("SIGN_IN_WAITING", true, "Sign-in emails aren't leaving", `${some(expired, "sign-in or system email", "sign-in and system emails")} ran out of time before leaving, and none has left since. People may not be able to sign in or reset a password.`);
  if (signIn) add("SIGN_IN_WAITING", true, "Sign-in emails aren't leaving", `${some(signIn.count, "sign-in or system email waits", "sign-in and system emails wait")}, the oldest for ${signIn.age}. People may not be able to sign in or reset a password.`);
  const email = waiting("tenantIntents");
  if (email) add("EMAIL_WAITING", true, "Workspace emails aren't leaving", `${some(email.count, "email waits", "emails wait")} for the email service, the oldest for ${email.age}.`);
  const ownServer = waiting("legacyOutbox");
  if (ownServer) add("OWN_SERVER_WAITING", false, "Messages through a workspace's own mail server aren't leaving", `${some(ownServer.count, "message waits", "messages wait")}, the oldest for ${ownServer.age}.`);

  const used = health.quota?.usagePercent ?? null;
  if (used !== null && quotaTone(used) === "ALERT") {
    add("LIMIT_NEAR", used >= LIMIT_URGENT_PERCENT, "The daily email limit is nearly used up", `${Math.floor(used)}% of the emails allowed in 24 hours have been sent. At 100%, email waits until there is room again.`);
  }

  const reports = [waiting("eventProjection"), waiting("eventIntake")].filter((item) => item !== null);
  if (reports.length) add("REPORTS_WAITING", false, "Delivery reports are late", `${some(reports.reduce((sum, item) => sum + item.count, 0), "report waits", "reports wait")} to be added. Opened, bounced and other results show late until then.`);
  const setup = waiting("provisioning");
  if (setup) add("SETUP_WAITING", false, "Domain set-up is late", `${some(setup.count, "set-up step waits", "set-up steps wait")}, the oldest for ${setup.age}.`);

  const both = [health.stuck.tenant, health.stuck.platform];
  const undecided = both.reduce((sum, part) => sum + (part?.needsManualDecision ?? 0), 0);
  if (undecided) add("NEEDS_DECISION", false, "Emails need a decision", `The CRM can't tell if ${some(undecided, "email was", "emails were")} sent. Somebody has to decide what happens next.`);
  const lost = both.reduce((sum, part) => sum + (part?.unknownAcceptanceOverAnHour ?? 0), 0);
  if (lost) add("NO_ANSWER", false, "No answer about some emails", `Amazon hasn't confirmed ${some(lost, "email", "emails")} for more than an hour.`);
  const held = (health.quarantine.projectionQuarantined ?? 0) + (health.quarantine.projectionFailed ?? 0);
  if (held) add("REPORTS_SET_ASIDE", false, "Delivery reports were set aside", `${some(held, "delivery report", "delivery reports")} couldn't be matched to an email.`);
  if (health.reconciliation?.mismatchCount) add("CREDITS_DIFFER", false, "Email credits don't add up", `The daily check found ${some(health.reconciliation.mismatchCount, "difference", "differences")} between the credits taken and the emails sent.`);
  return found;
}

// What can't be judged while the service's tables can't be read: an open problem stays open then.
const FROM_THE_SERVICE: EmailProblemCode[] = ["SERVICE_SILENT", "PART_SILENT", "SENDING_PAUSED", "LIMIT_NEAR", "REPORTS_WAITING"];
export const unjudged = (health: EmailHealthNumbers): EmailProblemCode[] => (health.service.readable ? [] : FROM_THE_SERVICE);

/** The short reasons for the server check, such as "email:sign-in-waiting". */
export const urgentEmailReasons = (health: EmailHealthNumbers) =>
  emailProblems(health).filter((problem) => problem.urgent).map((problem) => `email:${problem.code.toLowerCase().replaceAll("_", "-")}`);

// ---- When a notice goes out ----

export type EmailAlertState = Partial<Record<EmailProblemCode, { since: string; seen: number; clear: number; title: string; urgent: boolean; toldAt: string | null }>>;
export type EmailNotice = { code: EmailProblemCode; since: string; stage: string; title: string; message: string };

const REMIND_MS = 24 * 60 * 60_000;

/**
 * One check: a problem seen twice in a row gives one notice, an urgent one is repeated every 24 hours, and
 * one that is gone for two checks gives a last notice. So a hiccup of a minute tells nobody anything.
 */
export function nextEmailAlerts(before: EmailAlertState, problems: EmailProblem[], now: Date, unknown: EmailProblemCode[] = []): { state: EmailAlertState; notices: EmailNotice[] } {
  const state: EmailAlertState = {};
  const notices: EmailNotice[] = [];
  for (const problem of problems) {
    const old = before[problem.code];
    const next = { since: old?.since ?? now.toISOString(), seen: (old?.seen ?? 0) + 1, clear: 0, title: problem.title, urgent: problem.urgent, toldAt: old?.toldAt ?? null };
    const again = next.toldAt !== null && problem.urgent && now.getTime() - Date.parse(next.toldAt) >= REMIND_MS;
    if ((next.toldAt === null && next.seen >= 2) || again) {
      // Named by when the last one went out, so the same check done twice never tells anybody twice.
      notices.push({ code: problem.code, since: next.since, stage: `told-after-${next.toldAt ?? "never"}`, title: again ? `Still not solved: ${problem.title}` : problem.title, message: problem.message });
      next.toldAt = now.toISOString();
    }
    state[problem.code] = next;
  }
  for (const [code, old] of Object.entries(before) as Array<[EmailProblemCode, NonNullable<EmailAlertState[EmailProblemCode]>]>) {
    if (state[code]) continue;
    if (unknown.includes(code)) { state[code] = old; continue; }
    // Never told: nothing to take back.
    if (old.toldAt === null) continue;
    if (old.clear + 1 < 2) { state[code] = { ...old, clear: old.clear + 1 }; continue; }
    notices.push({ code, since: old.since, stage: "over", title: `No longer the case: ${old.title}`, message: "The last two checks didn't find this any more." });
  }
  return { state, notices };
}
