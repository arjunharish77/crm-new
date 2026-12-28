// Phase B B3-1 (built 22 Dec 2026; OPS-3): queue, outbox and worker numbers for the host check.
// Runs inside the worker container, which has DATABASE_URL and REDIS_URL:
//   docker compose exec -T worker node_modules/.bin/tsx scripts/ops/ops-metrics.ts          one JSON line, exit 0
//   docker compose exec -T worker node_modules/.bin/tsx scripts/ops/ops-metrics.ts --check  breaches one per line; exit 1 if any
// Counts only: no row content, tenant name or recipient is ever selected. Each query has a timeout;
// a failed query gives null for that number, which the threshold check reports as unreadable.
import { queryOneAsSystem } from "@/lib/db/query";
import { failedJobsLastDay, pausedQueues, queueCounts, workerHeartbeats } from "@/lib/server/system-health";
import { urgentEmailReasons } from "@/lib/communication-reports/problems";
import { getCommunicationsPlatformHealth } from "@/lib/server/comm-platform-health";
import { evaluateOpsThresholds, type OpsMetrics } from "@/lib/server/ops-thresholds";

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return Promise.race([work, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("TIMEOUT")), ms))]);
}

async function count(sql: string): Promise<number | null> {
  try {
    const row = await withTimeout(queryOneAsSystem<{ count: number }>(sql), 5000);
    return typeof row?.count === "number" ? row.count : null;
  } catch {
    return null;
  }
}

export async function collectOpsMetrics(): Promise<OpsMetrics & { checkedAt: string }> {
  const [worker, queues, paused, deadLetters24h, outboxOverdue, webhookOutboxOverdue, platformAlertBacklog, emailProblems] = await Promise.all([
    workerHeartbeats(),
    queueCounts().catch(() => null),
    pausedQueues(),
    failedJobsLastDay(),
    // Legacy connector queue: due for more than 15 minutes and not picked up.
    count(`select count(*)::int as count from "CommunicationOutbox" where status = 'QUEUED' and "nextAttemptAt" <= now() - interval '15 minutes'`),
    // Webhook and automation-webhook deliveries (mirrors webhooks.processOutbox's claim condition).
    count(`select count(*)::int as count from "WebhookOutbox"
            where (status = 'PENDING' and coalesce("nextRetryAt", "createdAt") <= now() - interval '15 minutes')
               or (status = 'SENDING' and "leaseExpiresAt" is not null and "leaseExpiresAt" <= now() - interval '15 minutes')`),
    // In-app platform-admin alerts (A03 outbox) waiting more than 10 minutes.
    count(`select count(*)::int as count from "DomainEventOutbox"
            where "eventType" = 'crm.platform_admin_notification.requested' and "eventVersion" = 1
              and status in ('PENDING', 'PROCESSING') and "createdAt" <= now() - interval '10 minutes'`),
    // Email that can't leave: told from here as well, because a notice in the CRM reaches nobody who isn't signed in.
    withTimeout(getCommunicationsPlatformHealth({ workspaces: false }), 10_000).then(urgentEmailReasons, () => null),
  ]);
  return {
    worker: worker.status,
    queues: queues as OpsMetrics["queues"],
    pausedQueues: paused,
    deadLetters24h,
    outboxOverdue,
    webhookOutboxOverdue,
    platformAlertBacklog,
    emailProblems,
    checkedAt: new Date().toISOString(),
  };
}

async function main() {
  const metrics = await collectOpsMetrics();
  if (process.argv.includes("--check")) {
    const { breaches } = evaluateOpsThresholds(metrics);
    for (const breach of breaches) process.stdout.write(`${breach}\n`);
    process.exit(breaches.length ? 1 : 0);
  }
  process.stdout.write(`${JSON.stringify(metrics)}\n`);
  process.exit(0);
}

if (process.argv[1] && /ops-metrics\.ts$/.test(process.argv[1])) {
  main().catch(() => {
    process.stdout.write("metrics:script-failed\n");
    process.exit(process.argv.includes("--check") ? 1 : 0);
  });
}
