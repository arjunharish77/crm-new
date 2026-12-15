import { beforeEach, describe, expect, it, vi } from "vitest";
import { COMM_ERROR_CODES } from "@comm/contracts/errors";
import { COMM_RELEASE_REASONS, ReleaseRequest, ReleaseResponse } from "@comm/contracts/envelopes";
import { COMM_RELEASE_AUTH_MAX_MS, commFailure, commReleaseDelayMs, readCommOperationSettings } from "@/lib/server/comm-operation-support";
import { releaseCommClaim } from "@/lib/server/comm-claims";

// Communications P1 WP-5 release: the contract, the per-reason delay and the operation's decisions
// against a scripted owner connection (no database). The real locks, the database clock and both
// ENFORCE_TENANT_RLS modes are proven by scripts/comm-operations-check.ts on a disposable PostgreSQL 16.

type Call = { sql: string; params: unknown[] };
const db = vi.hoisted(() => ({
  calls: [] as Call[],
  row: null as Record<string, unknown> | null,
  attempts: [] as Record<string, unknown>[],
  updateReturns: true,
}));

vi.mock("@/lib/db/pool", () => ({
  getPool: () => ({
    connect: async () => ({
      release: () => undefined,
      query: async (sql: string, params: unknown[] = []) => {
        db.calls.push({ sql, params });
        if (sql === "commit") return { command: "COMMIT", rows: [] };
        if (/^(begin|rollback)$/.test(sql)) return { command: sql.toUpperCase(), rows: [] };
        if (sql.includes(`from "PlatformMessageIntent" where "claimId" = $1`)) return { rows: db.row ? [db.row] : [] };
        if (sql.includes("from comm.attempt a")) return { rows: db.attempts };
        if (sql.startsWith(`update "PlatformMessageIntent"`)) {
          if (!db.updateReturns) return { rows: [] };
          const status = params[0];
          return { rows: [{ status, claimId: null, generation: db.row!.generation, leaseExpiresAt: null, attempts: Math.max(0, Number(db.row!.attempts) - 1) }] };
        }
        throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
      },
    }),
  }),
}));

const CLAIM = "pc_abcdefghijklmnopqrstuvwx";
const DB_NOW = new Date("2026-12-13T10:00:00.000Z");
const settings = readCommOperationSettings({});

function platformRow(over: Record<string, unknown> = {}) {
  return {
    id: "intent-1", status: "SENDING", attempts: 1, claimId: CLAIM, generation: 3, leaseExpiresAt: new Date(DB_NOW.getTime() + 240_000),
    expiresAt: new Date(DB_NOW.getTime() + 3_600_000), recipient: "person@example.com", category: "AUTHENTICATION", purpose: "AUTH_PASSWORD_RESET",
    subjectUserId: "u-1", route: "SES", hasPayload: true, payloadConsumedAt: null, acceptedAt: null, providerMessageId: null, needsManualDecision: false,
    dbNow: DB_NOW, ...over,
  };
}

function attempt(over: Record<string, unknown> = {}) {
  return {
    attemptId: "att_1", scope: "PLATFORM", tenantId: null, outboxId: null, platformIntentId: "intent-1", claimId: CLAIM, claimGeneration: 3, attemptNumber: 1,
    outcome: null, providerMessageId: null, errorCode: null, retryAfterSeconds: null, finishedAt: null, ...over,
  };
}

const release = (over: Partial<ReleaseRequest> = {}) =>
  releaseCommClaim({ contractVersion: 1, claimId: CLAIM, generation: 3, reason: "RATE_LIMITED", ...over }, { settings });
const updates = () => db.calls.filter(call => call.sql.startsWith("update"));

beforeEach(() => {
  db.calls = [];
  db.row = platformRow();
  db.attempts = [];
  db.updateReturns = true;
});

describe("release contract", () => {
  it("ReleaseRequest is strict: claim fence + a known reason, nothing else (no tenant, no delay override)", () => {
    expect(ReleaseRequest.safeParse({ contractVersion: 1, claimId: CLAIM, generation: 1, reason: "DRAINING" }).success).toBe(true);
    expect(ReleaseRequest.safeParse({ contractVersion: 1, claimId: CLAIM, generation: 1, reason: "WHATEVER" }).success).toBe(false);
    expect(ReleaseRequest.safeParse({ contractVersion: 1, claimId: CLAIM, generation: 1 }).success).toBe(false);
    expect(ReleaseRequest.safeParse({ contractVersion: 1, claimId: CLAIM, generation: 1, reason: "DRAINING", tenantId: "t" }).success).toBe(false);
    expect(ReleaseRequest.safeParse({ contractVersion: 1, claimId: CLAIM, generation: 1, reason: "DRAINING", delayMs: 0 }).success).toBe(false);
    expect(ReleaseResponse.safeParse({ contractVersion: 1, released: true, status: "QUEUED" }).success).toBe(true);
    expect(ReleaseResponse.safeParse({ contractVersion: 1, released: true, status: "QUEUED", nextAttemptAt: "x" }).success).toBe(false);
    expect(COMM_RELEASE_REASONS).toEqual(["RATE_LIMITED", "QUOTA_PAUSED", "SENDER_PAUSED", "NOT_READY", "DRAINING"]);
    expect(COMM_ERROR_CODES).toContain("ATTEMPT_RECORDED");
    expect(commFailure("ATTEMPT_RECORDED")).toEqual({ ok: false, code: "ATTEMPT_RECORDED", httpStatus: 409 });
  });

  it("delay: authentication mail is never held more than 2 s; other mail by reason", () => {
    for (const reason of COMM_RELEASE_REASONS) expect(commReleaseDelayMs(reason, "AUTHENTICATION")).toBeLessThanOrEqual(COMM_RELEASE_AUTH_MAX_MS);
    expect(COMM_RELEASE_AUTH_MAX_MS).toBe(2_000);
    expect(commReleaseDelayMs("DRAINING", "AUTHENTICATION")).toBe(0);
    expect(commReleaseDelayMs("RATE_LIMITED", "AUTHENTICATION")).toBe(1_000);
    expect(commReleaseDelayMs("QUOTA_PAUSED", "SYSTEM")).toBe(60_000);
    expect(commReleaseDelayMs("RATE_LIMITED", "TRANSACTIONAL")).toBe(5_000);
    expect(commReleaseDelayMs("DRAINING", null)).toBe(0);
  });
});

describe("releaseCommClaim (platform intent, scripted owner connection)", () => {
  it("no attempt: back to QUEUED, claim and lease cleared, attempt given back, due at database now + delay", async () => {
    expect(await release({ reason: "QUOTA_PAUSED" })).toEqual({ ok: true, value: { contractVersion: 1, released: true, status: "QUEUED" } });
    const [update] = updates();
    expect(update.params[0]).toBe("QUEUED");
    expect(update.sql).toContain(`"claimId" = null`);
    expect(update.sql).toContain(`"leaseExpiresAt" = null`);
    expect(update.sql).toContain("attempts = greatest(0, attempts - 1)");
    expect(update.sql).not.toContain("attempts = attempts + 1");
    expect(update.sql).not.toContain(`"sealedPayload" = null`);
    expect(update.params).toContain("RELEASED_QUOTA_PAUSED");
    // Auth: capped at 2 s from the DATABASE clock read under the lock (never the app clock).
    expect(update.params).toContain(new Date(DB_NOW.getTime() + 2_000).toISOString());
    // Compare-and-swap on the presented claim and generation.
    expect(update.params).toEqual(expect.arrayContaining([CLAIM, 3, "SENDING"]));
    // The row was locked FOR NO KEY UPDATE by claim id (status SENDING), inside one transaction.
    const lock = db.calls.find(call => call.sql.includes(`where "claimId" = $1`))!;
    expect(lock.sql).toMatch(/for no key update$/);
    expect(db.calls[0].sql).toBe("begin");
    expect(db.calls.at(-1)!.sql).toBe("commit");
  });

  it("an open attempt for this claim generation refuses with UNKNOWN_ACCEPTANCE_OPEN and changes nothing", async () => {
    db.attempts = [attempt()];
    expect(await release()).toEqual(commFailure("UNKNOWN_ACCEPTANCE_OPEN"));
    expect(updates()).toEqual([]);
  });

  it("a recorded attempt for this claim generation refuses with ATTEMPT_RECORDED and changes nothing", async () => {
    db.attempts = [attempt({ outcome: "TRANSIENT", errorCode: "SES_THROTTLED", finishedAt: DB_NOW })];
    expect(await release()).toEqual(commFailure("ATTEMPT_RECORDED"));
    expect(updates()).toEqual([]);
  });

  it("a claim that already fetched its sealed payload refuses with PAYLOAD_CONSUMED and keeps the lease (review M-10)", async () => {
    db.row = platformRow({ payloadConsumedAt: new Date(DB_NOW.getTime() - 1_000) });
    expect(await release({ reason: "DRAINING" })).toEqual(commFailure("PAYLOAD_CONSUMED"));
    expect(updates()).toEqual([]);
    // Even an expired message is left to the expiry job rather than closed by the release.
    db.row = platformRow({ payloadConsumedAt: DB_NOW, expiresAt: new Date(DB_NOW.getTime() - 1) });
    expect(await release()).toEqual(commFailure("PAYLOAD_CONSUMED"));
    expect(updates()).toEqual([]);
  });

  it("an earlier generation's open attempt is the fenced-operation rule: UNKNOWN_ACCEPTANCE, never re-queued", async () => {
    db.attempts = [attempt({ claimId: "pc_olderolderolderolderold", claimGeneration: 2 })];
    expect(await release()).toEqual(commFailure("UNKNOWN_ACCEPTANCE_OPEN"));
    const [update] = updates();
    expect(update.params[0]).toBe("UNKNOWN_ACCEPTANCE");
  });

  it("closed earlier-generation attempts do not block a release of this generation", async () => {
    db.attempts = [attempt({ claimId: "pc_olderolderolderolderold", claimGeneration: 2, outcome: "TRANSIENT", errorCode: "SES_THROTTLED", finishedAt: DB_NOW })];
    expect(await release()).toMatchObject({ ok: true, value: { released: true } });
  });

  it("fence: stale generation, expired lease and unknown claim are refused without a write", async () => {
    expect(await release({ generation: 2 })).toEqual(commFailure("CLAIM_SUPERSEDED"));
    db.row = platformRow({ leaseExpiresAt: new Date(DB_NOW.getTime() - 1) });
    expect(await release()).toEqual(commFailure("CLAIM_EXPIRED"));
    db.row = null;
    expect(await release()).toEqual(commFailure("CLAIM_NOT_FOUND"));
    expect(await release({ claimId: "xx_notaclaimidnotaclaimid" })).toEqual(commFailure("CLAIM_NOT_FOUND"));
    expect(updates()).toEqual([]);
  });

  it("an expired message is closed instead (released: false, EXPIRED, payload cleared)", async () => {
    db.row = platformRow({ expiresAt: new Date(DB_NOW.getTime() - 1) });
    expect(await release()).toEqual({ ok: true, value: { contractVersion: 1, released: false, status: "EXPIRED" } });
    const [update] = updates();
    expect(update.params[0]).toBe("EXPIRED");
    expect(update.sql).toContain(`"sealedPayload" = null`);
  });

  it("system mail uses the per-reason delay", async () => {
    db.row = platformRow({ category: "SYSTEM", purpose: "SYSTEM_SECURITY_NOTICE" });
    await release({ reason: "QUOTA_PAUSED" });
    expect(updates()[0].params).toContain(new Date(DB_NOW.getTime() + 60_000).toISOString());
  });

  it("a row that changed under the lock rolls back (never a silent success)", async () => {
    db.updateReturns = false;
    await expect(release()).rejects.toThrow("COMM_ROW_CHANGED_UNDER_LOCK");
    expect(db.calls.at(-1)!.sql).toBe("rollback");
  });

  it("tenant claims are refused while tenant dispatch is off, before any query", async () => {
    expect(await release({ claimId: "tc_abcdefghijklmnopqrstuvwx" })).toEqual(commFailure("TENANT_DISPATCH_DISABLED"));
    expect(db.calls).toEqual([]);
  });
});
