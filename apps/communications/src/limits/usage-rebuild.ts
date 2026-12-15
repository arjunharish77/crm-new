import type { Pool } from "pg";
import { USAGE_WINDOW_MINUTES, type MinuteCount } from "./store";

// Rebuild of the rolling 24 h usage from comm.attempt (migration 0172) when the comm Redis was
// emptied (PROPOSED behaviour, "Simultaneous restarts"). Runs before any send: the limiter refuses
// every acquire until the rebuilt usage is seeded (store.ts, "rebuilt" marker).
//
// Counting rule: one comm.attempt row = one recipient. In P1 an attempt has exactly one recipient
// (the claim contract carries one `recipient`). Every attempt row counts, including attempts the
// provider refused or never received: that over-counts, which is the safe direction. If a later
// phase sends to several recipients in one attempt, 0172 needs a recipient count column and this
// query must sum it.
//
// Minutes are counted per provider account and region (SES quotas are per account and region). The
// window is one minute wider than 24 h, like the Redis counter (over-count, never under-count).

export interface UsageRebuildSource {
  /** Recipients per epoch minute over the last 24 h (+1 minute) for this account and region. */
  recentUsage(nowMs: number): Promise<MinuteCount[]>;
}

export const RECENT_USAGE_SQL = `select floor(extract(epoch from "startedAt") / 60)::bigint as minute, count(*)::integer as count
from comm.attempt
where "providerAccount" = $1
  and "providerRegion" = $2
  and "startedAt" > $3::timestamptz - make_interval(mins => $4::integer)
group by 1
order by 1`;

export function createAttemptUsageSource(pool: Pick<Pool, "query">, scope: { account: string; region: string }): UsageRebuildSource {
  return {
    async recentUsage(nowMs: number) {
      const result = await pool.query<{ minute: string; count: number }>(RECENT_USAGE_SQL, [
        scope.account,
        scope.region,
        new Date(nowMs).toISOString(),
        USAGE_WINDOW_MINUTES + 1,
      ]);
      return result.rows.map(row => ({ minute: Number(row.minute), count: Number(row.count) }));
    },
  };
}

export function sumUsage(buckets: readonly MinuteCount[]): number {
  return buckets.reduce((sum, bucket) => sum + bucket.count, 0);
}
