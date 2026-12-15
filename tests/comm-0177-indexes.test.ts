import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";

// Migration 0177 (coordinator): read indexes only, matching the queries they serve.
const sql = readFileSync("migrations/0177_comm_query_indexes.sql", "utf8");
const code = sql.replace(/--.*$/gm, "");

describe("migration 0177 comm query indexes", () => {
  it("is additive: indexes only, idempotent, with the house timeouts", () => {
    expect(code).not.toMatch(/\b(drop|alter|grant|revoke|create\s+table|create\s+policy|delete|update|truncate)\b/i);
    expect(code.match(/create index if not exists/gi)).toHaveLength(2);
    expect(code).toContain("set local lock_timeout = '5s';");
    expect(code).toContain("set local statement_timeout = '60s';");
  });

  it("matches the limiter rebuild query and the reconcile tag lookup", () => {
    const rebuild = readFileSync("apps/communications/src/limits/usage-rebuild.ts", "utf8");
    expect(rebuild).toMatch(/"providerAccount" = \$1\s+and "providerRegion" = \$2\s+and "startedAt" >/);
    expect(code).toMatch(/on comm\.attempt \("providerAccount", "providerRegion", "startedAt"\)/);
    // Review M-8 (2026-12-13): the ageing step no longer trusts the unverified crm_intent tag (it counts
    // projection rows that matched the intent, migration 0178), so this index serves no timer query now;
    // it stays (migrations are never edited after they may have run) and costs only inbox inserts.
    const reconcile = readFileSync("src/lib/server/comm-intent-jobs.ts", "utf8");
    expect(reconcile).not.toContain("e.tags ->> 'crm_intent' = i.id");
    expect(code).toMatch(/on comm\.provider_event_inbox \(\(tags ->> 'crm_intent'\)\)\s+where \(tags ->> 'crm_intent'\) is not null/);
  });
});
