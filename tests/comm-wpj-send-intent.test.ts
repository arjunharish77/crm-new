import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-J: unit tests for the guarded send intent's pure parts (refusals that stop
// before any database work, the stable code table), the credit transitions that follow a tenant
// message (settleTenantCredits), the claim's entry-point rule, and the static legacy guards. The
// database paths (every refusal with no half-write, claim, payload, outcome, projection, the real
// service) are proved natively by scripts/comm-wpj-send-intent-e2e.ts.

const credits = vi.hoisted(() => ({
  captureCredits: vi.fn(async () => ({})),
  releaseCredits: vi.fn(async () => ({})),
  holdCredits: vi.fn(async () => ({})),
  resolveHold: vi.fn(async () => ({})),
  reserveCredits: vi.fn(),
}));
vi.mock("@/lib/server/comm-credits", () => credits);

import { createSendIntent, SEND_INTENT_STATUS, SendIntentError } from "@/lib/server/comm-send-intent";
import { entryPointOf, settleTenantCredits, tenantProfileForCategory } from "@/lib/server/comm-rows";
import { addressOfFrom } from "@/lib/server/comm-claims";
import { SENDER_REFUSAL_MESSAGES } from "@/lib/communication-senders/constants";
import { CREDIT_REFUSAL_CODES } from "@/lib/communication-credits/rules";
import { ALLOWANCE_CODES } from "@/lib/communication-reputation/rules";
import { COMM_HOLD_ERROR_CODES } from "@/lib/server/comm-operation-support";
import type { Queryable } from "@/lib/db/query";

const user = { id: "u1", tenantId: "t1", isTenantAdmin: true, role: { permissions: { modules: { admin: "full" } } }, permissionTemplates: [] };
const body = { category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", subject: "Hi", text: "Hello", recipients: [{ to: "a@example.org" }] };
const codeOf = (promise: Promise<unknown>) => promise.then(() => "OK", (error: unknown) => (error instanceof SendIntentError ? error.code : `other:${String(error)}`));

describe("send intent: refusals before any database work", () => {
  it("unknown entry points fail closed (never treated as INDIVIDUAL)", async () => {
    expect(await codeOf(createSendIntent("NEWSLETTER", { kind: "USER", user }, body))).toBe("ENTRY_POINT_UNKNOWN");
    expect(await codeOf(createSendIntent("", { kind: "USER", user }, body))).toBe("ENTRY_POINT_UNKNOWN");
  });

  it("the body is strict: no tenant, actor or sender address override; required fields", async () => {
    for (const extra of [{ tenantId: "t2" }, { actorUserId: "u2" }, { from: "ceo@acme.com" }, { dispatcher: "LEGACY" }]) {
      expect(await codeOf(createSendIntent("INDIVIDUAL", { kind: "USER", user }, { ...body, ...extra }))).toBe("INVALID_REQUEST");
    }
    expect(await codeOf(createSendIntent("INDIVIDUAL", { kind: "USER", user }, { ...body, category: "AUTHENTICATION" }))).toBe("INVALID_REQUEST");
    expect(await codeOf(createSendIntent("INDIVIDUAL", { kind: "USER", user }, { ...body, recipients: [] }))).toBe("INVALID_REQUEST");
    expect(await codeOf(createSendIntent("BULK", { kind: "USER", user }, { ...body, recipients: Array.from({ length: 101 }, (_, i) => ({ to: `a${i}@example.org` })) }))).toBe("INVALID_REQUEST");
  });

  it("attachments are refused (group 5 scanner first); individual, workflow and API take exactly one recipient", async () => {
    expect(await codeOf(createSendIntent("INDIVIDUAL", { kind: "USER", user }, { ...body, attachments: [{ fileId: "f" }] }))).toBe("ATTACHMENTS_DISABLED");
    const two = { ...body, recipients: [{ to: "a@example.org" }, { to: "b@example.org" }] };
    expect(await codeOf(createSendIntent("INDIVIDUAL", { kind: "USER", user }, two))).toBe("RECIPIENT_COUNT_INVALID");
    expect(await codeOf(createSendIntent("WORKFLOW", { kind: "WORKFLOW", tenantId: "t1" }, two))).toBe("RECIPIENT_COUNT_INVALID");
    expect(await codeOf(createSendIntent("API", { kind: "API_KEY", tenantId: "t1", apiKeyId: "k" }, two))).toBe("RECIPIENT_COUNT_INVALID");
    expect(await codeOf(createSendIntent("INDIVIDUAL", { kind: "USER", user: { ...user, tenantId: null } }, body))).toBe("TENANT_CONTEXT_REQUIRED");
  });

  it("every refusal of every layer has a stable code and HTTP status", () => {
    const codes = Object.keys(SEND_INTENT_STATUS);
    for (const code of Object.keys(SENDER_REFUSAL_MESSAGES)) expect(codes, `sender ${code}`).toContain(code);
    for (const code of ["RECIPIENT_INVALID", "SUPPRESSED", "DO_NOT_EMAIL", "PURPOSE_REQUIRED", "PURPOSE_UNKNOWN", "PURPOSE_INACTIVE", "OPTED_OUT", "CONSENT_REQUIRED"]) expect(codes, `recipient ${code}`).toContain(code);
    // Owner decision 14 Dec 2026: the lead's Do not Email flag is a recipient-level refusal (422).
    expect(SEND_INTENT_STATUS.DO_NOT_EMAIL).toBe(422);
    for (const code of CREDIT_REFUSAL_CODES) expect(codes, `credits ${code}`).toContain(code);
    for (const code of ["FORBIDDEN", "FEATURE_DISABLED", "TRIAL_EXPIRED", "TENANT_INACTIVE", "COMMUNICATIONS_PAUSED", "ACTION_UNAVAILABLE"]) expect(codes, `gate ${code}`).toContain(code);
    // P3 WP-3K: reputation and warm-up cap refusals keep their own codes (never folded into FORBIDDEN).
    for (const code of ALLOWANCE_CODES) expect(codes, `allowance ${code}`).toContain(code);
    expect([SEND_INTENT_STATUS.REPUTATION_PAUSED, SEND_INTENT_STATUS.REPUTATION_RESTRICTED, SEND_INTENT_STATUS.DOMAIN_REPUTATION_PAUSED, SEND_INTENT_STATUS.DOMAIN_REPUTATION_RESTRICTED]).toEqual([409, 409, 409, 409]);
    expect([SEND_INTENT_STATUS.DAILY_CAP_EXCEEDED, SEND_INTENT_STATUS.DOMAIN_DAILY_CAP_EXCEEDED]).toEqual([429, 429]);
    for (const [code, status] of Object.entries(SEND_INTENT_STATUS)) expect(status, code).toBeGreaterThanOrEqual(400);
  });
});

describe("tenant claim rules", () => {
  it("entry point from the row; unknown or missing fails closed", () => {
    expect(entryPointOf({ entryPoint: "INDIVIDUAL" })).toBe("INDIVIDUAL");
    expect(entryPointOf({ entryPoint: "CAMPAIGN" })).toBe("CAMPAIGN");
    expect(entryPointOf({ entryPoint: null })).toBeNull();
    expect(entryPointOf({ entryPoint: "toString" })).toBeNull();
    expect(entryPointOf({ entryPoint: "individual" })).toBeNull();
  });

  it("marketing uses the -mkt set, everything else -tx; platform categories have none", () => {
    expect(tenantProfileForCategory("MARKETING")).toBe("MKT");
    expect(tenantProfileForCategory("TRANSACTIONAL")).toBe("TX");
    expect(tenantProfileForCategory("BUSINESS_COMMUNICATION")).toBe("TX");
    expect(tenantProfileForCategory("SYSTEM")).toBeNull();
  });

  it("TENANT_SEND_DISABLED holds the message (no budget spent)", () => {
    expect(COMM_HOLD_ERROR_CODES.has("TENANT_SEND_DISABLED")).toBe(true);
  });

  it("the snapshot's From address", () => {
    expect(addressOfFrom("Acme News <News@Acme.com>")).toBe("news@acme.com");
    expect(addressOfFrom("news@acme.com")).toBe("news@acme.com");
    expect(addressOfFrom("Acme News")).toBeNull();
  });
});

describe("credits follow the tenant message (WP-I contract, intentRef = outbox id)", () => {
  const tx = (state: string | null) => ({ query: vi.fn(async () => ({ rows: state ? [{ state }] : [], rowCount: state ? 1 : 0 })) }) as unknown as Queryable & { query: ReturnType<typeof vi.fn> };
  const ref = { tenantId: "t1", outboxId: "o1", creditReservationId: "r1" };
  const key = { tenantId: "t1", intentRef: "o1" };
  beforeEach(() => Object.values(credits).forEach(fn => fn.mockClear()));

  it("SENT captures one recipient; a held reservation resolves as accepted", async () => {
    await settleTenantCredits(tx("RESERVED"), ref, "SENDING", "SENT");
    expect(credits.captureCredits).toHaveBeenCalledWith(expect.anything(), { ...key, acceptedCount: 1 });
    await settleTenantCredits(tx("HELD"), ref, "UNKNOWN_ACCEPTANCE", "SENT");
    expect(credits.resolveHold).toHaveBeenCalledWith(expect.anything(), { ...key, outcome: "accepted", acceptedCount: 1 });
  });

  it("UNKNOWN_ACCEPTANCE holds; a known failure before acceptance releases", async () => {
    await settleTenantCredits(tx("RESERVED"), ref, "SENDING", "UNKNOWN_ACCEPTANCE");
    expect(credits.holdCredits).toHaveBeenCalledWith(expect.anything(), key);
    for (const to of ["FAILED", "SUPPRESSED", "CANCELLED", "EXPIRED"] as const) await settleTenantCredits(tx("RESERVED"), ref, "SENDING", to);
    expect(credits.releaseCredits).toHaveBeenCalledTimes(4);
  });

  it("an expired UNKNOWN_ACCEPTANCE stays held; a manual TREAT_AS_FAILED resolves the hold as failed; no reservation, no change", async () => {
    await settleTenantCredits(tx("HELD"), ref, "UNKNOWN_ACCEPTANCE", "EXPIRED");
    expect(credits.releaseCredits).not.toHaveBeenCalled();
    expect(credits.resolveHold).not.toHaveBeenCalled();
    await settleTenantCredits(tx("HELD"), ref, "UNKNOWN_ACCEPTANCE", "FAILED", "MANUAL_TREATED_AS_FAILED");
    expect(credits.resolveHold).toHaveBeenCalledWith(expect.anything(), { ...key, outcome: "failed" });
    const none = tx("RESERVED");
    await settleTenantCredits(none, { ...ref, creditReservationId: null }, "SENDING", "SENT");
    expect(none.query).not.toHaveBeenCalled();
    await expect(settleTenantCredits(tx(null), ref, "SENDING", "SENT")).rejects.toThrow("COMM_CREDIT_RESERVATION_MISSING");
  });

  it("a late acceptance after a release, or a repeat capture, never rewrites the ledger here", async () => {
    await settleTenantCredits(tx("RELEASED"), ref, "CANCELLED", "SENT");
    await settleTenantCredits(tx("CAPTURED"), ref, "SENDING", "SENT");
    expect(credits.captureCredits).not.toHaveBeenCalled();
    expect(credits.resolveHold).not.toHaveBeenCalled();
  });
});

describe("legacy safety (static)", () => {
  const source = readFileSync(join(__dirname, "..", "src/lib/server/communications.ts"), "utf8");
  const marketing = readFileSync(join(__dirname, "..", "src/lib/server/marketing-communications.ts"), "utf8");

  it("SES senders (kind set) are excluded from every legacy sender lookup and save", () => {
    expect(source.match(/"kind" is null/g)?.length).toBeGreaterThanOrEqual(7);
    expect(source).toMatch(/from "SenderIdentity"\s+where "tenantId" = \$1 and "kind" is null/);
    expect(source).toMatch(/"SenderIdentity"\."kind" is null/);
    expect(marketing).toMatch(/channel = \$3 and "kind" is null/);
  });

  it("the legacy queue refuses templates of the new model (P3 WP-3B) with a stable code", () => {
    expect(source).toMatch(/TEMPLATE_REQUIRES_COMMUNICATIONS_PATH/);
    expect(source).toMatch(/\(template\.editorType \?\? "plain"\) !== "plain" \|\| Number\(template\.variableCount \?\? 0\) > 0/);
  });
});
