import { randomBytes } from "node:crypto";
import type { CommAttemptOutcome, CommClaimableWorkload, CommReleaseReason } from "../../../packages/communication-contracts/src/index";
import {
  CrmOperationError,
  type AttemptResultRow,
  type AttemptRow,
  type AttemptStore,
  type ClaimedWork,
  type CrmOperations,
  type DispatchSendRequest,
  type DispatchSendResult,
  type DispatchSender,
  type ExistingAttempt,
  type OutcomeReportBody,
} from "../../../apps/communications/src/dispatch/types";

// Fakes for the dispatcher tests and the performance harness. No network, no AWS, no CRM.

export const PROVIDER = Object.freeze({ provider: "SES" as const, account: "433464105528", region: "ap-south-1" });

let seq = 0;
export function claimFor(overrides: Partial<ClaimedWork> = {}): ClaimedWork {
  seq += 1;
  const now = Date.now();
  return {
    claimId: `claim_${seq}_${randomBytes(6).toString("hex")}`,
    generation: 1,
    leaseExpiresAt: new Date(now + 5 * 60_000).toISOString(),
    scope: "PLATFORM",
    intentRef: `intent_${seq}`,
    workload: "auth",
    channel: "EMAIL",
    recipient: "success@simulator.amazonses.com",
    sender: { from: "no-reply@auth.unnatify.com" },
    configurationSet: "unnatify-prod-platform-auth",
    correlation: { intentRef: `intent_${seq}`, attemptHint: 1 },
    expiresAt: new Date(now + 30 * 60_000).toISOString(),
    hasSealedPayload: true,
    ...overrides,
  };
}

export class MemoryAttemptStore implements AttemptStore {
  attempts: AttemptRow[] = [];
  results: AttemptResultRow[] = [];
  failInsertAttempt: Error | null = null;
  failInsertResult = 0;
  latencyMs = 0;
  /** Stand-in for the 0183 database claim fence: false → the insert is refused ("CLAIM_LOST"). */
  fence: ((row: AttemptRow) => boolean) | null = null;

  private async delay() {
    if (this.latencyMs) await new Promise(resolve => setTimeout(resolve, this.latencyMs));
  }

  async findByClaim(claimId: string, generation: number): Promise<ExistingAttempt[]> {
    await this.delay();
    return this.attempts
      .filter(a => a.claimId === claimId && a.claimGeneration === generation)
      .map(a => {
        const r = this.results.find(x => x.attemptId === a.id);
        return {
          attemptId: a.id,
          claimId: a.claimId,
          claimGeneration: a.claimGeneration,
          result: r ? { outcome: r.outcome, providerMessageId: r.providerMessageId, errorCode: r.errorCode, retryAfterSeconds: r.retryAfterSeconds } : null,
        };
      });
  }

  async insertAttempt(row: AttemptRow) {
    await this.delay();
    if (this.failInsertAttempt) throw this.failInsertAttempt;
    if (this.fence && !this.fence(row)) return "CLAIM_LOST" as const;
    if (this.attempts.some(a => a.claimId === row.claimId && a.claimGeneration === row.claimGeneration && a.attemptNumber === row.attemptNumber)) {
      return "DUPLICATE" as const;
    }
    this.attempts.push(row);
    return "INSERTED" as const;
  }

  async insertResult(row: AttemptResultRow) {
    await this.delay();
    if (this.failInsertResult > 0) {
      this.failInsertResult -= 1;
      throw Object.assign(new Error("db down"), { code: "57P01" });
    }
    if (this.results.some(r => r.attemptId === row.attemptId)) return "DUPLICATE" as const;
    this.results.push(row);
    return "INSERTED" as const;
  }

  async recentResults(since: Date, limit: number): Promise<OutcomeReportBody[]> {
    return this.results
      .filter(r => r.finishedAt >= since)
      .slice(0, limit)
      .map(r => {
        const a = this.attempts.find(x => x.id === r.attemptId)!;
        return {
          claimId: a.claimId,
          generation: a.claimGeneration,
          attemptId: r.attemptId,
          outcome: r.outcome,
          ...(r.providerMessageId ? { providerMessageId: r.providerMessageId } : {}),
          ...(r.errorCode ? { errorCode: r.errorCode } : {}),
        };
      });
  }

  /** Attempts per intent (the "no message sent twice" check). */
  attemptsFor(intentRef: string) {
    return this.attempts.filter(a => a.targetId === intentRef).length;
  }
}

export type SendBehaviour = (request: DispatchSendRequest) => Promise<DispatchSendResult> | DispatchSendResult;

export class FakeSender implements DispatchSender {
  calls: Array<{ request: DispatchSendRequest; startedAt: number; finishedAt: number }> = [];
  constructor(public behaviour: SendBehaviour = () => ({ outcome: "ACCEPTED", providerMessageId: `msg-${randomBytes(8).toString("hex")}`, networkCallMade: true })) {}

  async send(request: DispatchSendRequest): Promise<DispatchSendResult> {
    const startedAt = Date.now();
    try {
      return await this.behaviour(request);
    } finally {
      this.calls.push({ request, startedAt, finishedAt: Date.now() });
    }
  }

  sendsTo(intentRef: string) {
    return this.calls.filter(c => c.request.intentRef === intentRef).length;
  }
}

type Intent = {
  intentRef: string;
  workload: CommClaimableWorkload;
  createdAt: number;
  status: "QUEUED" | "SENDING" | "SENT" | "FAILED" | "UNKNOWN_ACCEPTANCE";
  claimId: string | null;
  generation: number;
  leaseExpiresAt: number;
  attempts: number;
  claimedAt: number | null;
  acceptedAt: number | null;
  tenant: string;
};

/**
 * A fake CRM with the claim/lease/fence and open-attempt rules of p1-2 Tasks P1-2.4/2.5, enough for
 * recovery and performance tests. It reads the service's attempt store for the open-attempt rule
 * (in production the CRM reads comm.attempt).
 */
export class FakeCrm implements CrmOperations {
  intents = new Map<string, Intent>();
  reports: OutcomeReportBody[] = [];
  claimCalls: Array<{ workload: CommClaimableWorkload; batchSize: number }> = [];
  failClaims = 0;
  failReports = 0;
  failReleases = 0;
  releases: Array<{ claimId: string; generation: number; reason: CommReleaseReason }> = [];
  ineligible = new Set<string>();
  leaseMs = 5 * 60_000;
  latencyMs = 0;
  private counter = 0;

  constructor(private readonly attempts: MemoryAttemptStore, private readonly now: () => number = () => Date.now()) {
    // The attempt store refuses a stale claim like the 0183 database fence (unless a test set its own).
    attempts.fence ??= row => this.dbFence(row);
  }

  /** The 0183 database claim fence on this fake's state: SENDING, same claim and generation, lease not passed. */
  dbFence(row: AttemptRow): boolean {
    const intent = this.intents.get(row.targetId);
    return !!intent && intent.status === "SENDING" && intent.claimId === row.claimId && intent.generation === row.claimGeneration && intent.leaseExpiresAt > this.now();
  }

  private async delay() {
    if (this.latencyMs) await new Promise(resolve => setTimeout(resolve, this.latencyMs));
  }

  add(workload: CommClaimableWorkload, count = 1, tenant = "t1"): string[] {
    const refs: string[] = [];
    for (let i = 0; i < count; i += 1) {
      this.counter += 1;
      const intentRef = `${workload}_${this.counter}`;
      this.intents.set(intentRef, { intentRef, workload, createdAt: this.now(), status: "QUEUED", claimId: null, generation: 0, leaseExpiresAt: 0, attempts: 0, claimedAt: null, acceptedAt: null, tenant });
      refs.push(intentRef);
    }
    return refs;
  }

  async claim(request: { workload: CommClaimableWorkload; batchSize: number }): Promise<ClaimedWork[]> {
    this.claimCalls.push(request);
    await this.delay();
    if (this.failClaims > 0) {
      this.failClaims -= 1;
      throw new CrmOperationError("CRM_UNAVAILABLE", { retryable: true, status: 503 });
    }
    const t = this.now();
    // Expired leases return to the pool; open attempt → UNKNOWN_ACCEPTANCE (never claimed again).
    const due: Intent[] = [];
    for (const intent of this.intents.values()) {
      if (intent.workload !== request.workload) continue;
      if (intent.status === "SENDING" && intent.leaseExpiresAt <= t) {
        const open = this.attempts.attempts.some(a => a.claimId === intent.claimId && a.claimGeneration === intent.generation && !this.attempts.results.some(r => r.attemptId === a.id));
        const result = this.attempts.attempts
          .filter(a => a.claimId === intent.claimId && a.claimGeneration === intent.generation)
          .map(a => this.attempts.results.find(r => r.attemptId === a.id))
          .find(Boolean);
        if (open) {
          intent.status = "UNKNOWN_ACCEPTANCE";
          continue;
        }
        if (result) {
          this.apply(intent, result.outcome);
          continue;
        }
        intent.status = "QUEUED";
      }
      if (intent.status === "QUEUED") due.push(intent);
    }
    // Fair across tenants: round-robin by rank.
    const byTenant = new Map<string, Intent[]>();
    for (const intent of due.sort((a, b) => a.createdAt - b.createdAt)) {
      byTenant.set(intent.tenant, [...(byTenant.get(intent.tenant) ?? []), intent]);
    }
    const picked: Intent[] = [];
    for (let rank = 0; picked.length < request.batchSize; rank += 1) {
      let any = false;
      for (const list of byTenant.values()) {
        if (list[rank] && picked.length < request.batchSize) {
          picked.push(list[rank]);
          any = true;
        }
      }
      if (!any) break;
    }
    return picked.map(intent => {
      intent.status = "SENDING";
      intent.generation += 1;
      intent.claimId = `c_${intent.intentRef}_${intent.generation}_${randomBytes(4).toString("hex")}`;
      intent.leaseExpiresAt = t + this.leaseMs;
      intent.attempts += 1;
      intent.claimedAt = t;
      return claimFor({
        claimId: intent.claimId,
        generation: intent.generation,
        leaseExpiresAt: new Date(intent.leaseExpiresAt).toISOString(),
        intentRef: intent.intentRef,
        workload: intent.workload,
        correlation: { intentRef: intent.intentRef, attemptHint: intent.attempts },
        expiresAt: new Date(t + 3_600_000).toISOString(),
      });
    });
  }

  private fence(claimId: string, generation: number): Intent {
    const intent = [...this.intents.values()].find(i => i.claimId === claimId);
    if (!intent) throw new CrmOperationError("CLAIM_NOT_FOUND", { retryable: false, status: 404 });
    if (intent.generation !== generation) throw new CrmOperationError("CLAIM_SUPERSEDED", { retryable: false, status: 409 });
    if (intent.status !== "SENDING" || intent.leaseExpiresAt <= this.now()) throw new CrmOperationError("CLAIM_EXPIRED", { retryable: false, status: 409 });
    return intent;
  }

  async eligibility(request: { claimId: string; generation: number }) {
    await this.delay();
    try {
      const intent = this.fence(request.claimId, request.generation);
      if (this.ineligible.has(intent.intentRef)) return { ok: false as const, errorCode: "RECIPIENT_SUPPRESSED" };
      return { ok: true as const };
    } catch (error) {
      return { ok: false as const, errorCode: (error as CrmOperationError).code };
    }
  }

  async payload(request: { claimId: string; generation: number }) {
    await this.delay();
    this.fence(request.claimId, request.generation);
    return { subject: "Reset your password", html: "<p>link</p>", text: "link" };
  }

  private apply(intent: Intent, outcome: CommAttemptOutcome) {
    if (outcome === "ACCEPTED") {
      intent.status = "SENT";
      intent.acceptedAt = this.now();
    } else if (outcome === "REJECTED") intent.status = "FAILED";
    else if (outcome === "TRANSIENT") intent.status = "QUEUED";
    else intent.status = "UNKNOWN_ACCEPTANCE";
  }

  async reportOutcome(report: OutcomeReportBody) {
    await this.delay();
    if (this.failReports > 0) {
      this.failReports -= 1;
      throw new CrmOperationError("CRM_UNAVAILABLE", { retryable: true, status: 503 });
    }
    // The CRM trusts the recorded result row, not the body.
    const result = this.attempts.results.find(r => r.attemptId === report.attemptId);
    if (!result || result.outcome !== report.outcome) throw new CrmOperationError("OUTCOME_EVIDENCE_MISSING", { retryable: false, status: 409 });
    const intent = [...this.intents.values()].find(i => i.claimId === report.claimId);
    if (!intent || intent.generation !== report.generation) throw new CrmOperationError("CLAIM_SUPERSEDED", { retryable: false, status: 409 });
    if (this.reports.some(r => r.attemptId === report.attemptId)) return;
    this.reports.push(report);
    if (intent.status === "SENDING") this.apply(intent, report.outcome);
  }

  /** WP-5 release: fence, refused once any attempt exists for the claim generation, budget given back. */
  async releaseClaim(request: { claimId: string; generation: number; reason: CommReleaseReason }) {
    this.releases.push(request);
    await this.delay();
    if (this.failReleases > 0) {
      this.failReleases -= 1;
      throw new CrmOperationError("CRM_UNAVAILABLE", { retryable: true, status: 503 });
    }
    const intent = this.fence(request.claimId, request.generation);
    const own = this.attempts.attempts.filter(a => a.claimId === request.claimId && a.claimGeneration === request.generation);
    if (own.some(a => !this.attempts.results.some(r => r.attemptId === a.id))) throw new CrmOperationError("UNKNOWN_ACCEPTANCE_OPEN", { retryable: false, status: 409 });
    if (own.length) throw new CrmOperationError("ATTEMPT_RECORDED", { retryable: false, status: 409 });
    intent.status = "QUEUED";
    intent.claimId = null;
    intent.leaseExpiresAt = 0;
    intent.attempts = Math.max(0, intent.attempts - 1);
    return { released: true, status: "QUEUED" };
  }

  byStatus() {
    const out: Record<string, number> = {};
    for (const intent of this.intents.values()) out[intent.status] = (out[intent.status] ?? 0) + 1;
    return out;
  }
}
