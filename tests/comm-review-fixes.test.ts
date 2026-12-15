import { beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeRecipientForHash } from "@/lib/server/comm-suppression";
import {
  COMM_UNKNOWN_MANUAL_EXPIRY_MARGIN_SECONDS,
  isOpenAttempt,
  isUnresolvedAttempt,
  readCommOperationSettings,
  type CommAttemptEvidence,
} from "@/lib/server/comm-operation-support";
import { applyEvidence, decideFromEvidence, isPossibleDoubleSend, type PlatformRow } from "@/lib/server/comm-rows";
import { isPlatformRecipientSuppressed, normalizePlatformRecipient, platformAddressHash } from "@/lib/server/comm-intents";
import { checkCommEligibility, fetchCommPayload, releaseCommClaim } from "@/lib/server/comm-claims";
import { expireCommIntents, reconcileCommAttempts } from "@/lib/server/comm-intent-jobs";

// Review fixes of the Communications P1 CRM review (docs/communications-p1/reports/P1-CRM-REVIEW.md
// and REVIEW-FIXES-REPORT.md): RELEASE-1, I-1 (jobs part), M-2, M-5, M-6, M-8. A scripted owner
// connection stands in for PostgreSQL; the real locks and SQL are proven natively by
// scripts/comm-operations-check.ts and tests/comm-projection-native.test.ts.

type Call = { sql: string; params: unknown[] };
const db = vi.hoisted(() => ({
  calls: [] as Call[],
  row: null as Record<string, unknown> | null,
  attempts: [] as Record<string, unknown>[],
  logs: [] as Array<{ level: string; msg: string; fields: Record<string, unknown> }>,
}));

vi.mock("@/lib/server/logger", () => ({
  logEvent: (level: string, msg: string, fields: Record<string, unknown> = {}) => void db.logs.push({ level, msg, fields }),
}));

function scripted(sql: string, params: unknown[] = []) {
  db.calls.push({ sql, params });
  if (sql === "commit") return { command: "COMMIT", rows: [], rowCount: 0 };
  if (/^(begin|rollback)$/.test(sql)) return { command: sql.toUpperCase(), rows: [], rowCount: 0 };
  if (sql.includes(`from "PlatformMessageIntent" where "claimId" = $1`)) return { rows: db.row ? [db.row] : [], rowCount: db.row ? 1 : 0 };
  if (sql.includes("from comm.attempt a")) return { rows: db.attempts, rowCount: db.attempts.length };
  if (sql.startsWith(`update "PlatformMessageIntent" set`)) {
    return { rows: [{ status: params[0], claimId: db.row?.claimId ?? null, generation: db.row?.generation ?? 1, leaseExpiresAt: null, attempts: db.row?.attempts ?? 1 }], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
}

vi.mock("@/lib/db/pool", () => ({
  getPool: () => ({
    query: async (sql: string, params: unknown[] = []) => scripted(sql, params),
    connect: async () => ({ release: () => undefined, query: async (sql: string, params: unknown[] = []) => scripted(sql, params) }),
  }),
}));

const CLAIM = "pc_abcdefghijklmnopqrstuvwx";
const OLD_CLAIM = "pc_olderolderolderolder00";
const DB_NOW = new Date("2026-12-13T10:00:00.000Z");
const settings = readCommOperationSettings({});

function platformRow(over: Record<string, unknown> = {}): PlatformRow {
  return {
    id: "intent-1", status: "SENDING", attempts: 1, claimId: CLAIM, generation: 2, leaseExpiresAt: new Date(DB_NOW.getTime() + 240_000),
    expiresAt: new Date(DB_NOW.getTime() + 3_600_000), recipient: "person@example.com", category: "AUTHENTICATION", purpose: "AUTH_PASSWORD_RESET",
    subjectUserId: "u-1", route: "SES", hasPayload: true, payloadConsumedAt: null, acceptedAt: null, providerMessageId: null, needsManualDecision: false,
    dbNow: DB_NOW, scope: "PLATFORM", tenantId: null, ...over,
  } as PlatformRow;
}

function evidence(over: Partial<CommAttemptEvidence> = {}): CommAttemptEvidence {
  return {
    attemptId: "att_1", scope: "PLATFORM", tenantId: null, outboxId: null, platformIntentId: "intent-1", claimId: CLAIM, claimGeneration: 2, attemptNumber: 1,
    outcome: "ACCEPTED", providerMessageId: "0109-m1", errorCode: null, retryAfterSeconds: null, finishedAt: DB_NOW, ...over,
  };
}

/** A stalled generation-1 worker recorded UNKNOWN_ACCEPTANCE after the reclaim (generation 2). */
const recordedUnknownFromEarlierGeneration = () => evidence({ attemptId: "att_old", claimId: OLD_CLAIM, claimGeneration: 1, outcome: "UNKNOWN_ACCEPTANCE", providerMessageId: null, errorCode: "SES_SERVICE_ERROR" });
const updates = () => db.calls.filter(call => call.sql.startsWith("update"));

beforeEach(() => {
  db.calls = [];
  db.row = platformRow();
  db.attempts = [];
  db.logs = [];
});

describe("RELEASE-1: a recorded UNKNOWN_ACCEPTANCE counts as an open attempt", () => {
  it("isUnresolvedAttempt: open or recorded UNKNOWN_ACCEPTANCE; every other recorded outcome is settled", () => {
    expect(isUnresolvedAttempt(evidence({ outcome: null }))).toBe(true);
    expect(isUnresolvedAttempt(evidence({ outcome: "UNKNOWN_ACCEPTANCE" }))).toBe(true);
    for (const outcome of ["ACCEPTED", "REJECTED", "TRANSIENT"] as const) expect(isUnresolvedAttempt(evidence({ outcome }))).toBe(false);
    // The plain open-attempt test is unchanged (the outcome operation still distinguishes the two).
    expect(isOpenAttempt(evidence({ outcome: "UNKNOWN_ACCEPTANCE" }))).toBe(false);
  });

  it("eligibility of the newer claim: UNKNOWN_ACCEPTANCE_OPEN and the message becomes UNKNOWN_ACCEPTANCE", async () => {
    db.attempts = [recordedUnknownFromEarlierGeneration()];
    expect(await checkCommEligibility({ contractVersion: 1, claimId: CLAIM, generation: 2 }, { settings }))
      .toEqual({ ok: true, value: { contractVersion: 1, ok: false, errorCode: "UNKNOWN_ACCEPTANCE_OPEN" } });
    expect(updates()).toHaveLength(1);
    expect(updates()[0].params[0]).toBe("UNKNOWN_ACCEPTANCE");
    expect(updates()[0].params).toContain("UNKNOWN_ACCEPTANCE_OPEN");
  });

  it("payload of the newer claim is refused and nothing is opened", async () => {
    db.attempts = [recordedUnknownFromEarlierGeneration()];
    expect(await fetchCommPayload({ contractVersion: 1, claimId: CLAIM, generation: 2 }, { settings })).toEqual({ ok: false, code: "UNKNOWN_ACCEPTANCE_OPEN", httpStatus: 409 });
    expect(db.calls.some(call => call.sql.includes(`select "sealedPayload"`))).toBe(false);
    expect(updates()[0].params[0]).toBe("UNKNOWN_ACCEPTANCE");
  });

  it("release of the newer claim is refused and the message is never re-queued", async () => {
    db.attempts = [recordedUnknownFromEarlierGeneration()];
    expect(await releaseCommClaim({ contractVersion: 1, claimId: CLAIM, generation: 2, reason: "RATE_LIMITED" }, { settings })).toEqual({ ok: false, code: "UNKNOWN_ACCEPTANCE_OPEN", httpStatus: 409 });
    expect(updates().map(call => call.params[0])).toEqual(["UNKNOWN_ACCEPTANCE"]);
  });

  it("release: this claim's own recorded UNKNOWN_ACCEPTANCE refuses like an open attempt, row unchanged", async () => {
    db.attempts = [evidence({ outcome: "UNKNOWN_ACCEPTANCE", providerMessageId: null, errorCode: "SES_SERVICE_ERROR" })];
    expect(await releaseCommClaim({ contractVersion: 1, claimId: CLAIM, generation: 2, reason: "DRAINING" }, { settings })).toEqual({ ok: false, code: "UNKNOWN_ACCEPTANCE_OPEN", httpStatus: 409 });
    expect(updates()).toHaveLength(0);
  });

  it("outcome: a non-acceptance report while another attempt recorded UNKNOWN_ACCEPTANCE holds the message as UNKNOWN_ACCEPTANCE (never re-queued)", () => {
    const row = { status: "SENDING" as const, claimId: CLAIM, generation: 2, attempts: 2, expiresAt: new Date(DB_NOW.getTime() + 3_600_000), providerMessageId: null, dbNow: DB_NOW };
    const transient = evidence({ attemptId: "att_new", outcome: "TRANSIENT", providerMessageId: null, errorCode: "SES_THROTTLED" });
    expect(decideFromEvidence(row, transient, [recordedUnknownFromEarlierGeneration(), transient])).toMatchObject({ kind: "APPLY", status: "UNKNOWN_ACCEPTANCE", errorCode: "UNKNOWN_ACCEPTANCE_OPEN" });
    const rejected = evidence({ attemptId: "att_new", outcome: "REJECTED", providerMessageId: null, errorCode: "SES_MESSAGE_REJECTED" });
    expect(decideFromEvidence(row, rejected, [recordedUnknownFromEarlierGeneration(), rejected])).toMatchObject({ kind: "APPLY", status: "UNKNOWN_ACCEPTANCE" });
  });

  it("an earlier generation's recorded TRANSIENT or REJECTED does not block the newer claim", async () => {
    db.attempts = [evidence({ attemptId: "att_old", claimId: OLD_CLAIM, claimGeneration: 1, outcome: "TRANSIENT", providerMessageId: null, errorCode: "SES_THROTTLED" })];
    const answer = await checkCommEligibility({ contractVersion: 1, claimId: CLAIM, generation: 2 }, { settings });
    expect(answer.ok && answer.value.errorCode).not.toBe("UNKNOWN_ACCEPTANCE_OPEN");
  });
});

describe("M-6: an SMTP-sent intent never takes an SES acceptance as a no-op", () => {
  it("SENT + route SMTP + ACCEPTED -> CONFLICT; SES route unchanged", () => {
    const sent = { status: "SENT" as const, claimId: CLAIM, generation: 2, attempts: 1, expiresAt: null, providerMessageId: null, dbNow: DB_NOW };
    expect(decideFromEvidence({ ...sent, route: "SMTP" }, evidence(), [evidence()])).toEqual({ kind: "CONFLICT", status: "SENT" });
    expect(decideFromEvidence({ ...sent, route: "SES" }, evidence(), [evidence()])).toEqual({ kind: "DUPLICATE", status: "SENT", fillProviderMessageId: "0109-m1" });
  });
});

describe("M-5: evidence of a possible double send leaves a signal", () => {
  it("isPossibleDoubleSend", () => {
    const sent = { status: "SENT" as const, providerMessageId: "0109-m1" };
    expect(isPossibleDoubleSend(sent, evidence({ providerMessageId: "0109-other" }), [])).toBe(true);
    expect(isPossibleDoubleSend(sent, evidence(), [])).toBe(false);
    expect(isPossibleDoubleSend({ status: "SENT", providerMessageId: null, route: "SMTP" }, evidence(), [])).toBe(true);
    const unknown = evidence({ attemptId: "att_2", outcome: "UNKNOWN_ACCEPTANCE", providerMessageId: null, errorCode: "SES_X" });
    expect(isPossibleDoubleSend(sent, unknown, [unknown])).toBe(false);
    expect(isPossibleDoubleSend(sent, unknown, [evidence(), unknown])).toBe(true);
    expect(isPossibleDoubleSend(sent, evidence({ outcome: "TRANSIENT", providerMessageId: null, errorCode: "SES_X" }), [evidence()])).toBe(false);
    expect(isPossibleDoubleSend({ status: "FAILED", providerMessageId: null }, evidence(), [])).toBe(false);
  });

  it("OUTCOME_CONFLICT with another provider id: warn log with ids/codes only and the intent flagged needsManualDecision", async () => {
    const tx = { query: vi.fn(async (sql: string, params: unknown[]) => scripted(sql, params)) };
    const row = platformRow({ status: "SENT", providerMessageId: "0109-m1", recipient: "secret-person@example.com" });
    const second = evidence({ attemptId: "att_2", providerMessageId: "0109-second" });
    const result = await applyEvidence(tx as never, row, second, [evidence(), second]);
    expect(result).toMatchObject({ decision: { kind: "CONFLICT" }, applied: false, status: "SENT" });
    const flag = tx.query.mock.calls.find(([sql]) => sql.startsWith(`update "PlatformMessageIntent" set`));
    expect(flag?.[0]).toContain(`"needsManualDecision" = $`);
    expect(flag?.[1]).toContain(true);
    expect(db.logs).toEqual([{ level: "warn", msg: "comm_outcome_conflict", fields: {
      scope: "PLATFORM", messageId: "intent-1", attemptId: "att_2", claimGeneration: 2, rowStatus: "SENT", outcome: "ACCEPTED", errorCode: null,
      possibleDoubleSend: true, flaggedForManualDecision: true,
    } }]);
    expect(JSON.stringify(db.logs)).not.toContain("secret-person");
  });

  it("a late non-acceptance report for a SENT message: logged, not flagged; acceptance after close: logged", async () => {
    const tx = { query: vi.fn(async (sql: string, params: unknown[]) => scripted(sql, params)) };
    const transient = evidence({ outcome: "TRANSIENT", providerMessageId: null, errorCode: "SES_THROTTLED" });
    await applyEvidence(tx as never, platformRow({ status: "SENT", providerMessageId: "0109-m1" }), transient, [transient]);
    await applyEvidence(tx as never, platformRow({ status: "FAILED" }), evidence(), [evidence()]);
    expect(tx.query.mock.calls.some(([sql]) => sql.startsWith("update"))).toBe(false);
    expect(db.logs.map(line => [line.msg, line.fields.possibleDoubleSend])).toEqual([["comm_outcome_conflict", false], ["comm_outcome_accepted_after_close", false]]);
  });
});

describe("M-2: one normalization for every suppression check and write", () => {
  it("the producer's key equals the suppression writer's for IDN domains and a trailing dot", () => {
    const writer = (address: string) => normalizeRecipientForHash(address)!.hash;
    expect(platformAddressHash("user@bücher.de")).toBe(writer("user@xn--bcher-kva.de"));
    expect(platformAddressHash("user@bücher.de")).toBe(writer("USER@Bücher.DE"));
    expect(platformAddressHash("user@example.com.")).toBe(writer("user@example.com"));
    expect(platformAddressHash("person@example.com")).toBe(writer("person@example.com"));
  });

  it("the stored recipient stays lower-case/trimmed (0176 compares it with the user's email); unkeyable addresses are refused", () => {
    expect(normalizePlatformRecipient("  User@Bücher.DE ")).toBe("user@bücher.de");
    expect(normalizePlatformRecipient("user@localhost")).toBeNull();
    expect(normalizePlatformRecipient("Name <a@b.c>")).toBeNull();
  });

  it("the claim-time check queries the shared hash", async () => {
    const client = { query: vi.fn(async () => ({ rows: [{}], rowCount: 1 })) };
    expect(await isPlatformRecipientSuppressed(client as never, "user@bücher.de.")).toBe(true);
    expect((client.query.mock.calls[0] as unknown[])[1]).toEqual([normalizeRecipientForHash("user@xn--bcher-kva.de")!.hash]);
  });
});

describe("I-1 / M-8: UNKNOWN_ACCEPTANCE is surfaced before (or at) expiry, from verified evidence only", () => {
  it("expiry flags a row that expires while UNKNOWN_ACCEPTANCE (never silently EXPIRED)", async () => {
    await expireCommIntents({ settings, limit: 10 });
    const expiry = db.calls.find(call => call.sql.includes(`set status = 'EXPIRED'`))!;
    expect(expiry.sql).toContain(`"needsManualDecision" = case when i.status = 'UNKNOWN_ACCEPTANCE' then true else i."needsManualDecision" end`);
    expect(expiry.sql).toContain(`then 'UNKNOWN_ACCEPTANCE_EXPIRED'`);
  });

  it("ageing: COMM_UNKNOWN_MANUAL_AFTER or expiry within the margin; only projection-verified or attempt-matched events count", async () => {
    await reconcileCommAttempts({ settings, limit: 10 });
    const ageing = db.calls.find(call => call.sql.includes(`set "needsManualDecision" = true`))!;
    expect(ageing.sql).toMatch(/"updatedAt" <= coalesce\(\$1::timestamptz, clock_timestamp\(\)\) - make_interval\(secs => \$2::int\)\s+or i\."expiresAt" <= coalesce\(\$1::timestamptz, clock_timestamp\(\)\) \+ make_interval\(secs => \$4::int\)/);
    expect(ageing.params).toEqual([null, 86_400, 10, COMM_UNKNOWN_MANUAL_EXPIRY_MARGIN_SECONDS]);
    expect(ageing.sql).toContain(`p.status in ('PROJECTED', 'IGNORED_SIMULATOR')`);
    expect(ageing.sql).not.toContain("crm_intent");
    expect(ageing.sql).toContain(`join comm.provider_event_inbox e on e."providerMessageId" = r."providerMessageId"`);
  });
});
