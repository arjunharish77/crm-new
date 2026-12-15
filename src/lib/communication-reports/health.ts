// Communications P2 WP-M (P2_PLAN §7.9; spec §16 Super Admin dashboard, §19 operations): pure rules for
// the Super Admin "Email health" screen. Browser-safe. The server half is
// src/lib/server/comm-platform-health.ts. The screen links the existing consoles (controls, domains,
// routing, credits, reputation, platform email) instead of duplicating them.

/** The service writes comm.service_heartbeat at most every 15 s and is stale after three missed ticks. */
export const HEARTBEAT_FRESH_MS = 60_000;
export const HEARTBEAT_DOWN_MS = 5 * 60_000;

export type HeartbeatStatus = "FRESH" | "STALE" | "DOWN";

/**
 * Readiness as the CRM can see it: the service's /ready endpoint is not reachable from the CRM, so a
 * worker is "ready" when its durable heartbeat is fresh. The sender writes only after its dispatch
 * started (quota read, claim fence present); the events role writes after a successful SQS poll.
 */
export function heartbeatStatus(seenAt: string | null, now: Date): HeartbeatStatus {
  if (!seenAt) return "DOWN";
  const age = now.getTime() - new Date(seenAt).getTime();
  if (!Number.isFinite(age)) return "DOWN";
  if (age <= HEARTBEAT_FRESH_MS) return "FRESH";
  if (age <= HEARTBEAT_DOWN_MS) return "STALE";
  return "DOWN";
}

/** Queue age thresholds (oldest due item). */
export const QUEUE_AGE_WARN_MS = 5 * 60_000;
export const QUEUE_AGE_ALERT_MS = 30 * 60_000;

export type HealthTone = "OK" | "WARN" | "ALERT";

export function queueAgeTone(ageMs: number | null): HealthTone {
  if (ageMs === null || ageMs < QUEUE_AGE_WARN_MS) return "OK";
  return ageMs < QUEUE_AGE_ALERT_MS ? "WARN" : "ALERT";
}

/** UNKNOWN_ACCEPTANCE older than this is "stuck" (provider evidence normally arrives within minutes). */
export const STUCK_UNKNOWN_MS = 60 * 60_000;

/** Quota headroom tone from the share of the configured 24-hour quota already used. */
export function quotaTone(usagePercent: number | null): HealthTone {
  if (usagePercent === null) return "OK";
  if (usagePercent >= 90) return "ALERT";
  return usagePercent >= 70 ? "WARN" : "OK";
}

export function countTone(count: number | null, alertAt = 1): HealthTone {
  return count !== null && count >= alertAt ? "ALERT" : "OK";
}

/** The existing consoles the health screen links (never duplicated here). */
export const HEALTH_CONSOLE_LINKS = [
  { href: "/platform-admin/communications/controls", label: "Communications controls", purpose: "Emergency stop and per-workspace features" },
  { href: "/platform-admin/communications/email-domains", label: "Email domains", purpose: "Domain and SES tenant state per workspace" },
  { href: "/platform-admin/communications/email-routing", label: "Email routing", purpose: "Legacy, canary and SES route per workspace" },
  { href: "/platform-admin/communications/credits", label: "Email credits", purpose: "Credit accounts, prices and daily reconciliation" },
  { href: "/platform-admin/communications/reputation", label: "Email reputation", purpose: "Bounce and complaint rates, pauses and warm-up" },
  { href: "/platform-admin/communications/platform-email", label: "Platform email", purpose: "Sign-in email route, quarantined events, platform suppressions" },
  { href: "/platform-admin/jobs", label: "Failed jobs", purpose: "CRM worker dead-letter jobs" },
] as const;
