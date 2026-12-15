import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPgAttemptStore, newCommId } from "../../../apps/communications/src/dispatch/attempts";
import { processClaim } from "../../../apps/communications/src/dispatch/pipeline";
import { MemoryMetrics } from "../../../apps/communications/src/dispatch/metrics";
import { createOutcomeReporter, MemoryPendingReports } from "../../../apps/communications/src/dispatch/reporter";
import type { AttemptRow } from "../../../apps/communications/src/dispatch/types";
import { DEFAULT_LATENCY_TARGETS } from "../../../apps/communications/src/limits/settings";
import { silentLog } from "../helpers";
import { createPgFixture, PG_ADMIN_URL, type PgFixture } from "../limits/pg-fixture";
import { claimFor, FakeSender, PROVIDER } from "./fakes";

// comm.attempt / comm.attempt_result writes against migrations 0172 + 0183 (review M-3 claim fence)
// on a disposable PG16, as a comm_service-shaped login. Skipped unless COMM_TEST_PG_ADMIN_URL is set.

describe.skipIf(!PG_ADMIN_URL)("attempt store on 0172 + 0183 (disposable PG16)", () => {
  let fx: PgFixture;
  beforeAll(async () => {
    fx = await createPgFixture();
  }, 60_000);
  afterAll(async () => {
    await fx?.cleanup();
  });

  const row = (overrides: Partial<AttemptRow> = {}): AttemptRow => ({
    id: newCommId(),
    scope: "PLATFORM",
    targetId: fx.intentIds[0],
    tenantId: null,
    claimId: newCommId(),
    claimGeneration: 1,
    attemptNumber: 1,
    configurationSet: "unnatify-prod-platform-auth",
    correlationId: `att.${newCommId()}`,
    startedAt: new Date(),
    ...overrides,
  });

  /** A row for an intent the CRM has just claimed for it (SENDING, same claim, lease on the DB clock). */
  const leased = async (overrides: Partial<AttemptRow> = {}) => {
    const r = row(overrides);
    await fx.lease(r.targetId, r.claimId, r.claimGeneration);
    return r;
  };
  const pipelineDeps = (store: ReturnType<typeof createPgAttemptStore>, sender: FakeSender, reports: unknown[], hooks: { payload?: () => Promise<void> } = {}) => {
    const { log, lines } = silentLog();
    const crm = {
      claim: async () => [],
      eligibility: async () => ({ ok: true as const }),
      payload: async () => {
        await hooks.payload?.();
        return { subject: "s", html: "h", text: "t" };
      },
      releaseClaim: async () => ({ released: true, status: "QUEUED" }),
      reportOutcome: async (r: unknown) => void reports.push(r),
    };
    return {
      lines,
      deps: {
        crm,
        sender,
        attempts: store,
        limiter: { acquire: async () => ({ kind: "granted" as const, mode: "redis" as const, source: "auth" as const, budget: null as never }) },
        reporter: createOutcomeReporter({ crm, pending: new MemoryPendingReports(), log }),
        provider: PROVIDER,
        log,
        metrics: new MemoryMetrics(),
        alerts: null,
        targets: DEFAULT_LATENCY_TARGETS,
      },
    };
  };
  const attemptRows = async (claimId: string) => (await fx.admin.query(`select id from comm.attempt where "claimId" = $1`, [claimId])).rowCount;

  it("inserts an attempt and a result, finds them by claim, re-reports recent results", async () => {
    const store = createPgAttemptStore(fx.service);
    const a = await leased({ targetId: fx.intentIds[1] });
    expect(await store.insertAttempt(a, PROVIDER)).toBe("INSERTED");
    expect(await store.findByClaim(a.claimId, 1)).toEqual([{ attemptId: a.id, claimId: a.claimId, claimGeneration: 1, result: null }]);
    const since = new Date(Date.now() - 60_000);
    expect(
      await store.insertResult({ id: newCommId(), attemptId: a.id, outcome: "ACCEPTED", providerMessageId: "0109019a-abc", errorCode: null, retryAfterSeconds: null, finishedAt: new Date() }),
    ).toBe("INSERTED");
    const found = await store.findByClaim(a.claimId, 1);
    expect(found[0].result).toEqual({ outcome: "ACCEPTED", providerMessageId: "0109019a-abc", errorCode: null, retryAfterSeconds: null });
    const recent = await store.recentResults(since, 10);
    expect(recent).toContainEqual({ claimId: a.claimId, generation: 1, attemptId: a.id, outcome: "ACCEPTED", providerMessageId: "0109019a-abc" });
  });

  it("allows one attempt per claim generation (DUPLICATE) and one result per attempt", async () => {
    const store = createPgAttemptStore(fx.service);
    const a = await leased({ targetId: fx.intentIds[2] });
    expect(await store.insertAttempt(a, PROVIDER)).toBe("INSERTED");
    expect(await store.insertAttempt({ ...a, id: newCommId(), correlationId: `att.${newCommId()}` }, PROVIDER)).toBe("DUPLICATE");
    const result = { id: newCommId(), attemptId: a.id, outcome: "UNKNOWN_ACCEPTANCE" as const, providerMessageId: null, errorCode: "SES_REQUEST_TIMEOUT", retryAfterSeconds: null, finishedAt: new Date() };
    expect(await store.insertResult(result)).toBe("INSERTED");
    expect(await store.insertResult({ ...result, id: newCommId(), outcome: "ACCEPTED", providerMessageId: "x", errorCode: null })).toBe("DUPLICATE");
  });

  it("review M-3: the claim fence refuses (CLAIM_LOST) an unknown intent, a stale generation, an expired lease and a non-SENDING row", async () => {
    const store = createPgAttemptStore(fx.service);
    // Unknown intent: the BEFORE INSERT fence answers before the FK would (one message for every reason).
    expect(await store.insertAttempt(row({ targetId: "intent_does_not_exist" }), PROVIDER)).toBe("CLAIM_LOST");
    // Stale generation: the CRM reclaimed for generation 2.
    const stale = await leased({ targetId: fx.intentIds[4] });
    await fx.lease(stale.targetId, newCommId(), 2);
    expect(await store.insertAttempt(stale, PROVIDER)).toBe("CLAIM_LOST");
    // Same claim id, older generation.
    const sameClaim = row({ targetId: fx.intentIds[5], claimGeneration: 1 });
    await fx.lease(sameClaim.targetId, sameClaim.claimId, 2);
    expect(await store.insertAttempt(sameClaim, PROVIDER)).toBe("CLAIM_LOST");
    // Expired lease by the DATABASE clock (the service's own clock is not consulted).
    const expired = row({ targetId: fx.intentIds[6] });
    await fx.lease(expired.targetId, expired.claimId, 1, -1);
    expect(await store.insertAttempt(expired, PROVIDER)).toBe("CLAIM_LOST");
    // Not SENDING (e.g. already SENT, or released to QUEUED) although claim and lease still match.
    const notSending = await leased({ targetId: fx.intentIds[7] });
    await fx.admin.query(`update public."PlatformMessageIntent" set status = 'QUEUED' where id = $1`, [notSending.targetId]);
    expect(await store.insertAttempt(notSending, PROVIDER)).toBe("CLAIM_LOST");
    // None of them wrote a row; the raw error is P0001 with the stable message prefix.
    for (const r of [stale, sameClaim, expired, notSending]) expect(await attemptRows(r.claimId)).toBe(0);
    await expect(
      fx.service.query(
        `insert into comm.attempt (id, scope, "platformIntentId", "claimId", "claimGeneration", "attemptNumber", "providerAccount", "providerRegion", "correlationId", "startedAt") values ($1, 'PLATFORM', $2, $3, 1, 1, 'a', 'ap-south-1', $4, now())`,
        [newCommId(), fx.intentIds[7], notSending.claimId, `att.${newCommId()}`],
      ),
    ).rejects.toMatchObject({ code: "P0001", message: expect.stringMatching(/^COMM_ATTEMPT_FENCE/) });
    // The current claim still succeeds once the row is SENDING again.
    await fx.lease(notSending.targetId, notSending.claimId, 1);
    expect(await store.insertAttempt(notSending, PROVIDER)).toBe("INSERTED");
  });

  it("review M-3: a worker whose lease was reclaimed after its payload never sends; the newer claim sends exactly once", async () => {
    const store = createPgAttemptStore(fx.service);
    const sender = new FakeSender();
    const reports: unknown[] = [];
    const intentRef = fx.intentIds[8];
    const stale = claimFor({ intentRef });
    await fx.lease(intentRef, stale.claimId, stale.generation);
    const newer = claimFor({ intentRef, generation: 2 });
    // Worker A stalls after the payload; the CRM reclaims (generation 2) meanwhile.
    const a = pipelineDeps(store, sender, reports, { payload: () => fx.lease(intentRef, newer.claimId, 2) });
    expect(await processClaim({ claim: stale, claimedAt: Date.now() }, a.deps)).toEqual({ status: "SKIPPED", reason: "CLAIM_LOST" });
    expect(sender.calls).toHaveLength(0);
    expect(reports).toHaveLength(0);
    expect(await attemptRows(stale.claimId)).toBe(0);
    expect(a.lines.join("\n")).toContain("attempt_claim_lost");
    const b = pipelineDeps(store, sender, reports);
    expect(await processClaim({ claim: newer, claimedAt: Date.now() }, b.deps)).toMatchObject({ status: "SENT", outcome: "ACCEPTED", reported: "REPORTED" });
    expect(sender.calls).toHaveLength(1);
    expect(reports).toHaveLength(1);
    const rows = await fx.admin.query(`select "claimId", "claimGeneration" from comm.attempt where "platformIntentId" = $1`, [intentRef]);
    expect(rows.rows).toEqual([{ claimId: newer.claimId, claimGeneration: 2 }]);
  });

  it("review M-3: the fence waits for an in-flight reclaim and then refuses the stale claim (FOR SHARE vs FOR NO KEY UPDATE)", async () => {
    const store = createPgAttemptStore(fx.service);
    const intentRef = fx.intentIds[9];
    const stale = await leased({ targetId: intentRef });
    await fx.admin.query("begin");
    await fx.admin.query(`select id from public."PlatformMessageIntent" where id = $1 for no key update`, [intentRef]);
    await fx.admin.query(`update public."PlatformMessageIntent" set "claimId" = $2, "claimGeneration" = 2 where id = $1`, [intentRef, newCommId()]);
    const pending = store.insertAttempt(stale, PROVIDER);
    let settled = false;
    void pending.finally(() => (settled = true));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(settled).toBe(false); // blocked behind the reclaim's row lock
    await fx.admin.query("commit");
    expect(await pending).toBe("CLAIM_LOST");
    expect(await attemptRows(stale.claimId)).toBe(0);
  });

  it("review M-3: an in-flight attempt insert makes a SKIP LOCKED reclaim pass over the row", async () => {
    const intentRef = fx.intentIds[10];
    const current = await leased({ targetId: intentRef });
    const client = await fx.service.connect();
    try {
      await client.query("begin");
      await client.query(
        `insert into comm.attempt (id, scope, "platformIntentId", "claimId", "claimGeneration", "attemptNumber", "providerAccount", "providerRegion", "correlationId", "startedAt") values ($1, 'PLATFORM', $2, $3, 1, 1, 'a', 'ap-south-1', $4, now())`,
        [current.id, intentRef, current.claimId, current.correlationId],
      );
      // The CRM's claim lock (comm-rows.ts) skips the row while the attempt is uncommitted.
      const skipped = await fx.admin.query(`select id from public."PlatformMessageIntent" where id = $1 for no key update skip locked`, [intentRef]);
      expect(skipped.rowCount).toBe(0);
      await client.query("commit");
    } finally {
      client.release();
    }
    const locked = await fx.admin.query(`select id from public."PlatformMessageIntent" where id = $1 for no key update skip locked`, [intentRef]);
    expect(locked.rowCount).toBe(1);
    expect(await attemptRows(current.claimId)).toBe(1);
  });

  it("the full pipeline writes attempt then result rows with the database role stamp", async () => {
    const store = createPgAttemptStore(fx.service);
    const sender = new FakeSender();
    const { log } = silentLog();
    const reports: unknown[] = [];
    const crm = {
      claim: async () => [],
      eligibility: async () => ({ ok: true as const }),
      payload: async () => ({ subject: "s", html: "h", text: "t" }),
      releaseClaim: async () => ({ released: true, status: "QUEUED" }),
      reportOutcome: async (r: unknown) => void reports.push(r),
    };
    const claim = claimFor({ intentRef: fx.intentIds[3] });
    await fx.lease(claim.intentRef, claim.claimId, claim.generation);
    const result = await processClaim(
      { claim, claimedAt: Date.now() },
      {
        crm,
        sender,
        attempts: store,
        limiter: { acquire: async () => ({ kind: "granted", mode: "redis", source: "auth", budget: null as never }) },
        reporter: createOutcomeReporter({ crm, pending: new MemoryPendingReports(), log }),
        provider: PROVIDER,
        log,
        metrics: new MemoryMetrics(),
        alerts: null,
        targets: DEFAULT_LATENCY_TARGETS,
      },
    );
    expect(result).toMatchObject({ status: "SENT", outcome: "ACCEPTED", reported: "REPORTED" });
    const rows = await fx.admin.query(
      `select a."platformIntentId", a."providerAccount", a."providerRegion", a."dbRole", r.outcome, r."recordedAt" >= a."recordedAt" as ordered
       from comm.attempt a join comm.attempt_result r on r."attemptId" = a.id where a."claimId" = $1`,
      [claim.claimId],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({ platformIntentId: fx.intentIds[3], providerAccount: PROVIDER.account, providerRegion: PROVIDER.region, outcome: "ACCEPTED", ordered: true });
    expect(rows.rows[0].dbRole).toMatch(/^wp6svc_/);
    expect(reports).toHaveLength(1);
  });
});
