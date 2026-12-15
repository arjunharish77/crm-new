import { describe, expect, it } from "vitest";
import { COMM_NONCE_PURGE_MAX_BATCH, purgeAllExpiredCommNonces, purgeExpiredCommNonces, rememberCommNonce } from "@/lib/server/comm-internal-nonce";

// Communications P1 WP-3: the nonce store's SQL contract against a recording client. The real
// uniqueness-under-concurrency proof runs on PostgreSQL 16: scripts/comm-internal-nonce-smoke.ts.
function recorder(rowCount: number) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  return {
    calls,
    client: { query: async (text: string, values: unknown[]) => (calls.push({ text, values }), { rows: [], rowCount }) } as any,
  };
}

describe("rememberCommNonce", () => {
  it("inserts into CommServiceNonce with on conflict do nothing; true only when a row was inserted", async () => {
    const fresh = recorder(1);
    const expiresAt = new Date("2026-12-13T10:05:00Z");
    expect(await rememberCommNonce("k2", "nonce-aaaaaaaaaaaaaaaa", expiresAt, fresh.client)).toBe(true);
    expect(fresh.calls[0].text).toMatch(/insert into "CommServiceNonce" \("keyId", nonce, "expiresAt"\)\s+values \(\$1, \$2, greatest\(/);
    expect(fresh.calls[0].text).toMatch(/on conflict \("keyId", nonce\) do nothing/);
    expect(fresh.calls[0].values).toEqual(["k2", "nonce-aaaaaaaaaaaaaaaa", expiresAt, 300]);
    expect(await rememberCommNonce("k2", "nonce-aaaaaaaaaaaaaaaa", expiresAt, recorder(0).client)).toBe(false);
  });

  it("review M-9: the database clock stamps the expiry (at least db now + TTL, at most db now + 2 x TTL)", async () => {
    const r = recorder(1);
    await rememberCommNonce("k2", "nonce-bbbbbbbbbbbbbbbb", new Date(0), r.client);
    const text = r.calls[0].text;
    // Lower bound from the database clock, whatever the caller's (web) clock said.
    expect(text).toContain("greatest(now() + make_interval(secs => $4::int)");
    // The caller's value can only lengthen it, capped by the database clock.
    expect(text).toContain("least($3::timestamptz, now() + make_interval(secs => 2 * $4::int))");
    // The purge compares with the same clock.
    const purge = recorder(0);
    await purgeExpiredCommNonces(10, purge.client);
    expect(purge.calls[0].text).toContain(`"expiresAt" < now()`);
  });

  it("propagates a database error (the wrapper then fails closed)", async () => {
    const failing = { query: async () => { throw new Error("connection refused"); } } as any;
    await expect(rememberCommNonce("k2", "nonce-aaaaaaaaaaaaaaaa", new Date(), failing)).rejects.toThrow();
  });
});

describe("purgeExpiredCommNonces", () => {
  it("deletes only expired rows, oldest first, in a bounded batch", async () => {
    const r = recorder(7);
    expect(await purgeExpiredCommNonces(500, r.client)).toBe(7);
    expect(r.calls[0].text).toMatch(/where "expiresAt" < now\(\)\s+order by "expiresAt"\s+limit \$1/);
    expect(r.calls[0].values).toEqual([500]);
  });

  it("clamps the batch to 1..10 000", async () => {
    const r = recorder(0);
    await purgeExpiredCommNonces(10_000_000, r.client);
    await purgeExpiredCommNonces(0, r.client);
    expect(r.calls.map(call => call.values[0])).toEqual([COMM_NONCE_PURGE_MAX_BATCH, 1]);
  });
});

describe("purgeAllExpiredCommNonces (review I-4)", () => {
  function sequence(counts: number[]) {
    const calls: unknown[][] = [];
    let i = 0;
    return { calls, client: { query: async (_text: string, values: unknown[]) => (calls.push(values), { rows: [], rowCount: counts[i++] ?? 0 }) } as any };
  }

  it("loops full batches and stops at the first short batch", async () => {
    const r = sequence([5_000, 5_000, 1_234]);
    expect(await purgeAllExpiredCommNonces({ client: r.client })).toEqual({ deleted: 11_234, batches: 3, complete: true });
    expect(r.calls).toEqual([[5_000], [5_000], [5_000]]);
  });

  it("is bounded by maxBatches and says when it stopped early", async () => {
    const r = sequence(Array(10).fill(100));
    expect(await purgeAllExpiredCommNonces({ batch: 100, maxBatches: 3, client: r.client })).toEqual({ deleted: 300, batches: 3, complete: false });
  });

  it("keeps up with the default sender load: 100 000 rows per run every minute", async () => {
    const r = sequence(Array(25).fill(5_000));
    const result = await purgeAllExpiredCommNonces({ client: r.client });
    expect(result.deleted).toBe(100_000);
    // ~350 000-400 000 nonces/day is ~280 a minute; one run's capacity is far above that.
    expect(result.deleted).toBeGreaterThan(400_000 / (24 * 60) * 100);
  });
});
