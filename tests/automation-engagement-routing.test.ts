import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Communications P3 WP-3N: the routing additions in communications.ts (queueRoutedEmail) for automation /
// journey steps: a template-version step goes to the intent by id and is refused on the legacy path; the
// step's throttle / quiet hours defer it on the routed path (the legacy path keeps applying them at claim).
// Mocks as tests/comm-wpn-legacy-routing.test.ts. The native check (scripts/automation-engagement-e2e.ts)
// runs the same paths against PostgreSQL 16, RLS, the real intent and the communications service.
const state = vi.hoisted(() => ({
  route: null as Record<string, unknown> | null,
  stop: false,
  reputation: "NORMAL",
  calls: [] as Array<{ sql: string; params: unknown[] }>,
  intent: [] as Array<{ entryPoint: string; actor: any; body: any }>,
  intentResult: null as null | { refuse?: string },
  template: null as Record<string, unknown> | null,
  // Do-not-contact flags (owner decision 14 Dec 2026) of the message's lead.
  leadFlags: null as Record<string, boolean> | null,
  linkCount: 0,
}));
const answer = (sql: string, params: unknown[]) => {
  if (sql.includes('from "TenantEmailRouting"')) return state.route ? [state.route] : [];
  if (sql.includes('from "AutomationMessageLink"')) return [{ n: state.linkCount }];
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
    createSendIntent: vi.fn(async (entryPoint: string, actor: unknown, body: unknown) => {
      state.intent.push({ entryPoint, actor, body });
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

beforeEach(() => Object.assign(state, { route: null, stop: false, reputation: "NORMAL", calls: [], intent: [], intentResult: null, template: null, leadFlags: null, linkCount: 0 }));
afterEach(() => vi.useRealTimers());

async function queue(user: unknown, input: Record<string, unknown>) {
  const { queueCommunicationForTenant } = await import("@/lib/server/communications");
  return queueCommunicationForTenant(user as never, input as never);
}

const system = { id: "system", tenantId: "tenant-a" };
const step = (over: Record<string, unknown> = {}) => email({ sourceType: "AUTOMATION", sourceId: "lead-1", ...over });

describe("template-version steps (P3 WP-3N)", () => {
  it("on SES: the approved version goes to the WORKFLOW intent by id with the template's category; no legacy row, no legacy rendering", async () => {
    state.route = routeRow("SES");
    const result = await queue(system, step({ subject: null, body: "", templateId: "tpl-1", templateStep: true, emailIntent: { category: "MARKETING", purposeKey: null }, idempotencyKey: "wf.0123456789abcdef" }));
    expect(result).toMatchObject({ status: "QUEUED", dispatcher: "COMM_SERVICE", id: "msg-1" });
    expect(state.intent).toHaveLength(1);
    expect(state.intent[0].entryPoint).toBe("WORKFLOW");
    expect(state.intent[0].body).toMatchObject({ category: "MARKETING", purposeKey: "newsletter", templateId: "tpl-1", idempotencyKey: "wf.0123456789abcdef" });
    expect(state.intent[0].body).not.toHaveProperty("subject");
    expect(state.intent[0].body).not.toHaveProperty("text");
    expect(legacyInserts()).toHaveLength(0);
    // Not rendered on this path (no legacy template read).
    expect(state.calls.some(call => call.sql.includes('from "CommunicationTemplate"'))).toBe(false);
  });

  it("the sending automation rides on the WORKFLOW actor (WP-3J routing rules can match the workflow); an unsafe id is dropped", async () => {
    state.route = routeRow("SES");
    await queue(system, step({ templateId: "tpl-1", templateStep: true, automationId: "auto-1" }));
    expect(state.intent[0].actor).toEqual({ kind: "WORKFLOW", tenantId: "tenant-a", automationId: "auto-1" });
    await queue(system, step({ automationId: "journey-auto-2" })); // a plain-text journey step too
    expect(state.intent[1].actor).toEqual({ kind: "WORKFLOW", tenantId: "tenant-a", automationId: "journey-auto-2" });
    await queue(system, step({ automationId: "bad id; x" }));
    expect(state.intent[2].actor).toEqual({ kind: "WORKFLOW", tenantId: "tenant-a" });
  });

  it("on the legacy path: refused with TEMPLATE_STEP_REQUIRES_COMMUNICATIONS, nothing written (plain text stays the legacy path's only content)", async () => {
    await expect(queue(system, step({ templateId: "tpl-1", templateStep: true }))).rejects.toThrow("TEMPLATE_STEP_REQUIRES_COMMUNICATIONS");
    state.route = routeRow("SES_CANARY", { canaryPercent: 0, canarySources: [] });
    await expect(queue(system, step({ templateId: "tpl-1", templateStep: true }))).rejects.toThrow("TEMPLATE_STEP_REQUIRES_COMMUNICATIONS");
    expect(legacyInserts()).toHaveLength(0);
    expect(state.intent).toHaveLength(0);
  });

  it("a canary that selects automations sends template steps through the intent", async () => {
    state.route = routeRow("SES_CANARY", { canarySources: ["AUTOMATION"] });
    expect((await queue(system, step({ templateId: "tpl-1", templateStep: true, emailIntent: { category: "TRANSACTIONAL" } }))).status).toBe("QUEUED");
    expect(state.intent[0].body).toMatchObject({ templateId: "tpl-1", category: "TRANSACTIONAL", purposeKey: "transactional" });
  });

  it("a recipient-level refusal is still a SUPPRESSED result (the run carries on)", async () => {
    state.route = routeRow("SES");
    state.intentResult = { refuse: "DO_NOT_EMAIL" };
    expect(await queue(system, step({ templateId: "tpl-1", templateStep: true }))).toMatchObject({ status: "SUPPRESSED", refusal: "DO_NOT_EMAIL" });
  });
});

describe("the step's throttle and quiet hours on the routed path (P3 WP-3N; WP-N open point)", () => {
  it("inside quiet hours: DEFERRED until they end, no intent, no credits, no row", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-14T10:07:00Z")); // never minute 00 locally, whatever the zone
    state.route = routeRow("SES");
    const result = await queue(system, step({ deliveryControls: { quietHours: { start: "00:01", end: "00:00" }, throttlePerMinute: null, throttleKey: "tenant-a:LEAD:Welcome" } }));
    expect(result).toMatchObject({ status: "DEFERRED", deferReason: "QUIET_HOURS", dispatcher: "COMM_SERVICE" });
    expect(new Date(String(result.deferUntil)).getTime()).toBeGreaterThan(Date.now());
    expect(state.intent).toHaveLength(0);
    expect(legacyInserts()).toHaveLength(0);
  });

  it("throttle: this step's routed sends in the last minute reach the limit -> DEFERRED a minute; below it -> sent", async () => {
    state.route = routeRow("SES");
    const controls = { quietHours: { enabled: false }, throttlePerMinute: 2, throttleKey: "tenant-a:LEAD:Welcome" };
    state.linkCount = 2;
    const held = await queue(system, step({ deliveryControls: controls }));
    expect(held).toMatchObject({ status: "DEFERRED", deferReason: "THROTTLE" });
    const wait = new Date(String(held.deferUntil)).getTime() - Date.now();
    expect(wait).toBeGreaterThan(55_000);
    expect(wait).toBeLessThanOrEqual(60_000);
    const count = state.calls.find(call => call.sql.includes('from "AutomationMessageLink"'));
    expect(count?.params.slice(0, 2)).toEqual(["tenant-a", "tenant-a:LEAD:Welcome"]);
    expect(state.intent).toHaveLength(0);
    state.linkCount = 1;
    expect((await queue(system, step({ deliveryControls: controls }))).status).toBe("QUEUED");
    expect(state.intent).toHaveLength(1);
  });

  it("the legacy path is unchanged: the controls ride on the B10 row and apply at claim", async () => {
    const controls = { quietHours: { start: "00:01", end: "00:00" }, throttlePerMinute: 2, throttleKey: "tenant-a:LEAD:Welcome" };
    const row = await queue(system, step({ deliveryControls: controls }));
    expect(row.status).toBe("QUEUED");
    expect(legacyInserts()).toHaveLength(1);
    expect(legacyInserts()[0].params[9]).toMatchObject({ deliveryControls: controls });
    expect(state.calls.some(call => call.sql.includes('from "AutomationMessageLink"'))).toBe(false);
  });

  it("no controls: no deferral read at all", async () => {
    state.route = routeRow("SES");
    expect((await queue(system, step())).status).toBe("QUEUED");
    expect(state.calls.some(call => call.sql.includes('from "AutomationMessageLink"'))).toBe(false);
  });
});
