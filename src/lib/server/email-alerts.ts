import { createHash } from "node:crypto";
import { queryAsSystem } from "@/lib/db/query";
import { emailProblems, nextEmailAlerts, unjudged, type EmailAlertState, type EmailNotice } from "@/lib/communication-reports/problems";
import { getCommunicationsPlatformHealth } from "@/lib/server/comm-platform-health";
import { getQueueByClass } from "@/lib/server/job-queue";
import { createPlatformAdminNotification } from "@/lib/server/notifications";

// A notice in the CRM to every Super Admin when sending email has a problem (28 Dec 2026, G-10). Before
// this, most of it was only a line in the server's log. The rules are in communication-reports/problems.ts;
// the job "communications.emailAlerts" runs this every 5 minutes. The urgent ones also reach the outside
// monitor through scripts/ops/ops-metrics.ts, which doesn't need email or this app to work.
//
// What was already told is kept in Redis, where the worker's schedule lives as well. If it is lost, a
// problem that is still there is told once more; nothing is missed.

export const EMAIL_ALERTS_KEY = "crm:email-alerts";
const KEEP_SECONDS = 14 * 24 * 60 * 60;
const REDIS_TIMEOUT_MS = 3000;

export type EmailAlertStore = { read(): Promise<EmailAlertState>; write(state: EmailAlertState): Promise<void> };

function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error("EMAIL_ALERTS_STORE_UNAVAILABLE")), REDIS_TIMEOUT_MS); })]).finally(() => clearTimeout(timer));
}

const redisStore: EmailAlertStore = {
  async read() {
    const saved = await withTimeout((async () => (await getQueueByClass("operational").client).get(EMAIL_ALERTS_KEY))());
    if (!saved) return {};
    try {
      const state = JSON.parse(saved);
      return state && typeof state === "object" && !Array.isArray(state) ? state : {};
    } catch {
      return {};
    }
  },
  async write(state) {
    await withTimeout((async () => (await getQueueByClass("operational").client).set(EMAIL_ALERTS_KEY, JSON.stringify(state), { EX: KEEP_SECONDS }))());
  },
};

// The same notice to the same person always has the same id: a check that is done again after a crash
// adds nothing twice.
function noticeId(notice: EmailNotice, userId: string) {
  const hex = createHash("sha256").update(JSON.stringify(["email-alert", notice.code, notice.since, notice.stage, userId])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function tell(notice: EmailNotice, admins: string[]) {
  for (const userId of admins) {
    await createPlatformAdminNotification({ userId, title: notice.title, message: notice.message, category: "INTEGRATIONS", data: { event: "EMAIL_PROBLEM", code: notice.code } }, undefined, noticeId(notice, userId));
  }
}

export async function processEmailAlerts(deps: { store?: EmailAlertStore; health?: typeof getCommunicationsPlatformHealth; now?: Date } = {}) {
  const store = deps.store ?? redisStore;
  const health = await (deps.health ?? getCommunicationsPlatformHealth)({ workspaces: false });
  const problems = emailProblems(health);
  const { state, notices } = nextEmailAlerts(await store.read(), problems, deps.now ?? new Date(), unjudged(health));
  if (notices.length) {
    const admins = (await queryAsSystem<{ id: string }>(
      `select u.id from "PlatformAdmin" p join "User" u on u.id = p."userId"
        where p."isActive" = true and u."tenantId" is null and u.status = 'ACTIVE' and u."deletedAt" is null order by u.id limit 200`)).map((row) => row.id);
    for (const notice of notices) await tell(notice, admins);
  }
  await store.write(state);
  return { problems: problems.length, notices: notices.length };
}
