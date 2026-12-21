import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Review P2-P3 fixes (docs/communications-p2/reports/P2-P3-REVIEW-FIXES-REPORT.md): unit tests on scripted
// connections. The real locks, both ENFORCE_TENANT_RLS modes and the restricted login WITHOUT the comm
// reader grant are proven natively by the four end-to-end scripts and comm-two-tenant-isolation-check.ts.

type Call = { pool: "owner" | "runtime" | "ownerTx"; sql: string; params: unknown[] };
const db = vi.hoisted(() => ({
  calls: [] as Array<{ pool: string; sql: string; params: unknown[] }>,
  tenantRow: null as Record<string, unknown> | null,
  attempts: [] as Record<string, unknown>[],
  reservationState: "HELD" as string | null,
  due: [] as Array<{ id: string; tenantId: string }>,
  staleDue: [] as Array<{ id: string; tenantId: string }>,
}));

function respond(pool: string, sql: string, params: unknown[] = []) {
  db.calls.push({ pool, sql, params });
  if (sql === "commit") return { command: "COMMIT", rows: [] };
  if (/^(begin|rollback)$/.test(sql)) return { command: sql.toUpperCase(), rows: [] };
  if (sql.startsWith("select set_config")) return { rows: [] };
  if (pool === "runtime" && sql.includes("comm.")) throw Object.assign(new Error("permission denied for schema comm"), { code: "42501" });
  if (sql.includes(`from "CommunicationOutbox" where dispatcher = 'COMM_SERVICE' and status = 'SENDING' and "claimId" = $1`)) {
    return { rows: db.tenantRow ? [{ id: db.tenantRow.id, tenantId: db.tenantRow.tenantId }] : [] };
  }
  if (sql.includes(`from "CommunicationOutbox"`) && sql.includes("for no key update")) return { rows: db.tenantRow ? [db.tenantRow] : [] };
  if (sql.includes("from comm.attempt a")) return { rows: db.attempts };
  if (sql.startsWith(`update "CommunicationOutbox"`)) {
    return { rows: [{ status: params[0], claimId: null, generation: db.tenantRow?.generation ?? 1, leaseExpiresAt: null, attempts: 0 }] };
  }
  if (sql.includes(`from "CommunicationCreditReservation" where "tenantId" = $1 and "intentRef" = $2`)) return { rows: db.reservationState ? [{ state: db.reservationState }] : [] };
  if (sql.includes(`update "PlatformMessageIntent" i`)) return { rows: [] };
  if (sql.includes(`from "PlatformMessageIntent"`) && sql.includes(`status = 'SENDING'`)) return { rows: [] };
  if (sql.includes(`select id, "tenantId" from "CommunicationOutbox"`) && sql.includes(`status = 'SENDING'`) && sql.includes(`"leaseExpiresAt" <=`)) return { rows: db.staleDue };
  if (sql.includes(`select id, "tenantId" from "CommunicationOutbox"`) && sql.includes(`"expiresAt" <=`)) return { rows: db.due };
  throw new Error(`unexpected SQL (${pool}): ${sql.slice(0, 90)}`);
}

vi.mock("@/lib/db/pool", () => ({
  getPool: () => ({
    query: async (sql: string, params?: unknown[]) => respond("owner", sql, params),
    connect: async () => ({ release: () => undefined, query: async (sql: string, params?: unknown[]) => respond("ownerTx", sql, params) }),
  }),
  getRuntimePool: () => ({
    connect: async () => ({ release: () => undefined, query: async (sql: string, params?: unknown[]) => respond("runtime", sql, params) }),
  }),
}));
vi.mock("@/lib/db/runtime-role", () => ({ assertRestrictedRuntimeRole: async () => undefined }));
const credits = vi.hoisted(() => ({
  captureCredits: vi.fn(async () => ({})),
  releaseCredits: vi.fn(async () => ({})),
  holdCredits: vi.fn(async () => ({})),
  resolveHold: vi.fn(async () => ({})),
  reserveCredits: vi.fn(),
  reserveCreditsBulk: vi.fn(),
}));
vi.mock("@/lib/server/comm-credits", () => credits);

import { releaseCommClaim } from "@/lib/server/comm-claims";
import { readCommOperationSettings, tenantEvidenceReader } from "@/lib/server/comm-operation-support";
import { applyEvidence, writeRow, type TenantRow } from "@/lib/server/comm-rows";
import { expireCommIntents } from "@/lib/server/comm-intent-jobs";
import { commReadableProbeSql } from "@/lib/server/comm-readable";
import {
  createSendIntent,
  recipientMatchesRecordEmail,
  SEND_INTENT_KEY_NAMESPACES,
  SEND_INTENT_STATUS,
  SendIntentError,
  storedIntentIdempotencyKey,
} from "@/lib/server/comm-send-intent";
import { routedLegacyIdempotencyKey, sendLegacyEmailThroughCommunications } from "@/lib/server/comm-email-routing-send";
import { routedTiming } from "@/lib/server/communications";
import { recipientCanUndoUnsubscribe, RECIPIENT_UNSUBSCRIBE_SOURCES } from "@/lib/server/comm-preferences";
import { creditsUsedByRunFamily, lockRunBudgetFamily } from "@/lib/server/communication-campaign-followups";
import { ENGAGEMENT_SETTLE_SECONDS_DEFAULT } from "@/lib/server/automation-engagement";
import { LINK_BURST_SECONDS } from "@/lib/communication-analytics/automation";

const CLAIM = "tc_abcdefghijklmnopqrstuvwx";
const DB_NOW = new Date("2026-12-14T10:00:00.000Z");
const settings = readCommOperationSettings({ COMM_TENANT_DISPATCH_ENABLED: "true" });

function tenantRow(over: Record<string, unknown> = {}): TenantRow {
  return {
    scope: "TENANT", id: "o1", tenantId: "t1", status: "SENDING", attempts: 1, claimId: CLAIM, generation: 2,
    leaseExpiresAt: new Date(DB_NOW.getTime() + 240_000), expiresAt: new Date(DB_NOW.getTime() + 3_600_000), recipient: "a@example.org",
    category: "BUSINESS_COMMUNICATION", acceptedAt: null, providerMessageId: null, dbNow: DB_NOW, channel: "EMAIL", subject: null, body: "", payload: null,
    senderIdentityId: "s1", entityType: null, entityId: null, entryPoint: "INDIVIDUAL", actorKind: "USER", createdBy: "u1", snapshotId: "snap_0123456789abcdef",
    contentSha256: "a".repeat(64), sendingDomainId: "d1", consentPurposeKey: "business_updates", creditReservationId: null, templateId: null,
    needsManualDecision: false, error: null, payloadHandedOutAt: null, ...over,
  } as TenantRow;
}

const envBefore = { rls: process.env.ENFORCE_TENANT_RLS, url: process.env.TENANT_DATABASE_URL };
beforeEach(() => {
  db.calls = [];
  db.tenantRow = tenantRow();
  db.attempts = [];
  db.reservationState = "HELD";
  db.due = [];
  db.staleDue = [];
  for (const fn of Object.values(credits)) fn.mockClear();
});
afterEach(() => {
  process.env.ENFORCE_TENANT_RLS = envBefore.rls;
  process.env.TENANT_DATABASE_URL = envBefore.url;
  if (envBefore.rls === undefined) delete process.env.ENFORCE_TENANT_RLS;
  if (envBefore.url === undefined) delete process.env.TENANT_DATABASE_URL;
});

const release = () => releaseCommClaim({ contractVersion: 1, claimId: CLAIM, generation: 2, reason: "RATE_LIMITED" }, { settings });
const commReads = () => db.calls.filter(call => call.sql.includes("comm."));

describe("I-1: tenant comm.* reads stay on the CRM owner pool (G-W1)", () => {
  it("ENFORCE_TENANT_RLS=true: the row is locked and written on the restricted login, the attempt evidence is read on the owner pool", async () => {
    process.env.ENFORCE_TENANT_RLS = "true";
    process.env.TENANT_DATABASE_URL = "postgresql://restricted@127.0.0.1:1/x";
    const result = await release();
    expect(result).toMatchObject({ ok: true, value: { released: true, status: "QUEUED" } });
    expect(commReads().length).toBeGreaterThan(0);
    expect(commReads().every(call => call.pool === "owner")).toBe(true);
    // The tenant row's own lock and write are on the restricted transaction, and the lock comes BEFORE the evidence read.
    const lockAt = db.calls.findIndex(call => call.pool === "runtime" && call.sql.includes("for no key update"));
    const evidenceAt = db.calls.findIndex(call => call.sql.includes("from comm.attempt a"));
    const writeAt = db.calls.findIndex(call => call.pool === "runtime" && call.sql.startsWith(`update "CommunicationOutbox"`));
    expect(lockAt).toBeGreaterThan(-1);
    expect(evidenceAt).toBeGreaterThan(lockAt);
    expect(writeAt).toBeGreaterThan(evidenceAt);
  });

  it("ENFORCE_TENANT_RLS off: the tenant transaction is already the owner login, so evidence is read on it (no second connection)", async () => {
    delete process.env.ENFORCE_TENANT_RLS;
    expect(await release()).toMatchObject({ ok: true });
    expect(commReads().every(call => call.pool === "ownerTx")).toBe(true);
    expect(db.calls.some(call => call.pool === "runtime")).toBe(false);
    const tx = { query: vi.fn() };
    expect(tenantEvidenceReader(tx)).toBe(tx);
  });

  it("an open attempt read from the owner pool still refuses the release (UNKNOWN_ACCEPTANCE_OPEN), restricted mode", async () => {
    process.env.ENFORCE_TENANT_RLS = "true";
    process.env.TENANT_DATABASE_URL = "postgresql://restricted@127.0.0.1:1/x";
    db.attempts = [{ attemptId: "a1", scope: "TENANT", tenantId: "t1", outboxId: "o1", platformIntentId: null, claimId: CLAIM, claimGeneration: 2, attemptNumber: 1, outcome: null, providerMessageId: null, errorCode: null, retryAfterSeconds: null, finishedAt: null }];
    expect(await release()).toMatchObject({ ok: false, code: "UNKNOWN_ACCEPTANCE_OPEN" });
    expect(db.calls.some(call => call.sql.startsWith("update"))).toBe(false);
  });
});

describe("M-1: tenant release is refused once the snapshot was handed out", () => {
  it("payloadHandedOutAt set: PAYLOAD_CONSUMED, nothing written, lease kept", async () => {
    db.tenantRow = tenantRow({ payloadHandedOutAt: new Date(DB_NOW.getTime() - 1000) });
    expect(await release()).toMatchObject({ ok: false, code: "PAYLOAD_CONSUMED" });
    expect(db.calls.some(call => call.sql.startsWith("update"))).toBe(false);
  });

  it("the payload mark is written on the database clock and cleared by the next claim", async () => {
    const tx = { query: vi.fn(async () => ({ rows: [{ status: "SENDING", claimId: CLAIM, generation: 2, leaseExpiresAt: null, attempts: 1 }] })) };
    await writeRow(tx as never, tenantRow(), { status: "SENDING", markPayloadConsumed: true });
    expect(String((tx.query.mock.calls[0] as unknown[])[0])).toContain(`"payloadHandedOutAt" = coalesce("payloadHandedOutAt", clock_timestamp())`);
    tx.query.mockClear();
    await writeRow(tx as never, tenantRow({ status: "QUEUED", claimId: null }), { status: "SENDING", claim: { claimId: CLAIM } });
    expect(String((tx.query.mock.calls[0] as unknown[])[0])).toContain(`"payloadHandedOutAt" = null`);
  });
});

describe("M-2: late acceptance of an expired UNKNOWN_ACCEPTANCE tenant message resolves its HELD credits as accepted", () => {
  it("an ACCEPTED result: the status stays EXPIRED, the hold resolves accepted (captured)", async () => {
    const row = tenantRow({ status: "EXPIRED", error: "UNKNOWN_ACCEPTANCE_EXPIRED", creditReservationId: "res_00000001", claimId: CLAIM });
    const tx = { query: async (sql: string, params?: unknown[]) => respond("ownerTx", sql, params) };
    const evidence = { attemptId: "a1", scope: "TENANT" as const, tenantId: "t1", outboxId: "o1", platformIntentId: null, claimId: CLAIM, claimGeneration: 2, attemptNumber: 1, outcome: "ACCEPTED" as const, providerMessageId: "pm-1", errorCode: null, retryAfterSeconds: null, finishedAt: null };
    const result = await applyEvidence(tx as never, row, evidence, [evidence]);
    expect(result).toMatchObject({ applied: false, status: "EXPIRED", decision: { kind: "SETTLED" } });
    expect(credits.resolveHold).toHaveBeenCalledWith(tx, { tenantId: "t1", intentRef: "o1", outcome: "accepted", acceptedCount: 1 });
  });

  it("a plain EXPIRED row (released before acceptance) is left to the reconciliation", async () => {
    const row = tenantRow({ status: "EXPIRED", error: "EXPIRED", creditReservationId: "res_00000001" });
    const tx = { query: async (sql: string, params?: unknown[]) => respond("ownerTx", sql, params) };
    const evidence = { attemptId: "a1", scope: "TENANT" as const, tenantId: "t1", outboxId: "o1", platformIntentId: null, claimId: CLAIM, claimGeneration: 2, attemptNumber: 1, outcome: "ACCEPTED" as const, providerMessageId: "pm-1", errorCode: null, retryAfterSeconds: null, finishedAt: null };
    await applyEvidence(tx as never, row, evidence, [evidence]);
    expect(credits.resolveHold).not.toHaveBeenCalled();
    expect(credits.captureCredits).not.toHaveBeenCalled();
  });

  it("the projection's late-evidence branch settles the hold too (source)", () => {
    const source = readFileSync(join(__dirname, "../src/lib/server/comm-projection.ts"), "utf8");
    expect(source).toMatch(/if \(lateEvidence && answered\) \{\s*await settleTenantCredits\(client, \{[^}]+\}, row\.status, "SENT"\);/);
  });
});

describe("M-3: tenant rows expire even while COMM_TENANT_DISPATCH_ENABLED is off", () => {
  it("a QUEUED tenant row past its expiry is expired (credits released) with dispatch off", async () => {
    db.due = [{ id: "o1", tenantId: "t1" }];
    db.tenantRow = tenantRow({ status: "QUEUED", claimId: null, creditReservationId: "res_00000001" });
    db.reservationState = "RESERVED";
    const result = await expireCommIntents({ settings: readCommOperationSettings({}), limit: 10 });
    expect(result.tenantExpired).toBe(1);
    expect(credits.releaseCredits).toHaveBeenCalledTimes(1);
  });
});

describe("review fix 22 Dec 2026 (finding 4): tenant rows stuck SENDING expire too", () => {
  it("a lease-expired SENDING tenant row past its expiry, with no attempt, is EXPIRED and its credits released", async () => {
    db.staleDue = [{ id: "o1", tenantId: "t1" }];
    db.tenantRow = tenantRow({ status: "SENDING", creditReservationId: "res_00000001", leaseExpiresAt: new Date(DB_NOW.getTime() - 60_000), expiresAt: new Date(DB_NOW.getTime() - 1000) });
    db.reservationState = "RESERVED";
    db.attempts = [];
    const result = await expireCommIntents({ settings: readCommOperationSettings({}), limit: 10 });
    expect(result.tenantExpired).toBe(1);
    expect(credits.releaseCredits).toHaveBeenCalledTimes(1);
    const update = db.calls.find(call => call.sql.startsWith(`update "CommunicationOutbox"`));
    expect(update?.params[0]).toBe("EXPIRED");
  });

  it("the stale query asks for SENDING rows whose lease AND expiry have passed (source)", () => {
    const source = readFileSync(join(__dirname, "../src/lib/server/comm-intent-jobs.ts"), "utf8");
    expect(source).toMatch(/status = 'SENDING'\s+and "leaseExpiresAt" <= coalesce\(\$1::timestamptz, clock_timestamp\(\)\)\s+and "expiresAt" <= coalesce/);
    expect(source).toContain("return row ? expireStaleRow(tx, row) : false;");
  });
});

describe("I-2: the recipient is bound to the record it names", () => {
  it("normalised with P1's recipient hash (case, IDN); an opportunity reads its lead (the caller passes the lead)", () => {
    expect(recipientMatchesRecordEmail("Ravi@X.com", { email: " ravi@x.com " })).toBe(true);
    expect(recipientMatchesRecordEmail("ravi@x.com", { email: "someone@x.com" })).toBe(false);
    expect(recipientMatchesRecordEmail("ravi@x.com", { email: null })).toBe(false);
    expect(recipientMatchesRecordEmail("ravi@x.com", null)).toBe(false);
    expect(recipientMatchesRecordEmail("not an address", { email: "not an address" })).toBe(false);
  });

  it("RECIPIENT_RECORD_MISMATCH is a stable recipient-level code (422)", () => {
    expect(SEND_INTENT_STATUS.RECIPIENT_RECORD_MISMATCH).toBe(422);
  });

  it("phase A and phase C both check the binding before eligibility (source)", () => {
    const source = readFileSync(join(__dirname, "../src/lib/server/comm-send-intent.ts"), "utf8");
    expect(source).toMatch(/if \(record && !recipientMatchesRecordEmail\(recipient\.to, facts\.lead\)\) \{\s*refused\.push\(\{ index, code: "RECIPIENT_RECORD_MISMATCH" \}\);/);
    expect(source).toMatch(/if \(item\.record && !recipientMatchesRecordEmail\(item\.to, await recordEmailNow\(tx, tenantId, item\.record\)\)\) \{\s*lateRefused\.push/);
  });

  it("a routed SYSTEM producer that writes to another address is sent without the record; a person's send keeps the refusal", async () => {
    const calls: Array<{ entryPoint: string; body: Record<string, unknown> }> = [];
    const intent = vi.fn(async (entryPoint: string, _actor: unknown, body: unknown) => {
      calls.push({ entryPoint, body: body as Record<string, unknown> });
      const recipients = (body as { recipients: Array<{ record?: unknown }> }).recipients;
      if (recipients[0].record) throw new SendIntentError("RECIPIENT_RECORD_MISMATCH");
      return { status: 202 as const, entryPoint: entryPoint as never, messages: [{ index: 0, messageRef: "m1", duplicate: false }], refused: [] };
    });
    const decision = { route: "COMM_SERVICE" as const, reason: "SES" as never };
    const input = { tenantId: "t1", user: { id: "system" }, recipient: "sales@acme.example", subject: "New lead", body: "Hello", sourceType: "AUTOMATION", sourceId: "l1", entityType: "LEAD", entityId: "l1" };
    const result = await sendLegacyEmailThroughCommunications(input, { marketingPurposeKey: "newsletter" }, decision as never, { createSendIntent: intent as never });
    expect(result).toMatchObject({ status: "QUEUED", id: "m1" });
    expect(calls).toHaveLength(2);
    expect((calls[1].body.recipients as unknown[])[0]).toEqual({ to: "sales@acme.example" });
  });
});

describe("I-3: the routed legacy path honours scheduledAt and has a stable idempotency key", () => {
  it("routedTiming: a future scheduledAt becomes notBefore; the producer's step identity is kept", () => {
    const now = new Date("2026-12-14T10:00:00.000Z");
    expect(routedTiming({ scheduledAt: "2026-12-16T10:00:00.000Z", payload: { campaignId: "c1", stepOrder: 2 } }, now)).toEqual({ notBefore: "2026-12-16T10:00:00.000Z", producerStep: "step:2" });
    expect(routedTiming({ scheduledAt: now.toISOString(), payload: { stepOrder: 1 } }, now)).toEqual({ producerStep: "step:1" });
    expect(routedTiming({ scheduledAt: "2026-12-14T10:05:00.000Z", payload: { fallbackFromOutboxId: "ob1", fallbackReason: "SEND_FAILED" } }, now)).toEqual({ notBefore: "2026-12-14T10:05:00.000Z", producerStep: "fallback:ob1" });
    expect(routedTiming({}, now)).toEqual({});
  });

  it("the derived key is stable for the same producer identity and differs per step / record / recipient", () => {
    const base = { sourceType: "MARKETING_CAMPAIGN", sourceId: "c1", entityType: "LEAD", entityId: "l1", recipient: "a@example.org", producerStep: "step:2" };
    const key = routedLegacyIdempotencyKey(base)!;
    expect(key).toMatch(/^lg\.[0-9a-f]{40}$/);
    expect(routedLegacyIdempotencyKey({ ...base })).toBe(key);
    expect(routedLegacyIdempotencyKey({ ...base, producerStep: "step:3" })).not.toBe(key);
    expect(routedLegacyIdempotencyKey({ ...base, entityId: "l2" })).not.toBe(key);
    expect(routedLegacyIdempotencyKey({ ...base, recipient: "b@example.org" })).not.toBe(key);
    // No step identity (a person's composer send): no derived key. The producer's own key wins.
    expect(routedLegacyIdempotencyKey({ ...base, producerStep: null })).toBeNull();
    expect(routedLegacyIdempotencyKey({ ...base, idempotencyKey: "wf.run1.node2.lead1" })).toBe("wf.run1.node2.lead1");
  });

  it("the routed call carries notBefore and the derived key to the intent", async () => {
    const intent = vi.fn(async () => ({ status: 202 as const, entryPoint: "CAMPAIGN" as never, messages: [{ index: 0, messageRef: "m1", duplicate: false }], refused: [] }));
    await sendLegacyEmailThroughCommunications({
      tenantId: "t1", user: { id: "system" }, recipient: "a@example.org", subject: "Step 2", body: "Hello", sourceType: "MARKETING_CAMPAIGN", sourceId: "c1",
      notBefore: "2026-12-16T10:00:00.000Z", producerStep: "step:2",
    }, { marketingPurposeKey: "newsletter" }, { route: "COMM_SERVICE", reason: "SES" } as never, { createSendIntent: intent as never });
    const body = (intent.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
    expect(body.notBefore).toBe("2026-12-16T10:00:00.000Z");
    expect(body.idempotencyKey).toMatch(/^lg\.[0-9a-f]{40}$/);
  });

  it("only system producers schedule: a person or an API key may not pass notBefore; the horizon is bounded", async () => {
    const user = { id: "u1", tenantId: "t1", isTenantAdmin: true, role: { permissions: { modules: { admin: "full" } } }, permissionTemplates: [] };
    const body = { category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", subject: "Hi", text: "Hello", recipients: [{ to: "a@example.org" }], notBefore: new Date(Date.now() + 3600_000).toISOString() };
    const codeOf = (promise: Promise<unknown>) => promise.then(() => "OK", (error: unknown) => (error instanceof SendIntentError ? error.code : `other:${String(error)}`));
    expect(await codeOf(createSendIntent("INDIVIDUAL", { kind: "USER", user }, body))).toBe("INVALID_REQUEST");
    expect(await codeOf(createSendIntent("API", { kind: "API_KEY", tenantId: "t1", apiKeyId: "k" }, body))).toBe("INVALID_REQUEST");
    expect(await codeOf(createSendIntent("WORKFLOW", { kind: "WORKFLOW", tenantId: "t1" }, { ...body, notBefore: new Date(Date.now() + 200 * 86_400_000).toISOString() }))).toBe("INVALID_REQUEST");
    expect(await codeOf(createSendIntent("WORKFLOW", { kind: "WORKFLOW", tenantId: "t1" }, { ...body, notBefore: "tomorrow" }))).toBe("INVALID_REQUEST");
  });

  it("the outbox insert uses notBefore for nextAttemptAt and counts the expiry from it (source)", () => {
    const source = readFileSync(join(__dirname, "../src/lib/server/comm-send-intent.ts"), "utf8");
    expect(source).toContain(`'QUEUED', greatest(clock_timestamp(), coalesce($28::timestamptz, clock_timestamp()))`);
    expect(source).toContain(`greatest(clock_timestamp(), coalesce($28::timestamptz, clock_timestamp())) + make_interval(secs => $14::int)`);
  });
});

describe("I-4: the comm readability probe never raises without schema access", () => {
  it("checks pg_namespace, then USAGE, then to_regclass, then SELECT, in a CASE", () => {
    const sql = commReadableProbeSql(["attempt", "attempt_result"]);
    const at = (needle: string) => sql.indexOf(needle);
    expect(sql).toMatch(/^select case/);
    expect(at("pg_namespace")).toBeGreaterThan(-1);
    expect(at("has_schema_privilege")).toBeGreaterThan(at("pg_namespace"));
    expect(at("to_regclass('comm.attempt')")).toBeGreaterThan(at("has_schema_privilege"));
    expect(at("has_table_privilege(current_user, 'comm.attempt_result', 'SELECT')")).toBeGreaterThan(at("to_regclass('comm.attempt_result')"));
    expect(() => commReadableProbeSql(["attempt'; drop table x; --"])).toThrow("COMM_PROBE_TABLE_INVALID");
    expect(() => commReadableProbeSql([])).toThrow();
  });

  it("no unguarded to_regclass('comm.…') probe is left in the CRM source", () => {
    for (const file of ["comm-reputation.ts", "comm-credit-reconcile.ts"]) {
      const source = readFileSync(join(__dirname, "../src/lib/server", file), "utf8");
      expect(source, file).not.toMatch(/to_regclass\('comm\./);
      expect(source, file).toContain("commTablesReadable(");
    }
  });
});

describe("M-4: one idempotency-key namespace per entry point", () => {
  it("stored keys are prefixed per entry point, so an API key can't occupy a campaign or workflow key", () => {
    expect(storedIntentIdempotencyKey("API", "cr:run1:1:0")).toBe("api:cr:run1:1:0");
    expect(storedIntentIdempotencyKey("CAMPAIGN", "cr:run1:1:0")).toBe("cmp:cr:run1:1:0");
    expect(new Set(Object.values(SEND_INTENT_KEY_NAMESPACES)).size).toBe(Object.keys(SEND_INTENT_KEY_NAMESPACES).length);
  });

  it("the campaign engine looks rows up by the CAMPAIGN-namespaced key, of its own run only (source)", () => {
    const source = readFileSync(join(__dirname, "../src/lib/server/communication-campaign-execution.ts"), "utf8");
    expect(source).toContain(`storedIntentIdempotencyKey("CAMPAIGN", recipientKey(chunk.idempotencyKey, r.dispatchIndex, chunk.recipientCount))`);
    expect(source).toContain(`and ("campaignRunId" is null or "campaignRunId" = $3)`);
  });
});

describe("M-6: \"I unsubscribed by mistake\" lifts only the person's own unsubscribe", () => {
  it("canUndo only when every opt-out and every UNSUBSCRIBE suppression is the recipient's own", () => {
    expect(RECIPIENT_UNSUBSCRIBE_SOURCES).toEqual(["PREFERENCE_PAGE", "ONE_CLICK", "LEGACY_LINK"]);
    expect(recipientCanUndoUnsubscribe([{ actorKind: "RECIPIENT" }], [])).toEqual({ unsubscribed: true, canUndo: true });
    expect(recipientCanUndoUnsubscribe([], [{ reason: "UNSUBSCRIBE", source: "LEGACY_LINK" }])).toEqual({ unsubscribed: true, canUndo: true });
    // A migrated or staff-entered UNSUBSCRIBE suppression (the old bug: canUndo was true and undo lifted it).
    expect(recipientCanUndoUnsubscribe([], [{ reason: "UNSUBSCRIBE", source: "LEGACY_MIGRATION" }])).toEqual({ unsubscribed: true, canUndo: false });
    expect(recipientCanUndoUnsubscribe([{ actorKind: "RECIPIENT" }], [{ reason: "UNSUBSCRIBE", source: "ADMIN" }])).toEqual({ unsubscribed: true, canUndo: false });
    expect(recipientCanUndoUnsubscribe([{ actorKind: "ADMIN" }], [])).toEqual({ unsubscribed: true, canUndo: false });
    expect(recipientCanUndoUnsubscribe([], [{ reason: "HARD_BOUNCE", source: "PROVIDER_EVENT" }])).toEqual({ unsubscribed: false, canUndo: false });
  });

  it("the undo UPDATE is limited to the recipient's own sources (source)", () => {
    const source = readFileSync(join(__dirname, "../src/lib/server/comm-preferences.ts"), "utf8");
    expect(source).toMatch(/reason = 'UNSUBSCRIBE' and "revokedAt" is null\s+and source = any\(\$3::text\[\]\) returning id`/);
  });
});

describe("M-8: campaign leases compare on the database clock", () => {
  it("no lease liveness check against the app clock is left (source)", () => {
    const source = readFileSync(join(__dirname, "../src/lib/server/communication-campaign-execution.ts"), "utf8");
    expect(source).not.toMatch(/leaseUntil\)!?\.getTime\(\) > Date\.now\(\)/);
    expect(source).toContain(`coalesce(r."leaseUntil" > clock_timestamp(), false) as "leaseLive"`);
  });
});

describe("M-9: the budget family is serialised and counts frozen chunks", () => {
  it("creditsUsedByRunFamily adds the recipients of the family's SENDING chunks", async () => {
    const tx = { query: vi.fn(async () => ({ rows: [{ used: "40", pending: "60" }] })) };
    expect(await creditsUsedByRunFamily(tx as never, "t1", "root")).toBe(100);
    expect(String((tx.query.mock.calls[0] as unknown[])[0])).toContain(`"MarketingCampaignDispatchChunk" c on c."tenantId" = $1 and c."runId" = fam.id and c.status = 'SENDING'`);
  });

  it("lockRunBudgetFamily takes one advisory lock per budget root", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const tx = { query: vi.fn(async (sql: string, params: unknown[]) => { queries.push({ sql, params }); return { rows: sql.includes("with recursive up") ? [{ id: "root-run" }] : [] }; }) };
    expect(await lockRunBudgetFamily(tx as never, "t1", "resend-run")).toBe("root-run");
    expect(queries.at(-1)).toEqual({ sql: "select pg_advisory_xact_lock(hashtextextended($1, 0))", params: ["campaign-budget-family:t1:root-run"] });
  });
});

describe("M-10: engagement triggers wait past the link-burst window", () => {
  it("the default settle time exceeds LINK_BURST_SECONDS", () => {
    expect(ENGAGEMENT_SETTLE_SECONDS_DEFAULT).toBeGreaterThan(LINK_BURST_SECONDS);
  });
});

export type { Call };
