import { describe, expect, it } from "vitest";
import { MemoryMetrics } from "../../../apps/communications/src/dispatch/metrics";
import { normalizeOutcome, processClaim, type PipelineDeps } from "../../../apps/communications/src/dispatch/pipeline";
import { createOutcomeReporter, MemoryPendingReports } from "../../../apps/communications/src/dispatch/reporter";
import { CrmOperationError, type ClaimedWork } from "../../../apps/communications/src/dispatch/types";
import type { AcquireDecision } from "../../../apps/communications/src/limits/limiter";
import { DEFAULT_LATENCY_TARGETS } from "../../../apps/communications/src/limits/settings";
import { silentLog } from "../helpers";
import { claimFor, FakeCrm, FakeSender, MemoryAttemptStore, PROVIDER } from "./fakes";

function env(options: { decisions?: AcquireDecision[] } = {}) {
  const attempts = new MemoryAttemptStore();
  const crm = new FakeCrm(attempts);
  const sender = new FakeSender();
  const pending = new MemoryPendingReports();
  const { log, lines } = silentLog();
  const reporter = createOutcomeReporter({ crm, pending, log });
  const decisions = options.decisions ?? [];
  const alerts: string[] = [];
  let draining = false;
  const deps: PipelineDeps = {
    crm,
    sender,
    attempts,
    limiter: { acquire: async () => decisions.shift() ?? { kind: "granted", mode: "redis", source: "auth", budget: null as never } },
    reporter,
    provider: PROVIDER,
    log,
    metrics: new MemoryMetrics(),
    alerts: { operational: code => (alerts.push(code), true) },
    targets: DEFAULT_LATENCY_TARGETS,
    sleep: async () => {},
    isDraining: () => draining,
  };
  /** Claims one fresh intent from the fake CRM so the fence is real. */
  const claimOne = async (workload: ClaimedWork["workload"] = "auth") => {
    crm.add(workload, 1);
    const [claim] = await crm.claim({ workload, batchSize: 1 });
    return claim;
  };
  return { attempts, crm, sender, pending, reporter, deps, lines, alerts, claimOne, drain: () => (draining = true) };
}

describe("send pipeline", () => {
  it("happy path: eligibility → payload → attempt → send → result → report, in that order", async () => {
    const e = env();
    const claim = await e.claimOne();
    const r = await processClaim({ claim, claimedAt: Date.now() }, e.deps);
    expect(r).toMatchObject({ status: "SENT", outcome: "ACCEPTED", reported: "REPORTED" });
    expect(e.attempts.attempts).toHaveLength(1);
    expect(e.attempts.results).toHaveLength(1);
    expect(e.sender.calls).toHaveLength(1);
    const call = e.sender.calls[0].request;
    expect(call).toMatchObject({ category: "AUTHENTICATION", scope: "PLATFORM", subject: "Reset your password", attemptId: e.attempts.attempts[0].id });
    expect(e.crm.byStatus()).toEqual({ SENT: 1 });
    // Logs carry no recipient and no content.
    expect(e.lines.join("\n")).not.toMatch(/simulator\.amazonses|Reset your password/);
  });

  it("eligibility refusal → no attempt, no send", async () => {
    const e = env();
    const claim = await e.claimOne();
    e.crm.ineligible.add(claim.intentRef);
    expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps)).toEqual({ status: "SKIPPED", reason: "INELIGIBLE:RECIPIENT_SUPPRESSED" });
    expect(e.attempts.attempts).toHaveLength(0);
    expect(e.sender.calls).toHaveLength(0);
  });

  it("attempt insert failure → no send", async () => {
    const e = env();
    e.attempts.failInsertAttempt = new Error("db down");
    const claim = await e.claimOne();
    expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps)).toEqual({ status: "SKIPPED", reason: "ATTEMPT_INSERT_FAILED" });
    expect(e.sender.calls).toHaveLength(0);
  });

  it("an attempt already exists for this generation → never sends again", async () => {
    const e = env();
    const claim = await e.claimOne();
    await processClaim({ claim, claimedAt: Date.now() }, e.deps);
    // Same job delivered again (e.g. a stalled job): re-reports, no second send.
    const again = await processClaim({ claim, claimedAt: Date.now() }, e.deps);
    expect(again).toEqual({ status: "SKIPPED", reason: "ALREADY_ATTEMPTED_REREPORTED" });
    expect(e.sender.calls).toHaveLength(1);
    // Open attempt without a result → skipped, left to the CRM.
    const claim2 = await e.claimOne();
    e.attempts.attempts.push({ ...e.attempts.attempts[0], id: "openattempt000000001", claimId: claim2.claimId, claimGeneration: claim2.generation, targetId: claim2.intentRef });
    expect(await processClaim({ claim: claim2, claimedAt: Date.now() }, e.deps)).toMatchObject({ status: "SKIPPED", reason: "OPEN_ATTEMPT" });
    expect(e.sender.sendsTo(claim2.intentRef)).toBe(0);
  });

  it("a concurrent duplicate attempt (unique key) stops the second worker before sending", async () => {
    const e = env();
    const claim = await e.claimOne();
    const original = e.attempts.findByClaim.bind(e.attempts);
    e.attempts.findByClaim = async () => []; // both workers passed the lookup
    const [a, b] = await Promise.all([processClaim({ claim, claimedAt: Date.now() }, e.deps), processClaim({ claim, claimedAt: Date.now() }, e.deps)]);
    e.attempts.findByClaim = original;
    expect([a.status, b.status].sort()).toEqual(["SENT", "SKIPPED"]);
    expect(e.sender.calls).toHaveLength(1);
  });

  it("provider timeout after transmission → UNKNOWN_ACCEPTANCE recorded and reported, never retried", async () => {
    const e = env();
    e.sender.behaviour = () => ({ outcome: "UNKNOWN_ACCEPTANCE", errorCode: "SES_REQUEST_TIMEOUT", networkCallMade: true });
    const claim = await e.claimOne();
    const r = await processClaim({ claim, claimedAt: Date.now() }, e.deps);
    expect(r).toMatchObject({ status: "SENT", outcome: "UNKNOWN_ACCEPTANCE" });
    expect(e.attempts.results[0]).toMatchObject({ outcome: "UNKNOWN_ACCEPTANCE", errorCode: "SES_REQUEST_TIMEOUT" });
    expect(e.crm.byStatus()).toEqual({ UNKNOWN_ACCEPTANCE: 1 });
    // The CRM never hands it out again; reprocessing the job re-reports only.
    expect(await e.crm.claim({ workload: "auth", batchSize: 5 })).toHaveLength(0);
    await processClaim({ claim, claimedAt: Date.now() }, e.deps);
    expect(e.sender.calls).toHaveLength(1);
  });

  it("a throwing sender is UNKNOWN_ACCEPTANCE (it may have transmitted)", async () => {
    const e = env();
    e.sender.behaviour = () => {
      throw new Error("socket hang up");
    };
    const claim = await e.claimOne();
    expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps)).toMatchObject({ outcome: "UNKNOWN_ACCEPTANCE" });
    expect(e.attempts.results[0].errorCode).toBe("SEND_THREW");
  });

  it("result row cannot be written → the CRM is not told (open attempt → UNKNOWN at reclaim)", async () => {
    const e = env();
    e.attempts.failInsertResult = 3;
    const claim = await e.claimOne();
    const r = await processClaim({ claim, claimedAt: Date.now() }, e.deps);
    expect(r).toMatchObject({ status: "RESULT_UNRECORDED", outcome: "ACCEPTED" });
    expect(e.crm.reports).toHaveLength(0);
    e.crm.leaseMs = 0;
    const intent = e.crm.intents.get(claim.intentRef)!;
    intent.leaseExpiresAt = 0;
    await e.crm.claim({ workload: "auth", batchSize: 5 });
    expect(intent.status).toBe("UNKNOWN_ACCEPTANCE");
  });

  it("a transient result-write failure is retried and then reported", async () => {
    const e = env();
    e.attempts.failInsertResult = 2;
    const claim = await e.claimOne();
    expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps)).toMatchObject({ status: "SENT", reported: "REPORTED" });
  });

  it("CRM report fails → result row exists, report kept pending and delivered later", async () => {
    const e = env();
    e.crm.failReports = 1;
    const claim = await e.claimOne();
    const r = await processClaim({ claim, claimedAt: Date.now() }, e.deps);
    expect(r).toMatchObject({ status: "SENT", reported: "QUEUED" });
    expect(await e.pending.size()).toBe(1);
    expect(e.crm.byStatus()).toEqual({ SENDING: 1 });
    const due = await e.pending.due(Number.MAX_SAFE_INTEGER, 10);
    expect(due[0].report).not.toHaveProperty("recipient");
    // Flush once the backoff elapsed.
    const reporter = createOutcomeReporter({ crm: e.crm, pending: e.pending, log: silentLog().log, now: () => Date.now() + 10_000 });
    expect(await reporter.flush()).toBe(1);
    expect(e.crm.byStatus()).toEqual({ SENT: 1 });
  });

  it("limiter: waits for tokens, skips (no attempt) when blocked or the wait passes the lease", async () => {
    const e = env({ decisions: [{ kind: "wait", waitMs: 300 }, { kind: "granted", mode: "redis", source: "shared", budget: null as never }] });
    const claim = await e.claimOne();
    expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps)).toMatchObject({ status: "SENT" });

    const blocked = env({ decisions: [{ kind: "blocked", reason: "QUOTA_EXHAUSTED", retryAfterMs: 30_000 }] });
    const c2 = await blocked.claimOne("transactional");
    expect(await processClaim({ claim: c2, claimedAt: Date.now() }, blocked.deps)).toEqual({ status: "SKIPPED", reason: "RATE_BLOCKED:QUOTA_EXHAUSTED" });
    expect(blocked.attempts.attempts).toHaveLength(0);

    const late = env({ decisions: [{ kind: "wait", waitMs: 10 * 60_000 }] });
    const c3 = await late.claimOne();
    expect(await processClaim({ claim: c3, claimedAt: Date.now() }, late.deps)).toEqual({ status: "SKIPPED", reason: "RATE_WAIT_PAST_LEASE" });
  });

  it("lease too close, expired intent, draining, tenant scope, events workload → skipped before any write", async () => {
    const e = env();
    const near = claimFor({ leaseExpiresAt: new Date(Date.now() + 5_000).toISOString() });
    expect(await processClaim({ claim: near, claimedAt: Date.now() }, e.deps)).toEqual({ status: "SKIPPED", reason: "LEASE_OR_EXPIRY" });
    const expired = claimFor({ expiresAt: new Date(Date.now() - 1).toISOString() });
    expect(await processClaim({ claim: expired, claimedAt: Date.now() }, e.deps)).toEqual({ status: "SKIPPED", reason: "LEASE_OR_EXPIRY" });
    const tenant = claimFor({ scope: "TENANT", hasSealedPayload: false, content: { subject: "s", html: "h", text: "t" } });
    expect(await processClaim({ claim: tenant, claimedAt: Date.now() }, e.deps)).toEqual({ status: "SKIPPED", reason: "TENANT_BINDING_MISSING" });
    e.drain();
    expect(await processClaim({ claim: claimFor(), claimedAt: Date.now() }, e.deps)).toEqual({ status: "SKIPPED", reason: "DRAINING" });
    expect(e.attempts.attempts).toHaveLength(0);
    expect(e.sender.calls).toHaveLength(0);
  });

  it("payload refused (stale fence) → no attempt", async () => {
    const e = env();
    const claim = await e.claimOne();
    e.crm.payload = async () => {
      throw new CrmOperationError("CLAIM_SUPERSEDED", { retryable: false, status: 409 });
    };
    expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps)).toEqual({ status: "SKIPPED", reason: "PAYLOAD_UNAVAILABLE:CLAIM_SUPERSEDED" });
    expect(e.attempts.attempts).toHaveLength(0);
  });

  it("review M-3: the database fence refuses a stale claim → CLAIM_LOST, no send, no result, no report, no release", async () => {
    const e = env();
    const claim = await e.claimOne();
    // The worker stalls after the payload; its lease runs out and the CRM reclaims for generation 2.
    const payload = e.crm.payload.bind(e.crm);
    let newer: ClaimedWork | undefined;
    e.deps = {
      ...e.deps,
      crm: Object.assign(Object.create(e.crm), {
        payload: async (request: { claimId: string; generation: number }) => {
          const content = await payload(request);
          e.crm.intents.get(claim.intentRef)!.leaseExpiresAt = Date.now() - 1;
          [newer] = await e.crm.claim({ workload: "auth", batchSize: 1 });
          return content;
        },
      }),
    };
    expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps)).toEqual({ status: "SKIPPED", reason: "CLAIM_LOST" });
    expect(e.sender.calls).toHaveLength(0);
    expect(e.attempts.attempts).toHaveLength(0);
    expect(e.attempts.results).toHaveLength(0);
    expect(e.crm.reports).toHaveLength(0);
    expect(e.crm.releases).toHaveLength(0);
    expect(e.lines.join("\n")).toContain("attempt_claim_lost");
    // The newer claim owns the message and sends it exactly once (no UNKNOWN_ACCEPTANCE: nothing was open).
    expect(newer!.generation).toBe(2);
    expect(await processClaim({ claim: newer!, claimedAt: Date.now() }, { ...e.deps, crm: e.crm })).toMatchObject({ status: "SENT", outcome: "ACCEPTED" });
    expect(e.sender.calls).toHaveLength(1);
    expect(e.attempts.attemptsFor(claim.intentRef)).toBe(1);
    expect(e.crm.byStatus()).toEqual({ SENT: 1 });
  });

  it("review M-3: a stale generation, an expired lease and a non-SENDING row are all CLAIM_LOST", async () => {
    for (const spoil of ["generation", "lease", "status"] as const) {
      const e = env();
      const claim = await e.claimOne();
      const intent = e.crm.intents.get(claim.intentRef)!;
      const payload = e.crm.payload.bind(e.crm);
      e.deps = {
        ...e.deps,
        crm: Object.assign(Object.create(e.crm), {
          payload: async (request: { claimId: string; generation: number }) => {
            const content = await payload(request);
            if (spoil === "generation") intent.generation += 1;
            if (spoil === "lease") intent.leaseExpiresAt = Date.now() - 1;
            if (spoil === "status") intent.status = "QUEUED";
            return content;
          },
        }),
      };
      expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps), spoil).toEqual({ status: "SKIPPED", reason: "CLAIM_LOST" });
      expect(e.sender.calls, spoil).toHaveLength(0);
      expect(e.attempts.attempts, spoil).toHaveLength(0);
    }
  });

  it("review M-3: while the claim fence is unavailable the claim is released before any attempt row", async () => {
    for (const when of ["start", "beforeInsert"] as const) {
      const e = env();
      const claim = await e.claimOne();
      let ready = when === "beforeInsert";
      const payload = e.crm.payload.bind(e.crm);
      e.deps = {
        ...e.deps,
        attemptFenceReady: () => ready,
        crm: Object.assign(Object.create(e.crm), {
          payload: async (request: { claimId: string; generation: number }) => {
            const content = await payload(request);
            ready = false;
            return content;
          },
        }),
      };
      expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps), when).toEqual({ status: "SKIPPED", reason: "ATTEMPT_FENCE_UNAVAILABLE" });
      expect(e.crm.releases.map(r => r.reason), when).toEqual(["NOT_READY"]);
      expect(e.attempts.attempts, when).toHaveLength(0);
      expect(e.sender.calls, when).toHaveLength(0);
    }
  });

  it("slow provider call raises the SES acceptance alert", async () => {
    const e = env();
    let t = Date.now();
    e.deps = { ...e.deps, now: () => t };
    const accept = e.sender.behaviour;
    e.sender.behaviour = request => {
      t += 3_500; // the provider call takes 3.5 s on the pipeline's clock
      return accept(request);
    };
    const claim = await e.claimOne();
    await processClaim({ claim, claimedAt: t }, e.deps);
    expect(e.alerts).toContain("COMM_SES_ACCEPTANCE_SLOW");
  });
});

describe("claim release (WP-5): only before the attempt row, best effort", () => {
  const blocked = (reason: "QUOTA_EXHAUSTED" | "NO_SAFE_CAPACITY" | "REDIS_UNAVAILABLE" | "REBUILD_PENDING"): AcquireDecision => ({ kind: "blocked", reason, retryAfterMs: 5_000 });

  it("a limiter denial releases the claim exactly once: re-queued, budget unchanged, nothing written or sent", async () => {
    const e = env({ decisions: [blocked("QUOTA_EXHAUSTED")] });
    const claim = await e.claimOne("transactional");
    expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps)).toEqual({ status: "SKIPPED", reason: "RATE_BLOCKED:QUOTA_EXHAUSTED" });
    expect(e.crm.releases).toEqual([{ claimId: claim.claimId, generation: claim.generation, reason: "QUOTA_PAUSED" }]);
    const intent = e.crm.intents.get(claim.intentRef)!;
    expect([intent.status, intent.claimId, intent.attempts]).toEqual(["QUEUED", null, 0]);
    expect(e.attempts.attempts).toHaveLength(0);
    expect(e.sender.calls).toHaveLength(0);
    expect(e.lines.join("\n")).toContain("dispatch_released");
    // Claimable again at once, with the next generation.
    const [again] = await e.crm.claim({ workload: "transactional", batchSize: 1 });
    expect(again.generation).toBe(claim.generation + 1);
  });

  it("maps every pre-attempt stop to its release reason", async () => {
    const cases: Array<[AcquireDecision[], boolean, string, string]> = [
      [[blocked("NO_SAFE_CAPACITY")], false, "RATE_BLOCKED:NO_SAFE_CAPACITY", "SENDER_PAUSED"],
      [[blocked("REDIS_UNAVAILABLE")], false, "RATE_BLOCKED:REDIS_UNAVAILABLE", "NOT_READY"],
      [[blocked("REBUILD_PENDING")], false, "RATE_BLOCKED:REBUILD_PENDING", "NOT_READY"],
      [[{ kind: "wait", waitMs: 10 * 60_000 }], false, "RATE_WAIT_PAST_LEASE", "RATE_LIMITED"],
      [[], true, "DRAINING", "DRAINING"],
    ];
    for (const [decisions, drain, skipped, reason] of cases) {
      const e = env({ decisions });
      const claim = await e.claimOne();
      if (drain) e.drain();
      expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps), skipped).toEqual({ status: "SKIPPED", reason: skipped });
      expect(e.crm.releases.map(r => r.reason), skipped).toEqual([reason]);
      expect(e.crm.byStatus(), skipped).toEqual({ QUEUED: 1 });
      expect(e.attempts.attempts, skipped).toHaveLength(0);
    }
  });

  it("draining while waiting for the limiter releases the claim", async () => {
    const e = env({ decisions: [{ kind: "wait", waitMs: 100 }] });
    const claim = await e.claimOne();
    e.deps = { ...e.deps, sleep: async () => void e.drain() };
    expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps)).toEqual({ status: "SKIPPED", reason: "DRAINING" });
    expect(e.crm.releases.map(r => r.reason)).toEqual(["DRAINING"]);
  });

  it("a failed release is logged and falls back to the lease (no throw, the claim stays SENDING)", async () => {
    const e = env({ decisions: [blocked("QUOTA_EXHAUSTED")] });
    e.crm.failReleases = 1;
    const claim = await e.claimOne();
    expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps)).toEqual({ status: "SKIPPED", reason: "RATE_BLOCKED:QUOTA_EXHAUSTED" });
    expect(e.crm.releases).toHaveLength(1);
    expect(e.crm.byStatus()).toEqual({ SENDING: 1 });
    expect(e.lines.join("\n")).toMatch(/dispatch_release_failed.*CRM_UNAVAILABLE|CRM_UNAVAILABLE.*dispatch_release_failed/);
  });

  it("never releases once an attempt row was written or may have been (sent, unrecorded, insert error, duplicate, open attempt)", async () => {
    const happy = env();
    await processClaim({ claim: await happy.claimOne(), claimedAt: Date.now() }, happy.deps);

    const unknown = env();
    unknown.sender.behaviour = () => ({ outcome: "UNKNOWN_ACCEPTANCE", errorCode: "SES_REQUEST_TIMEOUT", networkCallMade: true });
    await processClaim({ claim: await unknown.claimOne(), claimedAt: Date.now() }, unknown.deps);

    const unrecorded = env();
    unrecorded.attempts.failInsertResult = 3;
    expect(await processClaim({ claim: await unrecorded.claimOne(), claimedAt: Date.now() }, unrecorded.deps)).toMatchObject({ status: "RESULT_UNRECORDED" });

    // The insert threw: it may still have committed, so the claim is kept.
    const insertError = env();
    insertError.attempts.failInsertAttempt = new Error("connection reset after commit?");
    expect(await processClaim({ claim: await insertError.claimOne(), claimedAt: Date.now() }, insertError.deps)).toEqual({ status: "SKIPPED", reason: "ATTEMPT_INSERT_FAILED" });

    const duplicate = env();
    const claim = await duplicate.claimOne();
    duplicate.attempts.findByClaim = async () => [];
    await Promise.all([processClaim({ claim, claimedAt: Date.now() }, duplicate.deps), processClaim({ claim, claimedAt: Date.now() }, duplicate.deps)]);

    const open = env();
    const openClaim = await open.claimOne();
    open.attempts.attempts.push({ id: "openattempt000000002", scope: "PLATFORM", targetId: openClaim.intentRef, tenantId: null, claimId: openClaim.claimId, claimGeneration: openClaim.generation, attemptNumber: 1, configurationSet: "set", correlationId: "c", startedAt: new Date() });
    expect(await processClaim({ claim: openClaim, claimedAt: Date.now() }, open.deps)).toMatchObject({ reason: "OPEN_ATTEMPT" });

    for (const e of [happy, unknown, unrecorded, insertError, duplicate, open]) expect(e.crm.releases).toEqual([]);
  });

  it("the fake CRM (like the real one) refuses a release once an attempt exists", async () => {
    const e = env();
    const claim = await e.claimOne();
    e.attempts.attempts.push({ id: "openattempt000000003", scope: "PLATFORM", targetId: claim.intentRef, tenantId: null, claimId: claim.claimId, claimGeneration: claim.generation, attemptNumber: 1, configurationSet: "set", correlationId: "c", startedAt: new Date() });
    await expect(e.crm.releaseClaim({ claimId: claim.claimId, generation: claim.generation, reason: "RATE_LIMITED" })).rejects.toMatchObject({ code: "UNKNOWN_ACCEPTANCE_OPEN" });
    expect(e.crm.byStatus()).toEqual({ SENDING: 1 });
  });
});

describe("normalizeOutcome", () => {
  it("fits 0172's checks and never turns an unproven acceptance into a resend", () => {
    expect(normalizeOutcome({ outcome: "ACCEPTED", providerMessageId: "abc", networkCallMade: true })).toEqual({ outcome: "ACCEPTED", providerMessageId: "abc", errorCode: null, retryAfterSeconds: null });
    expect(normalizeOutcome({ outcome: "ACCEPTED", networkCallMade: true }).outcome).toBe("UNKNOWN_ACCEPTANCE");
    expect(normalizeOutcome({ outcome: "TRANSIENT", errorCode: "SES_THROTTLED", retryAfterSeconds: 5, networkCallMade: true })).toEqual({ outcome: "TRANSIENT", providerMessageId: null, errorCode: "SES_THROTTLED", retryAfterSeconds: 5 });
    expect(normalizeOutcome({ outcome: "REJECTED", errorCode: "bad code", networkCallMade: true }).errorCode).toBe("PROVIDER_REJECTED");
    expect(normalizeOutcome({ outcome: "UNKNOWN_ACCEPTANCE", networkCallMade: true }).errorCode).toBe("UNKNOWN_ACCEPTANCE");
  });
});

describe("review fix 22 Dec 2026 (finding 3): temporary CRM or storage problems hand the claim back", () => {
  it("eligibility unavailable (CRM restarting, timeout, 5xx) → released with SENDER_PAUSED; no attempt spent", async () => {
    const e = env();
    const claim = await e.claimOne();
    e.crm.eligibility = async () => { throw new CrmOperationError("CRM_UNAVAILABLE", { retryable: true, status: 503 }); };
    expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps)).toEqual({ status: "SKIPPED", reason: "ELIGIBILITY_UNAVAILABLE:CRM_UNAVAILABLE" });
    expect(e.crm.releases).toEqual([{ claimId: claim.claimId, generation: claim.generation, reason: "SENDER_PAUSED" }]);
    expect(e.attempts.attempts).toHaveLength(0);
  });

  it("payload unavailable for a temporary reason (e.g. the snapshot store) → released", async () => {
    const e = env();
    const claim = await e.claimOne();
    e.crm.payload = async () => { throw new CrmOperationError("CRM_TIMEOUT", { retryable: true }); };
    expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps)).toMatchObject({ status: "SKIPPED", reason: "PAYLOAD_UNAVAILABLE:CRM_TIMEOUT" });
    expect(e.crm.releases.map(r => r.reason)).toEqual(["SENDER_PAUSED"]);
    expect(e.sender.calls).toHaveLength(0);
  });

  it("a refusal (the fence: CLAIM_SUPERSEDED) is never released", async () => {
    const e = env();
    const claim = await e.claimOne();
    e.crm.eligibility = async () => { throw new CrmOperationError("CLAIM_SUPERSEDED", { retryable: false, status: 409 }); };
    await processClaim({ claim, claimedAt: Date.now() }, e.deps);
    expect(e.crm.releases).toEqual([]);
  });

  it("the comm database can't be read for the open-attempt check → released (no attempt can exist yet)", async () => {
    const e = env();
    const claim = await e.claimOne();
    e.attempts.findByClaim = async () => { throw new Error("connection terminated"); };
    expect(await processClaim({ claim, claimedAt: Date.now() }, e.deps)).toEqual({ status: "SKIPPED", reason: "ATTEMPT_LOOKUP_FAILED" });
    expect(e.crm.releases.map(r => r.reason)).toEqual(["SENDER_PAUSED"]);
  });
});

