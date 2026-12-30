import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-N: every legacy email producer (queueCommunicationForTenant) follows the
// workspace's email route; WhatsApp/SMS never do. Also the P3 WP-3K hold on the legacy path and the
// BLOCKED connector refusal. The native PG16 check (scripts/comm-wpn-email-routing-native-check.ts)
// runs the same paths against real SQL, RLS and the real intent path.
const state = vi.hoisted(() => ({
  route: null as Record<string, unknown> | null,
  stop: false,
  reputation: "NORMAL",
  calls: [] as Array<{ sql: string; params: unknown[] }>,
  intent: [] as Array<{ entryPoint: string; actor: any; body: any; options?: any }>,
  intentResult: null as null | { refuse?: string },
  template: null as Record<string, unknown> | null,
  // Do-not-contact flags (owner decision 14 Dec 2026) of the message's lead.
  leadFlags: null as Record<string, boolean> | null,
}));
const answer = (sql: string, params: unknown[]) => {
  if (sql.includes('from "TenantEmailRouting"')) return state.route ? [state.route] : [];
  if (sql.includes('from "CommunicationEmergencyStop"')) return [{ active: state.stop }];
  if (sql.includes('from "CommunicationTemplate"')) return state.template ? [state.template] : [];
  if (state.leadFlags && sql.includes('select id from "Lead" where "tenantId" = $1 and id = $2')) return [{ id: params[1] }];
  if (state.leadFlags && sql.includes('select "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp" from "Lead"')) return [state.leadFlags];
  if (sql.includes('insert into "CommunicationOutbox"')) return [{ id: `legacy-${state.calls.length}`, tenantId: params[1], channel: params[2], recipient: params[6], status: params[10], sourceType: params[12] }];
  if (sql.includes('insert into "CommunicationDeliveryEvent"')) return [{ id: "event-1", tenantId: params[1], eventType: params[4], providerPayload: params[6] }];
  if (sql.includes('insert into "CommunicationProviderConfig"')) return [{ id: "p-1", tenantId: params[1], channel: params[2], providerType: params[3], name: params[4], config: {}, secretConfig: {}, isActive: true, inserted: false }];
  return [];
};
const record = (sql: string, params: unknown[] = []) => { state.calls.push({ sql, params }); return answer(sql, params); };
vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => record(sql, params)),
  queryOne: vi.fn(async (sql: string, params: unknown[] = []) => record(sql, params)[0] ?? null),
  queryAsSystem: vi.fn(async () => []),
  queryOneAsSystem: vi.fn(async () => null),
  execute: vi.fn(async () => 1),
  executeAsSystem: vi.fn(async () => 1),
  jsonbParam: (value: unknown) => JSON.stringify(value ?? null),
}));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_c: unknown, work: (tx: unknown) => unknown) => work({ query: async (sql: string, params: unknown[] = []) => ({ rows: record(sql, params), rowCount: 1 }) }) }));
vi.mock("@/lib/server/user-management-context", () => ({ withUserManagementContext: (tenantId: string, _a: unknown, work: (c: unknown) => unknown) => work({ id: "", tenantId }) }));
vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => null) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => []) }));
vi.mock("@/lib/repositories/activities-postgres", () => ({ createMessageActivity: vi.fn(async () => null), updateMessageActivityForEvent: vi.fn(async () => null) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));
vi.mock("@/lib/server/webhook-outbox", () => ({ enqueueWebhookEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/marketplace-events", () => ({ enqueueAppEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/phone", () => ({ getPhoneInputCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/server/outbound-request-guard", () => ({ assertSafeSmtpDestination: vi.fn(async (host: string) => ({ address: "93.184.216.34", servername: host })), assertSafeOutboundUrl: vi.fn(), resolveSafeOutboundDestination: vi.fn(), UnsafeDestinationError: class extends Error {} }));
vi.mock("@/lib/server/comm-reputation", () => ({ checkSendingAllowance: vi.fn(async () => ({ ok: true, state: state.reputation, remaining: null, dailyCap: null })) }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({
  getCurrentUserById: vi.fn(async (id: string) => ({ id, tenantId: "tenant-a", role: { permissions: { modules: { admin: "full" } } }, isTenantAdmin: true, status: "ACTIVE", deletedAt: null })),
}));
vi.mock("@/lib/server/comm-send-intent", () => {
  class SendIntentError extends Error {
    readonly status = 409;
    constructor(readonly code: string) { super(code); this.name = "SendIntentError"; }
  }
  return {
    SendIntentError,
    createSendIntent: vi.fn(async (entryPoint: string, actor: unknown, body: unknown, _deps?: unknown, options?: unknown) => {
      state.intent.push({ entryPoint, actor, body, ...(options ? { options } : {}) });
      if (state.intentResult?.refuse) throw new SendIntentError(state.intentResult.refuse);
      return { status: 202, entryPoint, messages: [{ index: 0, messageRef: "msg-1", duplicate: false }], refused: [] };
    }),
  };
});

const sessionUser = { id: "user-a", tenantId: "tenant-a", isTenantAdmin: false, role: { permissions: { modules: { leads: "full" } } } };
const legacyInserts = () => state.calls.filter(call => call.sql.includes('insert into "CommunicationOutbox"'));
const events = () => state.calls.filter(call => call.sql.includes('insert into "CommunicationDeliveryEvent"'));
const routeRow = (routeState: string, over: Record<string, unknown> = {}) => {
  const ses = routeState === "SES" || routeState === "BLOCKED";
  return {
    state: routeState, canaryPercent: 0, canaryUserIds: [], canarySources: [], marketingPurposeKey: "newsletter", canaryStartedAt: new Date(),
    sesSince: ses ? new Date() : null, legacyRollbackUntil: ses ? new Date(Date.now() + 86_400_000) : null, blockedAt: routeState === "BLOCKED" ? new Date() : null, version: 2, ...over,
  };
};
const email = (over: Record<string, unknown> = {}) => ({ channel: "EMAIL" as const, recipient: "Lead@Example.test", subject: "Hello", body: "Plain body", entityType: "LEAD", entityId: "lead-1", ...over });

beforeEach(() => Object.assign(state, { route: null, stop: false, reputation: "NORMAL", calls: [], intent: [], intentResult: null, template: null, leadFlags: null }));

async function queue(user: unknown, input: Record<string, unknown>) {
  const { queueCommunicationForTenant } = await import("@/lib/server/communications");
  return queueCommunicationForTenant(user as never, input as never);
}

describe("do-not-contact flags at legacy enqueue (owner decision 14 Dec 2026)", () => {
  const noFlags = { doNotEmail: false, doNotCall: false, doNotSms: false, doNotWhatsapp: false };
  it("Do not Email: a legacy email to the lead is recorded SUPPRESSED with DO_NOT_EMAIL, whatever the source (transactional too)", async () => {
    state.leadFlags = { ...noFlags, doNotEmail: true };
    for (const sourceType of ["MANUAL", "CASE_AUTO_ACK", "AUTOMATION"]) {
      expect((await queue(sessionUser, email({ sourceType }))).status).toBe("SUPPRESSED");
    }
    expect(events().map(call => call.params[6])).toEqual([{ reason: "DO_NOT_EMAIL" }, { reason: "DO_NOT_EMAIL" }, { reason: "DO_NOT_EMAIL" }]);
    // The lead's opt-outs are the flags now: the legacy per-record consent table isn't read for a lead.
    expect(state.calls.some(call => call.sql.includes('from "CommunicationConsent"') && call.sql.includes("channel = $4"))).toBe(false);
  });
  it("a portal's sign-in code goes out all the same (owner, 30 Dec 2026); its news and receipts don't", async () => {
    state.leadFlags = { ...noFlags, doNotEmail: true };
    const sent = [];
    for (const sourceType of ["PORTAL_CODE", "PORTAL_MESSAGE", "PORTAL_RECEIPT"]) sent.push((await queue(sessionUser, email({ sourceType }))).status);
    expect(sent).toEqual(["QUEUED", "SUPPRESSED", "SUPPRESSED"]);
    state.route = routeRow("SES");
    await queue(sessionUser, email({ sourceType: "PORTAL_CODE", mergedFields: [] }));
    await queue(sessionUser, email({ sourceType: "PORTAL_MESSAGE", mergedFields: [] }));
    expect(state.intent.map((call) => call.options)).toEqual([{ mergedFields: [], signInCode: true }, { mergedFields: [] }]);
  });
  it("Do not SMS / Do not WhatsApp block that channel only (DO_NOT_SMS / DO_NOT_WHATSAPP); email still goes", async () => {
    state.leadFlags = { ...noFlags, doNotSms: true };
    const sms = await queue(sessionUser, { channel: "SMS", recipient: "+919876543210", body: "Hi", sourceType: "MANUAL", entityType: "LEAD", entityId: "lead-1" });
    const wa = await queue(sessionUser, { channel: "WHATSAPP", recipient: "+919876543210", body: "Hi", sourceType: "MANUAL", entityType: "OPPORTUNITY", entityId: "opp-1" });
    const mail = await queue(sessionUser, email({ sourceType: "MANUAL" }));
    expect(sms.status).toBe("SUPPRESSED");
    expect([wa.status, mail.status]).toEqual(["QUEUED", "QUEUED"]); // the opportunity lookup finds no linked lead in this fixture
    expect(events().map(call => call.params[6])).toEqual([{ reason: "DO_NOT_SMS" }]);
    state.calls = [];
    state.leadFlags = { ...noFlags, doNotWhatsapp: true };
    expect((await queue(sessionUser, { channel: "WHATSAPP", recipient: "+919876543210", body: "Hi", sourceType: "AUTOMATION", entityType: "LEAD", entityId: "lead-1" })).status).toBe("SUPPRESSED");
    expect(events().map(call => call.params[6])).toEqual([{ reason: "DO_NOT_WHATSAPP" }]);
  });
});

describe("route per state", () => {
  it("LEGACY (no row): the composer's email goes to B10 as before (dispatcher LEGACY), no intent", async () => {
    const row = await queue(sessionUser, email({ sourceType: "MANUAL" }));
    expect(legacyInserts()).toHaveLength(1);
    expect(legacyInserts()[0].sql).toContain("'LEGACY'");
    expect(row.status).toBe("QUEUED");
    expect(state.intent).toHaveLength(0);
  });

  it.each([
    ["MANUAL (composer)", sessionUser, "MANUAL", "INDIVIDUAL", "USER", "BUSINESS_COMMUNICATION", "business_updates"],
    ["AI_ASSISTANT (approved draft, bare user re-read)", { id: "user-a", tenantId: "tenant-a" }, "AI_ASSISTANT", "INDIVIDUAL", "USER", "BUSINESS_COMMUNICATION", "business_updates"],
    ["CASE_MACRO", sessionUser, "CASE_MACRO", "INDIVIDUAL", "USER", "TRANSACTIONAL", "transactional"],
    ["AUTOMATION (send_email node / journeys)", { id: "user-a", tenantId: "tenant-a" }, "AUTOMATION", "WORKFLOW", "WORKFLOW", "MARKETING", "newsletter"],
    ["CASE_AUTO_ACK (case acknowledgement)", { id: "system", tenantId: "tenant-a" }, "CASE_AUTO_ACK", "WORKFLOW", "WORKFLOW", "TRANSACTIONAL", "transactional"],
    ["CASE_SURVEY", { id: "system", tenantId: "tenant-a" }, "CASE_SURVEY", "WORKFLOW", "WORKFLOW", "TRANSACTIONAL", "transactional"],
    ["REPORT_SCHEDULE", { id: "user-a", tenantId: "tenant-a" }, "REPORT_SCHEDULE", "WORKFLOW", "WORKFLOW", "TRANSACTIONAL", "transactional"],
    ["MARKETING_CAMPAIGN (running legacy launch)", { id: "user-a", tenantId: "tenant-a" }, "MARKETING_CAMPAIGN", "CAMPAIGN", "WORKFLOW", "MARKETING", "newsletter"],
    ["a manual send by the system actor", { id: "system", tenantId: "tenant-a" }, "MANUAL", "WORKFLOW", "WORKFLOW", "BUSINESS_COMMUNICATION", "business_updates"],
  ])("SES: %s goes through the intent path, never B10", async (_label, user, sourceType, entryPoint, actorKind, category, purposeKey) => {
    state.route = routeRow("SES");
    const row = await queue(user, email({ sourceType, providerConfigId: "legacy-provider", senderIdentityId: "legacy-sender" }));
    expect(legacyInserts()).toHaveLength(0);
    expect(state.intent).toHaveLength(1);
    const call = state.intent[0];
    expect(call.entryPoint).toBe(entryPoint);
    expect(call.actor.kind).toBe(actorKind);
    if (actorKind === "USER") expect(call.actor.user).toMatchObject({ id: "user-a", tenantId: "tenant-a" });
    else expect(call.actor).toEqual({ kind: "WORKFLOW", tenantId: "tenant-a" });
    expect(call.body).toEqual({ category, purposeKey, recipients: [{ to: "lead@example.test", record: { entityType: "LEAD", entityId: "lead-1" } }], subject: "Hello", text: "Plain body" });
    expect(row).toMatchObject({ id: "msg-1", status: "QUEUED", dispatcher: "COMM_SERVICE", routeReason: "STATE_SES" });
  });

  it("BLOCKED routes every email the same way; the automation node's declared category/purpose is used", async () => {
    state.route = routeRow("BLOCKED");
    await queue({ id: "user-a", tenantId: "tenant-a" }, email({ sourceType: "AUTOMATION", entityType: "CASE", emailIntent: { category: "TRANSACTIONAL", purposeKey: null } }));
    expect(legacyInserts()).toHaveLength(0);
    expect(state.intent[0].body).toMatchObject({ category: "TRANSACTIONAL", purposeKey: "transactional", recipients: [{ to: "lead@example.test" }] });
    expect(state.intent[0].body.recipients[0].record).toBeUndefined();
  });

  it("a missing subject gets a placeholder; a new-model template is passed by id on SES and refused on LEGACY", async () => {
    state.route = routeRow("SES");
    state.template = { id: "tpl-1", channel: "EMAIL", subject: "S", body: "B", editorType: "blocks", variableCount: 0, approvalStatus: "APPROVED" };
    await queue(sessionUser, email({ sourceType: "MANUAL", templateId: "tpl-1", subject: null, body: null }));
    expect(state.intent[0].body).toMatchObject({ templateId: "tpl-1" });
    expect(state.intent[0].body.subject).toBeUndefined();
    state.route = null;
    await expect(queue(sessionUser, email({ sourceType: "MANUAL", templateId: "tpl-1" }))).rejects.toThrow("TEMPLATE_REQUIRES_COMMUNICATIONS_PATH");
    state.route = routeRow("SES");
    state.template = null;
    await queue(sessionUser, email({ sourceType: "MANUAL", subject: null }));
    expect(state.intent.at(-1)!.body.subject).toBe("(no subject)");
  });
});

describe("canary", () => {
  it("allowlisted user and source go through the intent path; others stay LEGACY", async () => {
    state.route = routeRow("SES_CANARY", { canaryUserIds: ["user-a"], canarySources: ["CASE_AUTO_ACK"] });
    const routed = await queue(sessionUser, email({ sourceType: "MANUAL" }));
    expect(routed).toMatchObject({ dispatcher: "COMM_SERVICE", routeReason: "CANARY_SELECTED" });
    await queue({ id: "system", tenantId: "tenant-a" }, email({ sourceType: "CASE_AUTO_ACK" }));
    expect(state.intent).toHaveLength(2);
    await queue({ ...sessionUser, id: "user-b" }, email({ sourceType: "MANUAL" }));
    expect(state.intent).toHaveLength(2);
    expect(legacyInserts()).toHaveLength(1);
  });

  it("100 % sends every non-campaign email through the intent path; legacy campaigns stay LEGACY during the canary", async () => {
    state.route = routeRow("SES_CANARY", { canaryPercent: 100 });
    await queue({ id: "system", tenantId: "tenant-a" }, email({ sourceType: "REPORT_SCHEDULE" }));
    await queue({ id: "user-a", tenantId: "tenant-a" }, email({ sourceType: "MARKETING_CAMPAIGN" }));
    expect(state.intent).toHaveLength(1);
    expect(legacyInserts()).toHaveLength(1);
  });
});

describe("WhatsApp and SMS are untouched", () => {
  it.each(["SES", "BLOCKED"])("%s: WhatsApp and SMS still go to their legacy connectors", async (routeState) => {
    state.route = routeRow(routeState);
    await queue(sessionUser, { channel: "WHATSAPP", recipient: "+919876543210", body: "Hi", sourceType: "MANUAL" });
    await queue(sessionUser, { channel: "SMS", recipient: "+919876543210", body: "Hi", sourceType: "AUTOMATION" });
    expect(state.intent).toHaveLength(0);
    expect(legacyInserts().map(call => call.params[2])).toEqual(["WHATSAPP", "SMS"]);
    expect(state.calls.some(call => call.sql.includes('from "TenantEmailRouting"'))).toBe(false);
  });
});

describe("refusals on the routed path", () => {
  it("a recipient-level refusal returns SUPPRESSED (never thrown) and fires the immediate fallback", async () => {
    state.route = routeRow("SES");
    state.intentResult = { refuse: "CONSENT_REQUIRED" };
    const row = await queue({ id: "user-a", tenantId: "tenant-a" }, email({ sourceType: "AUTOMATION", fallback: { channel: "SMS", recipient: "+919876543210", body: "SMS instead" } }));
    expect(row).toMatchObject({ id: null, status: "SUPPRESSED", refusal: "CONSENT_REQUIRED", dispatcher: "COMM_SERVICE" });
    expect(legacyInserts().map(call => call.params[2])).toEqual(["SMS"]);
  });

  it("any other refusal is thrown with its stable code and nothing goes to the legacy connector", async () => {
    state.route = routeRow("SES");
    state.intentResult = { refuse: "SENDER_REQUIRED" };
    await expect(queue(sessionUser, email({ sourceType: "MANUAL" }))).rejects.toMatchObject({ code: "SENDER_REQUIRED", name: "SendIntentError" });
    expect(legacyInserts()).toHaveLength(0);
  });

  it("the emergency stop on a routed workspace is SUPPRESSED (COMMUNICATIONS_PAUSED) with no intent and no fallback", async () => {
    state.route = routeRow("SES");
    state.stop = true;
    const row = await queue(sessionUser, email({ sourceType: "MANUAL", fallback: { channel: "SMS", recipient: "+919876543210", body: "x" } }));
    expect(row).toMatchObject({ status: "SUPPRESSED", refusal: "COMMUNICATIONS_PAUSED" });
    expect(state.intent).toHaveLength(0);
    expect(legacyInserts()).toHaveLength(0);
  });
});

describe("P3 WP-3K: enforced reputation state on the legacy path", () => {
  it("pure rule: PAUSED holds everything, RESTRICTED only marketing sources", async () => {
    const { legacyReputationHoldFor } = await import("@/lib/server/communications");
    expect(legacyReputationHoldFor("PAUSED", "MANUAL")).toBe("REPUTATION_PAUSED");
    expect(legacyReputationHoldFor("RESTRICTED", "AUTOMATION")).toBe("REPUTATION_RESTRICTED");
    expect(legacyReputationHoldFor("RESTRICTED", "MARKETING_CAMPAIGN")).toBe("REPUTATION_RESTRICTED");
    expect(legacyReputationHoldFor("RESTRICTED", "MANUAL")).toBeNull();
    expect(legacyReputationHoldFor("RESTRICTED", "CASE_AUTO_ACK")).toBeNull();
    expect(legacyReputationHoldFor("WARNED", "AUTOMATION")).toBeNull();
    expect(legacyReputationHoldFor("NORMAL", "AUTOMATION")).toBeNull();
  });

  // Coordinator ruling (P2 LEDGER, WP-N entry; implemented with the do-not-contact flags, 14 Dec 2026): the
  // WP-3K state is an EMAIL reputation, so PAUSED holds email only; WhatsApp and SMS go out as usual.
  it("PAUSED: every legacy EMAIL is recorded SUPPRESSED with REPUTATION_PAUSED, no fallback, never thrown; SMS is not held", async () => {
    state.reputation = "PAUSED";
    const a = await queue(sessionUser, email({ sourceType: "MANUAL", fallback: { channel: "SMS", recipient: "+919876543210", body: "x" } }));
    const b = await queue(sessionUser, { channel: "SMS", recipient: "+919876543210", body: "Hi", sourceType: "CASE_AUTO_ACK" });
    expect([a.status, b.status]).toEqual(["SUPPRESSED", "QUEUED"]);
    expect(legacyInserts()).toHaveLength(2);
    expect(events().map(call => call.params[6])).toEqual([{ reason: "REPUTATION_PAUSED" }]);
  });

  it("legacyReputationHoldFor holds email only (PAUSED: all email; RESTRICTED: marketing email)", async () => {
    const { legacyReputationHoldFor } = await import("@/lib/server/communications");
    expect(legacyReputationHoldFor("PAUSED", "MANUAL", "EMAIL")).toBe("REPUTATION_PAUSED");
    expect(legacyReputationHoldFor("PAUSED", "MANUAL", "SMS")).toBeNull();
    expect(legacyReputationHoldFor("PAUSED", "AUTOMATION", "WHATSAPP")).toBeNull();
    expect(legacyReputationHoldFor("RESTRICTED", "AUTOMATION", "SMS")).toBeNull();
    expect(legacyReputationHoldFor("RESTRICTED", "AUTOMATION", "EMAIL")).toBe("REPUTATION_RESTRICTED");
  });

  it("RESTRICTED: marketing sources held, business/transactional sent", async () => {
    state.reputation = "RESTRICTED";
    const held = await queue({ id: "user-a", tenantId: "tenant-a" }, email({ sourceType: "AUTOMATION" }));
    const sent = await queue(sessionUser, email({ sourceType: "MANUAL" }));
    expect([held.status, sent.status]).toEqual(["SUPPRESSED", "QUEUED"]);
    expect(events().map(call => call.params[6])).toEqual([{ reason: "REPUTATION_RESTRICTED" }]);
  });

  it("a routed workspace held by reputation gets a SUPPRESSED result without an intent", async () => {
    state.route = routeRow("SES");
    state.reputation = "PAUSED";
    const row = await queue(sessionUser, email({ sourceType: "MANUAL" }));
    expect(row).toMatchObject({ status: "SUPPRESSED", refusal: "REPUTATION_PAUSED", dispatcher: "COMM_SERVICE" });
    expect(state.intent).toHaveLength(0);
  });
});

describe("the legacy email connector after the rollback window (BLOCKED)", () => {
  const admin = { id: "admin-a", tenantId: "tenant-a" };
  it("an EMAIL connector can't be created or switched on (LEGACY_EMAIL_CONNECTOR_BLOCKED); inactive is allowed; WhatsApp/SMS unaffected", async () => {
    state.route = routeRow("BLOCKED");
    const { upsertCommunicationProviderForTenant } = await import("@/lib/server/communications");
    await expect(upsertCommunicationProviderForTenant(admin, { channel: "EMAIL", providerType: "GENERIC_HTTP", name: "Mail" } as never)).rejects.toThrow("LEGACY_EMAIL_CONNECTOR_BLOCKED");
    expect(state.calls.some(call => call.sql.includes('insert into "CommunicationProviderConfig"'))).toBe(false);
    await expect(upsertCommunicationProviderForTenant(admin, { channel: "EMAIL", providerType: "GENERIC_HTTP", name: "Mail", isActive: false } as never)).resolves.toBeTruthy();
    await expect(upsertCommunicationProviderForTenant(admin, { channel: "WHATSAPP", providerType: "GENERIC_HTTP", name: "WA" } as never)).resolves.toBeTruthy();
    state.route = routeRow("SES");
    await expect(upsertCommunicationProviderForTenant(admin, { channel: "EMAIL", providerType: "GENERIC_HTTP", name: "Mail" } as never)).resolves.toBeTruthy();
  });
});
