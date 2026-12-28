import { queryAsSystem, queryOneAsSystem } from "@/lib/db/query";
import { failedJobsLastDay, healthSummary } from "@/lib/server/system-health";
import { getMigrationStatus } from "@/lib/server/schema-governance";
import { listModuleHealthAcrossTenants } from "@/lib/server/module-health";
import { getCommunicationsPlatformHealth } from "@/lib/server/comm-platform-health";
import { queueAgeTone, quotaTone } from "@/lib/communication-reports/health";
import { waitingQueues } from "@/lib/communication-reports/problems";
import { errorDetail, logEvent } from "@/lib/server/logger";

// Super Admin › Overview: everything that needs a look, on one page, each with a link to the page that
// shows more. Every check stands alone: one that can't be done says so and the others still answer.

export type AttentionState = "problem" | "attention" | "ok" | "unknown";
export type AttentionItem = { key: string; area: string; state: AttentionState; text: string; href: string };

const some = (count: number, one: string, many: string) => `${count.toLocaleString("en-IN")} ${count === 1 ? one : many}`;
const names = (list: string[]) => list.length <= 3 ? list.join(", ") : `${list.slice(0, 3).join(", ")} and ${list.length - 3} more`;
type Found = Pick<AttentionItem, "state" | "text">;

export async function appHealth(): Promise<Found> {
  const now = await healthSummary();
  if (now.database !== "ok") return { state: "problem", text: "The database doesn't answer." };
  if (now.redis === "error") return { state: "problem", text: "Redis doesn't answer: background jobs and live updates are waiting." };
  if (now.worker === "stale") return { state: "problem", text: "The background worker hasn't reported in for 3 minutes: messages, automations and reports are waiting." };
  if (now.pausedQueues.length) return { state: "attention", text: `Paused job queues: ${now.pausedQueues.join(", ")}. Nothing in them starts until they are resumed.` };
  if (now.worker === "unknown") return { state: "unknown", text: "The background worker hasn't reported in yet." };
  return { state: "ok", text: "The database, Redis and the background worker answer." };
}

export async function failedJobs(): Promise<Found> {
  const count = await failedJobsLastDay();
  if (count === null) return { state: "unknown", text: "Failed jobs couldn't be counted." };
  return count ? { state: "attention", text: `${some(count, "background job", "background jobs")} failed for good in the last 24 hours.` } : { state: "ok", text: "No background job failed in the last 24 hours." };
}

export async function databaseChanges(): Promise<Found> {
  const { totals, schemaMigrationTableExists } = await getMigrationStatus();
  if (!schemaMigrationTableExists) return { state: "unknown", text: "The list of database changes couldn't be read." };
  if (totals.failed) return { state: "problem", text: `${some(totals.failed, "database change", "database changes")} failed.` };
  if (totals.pending) return { state: "attention", text: `${some(totals.pending, "database change is", "database changes are")} waiting to be run.` };
  return { state: "ok", text: "Every database change has been run." };
}

export async function modules(): Promise<Found> {
  const health = await listModuleHealthAcrossTenants();
  const workspaces = [...new Set(health.items.map((item) => item.tenantName))];
  if (workspaces.length) return { state: "attention", text: `Modules with a problem in ${some(workspaces.length, "workspace", "workspaces")}: ${names(workspaces)}.` };
  if (health.neverChecked) return { state: "attention", text: `The modules of ${some(health.neverChecked, "workspace", "workspaces")} haven't been checked yet.` };
  if (health.snapshotsStale) return { state: "attention", text: "The hourly check of the modules is late." };
  return { state: "ok", text: "No module has a problem." };
}

export async function email(): Promise<Found> {
  const health = await getCommunicationsPlatformHealth({ workspaces: false });
  const beats = health.service.heartbeats ?? [];
  const silent = beats.filter((beat) => beat.status === "DOWN");
  if (beats.length && silent.length === beats.length) return { state: "problem", text: "The email service hasn't reported in: emails are waiting." };
  if (health.quota?.accountPaused) return { state: "problem", text: "Amazon has paused email sending for the whole account." };
  const both = [health.stuck.tenant, health.stuck.platform];
  const undecided = both.reduce((sum, part) => sum + (part?.needsManualDecision ?? 0), 0);
  const lost = both.reduce((sum, part) => sum + (part?.unknownAcceptanceOverAnHour ?? 0), 0);
  const held = (health.quarantine.projectionQuarantined ?? 0) + (health.quarantine.projectionFailed ?? 0);
  const said = [
    silent.length ? `${some(silent.length, "part", "parts")} of the email service silent` : null,
    waitingQueues(health).some((queue) => queueAgeTone(queue.oldestAgeMs) !== "OK") ? "messages or delivery reports have waited for more than 5 minutes" : null,
    quotaTone(health.quota?.usagePercent ?? null) === "ALERT" ? `${Math.floor(health.quota!.usagePercent!)}% of the emails allowed in 24 hours are used` : null,
    undecided ? `${some(undecided, "email needs", "emails need")} a decision` : null,
    lost ? `${some(lost, "email", "emails")} without an answer for over an hour` : null,
    held ? `${some(held, "delivery report", "delivery reports")} set aside` : null,
    health.reconciliation?.mismatchCount ? "email credits don't add up" : null,
  ].filter(Boolean) as string[];
  if (said.length) return { state: "attention", text: `${said.join("; ").replace(/^./, (letter) => letter.toUpperCase())}.` };
  if (!health.service.readable) return { state: "unknown", text: "The email service's state couldn't be read." };
  if (!beats.length) return { state: "unknown", text: "The email service hasn't reported in yet." };
  return { state: "ok", text: "The email service is running and nothing is stuck." };
}

const waiting = (count: number, one: string, many: string, none: string): Found =>
  count ? { state: "attention", text: `${some(count, one, many)}.` } : { state: "ok", text: none };
const count = async (sql: string) => Number((await queryOneAsSystem<{ n: number }>(sql))?.n ?? 0);

export async function getPlatformAttention(): Promise<{ checkedAt: string; items: AttentionItem[] }> {
  const requests = queryAsSystem<{ tenantId: string; name: string; n: number }>(
    `select r."tenantId", t.name, count(*)::int as n from "ModuleAccessRequest" r join "Tenant" t on t.id = r."tenantId"
      where r.status = 'PENDING' group by 1, 2 order by min(r."createdAt")`);
  const checks: Array<{ key: string; area: string; href: string; find: () => Promise<Found & { href?: string }> }> = [
    { key: "app", area: "App and worker", href: "/platform-admin/jobs", find: appHealth },
    { key: "jobs", area: "Failed jobs", href: "/platform-admin/jobs", find: failedJobs },
    { key: "schema", area: "Database changes", href: "/platform-admin/schema-status", find: databaseChanges },
    { key: "modules", area: "Modules", href: "/platform-admin/module-health", find: modules },
    { key: "email", area: "Email", href: "/platform-admin/communications/health", find: email },
    { key: "module-requests", area: "Module requests", href: "/platform-admin/tenants", find: async () => {
      const rows = await requests;
      const total = rows.reduce((sum, row) => sum + row.n, 0);
      // Requests are answered on the workspace's own page: the one that has waited longest first.
      return total
        ? { state: "attention", text: `${some(total, "request", "requests")} for a module from ${names(rows.map((row) => row.name))}.`, href: `/platform-admin/tenants/${encodeURIComponent(rows[0].tenantId)}` }
        : { state: "ok", text: "No workspace is waiting for a module." };
    } },
    { key: "approvals", area: "Approvals", href: "/platform-admin/privileged-actions", find: async () =>
      waiting(await count(`select count(*)::int as n from "PrivilegedActionRequest" where "tenantId" is null and status = 'PENDING'`), "action waits for a second admin", "actions wait for a second admin", "No action waits for approval.") },
    { key: "marketplace", area: "Marketplace", href: "/platform-admin/marketplace", find: async () =>
    {
      const versions = await count(`select count(*)::int as n from "MarketplaceAppVersion" where "approvalStatus" = 'PENDING'`);
      const rights = await count(`select count(*)::int as n from "TenantAppInstall" where "pendingPlatformPermissions" is not null`);
      const said = [versions ? some(versions, "app version waits for review", "app versions wait for review") : null, rights ? some(rights, "app asks for more rights", "apps ask for more rights") : null].filter(Boolean);
      return said.length ? { state: "attention", text: `${said.join("; ")}.` } : { state: "ok", text: "No app waits for review or asks for more rights." };
    } },
    { key: "impersonation", area: "Impersonation", href: "/platform-admin/impersonation-review", find: async () =>
      waiting(await count(`select count(*)::int as n from "UserSession" where "isImpersonation" = true and "reviewedAt" is null`), "session hasn't been reviewed", "sessions haven't been reviewed", "Every session has been reviewed.") },
  ];
  void requests.catch(() => undefined); // answered by its own check
  const items = await Promise.all(checks.map(async ({ find, ...check }): Promise<AttentionItem> => {
    try {
      return { ...check, ...(await find()) };
    } catch (error) {
      logEvent("warn", "platform_attention_check_failed", { check: check.key, error: errorDetail(error) });
      return { ...check, state: "unknown", text: "This couldn't be checked just now." };
    }
  }));
  const order: AttentionState[] = ["problem", "attention", "unknown", "ok"];
  return { checkedAt: new Date().toISOString(), items: items.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state)) };
}
