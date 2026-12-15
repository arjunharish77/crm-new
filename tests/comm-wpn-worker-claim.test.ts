import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-N: the B10 worker's claim-time checks on LEGACY rows, before any provider contact:
// the BLOCKED legacy email connector (Q14), the WP-H eligibility recheck (WP-J's list for WP-N; audit F05)
// and the P3 WP-3K reputation hold (PAUSED held like the emergency stop; RESTRICTED holds marketing).
// Also the report delivery queue on a routed workspace. These checks run on the worker's own transaction,
// so the existing worker tests' mocked queryOne sequences are unchanged; real SQL is in the native check.
const state = vi.hoisted(() => ({
  route: null as Record<string, unknown> | null,
  message: null as Record<string, unknown> | null,
  report: null as Record<string, unknown> | null,
  preferenceBlock: null as string | null,
  reputation: "NORMAL",
  sql: [] as Array<{ sql: string; params: unknown[] }>,
  intents: [] as Array<{ entryPoint: string; body: any }>,
  refuse: null as string | null,
  // Do-not-contact flags (owner decision 14 Dec 2026) of the message's lead, read on the worker transaction.
  leadFlags: null as Record<string, boolean> | null,
}));
const log = (sql: string, params: unknown[] = []) => state.sql.push({ sql, params });
vi.mock("@/lib/db/query", () => ({
  queryAsSystem: vi.fn(async (sql: string) => {
    log(sql);
    if (sql.includes('from "ReportEmailDelivery"')) return state.report ? [{ id: state.report.id, tenantId: "tenant-1" }] : [];
    return state.message ? [{ id: state.message.id, tenantId: "tenant-1", channel: state.message.channel }] : [];
  }),
  query: vi.fn(async (sql: string, params: unknown[] = []) => { log(sql, params); return sql.includes("update") || sql.includes("insert") ? [{ id: "x" }] : []; }),
  queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
    log(sql, params);
    if (sql.includes("/* communication worker target */")) return { id: params[0] };
    if (sql.includes("/* communication worker message */")) return state.message;
    if (sql.includes("/* communication worker report */")) return state.report;
    if (sql.includes('from "CommunicationProviderConfig"')) return { id: "p-1", channel: state.message?.channel, providerType: "GENERIC_HTTP", config: { endpointUrl: "https://provider.example/send", bodyTemplate: { to: "{{recipient}}" } }, secretConfig: {} };
    if (sql.includes('from "SenderIdentity"')) return { id: "s-1", address: "from@example.test" };
    if (sql.includes('insert into "CommunicationDeliveryEvent"')) return { id: "event-1", tenantId: "tenant-1", eventType: params[4] };
    if (sql.includes('update "CommunicationOutbox"') || sql.includes('update "ReportEmailDelivery"')) return { id: "x" };
    return null;
  }),
  execute: vi.fn(async () => 1),
  executeAsSystem: vi.fn(async () => 1),
  queryOneAsSystem: vi.fn(async () => null),
  jsonbParam: (value: unknown) => JSON.stringify(value ?? null),
}));
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: (_c: unknown, work: (tx: unknown) => unknown) => work({
    query: async (sql: string, params: unknown[] = []) => {
      log(sql, params);
      if (sql.includes('from "TenantEmailRouting"')) return { rows: state.route ? [state.route] : [], rowCount: 0 };
      if (state.leadFlags && sql.includes('select id from "Lead" where "tenantId" = $1 and id = $2')) return { rows: [{ id: params[1] }], rowCount: 1 };
      if (state.leadFlags && sql.includes('select o."leadId" from "Opportunity" o')) return { rows: [{ leadId: "lead-1" }], rowCount: 1 };
      if (state.leadFlags && sql.includes('select "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp" from "Lead"')) return { rows: [state.leadFlags], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  }),
}));
vi.mock("@/lib/server/comm-preferences", () => ({
  legacyPreferenceBlock: vi.fn(async () => state.preferenceBlock),
  mirrorLegacyConsent: vi.fn(), mirrorLegacySuppression: vi.fn(),
}));
vi.mock("@/lib/server/comm-reputation", () => ({ checkSendingAllowance: vi.fn(async () => ({ ok: true, state: state.reputation })) }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => null) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => []) }));
vi.mock("@/lib/repositories/activities-postgres", () => ({ createMessageActivity: vi.fn(async () => null), updateMessageActivityForEvent: vi.fn(async () => null) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));
vi.mock("@/lib/server/webhook-outbox", () => ({ enqueueWebhookEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/marketplace-events", () => ({ enqueueAppEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/outbound-request-guard", () => ({
  assertSafeOutboundUrl: vi.fn(async () => undefined),
  resolveSafeOutboundDestination: vi.fn(async (raw: string) => ({ url: new URL(raw), hostname: new URL(raw).hostname, addresses: [{ address: "93.184.216.34", family: 4 as const }] })),
  assertSafeSmtpDestination: vi.fn(async (host: string) => ({ address: "93.184.216.34", servername: host })),
  UnsafeDestinationError: class extends Error {},
}));
vi.mock("@/lib/server/comm-send-intent", () => {
  class SendIntentError extends Error {
    readonly status = 409;
    constructor(readonly code: string) { super(code); this.name = "SendIntentError"; }
  }
  return {
    SendIntentError,
    createSendIntent: vi.fn(async (entryPoint: string, _actor: unknown, body: unknown) => {
      state.intents.push({ entryPoint, body: body as never });
      if (state.refuse) throw new SendIntentError(state.refuse);
      return { status: 202, entryPoint, messages: [{ index: 0, messageRef: `m-${state.intents.length}`, duplicate: false }], refused: [] };
    }),
  };
});

const message = (over: Record<string, unknown> = {}) => ({
  id: "outbox-1", tenantId: "tenant-1", channel: "EMAIL", recipient: "lead@example.test", subject: "S", body: "B", payload: {},
  attempts: 0, entityType: "LEAD", entityId: "lead-1", sourceType: "MANUAL", sourceId: null, ...over,
});
const routeRow = (routeState: string) => ({ state: routeState, canaryPercent: 0, canaryUserIds: [], canarySources: [], marketingPurposeKey: "newsletter", canaryStartedAt: new Date(), sesSince: new Date(), legacyRollbackUntil: new Date(), blockedAt: routeState === "BLOCKED" ? new Date() : null, version: 3 });
const touched = (needle: string) => state.sql.filter(call => call.sql.includes(needle));

beforeEach(() => {
  Object.assign(state, { route: null, message: null, report: null, preferenceBlock: null, reputation: "NORMAL", sql: [], intents: [], refuse: null, leadFlags: null });
  vi.restoreAllMocks();
});

async function tick() {
  const { processCommunicationOutbox } = await import("@/lib/server/communications");
  return processCommunicationOutbox(10, new Date());
}

describe("B10 claim-time checks", () => {
  it("BLOCKED: a leftover LEGACY email row is FAILED with LEGACY_EMAIL_CONNECTOR_BLOCKED before any claim or provider contact", async () => {
    state.route = routeRow("BLOCKED");
    state.message = message();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await tick();
    expect(result.processed).toEqual([{ id: "outbox-1", status: "FAILED", reason: "LEGACY_EMAIL_CONNECTOR_BLOCKED" }]);
    expect(touched("attempts = attempts + 1")).toHaveLength(0);
    expect(touched('from "CommunicationProviderConfig"')).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    const write = touched('update "CommunicationOutbox" set status = $1, error = $2')[0];
    expect(write.params.slice(0, 2)).toEqual(["FAILED", "LEGACY_EMAIL_CONNECTOR_BLOCKED"]);
    expect(touched('insert into "CommunicationDeliveryEvent"')[0].params[4]).toBe("FAILED");
  });

  it("BLOCKED never touches WhatsApp/SMS: the row is claimed and sent through its connector (no WP-H email check)", async () => {
    state.route = routeRow("BLOCKED");
    state.message = message({ channel: "WHATSAPP", recipient: "+919876543210" });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
    const { legacyPreferenceBlock } = await import("@/lib/server/comm-preferences");
    const result = await tick();
    expect(result.processed).toEqual([{ id: "outbox-1", status: "SENT" }]);
    expect(legacyPreferenceBlock).not.toHaveBeenCalled();
    expect(touched('from "TenantEmailRouting"')).toHaveLength(0);
  });

  it("WP-H at claim (tenant still on LEGACY): an opt-out recorded since enqueue suppresses the row, no provider contact", async () => {
    state.message = message({ sourceType: "AUTOMATION" });
    state.preferenceBlock = "OPTED_OUT";
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { legacyPreferenceBlock } = await import("@/lib/server/comm-preferences");
    const result = await tick();
    expect(result.processed).toEqual([{ id: "outbox-1", status: "SUPPRESSED", reason: "OPTED_OUT" }]);
    expect(vi.mocked(legacyPreferenceBlock).mock.calls[0].slice(0, 5)).toEqual(["tenant-1", "EMAIL", "lead@example.test", "AUTOMATION", { entityType: "LEAD", entityId: "lead-1" }]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(touched("attempts = attempts + 1")).toHaveLength(0);
  });

  it("no block: the row is claimed and sent as before (checks run on the worker transaction, before the claim)", async () => {
    state.message = message();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
    const result = await tick();
    expect(result.processed).toEqual([{ id: "outbox-1", status: "SENT" }]);
    const order = state.sql.map(call => call.sql);
    expect(order.findIndex(sql => sql.includes('from "TenantEmailRouting"'))).toBeLessThan(order.findIndex(sql => sql.includes("attempts = attempts + 1")));
  });
});

describe("do-not-contact flags at claim (owner decision 14 Dec 2026)", () => {
  it("Do not Email set since enqueue: the email row is SUPPRESSED with DO_NOT_EMAIL, no provider contact", async () => {
    state.message = message();
    state.preferenceBlock = "DO_NOT_EMAIL";
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect((await tick()).processed).toEqual([{ id: "outbox-1", status: "SUPPRESSED", reason: "DO_NOT_EMAIL" }]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(touched("attempts = attempts + 1")).toHaveLength(0);
  });

  it("Do not SMS / Do not WhatsApp set since enqueue: the row is SUPPRESSED with DO_NOT_SMS / DO_NOT_WHATSAPP", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    state.leadFlags = { doNotEmail: false, doNotCall: false, doNotSms: true, doNotWhatsapp: false };
    state.message = message({ channel: "SMS", recipient: "+919876543210" });
    expect((await tick()).processed).toEqual([{ id: "outbox-1", status: "SUPPRESSED", reason: "DO_NOT_SMS" }]);
    state.leadFlags = { doNotEmail: false, doNotCall: false, doNotSms: false, doNotWhatsapp: true };
    state.message = message({ channel: "WHATSAPP", recipient: "+919876543210", entityType: "OPPORTUNITY", entityId: "opp-1" });
    expect((await tick()).processed).toEqual([{ id: "outbox-1", status: "SUPPRESSED", reason: "DO_NOT_WHATSAPP" }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("an SMS row is sent when only Do not Email / Do not Call are set (each flag governs its own channel)", async () => {
    state.leadFlags = { doNotEmail: true, doNotCall: true, doNotSms: false, doNotWhatsapp: false };
    state.message = message({ channel: "SMS", recipient: "+919876543210" });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
    expect((await tick()).processed).toEqual([{ id: "outbox-1", status: "SENT" }]);
  });
});

describe("P3 WP-3K on B10", () => {
  it("PAUSED holds EMAIL rows only: discovery skips email rows of a paused workspace, an SMS row's claim target doesn't check the state", async () => {
    state.message = message({ channel: "SMS", recipient: "+919876543210" });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
    state.reputation = "PAUSED";
    expect((await tick()).processed).toEqual([{ id: "outbox-1", status: "SENT" }]);
    const discovery = state.sql.find(call => call.sql.includes('from "CommunicationOutbox" o') && call.sql.includes("o.dispatcher = 'LEGACY'"));
    expect(discovery?.sql).toContain("o.channel = 'EMAIL' and exists");
    expect(touched("/* communication worker target */")[0].sql).not.toContain("rs.state = 'PAUSED'");
  });

  it("PAUSED: discovery and the claim/recheck target skip the workspace (held like the emergency stop)", async () => {
    state.message = message();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
    await tick();
    expect(state.sql[1].sql).toContain('"CommunicationSendingState"');
    expect(state.sql[1].sql).toContain("rs.state = 'PAUSED'");
    expect(touched("/* communication worker target */")[0].sql).toContain("rs.state = 'PAUSED'");
  });

  it("RESTRICTED: a marketing row goes back to the queue for 5 minutes, untouched otherwise; a business row is sent", async () => {
    state.reputation = "RESTRICTED";
    state.message = message({ sourceType: "MARKETING_CAMPAIGN" });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const before = Date.now();
    const held = await tick();
    expect(held.processed).toEqual([{ id: "outbox-1", status: "HELD", reason: "REPUTATION_RESTRICTED" }]);
    const write = touched("set status = 'QUEUED', \"leaseExpiresAt\" = null, \"nextAttemptAt\" = $1")[0];
    expect(new Date(String(write.params[0])).getTime()).toBeGreaterThanOrEqual(before + 5 * 60_000 - 1000);
    expect(fetchSpy).not.toHaveBeenCalled();
    state.sql = [];
    state.message = message({ sourceType: "MANUAL" });
    fetchSpy.mockResolvedValueOnce(new Response("{}", { status: 200 }));
    expect((await tick()).processed).toEqual([{ id: "outbox-1", status: "SENT" }]);
  });
});

describe("report deliveries on a routed workspace", () => {
  it("SES: each recipient goes through the intent path with a per-recipient idempotency key; no LEGACY row", async () => {
    state.route = routeRow("SES");
    state.report = { id: "rep-1", tenantId: "tenant-1", reportKey: "leads", recipients: ["A@x.test", "b@x.test"], subject: "Weekly", body: "Report body", format: "LINK" };
    await tick();
    expect(state.intents.map(call => [call.entryPoint, call.body.idempotencyKey, call.body.recipients[0].to, call.body.category])).toEqual([
      ["WORKFLOW", "rep.rep-1.0", "a@x.test", "TRANSACTIONAL"],
      ["WORKFLOW", "rep.rep-1.1", "b@x.test", "TRANSACTIONAL"],
    ]);
    expect(touched('insert into "CommunicationOutbox"')).toHaveLength(0);
    expect(touched('update "ReportEmailDelivery"')[0].params.slice(0, 1)).toEqual(["SENT"]);
  });

  it("a refusal that isn't about the recipient fails the delivery with its code when nothing was queued", async () => {
    state.route = routeRow("SES");
    state.refuse = "PRICE_NOT_CONFIGURED";
    state.report = { id: "rep-2", tenantId: "tenant-1", reportKey: "leads", recipients: ["a@x.test"], subject: "Weekly", body: "B", format: "LINK" };
    await tick();
    const write = touched('update "ReportEmailDelivery"')[0];
    expect(write.params[0]).toBe("FAILED");
    expect(write.params[4]).toBe("PRICE_NOT_CONFIGURED");
  });

  it("LEGACY: rows are inserted for B10 as before", async () => {
    state.report = { id: "rep-3", tenantId: "tenant-1", reportKey: "leads", recipients: ["a@x.test"], subject: "Weekly", body: "B", format: "LINK" };
    await tick();
    expect(touched('insert into "CommunicationOutbox"')).toHaveLength(1);
    expect(state.intents).toHaveLength(0);
  });
});
