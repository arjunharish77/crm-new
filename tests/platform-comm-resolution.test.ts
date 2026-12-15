import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P1-4.7: the Super Admin's manual decision on a flagged platform intent
// (TREAT_AS_SENT / TREAT_AS_FAILED / CLEAR_FLAG). Unit and route level: auth, input, stale view,
// refusals, the compare-and-swap write through comm-rows.ts writeRow, the audit row on the same
// transaction client, the evidence summary on the message list, and "never resent". The SQL runs on
// PostgreSQL 16 in scripts/platform-comm-console-native-check.ts.

const mocks = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  requireSavedPlatformAdmin: vi.fn(),
  checkRateLimit: vi.fn(),
  audit: vi.fn(),
  systemQuery: vi.fn(),
  logEvent: vi.fn(),
  tx: null as null | { query: ReturnType<typeof vi.fn>; calls: Array<{ sql: string; values: unknown[] }> },
  txAdmin: vi.fn(),
}));

vi.mock("@/lib/server/auth", () => ({ requirePlatformAdmin: mocks.requirePlatformAdmin }));
vi.mock("@/lib/server/platform-actor", () => ({ requireSavedPlatformAdmin: mocks.requireSavedPlatformAdmin }));
vi.mock("@/lib/server/rate-limit", async (original) => ({ ...(await original<object>()), checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/server/logger", () => ({ logEvent: mocks.logEvent }));
vi.mock("@/lib/db/query", () => ({
  // With a client (the transaction), answer from it, like the real helper; otherwise the system double.
  queryAsSystem: async (sql: string, values: unknown[] = [], client?: { query: (sql: string, values: unknown[]) => Promise<{ rows: unknown[] }> }) =>
    client ? (await client.query(sql, values)).rows : mocks.systemQuery(sql, values),
  queryOneAsSystem: vi.fn(),
}));
vi.mock("@/lib/server/platform-audit", () => ({
  writePlatformAuditRow: mocks.audit,
  withPlatformAdminTransaction: async (actor: { id: string }, scope: unknown, work: (tx: unknown) => Promise<unknown>) => {
    mocks.txAdmin(actor, scope);
    return work(mocks.tx);
  },
}));
vi.mock("@/lib/server/comm-projection", () => ({ listQuarantinedProviderEvents: vi.fn() }));

import { allowedManualActions, MANUAL_FAILED_ERROR_CODE, MANUAL_SENT_ERROR_CODE } from "@/lib/server/platform-comm-resolution";

const VERSION = "0123456789abcdef0123456789abcdef";
const OTHER_VERSION = "fedcba9876543210fedcba9876543210";
const ADDRESS = "alice.smith@example.org";

type IntentState = { status: string; needsManualDecision: boolean; claimId?: string | null; generation?: number };
type EvidenceState = { version?: string; liveLease?: boolean; accepted?: number; errorCode?: string | null };

/** A transaction double that answers by SQL shape and records every statement. */
function fakeTx(state: { intent?: IntentState | null; evidence?: EvidenceState; outboxHit?: boolean; writeMatches?: boolean } = {}) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const intent = state.intent === undefined ? { status: "UNKNOWN_ACCEPTANCE", needsManualDecision: true } : state.intent;
  const evidence = state.evidence ?? {};
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values });
    if (sql.includes(`from "PlatformMessageIntent" where id = $1 for no key update`)) {
      if (!intent) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          id: values[0], status: intent.status, attempts: 1, claimId: intent.claimId ?? "claimAAAAAAAAAAAAAAAA", generation: intent.generation ?? 1,
          leaseExpiresAt: null, expiresAt: new Date(Date.now() + 3600_000), recipient: ADDRESS, category: "AUTHENTICATION", purpose: "AUTH_PASSWORD_RESET",
          subjectUserId: "u-1", route: "SES", hasPayload: intent.status === "UNKNOWN_ACCEPTANCE", payloadConsumedAt: null, acceptedAt: null,
          providerMessageId: null, needsManualDecision: intent.needsManualDecision, dbNow: new Date(),
        }],
        rowCount: 1,
      };
    }
    if (sql.includes(`from "CommunicationOutbox"`)) return { rows: state.outboxHit ? [{}] : [], rowCount: state.outboxHit ? 1 : 0 };
    if (sql.includes("md5(concat_ws")) {
      if (!intent) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          id: (values[0] as string[])[0], status: intent.status, errorCode: evidence.errorCode === undefined ? "UNKNOWN_ACCEPTANCE_OPEN" : evidence.errorCode,
          needsManualDecision: intent.needsManualDecision, deliveryState: "NONE", latestEventType: null, latestEventAt: null, hasProviderMessageId: false,
          attempts: 1, openAttempts: 0, accepted: evidence.accepted ?? 0, rejected: 0, transient: 0, unknown: 1,
          latestAttemptAt: new Date("2026-12-13T09:00:00Z"), latestOutcome: "UNKNOWN_ACCEPTANCE", latestErrorCode: "SES_TIMEOUT", latestFinishedAt: new Date("2026-12-13T09:00:05Z"),
          liveLease: evidence.liveLease ?? false, version: evidence.version ?? VERSION,
        }],
        rowCount: 1,
      };
    }
    if (sql.startsWith(`update "PlatformMessageIntent"`)) {
      if (state.writeMatches === false) return { rows: [], rowCount: 0 };
      return { rows: [{ status: values[0], claimId: "claimAAAAAAAAAAAAAAAA", generation: 1, leaseExpiresAt: null, attempts: 1 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
  mocks.tx = { query, calls };
  return mocks.tx;
}

const ADMIN = { id: "admin-1", isPlatformAdmin: true, tenantId: null };
const body = (over: Record<string, unknown> = {}) => ({
  intentId: "intent-1", action: "TREAT_AS_SENT", expectedStatus: "UNKNOWN_ACCEPTANCE", expectedVersion: VERSION,
  confirmation: "TREAT_AS_SENT", reason: "provider console shows the send", ...over,
});

function req(path: string, method = "POST", payload?: unknown) {
  return new Request(`http://localhost/api/platform-admin/communications${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(payload === undefined ? {} : { body: typeof payload === "string" ? payload : JSON.stringify(payload) }),
  });
}

const resolveRoute = () => import("@/app/api/platform-admin/communications/messages/resolve/route");
const messagesRoute = () => import("@/app/api/platform-admin/communications/messages/route");

async function post(payload: unknown) {
  const { POST } = await resolveRoute();
  const response = await POST(req("/messages/resolve", "POST", payload));
  return { response, json: await response.json() as Record<string, unknown> };
}

const updates = () => mocks.tx!.calls.filter(call => call.sql.startsWith(`update "PlatformMessageIntent"`));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requirePlatformAdmin.mockResolvedValue(ADMIN);
  mocks.requireSavedPlatformAdmin.mockResolvedValue({ id: "admin-1" });
  mocks.checkRateLimit.mockResolvedValue({ allowed: true, remaining: 10, resetSeconds: 600 });
  mocks.audit.mockResolvedValue("audit-id");
  mocks.systemQuery.mockResolvedValue([]);
  fakeTx();
});

describe("authorization and limits", () => {
  it("refuses a workspace user (403), a signed-out caller (401) and a revoked saved membership before any work", async () => {
    mocks.requirePlatformAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    let result = await post(body());
    expect(result.response.status).toBe(403);
    expect(result.json).toEqual({ code: "FORBIDDEN" });
    expect(result.response.headers.get("cache-control")).toBe("no-store");
    mocks.requirePlatformAdmin.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    result = await post(body());
    expect(result.response.status).toBe(401);
    mocks.requireSavedPlatformAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    result = await post(body());
    expect(result.response.status).toBe(403);
    expect(mocks.txAdmin).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("applies the per-admin console write limit (429, nothing written)", async () => {
    mocks.checkRateLimit.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 17 });
    const { response, json } = await post(body());
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("17");
    expect(json).toEqual({ code: "RATE_LIMITED" });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith({ key: "platform-comm-console:admin-1", limit: 30, windowSeconds: 600 });
    expect(mocks.txAdmin).not.toHaveBeenCalled();
  });
});

describe("input", () => {
  it("requires a 3-500 character reason, a known action, the version and strict fields (400, no transaction)", async () => {
    const cases: Array<[unknown, string]> = [
      [body({ reason: undefined }), "INVALID_INPUT"],
      [body({ reason: "ok" }), "INVALID_INPUT"],
      [body({ reason: "   " }), "INVALID_INPUT"],
      [body({ reason: "x".repeat(501) }), "INVALID_INPUT"],
      [body({ action: "RESEND", confirmation: "RESEND" }), "INVALID_INPUT"],
      [body({ expectedVersion: "abc" }), "INVALID_INPUT"],
      [body({ expectedVersion: undefined }), "INVALID_INPUT"],
      [body({ expectedStatus: "NOPE" }), "INVALID_INPUT"],
      [body({ extra: 1 }), "INVALID_INPUT"],
      [body({ intentId: "bad id with spaces" }), "INVALID_INPUT"],
      ["not json", "INVALID_INPUT"],
      [body({ confirmation: "treat_as_sent" }), "CONFIRMATION_MISMATCH"],
      [body({ confirmation: "" }), "CONFIRMATION_MISMATCH"],
      [body({ action: "TREAT_AS_FAILED", confirmation: "TREAT_AS_SENT" }), "CONFIRMATION_MISMATCH"],
    ];
    for (const [payload, code] of cases) {
      const { response, json } = await post(payload);
      expect(response.status, JSON.stringify(payload)).toBe(400);
      expect(json).toEqual({ code });
    }
    expect(mocks.txAdmin).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("refuses tenant rows: scope TENANT before any work, and an id that is a CommunicationOutbox row", async () => {
    let result = await post(body({ scope: "TENANT" }));
    expect(result.response.status).toBe(400);
    expect(result.json).toEqual({ code: "TENANT_SCOPE_NOT_SUPPORTED" });
    expect(mocks.txAdmin).not.toHaveBeenCalled();

    fakeTx({ intent: null, outboxHit: true });
    result = await post(body());
    expect(result.json).toEqual({ code: "TENANT_SCOPE_NOT_SUPPORTED" });
    expect(updates()).toHaveLength(0);

    fakeTx({ intent: null, outboxHit: false });
    result = await post(body());
    expect(result.response.status).toBe(404);
    expect(result.json).toEqual({ code: "INTENT_NOT_FOUND" });
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});

describe("decisions", () => {
  it("TREAT_AS_SENT: one guarded write to SENT (payload cleared, acceptance stamped, flag off), then the audit row on the same client", async () => {
    const tx = fakeTx();
    const { response, json } = await post(body());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(json).toEqual({ intentId: "intent-1", action: "TREAT_AS_SENT", status: "SENT", needsManualDecision: false });
    const lock = tx.calls.findIndex(call => call.sql.includes("for no key update"));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(tx.calls[lock].sql).not.toContain("skip locked");
    const [write] = updates();
    expect(write.values[0]).toBe("SENT");
    expect(write.sql).toContain(`"sealedPayload" = null`);
    expect(write.sql).toContain(`"acceptedAt" = coalesce("acceptedAt", clock_timestamp())`);
    expect(write.sql).toContain(`"leaseExpiresAt" = null`);
    expect(write.sql).not.toMatch(/nextAttemptAt|attempts = attempts \+ 1|"claimId" = \$/);
    expect(write.values).toContain(MANUAL_SENT_ERROR_CODE);
    expect(write.values).toContain(false); // needsManualDecision
    // Compare-and-swap on what was read under the lock.
    expect(write.sql).toMatch(/where id = \$\d+ and status = \$\d+ and "claimId" is not distinct from \$\d+ and "claimGeneration" = \$\d+/);
    expect(write.values).toContain("UNKNOWN_ACCEPTANCE");
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    const [auditClient, entry] = mocks.audit.mock.calls[0];
    expect(auditClient).toBe(tx);
    // The audit row is written after the state change, on the same transaction.
    const writeOrder = tx.query.mock.invocationCallOrder[tx.calls.indexOf(write)];
    expect(mocks.audit.mock.invocationCallOrder[0]).toBeGreaterThan(writeOrder);
    expect(entry).toMatchObject({
      action: "PLATFORM_EMAIL_INTENT_TREATED_AS_SENT",
      actor: { kind: "PLATFORM_ADMIN", userId: "admin-1" },
      target: { type: "PLATFORM_MESSAGE_INTENT", id: "intent-1" },
      reason: "provider console shows the send",
      before: { status: "UNKNOWN_ACCEPTANCE", needsManualDecision: true, errorCode: "UNKNOWN_ACCEPTANCE_OPEN" },
      after: { status: "SENT", needsManualDecision: false, errorCode: MANUAL_SENT_ERROR_CODE },
      metadata: { decision: "TREAT_AS_SENT", attempts: 1, results: { UNKNOWN_ACCEPTANCE: 1 }, latestResult: { outcome: "UNKNOWN_ACCEPTANCE", errorCode: "SES_TIMEOUT" } },
    });
    expect(entry.target).not.toHaveProperty("tenantId");
    expect(JSON.stringify(entry)).not.toContain("alice");
    expect(mocks.txAdmin).toHaveBeenCalledWith({ id: "admin-1", isPlatformAdmin: true, tenantId: null }, {});
  });

  it("TREAT_AS_FAILED: FAILED with the manual error code, payload cleared, never re-queued or counted as acceptance", async () => {
    fakeTx();
    const { response, json } = await post(body({ action: "TREAT_AS_FAILED", confirmation: "TREAT_AS_FAILED" }));
    expect(response.status).toBe(200);
    expect(json).toMatchObject({ status: "FAILED", needsManualDecision: false });
    const [write] = updates();
    expect(write.values[0]).toBe("FAILED");
    expect(write.values).toContain(MANUAL_FAILED_ERROR_CODE);
    expect(write.sql).toContain(`"sealedPayload" = null`);
    expect(write.sql).not.toMatch(/acceptedAt|providerMessageId|nextAttemptAt|'QUEUED'/);
    expect(write.values).not.toContain("QUEUED");
    expect(mocks.audit.mock.calls[0][1]).toMatchObject({ action: "PLATFORM_EMAIL_INTENT_TREATED_AS_FAILED", after: { status: "FAILED", errorCode: MANUAL_FAILED_ERROR_CODE } });
  });

  it.each(["SENT", "EXPIRED"])("CLEAR_FLAG on a flagged %s row: status unchanged, only the flag cleared, audited", async (status) => {
    fakeTx({ intent: { status, needsManualDecision: true }, evidence: { errorCode: status === "EXPIRED" ? "UNKNOWN_ACCEPTANCE_EXPIRED" : null } });
    const { response, json } = await post(body({ action: "CLEAR_FLAG", confirmation: "CLEAR_FLAG", expectedStatus: status }));
    expect(response.status).toBe(200);
    expect(json).toMatchObject({ status, needsManualDecision: false });
    const [write] = updates();
    expect(write.values[0]).toBe(status);
    expect(write.sql).not.toMatch(/"errorCode" =|acceptedAt|nextAttemptAt/);
    expect(write.values).toContain(false);
    expect(mocks.audit.mock.calls[0][1]).toMatchObject({
      action: "PLATFORM_EMAIL_INTENT_FLAG_CLEARED",
      before: { status, needsManualDecision: true }, after: { status, needsManualDecision: false },
    });
  });
});

describe("refusals (409, nothing written, no audit row)", () => {
  const cases: Array<[string, Parameters<typeof fakeTx>[0], Record<string, unknown>, string]> = [
    ["a stale status", { intent: { status: "SENT", needsManualDecision: true } }, {}, "INTENT_CHANGED"],
    ["a stale evidence version", { evidence: { version: OTHER_VERSION } }, {}, "INTENT_CHANGED"],
    ["an unflagged row", { intent: { status: "UNKNOWN_ACCEPTANCE", needsManualDecision: false } }, {}, "NOT_FLAGGED"],
    ["an open attempt in a live lease", { evidence: { liveLease: true } }, {}, "ATTEMPT_IN_PROGRESS"],
    ["TREAT_AS_SENT on a SENT row", { intent: { status: "SENT", needsManualDecision: true } }, { expectedStatus: "SENT" }, "STATUS_NOT_RESOLVABLE"],
    ["TREAT_AS_FAILED on an EXPIRED row", { intent: { status: "EXPIRED", needsManualDecision: true } }, { action: "TREAT_AS_FAILED", confirmation: "TREAT_AS_FAILED", expectedStatus: "EXPIRED" }, "STATUS_NOT_RESOLVABLE"],
    ["CLEAR_FLAG on an UNKNOWN_ACCEPTANCE row", {}, { action: "CLEAR_FLAG", confirmation: "CLEAR_FLAG" }, "STATUS_NOT_RESOLVABLE"],
    ["any decision on a SENDING row", { intent: { status: "SENDING", needsManualDecision: true } }, { expectedStatus: "SENDING" }, "STATUS_NOT_RESOLVABLE"],
    ["TREAT_AS_FAILED with a recorded ACCEPTED result", { evidence: { accepted: 1 } }, { action: "TREAT_AS_FAILED", confirmation: "TREAT_AS_FAILED" }, "ACCEPTANCE_EVIDENCE_EXISTS"],
    ["a compare-and-swap miss", { writeMatches: false }, {}, "INTENT_CHANGED"],
  ];

  it.each(cases)("%s", async (_label, state, over, code) => {
    fakeTx(state);
    const { response, json } = await post(body(over));
    expect(response.status).toBe(409);
    expect(json).toEqual({ code });
    // Only the compare-and-swap miss reaches the UPDATE (and it matched nothing).
    expect(updates()).toHaveLength(state?.writeMatches === false ? 1 : 0);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("a failing audit write is a 500 with a code only; the log line has no address and no reason text", async () => {
    mocks.audit.mockRejectedValueOnce(Object.assign(new Error(`insert failed for ${ADDRESS}`), { code: "23514" }));
    const { response, json } = await post(body());
    expect(response.status).toBe(500);
    expect(json).toEqual({ code: "INTERNAL_ERROR" });
    expect(mocks.logEvent).toHaveBeenCalledWith("error", "platform_comm_console_failed", { operation: "manual_decision", errorClass: "Error", sqlState: "23514" });
    expect(JSON.stringify(mocks.logEvent.mock.calls)).not.toMatch(/alice|provider console/);
  });
});

describe("evidence summary on the message list", () => {
  it("is attached to flagged rows only, from one statement that never selects the recipient, payload or provider id", async () => {
    const listRow = (id: string, flagged: boolean, status: string) => ({
      id, purpose: "AUTH_PASSWORD_RESET", category: "AUTHENTICATION", route: "SES", status, attempts: 1, recipientMasked: "a***@example.org", subjectUserId: "u-1",
      templateId: "auth.password_reset", templateVersion: 1, errorCode: null, deliveryState: "NONE", latestEventType: null, needsManualDecision: flagged,
      createdAt: "2026-12-13T10:00:00.000000Z", updatedAt: new Date(), expiresAt: new Date(), acceptedAt: null,
    });
    mocks.systemQuery.mockImplementation(async (sql: string, values: unknown[]) => {
      if (sql.includes("group by status, route, category")) return [];
      if (sql.includes(`where "needsManualDecision" = true`) && sql.includes("count(*) as n")) return [{ n: "2" }];
      if (sql.includes("md5(concat_ws")) {
        expect(values).toEqual([["i-unknown", "i-sent"], 300]);
        return [
          { id: "i-unknown", status: "UNKNOWN_ACCEPTANCE", errorCode: "UNKNOWN_ACCEPTANCE_OPEN", needsManualDecision: true, deliveryState: "NONE", latestEventType: null, latestEventAt: null,
            hasProviderMessageId: false, attempts: 2, openAttempts: 1, accepted: 0, rejected: 0, transient: 1, unknown: 0, latestAttemptAt: new Date("2026-12-13T09:00:00Z"),
            latestOutcome: "TRANSIENT", latestErrorCode: "SES_THROTTLED", latestFinishedAt: new Date("2026-12-13T08:59:00Z"), liveLease: false, version: VERSION },
          { id: "i-sent", status: "SENT", errorCode: null, needsManualDecision: true, deliveryState: "DELIVERED", latestEventType: "DELIVERY", latestEventAt: new Date("2026-12-13T09:05:00Z"),
            hasProviderMessageId: true, attempts: 2, openAttempts: 0, accepted: 2, rejected: 0, transient: 0, unknown: 0, latestAttemptAt: new Date("2026-12-13T09:00:00Z"),
            latestOutcome: "ACCEPTED", latestErrorCode: null, latestFinishedAt: new Date("2026-12-13T09:00:01Z"), liveLease: false, version: OTHER_VERSION },
        ];
      }
      return [listRow("i-unknown", true, "UNKNOWN_ACCEPTANCE"), listRow("i-plain", false, "SENT"), listRow("i-sent", true, "SENT")];
    });
    const { GET } = await messagesRoute();
    const response = await GET(req("/messages?manual=true", "GET"));
    expect(response.status).toBe(200);
    const json = await response.json() as { rows: Array<{ id: string; manualDecision: Record<string, unknown> | null }> };
    const byId = Object.fromEntries(json.rows.map(row => [row.id, row.manualDecision]));
    expect(byId["i-plain"]).toBeNull();
    expect(byId["i-unknown"]).toEqual({
      version: VERSION, attempts: 2, openAttempts: 1, results: { ACCEPTED: 0, REJECTED: 0, TRANSIENT: 1, UNKNOWN_ACCEPTANCE: 0 },
      latestAttemptAt: "2026-12-13T09:00:00.000Z", latestResult: { outcome: "TRANSIENT", errorCode: "SES_THROTTLED", finishedAt: "2026-12-13T08:59:00.000Z" },
      latestEvent: null, deliveryState: "NONE", hasProviderMessageId: false, attemptInLiveLease: false, allowedActions: ["TREAT_AS_SENT", "TREAT_AS_FAILED"],
    });
    expect(byId["i-sent"]).toMatchObject({ allowedActions: ["CLEAR_FLAG"], latestEvent: { type: "DELIVERY", at: "2026-12-13T09:05:00.000Z" }, hasProviderMessageId: true });
    const evidenceSql = mocks.systemQuery.mock.calls.map(([sql]) => sql as string).find(sql => sql.includes("md5(concat_ws"))!;
    expect(evidenceSql).not.toMatch(/recipient|sealedPayload|i\."providerMessageId"\s*(,|as)|r\."providerMessageId"/);
    expect(evidenceSql).toContain(`(i."providerMessageId" is not null) as "hasProviderMessageId"`);
    expect(JSON.stringify(json)).not.toContain("alice");
  });

  it("skips the evidence statement when no row on the page is flagged", async () => {
    mocks.systemQuery.mockImplementation(async (sql: string) => (sql.includes("order by \"createdAt\" desc") ? [] : sql.includes("count(*) as n") ? [{ n: "0" }] : []));
    const { GET } = await messagesRoute();
    expect((await GET(req("/messages", "GET"))).status).toBe(200);
    expect(mocks.systemQuery.mock.calls.some(([sql]) => String(sql).includes("md5(concat_ws"))).toBe(false);
  });

  it("offers decisions by status, never while an attempt may be live, never for unflagged rows", () => {
    const base = { needsManualDecision: true, liveLease: false, accepted: 0 };
    expect(allowedManualActions({ ...base, status: "UNKNOWN_ACCEPTANCE" })).toEqual(["TREAT_AS_SENT", "TREAT_AS_FAILED"]);
    expect(allowedManualActions({ ...base, status: "UNKNOWN_ACCEPTANCE", accepted: 1 })).toEqual(["TREAT_AS_SENT"]);
    expect(allowedManualActions({ ...base, status: "SENT" })).toEqual(["CLEAR_FLAG"]);
    expect(allowedManualActions({ ...base, status: "EXPIRED" })).toEqual(["CLEAR_FLAG"]);
    for (const status of ["QUEUED", "SENDING", "FAILED", "SUPPRESSED", "CANCELLED"] as const) expect(allowedManualActions({ ...base, status })).toEqual([]);
    expect(allowedManualActions({ ...base, status: "UNKNOWN_ACCEPTANCE", liveLease: true })).toEqual([]);
    expect(allowedManualActions({ ...base, status: "UNKNOWN_ACCEPTANCE", needsManualDecision: false })).toEqual([]);
  });
});

describe("registry and source guards", () => {
  it("registers the three audit actions: platform admin only, reason required, no tenant, status/flag/code fields", async () => {
    const { PLATFORM_AUDIT_ACTIONS } = await vi.importActual<typeof import("@/lib/server/platform-audit")>("@/lib/server/platform-audit");
    for (const action of ["PLATFORM_EMAIL_INTENT_TREATED_AS_SENT", "PLATFORM_EMAIL_INTENT_TREATED_AS_FAILED", "PLATFORM_EMAIL_INTENT_FLAG_CLEARED"]) {
      expect(PLATFORM_AUDIT_ACTIONS[action]).toEqual({ actors: ["PLATFORM_ADMIN"], tenant: "forbidden", reason: true, fields: ["status", "needsManualDecision", "errorCode"] });
    }
  });

  it("the resolution module never re-queues, resends, reads the payload or logs", () => {
    const source = readFileSync(join(process.cwd(), "src/lib/server/platform-comm-resolution.ts"), "utf8");
    const code = source.split("\n").filter(line => !line.trim().startsWith("//") && !line.trim().startsWith("*") && !line.trim().startsWith("/**")).join("\n");
    expect(code).not.toMatch(/"QUEUED"|'QUEUED'|nextAttemptAt|claim:\s*\{|sendSystemEmail|comm-claims|decryptSecretAtRest|sealedPayload|console\.|logEvent/);
    expect(code).not.toMatch(/RESEND/i);
  });
});
