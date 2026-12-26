import type { StatusTone } from "@/lib/display/status";

// Super Admin > Failed jobs > System health (UI review 23 Dec 2026, S8). The page used to say "All
// good" while the worker had never been seen, because /api/health deliberately stays "ok" then (the
// deploy script reads it before the worker is up). A person looking at the page needs the stricter
// answer: something nobody could check is never good.

export type SystemHealth = {
  status: "ok" | "degraded" | "down";
  database: string;
  redis: string;
  worker: "ok" | "stale" | "unknown";
  version: string | null;
  heartbeats: Record<string, string | null>;
  queues: Record<string, { waiting?: number; active?: number; delayed?: number; failed?: number; paused?: number } | null>;
  failedLastDay: number | null;
  /** Queues a Super Admin has paused (missing in an answer from an older server). */
  pausedQueues?: string[];
};

export const HEALTH_QUEUES = ["realtime", "operational", "heavy", "ml"] as const;

export const HEALTH_QUEUE_LABELS: Record<string, string> = {
  realtime: "Realtime",
  operational: "Operational",
  heavy: "Heavy (exports, imports, reports)",
  ml: "Machine learning",
};

const PARTS: Record<string, { label: string; tone: StatusTone }> = {
  ok: { label: "Working", tone: "success" },
  stale: { label: "Not reporting", tone: "warning" },
  degraded: { label: "Degraded", tone: "warning" },
  unknown: { label: "Never seen", tone: "warning" },
  "not configured": { label: "Not set up", tone: "warning" },
  error: { label: "Not working", tone: "danger" },
  down: { label: "Down", tone: "danger" },
};

/** One part (database, Redis, worker) in words. Anything unexpected is a warning, never good. */
export function healthPart(value: string | null | undefined): { label: string; tone: StatusTone } {
  return PARTS[String(value ?? "").toLowerCase()] ?? { label: "Not known", tone: "warning" };
}

/** The overall answer, with the reasons it isn't good. */
export function overallHealth(health: SystemHealth): { label: string; tone: StatusTone; reasons: string[] } {
  if (health.database !== "ok" || health.status === "down") {
    return { label: "Down", tone: "danger", reasons: ["The database isn't answering."] };
  }
  const reasons: string[] = [];
  if (health.redis === "not configured") reasons.push("Redis isn't set up, so background jobs can't run.");
  else if (health.redis !== "ok") reasons.push("Redis isn't answering, so background jobs can't run.");
  if (health.worker === "stale") reasons.push("The background worker has stopped reporting.");
  else if (health.worker !== "ok") reasons.push("The background worker has never reported in.");
  else if (HEALTH_QUEUES.some((name) => !health.heartbeats?.[name])) reasons.push("At least one queue's worker has never reported in.");
  if (health.redis === "ok" && HEALTH_QUEUES.some((name) => !health.queues?.[name])) reasons.push("At least one queue's counts couldn't be read.");
  for (const name of health.pausedQueues ?? []) reasons.push(`The ${(HEALTH_QUEUE_LABELS[name] ?? name).toLowerCase()} queue is paused: its jobs wait until someone resumes it.`);
  if (health.failedLastDay === null || health.failedLastDay === undefined) reasons.push("Failed jobs couldn't be counted.");
  if (health.status === "degraded" && reasons.length === 0) reasons.push("One of the checks failed.");
  return reasons.length ? { label: "Needs attention", tone: "warning", reasons } : { label: "All good", tone: "success", reasons };
}
