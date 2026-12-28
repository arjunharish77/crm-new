// Phase B B3-1 (built 22 Dec 2026; OPS-3): the numbers the 5-minute host check (deploy/vps/scripts/
// ops-check.sh) judges, and the limits it judges them by. Pure, so a change to a limit is reviewed and
// tested. Breach strings are short reasons with no personal data ("queue:operational:waiting>500").
// An unreadable number is a breach, never "healthy".

export type QueueCounts = { waiting?: number; active?: number; delayed?: number; failed?: number } | null;

export type OpsMetrics = {
  worker: string;
  queues: Record<string, QueueCounts> | null;
  deadLetters24h: number | null;
  outboxOverdue: number | null;
  webhookOutboxOverdue: number | null;
  platformAlertBacklog: number | null;
  /** Queues a Super Admin has paused (job-queue-pause.ts). A paused queue is reported on every check until it is resumed. */
  pausedQueues?: Record<string, boolean | null> | null;
  /** Urgent email problems, as short reasons ("email:sign-in-waiting"; communication-reports/problems.ts). null: couldn't be read. */
  emailProblems?: string[] | null;
};

export const DEFAULT_OPS_THRESHOLDS = {
  queueWaiting: 500,
  queueFailed: 50,
  deadLetters24h: 20,
  outboxOverdue: 50,
  webhookOutboxOverdue: 50,
  platformAlertBacklog: 25,
} as const;

export type OpsThresholds = { [K in keyof typeof DEFAULT_OPS_THRESHOLDS]: number };

const COUNTS: Array<{ key: keyof OpsMetrics & keyof OpsThresholds; label: string }> = [
  { key: "deadLetters24h", label: "dead-letters-24h" },
  { key: "outboxOverdue", label: "outbox:overdue" },
  { key: "webhookOutboxOverdue", label: "webhook-outbox:overdue" },
  { key: "platformAlertBacklog", label: "platform-alerts:backlog" },
];

export function evaluateOpsThresholds(metrics: OpsMetrics, thresholds: OpsThresholds = DEFAULT_OPS_THRESHOLDS): { ok: boolean; breaches: string[] } {
  const breaches: string[] = [];
  if (metrics.worker !== "ok") breaches.push(`worker:${metrics.worker || "unknown"}`);
  if (!metrics.queues) {
    breaches.push("queues:unreadable");
  } else {
    for (const [name, counts] of Object.entries(metrics.queues)) {
      if (!counts) { breaches.push(`queue:${name}:unreadable`); continue; }
      if ((counts.waiting ?? 0) > thresholds.queueWaiting) breaches.push(`queue:${name}:waiting>${thresholds.queueWaiting}`);
      if ((counts.failed ?? 0) > thresholds.queueFailed) breaches.push(`queue:${name}:failed>${thresholds.queueFailed}`);
    }
  }
  for (const [name, paused] of Object.entries(metrics.pausedQueues ?? {})) {
    if (paused === true) breaches.push(`queue:${name}:paused`);
  }
  for (const { key, label } of COUNTS) {
    const value = metrics[key];
    if (value === null || value === undefined || !Number.isFinite(value)) { breaches.push(`metric:${key}:unreadable`); continue; }
    if (value > thresholds[key]) breaches.push(`${label}>${thresholds[key]}`);
  }
  if (metrics.emailProblems === null) breaches.push("metric:emailProblems:unreadable");
  breaches.push(...(metrics.emailProblems ?? []));
  return { ok: breaches.length === 0, breaches };
}
