import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";

// Migration 0178 (review M-1 / M-8): read indexes only, matching the queries they serve.
const sql = readFileSync("migrations/0178_comm_projection_discovery_indexes.sql", "utf8");
const code = sql.replace(/--.*$/gm, "");
const projection = readFileSync("src/lib/server/comm-projection.ts", "utf8");
const jobs = readFileSync("src/lib/server/comm-intent-jobs.ts", "utf8");

describe("migration 0178 projection discovery indexes", () => {
  it("is additive: indexes only, idempotent, with the house timeouts", () => {
    expect(code).not.toMatch(/\b(drop|alter|grant|revoke|create\s+table|create\s+policy|delete|update|truncate)\b/i);
    expect(code.match(/create index if not exists/gi)).toHaveLength(4);
    expect(code).toContain("set local lock_timeout = '5s';");
    expect(code).toContain("set local statement_timeout = '60s';");
  });

  it("matches the high-water mark and the two due-retry ranges of the projection discovery", () => {
    expect(code).toMatch(/"CommunicationEventProjection_created_idx"\s+on public\."CommunicationEventProjection" \("createdAt"\)/);
    expect(projection).toMatch(/order by p\."createdAt" desc limit 1/);
    expect(code).toMatch(/\("inboxId"\)\s+where status = 'PENDING' and "leaseExpiresAt" is null/);
    expect(projection).toMatch(/where p\.status = 'PENDING' and p\."leaseExpiresAt" is null order by p\."inboxId"/);
    expect(code).toMatch(/\("leaseExpiresAt", "inboxId"\)\s+where status in \('PENDING', 'FAILED', 'QUARANTINED'\) and "leaseExpiresAt" is not null/);
    expect(projection).toMatch(/where p\.status in \('PENDING', 'FAILED', 'QUARANTINED'\) and p\."leaseExpiresAt" is not null and p\."leaseExpiresAt" <= \$1\s+order by p\."leaseExpiresAt", p\."inboxId"/);
    // New inbox rows: bounded by the inbox's ("recordedAt", id) index from 0172, never the full anti-join on every tick.
    expect(projection).toMatch(/where i\."recordedAt" >= \$2::timestamptz - make_interval\(secs => \$3::int\)/);
  });

  it("matches the verified-evidence lookup of the UNKNOWN_ACCEPTANCE ageing step", () => {
    expect(code).toMatch(/\("matchedId"\)\s+where "matchedScope" = 'PLATFORM' and status in \('PROJECTED', 'IGNORED_SIMULATOR'\)/);
    expect(jobs).toMatch(/p\."matchedScope" = 'PLATFORM' and p\."matchedId" = i\.id and p\.status in \('PROJECTED', 'IGNORED_SIMULATOR'\)/);
  });
});
