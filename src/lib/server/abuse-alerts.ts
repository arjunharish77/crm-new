import { queryOne } from "@/lib/db/query";
import { createUserNotification } from "@/lib/server/notifications";

// Same "no specific owner -> notify the tenant's earliest-created user" fallback convention
// already established for terminal-failure notifications (marketplace-events.ts,
// webhook-outbox.ts) -- an abuse alert has no natural "requester" to attribute to, since it
// fires from repeated rate-limit hits, not a single user-initiated action.
/** Who went over a per-person limit, so the alert can name them (22 Dec 2026). */
export type RateLimitSubject = { userId: string; limitPerMinute: number };

async function subjectName(tenantId: string, userId: string) {
  try {
    const row = await queryOne<{ name: string | null }>(`select name from "User" where id = $1 and "tenantId" = $2`, [userId, tenantId]);
    return row?.name?.trim() || null;
  } catch {
    return null;
  }
}

export async function alertAbuseThresholdCrossed(tenantId: string, category: string, detail: string, subject?: RateLimitSubject) {
  const owner = await queryOne<{ id: string }>(`select id from "User" where "tenantId" = $1 order by "createdAt" asc limit 1`, [tenantId]);
  if (!owner) return;
  // A per-person limit names the person instead of a raw user ID, and says what usually causes it.
  const userName = subject ? await subjectName(tenantId, subject.userId) : null;
  const message = subject
    ? `${userName ?? "A user"} went over the limit of ${subject.limitPerMinute.toLocaleString("en-US")} requests a minute several times in the last 10 minutes, so some of their requests were refused. This usually means many pages were opened at once, a browser add-on, or a script.`
    : `${category} has hit its rate limit repeatedly in the last 10 minutes (${detail}). This may indicate abuse, a misconfigured integration, or a runaway script.`;
  await createUserNotification({
    tenantId,
    userId: owner.id,
    title: "Repeated rate-limit hits detected",
    message,
    data: subject ? { type: "abuse.rateLimitThreshold", category, detail, userId: subject.userId, userName } : { type: "abuse.rateLimitThreshold", category, detail },
    category: "SECURITY",
  }).catch(() => undefined);
}
