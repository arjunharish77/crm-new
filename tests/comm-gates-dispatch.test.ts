import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-A: the platform emergency stop on the existing tenant paths (T26 part).
// - enqueue (every caller: API, workflow, campaign, case, report): the message is recorded as
//   SUPPRESSED with reason COMMUNICATIONS_PAUSED, no fallback, no monthly allowance used;
// - legacy B10 worker: claims nothing while active, and a row claimed just before the stop is
//   released back to QUEUED without contacting the provider.
// A SQL-aware fake: the stop is "active" for every statement that reads "CommunicationEmergencyStop".
// Real SQL behaviour (both ENFORCE_TENANT_RLS modes) is the PG16 smoke (scripts/comm-gates-smoke.ts).

const world = vi.hoisted(() => ({
  stop: false,
  stopFromDispatch: false,
  statements: [] as string[],
  inserted: [] as any[],
  events: [] as any[],
  claimed: 0,
  released: 0,
  sends: 0,
}));

const reserveMonthlyMessage = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage }));

function answer(sql: string, params: any[] = []): any[] {
  const text = sql.replace(/\s+/g, " ");
  world.statements.push(text);
  const stopActive = world.stop;
  if (/^select active from "CommunicationEmergencyStop"/.test(text.trim())) return [{ active: stopActive }];
  if (text.includes("/* communication worker target */")) {
    // The pre-dispatch recheck sees a stop that started after the claim.
    const active = stopActive || (world.stopFromDispatch && world.claimed > 0);
    return active && text.includes('"CommunicationEmergencyStop"') ? [] : [{ id: params[0] }];
  }
  if (/from "CommunicationOutbox" o join "Tenant" t/.test(text)) {
    return stopActive && text.includes('"CommunicationEmergencyStop"') ? [] : [{ id: "outbox-1", tenantId: "tenant-1" }];
  }
  if (text.includes("/* communication worker message */")) {
    return [{ id: "outbox-1", tenantId: "tenant-1", channel: "WHATSAPP", recipient: "+919999999999", subject: null, body: "Hi", payload: {}, attempts: 0, sourceType: null }];
  }
  if (/^update "CommunicationOutbox" set status = 'SENDING'/.test(text.trim())) { world.claimed++; return [{ id: "outbox-1" }]; }
  if (/update "CommunicationOutbox" set status = 'QUEUED', attempts = greatest/.test(text)) { world.released++; return [{ id: "outbox-1" }]; }
  if (/insert into "CommunicationOutbox"/.test(text)) {
    const row = { id: params[0], tenantId: params[1], channel: params[2], recipient: params[6], subject: params[7], body: params[8], status: params[10], sourceType: params[12], entityType: params[14], entityId: params[15] };
    world.inserted.push(row);
    return [row];
  }
  if (/insert into "CommunicationDeliveryEvent"/.test(text)) {
    const event = { id: `event-${world.events.length + 1}`, eventType: params[4], providerPayload: params[6] };
    world.events.push(event);
    return [event];
  }
  if (/from "CommunicationProviderConfig"/.test(text)) { world.sends++; return []; }
  return [];
}

const client = { query: vi.fn(async (sql: string, params: any[] = []) => ({ rows: answer(sql, params), rowCount: 1 })) };
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_context: unknown, work: (tx: unknown) => unknown) => work(client) }));
vi.mock("@/lib/db/query", () => {
  const rows = async (sql: string, params: any[] = [], c?: any) => (c ? (await c.query(sql, params)).rows : answer(sql, params));
  return {
    query: vi.fn(rows),
    queryOne: vi.fn(async (sql: string, params: any[] = [], c?: any) => (await rows(sql, params, c))[0] ?? null),
    execute: vi.fn(async () => 1),
    queryAsSystem: vi.fn(rows),
    queryOneAsSystem: vi.fn(async (sql: string, params: any[] = [], c?: any) => (await rows(sql, params, c))[0] ?? null),
    executeAsSystem: vi.fn(async () => 1),
    jsonbParam: (value: unknown) => JSON.stringify(value ?? null),
  };
});
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => null) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => []) }));
vi.mock("@/lib/repositories/activities-postgres", () => ({ createMessageActivity: vi.fn(async () => null), updateMessageActivityForEvent: vi.fn(async () => null) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));
vi.mock("@/lib/server/webhook-outbox", () => ({ enqueueWebhookEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/marketplace-events", () => ({ enqueueAppEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/smtp-sender", async (original) => ({ ...(await original<object>()), sendSmtpEmail: vi.fn(async () => { world.sends++; return {}; }) }));
vi.mock("@/lib/server/phone", () => ({ getPhoneInputCountry: vi.fn(async () => "IN") }));

const user = { id: "user-1", tenantId: "tenant-1" };

beforeEach(() => {
  Object.assign(world, { stop: false, stopFromDispatch: false, statements: [], inserted: [], events: [], claimed: 0, released: 0, sends: 0 });
  reserveMonthlyMessage.mockClear();
  client.query.mockClear();
});

describe("emergency stop at enqueue", () => {
  it("off: the message is QUEUED as before", async () => {
    const { queueCommunicationForTenant } = await import("@/lib/server/communications");
    const row = await queueCommunicationForTenant(user, { channel: "EMAIL", recipient: "a@example.com", subject: "S", body: "B" } as any);
    expect(row.status).toBe("QUEUED");
    expect(world.statements.some(sql => sql.includes('"CommunicationEmergencyStop"'))).toBe(true);
  });

  it("on: recorded as SUPPRESSED with reason COMMUNICATIONS_PAUSED; no fallback, no allowance used", async () => {
    world.stop = true;
    const { queueCommunicationForTenant } = await import("@/lib/server/communications");
    const row = await queueCommunicationForTenant(user, {
      channel: "EMAIL", recipient: "a@example.com", subject: "S", body: "B", sourceType: "AUTOMATION",
      fallback: { channel: "SMS", recipient: "+919999999999", body: "fallback" },
    } as any);
    expect(row.status).toBe("SUPPRESSED");
    expect(world.inserted).toHaveLength(1); // no fallback message
    expect(world.events).toEqual([expect.objectContaining({ eventType: "SUPPRESSED", providerPayload: { reason: "COMMUNICATIONS_PAUSED" } })]);
    expect(reserveMonthlyMessage).not.toHaveBeenCalled();
    // Suppression/consent/fatigue reads are skipped: the stop decides.
    expect(world.statements.some(sql => sql.includes('"CommunicationSuppression"'))).toBe(false);
  });

  it("on: the caller's own transaction is used for the read (no second connection)", async () => {
    world.stop = true;
    const own = { query: vi.fn(async (sql: string, params: any[] = []) => ({ rows: answer(sql, params), rowCount: 1 })) };
    const { queueCommunicationForTenant } = await import("@/lib/server/communications");
    const row = await queueCommunicationForTenant(user, { channel: "EMAIL", recipient: "a@example.com", body: "B" } as any, own as never);
    expect(row.status).toBe("SUPPRESSED");
    expect(own.query.mock.calls.some(([sql]) => String(sql).includes('"CommunicationEmergencyStop"'))).toBe(true);
  });
});

describe("emergency stop in the legacy worker", () => {
  it("discovery and the tenant recheck carry the stop condition", async () => {
    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(5, new Date());
    const discovery = world.statements.find(sql => /from "CommunicationOutbox" o join "Tenant" t/.test(sql))!;
    expect(discovery).toContain(`not exists (select 1 from "CommunicationEmergencyStop" s where s.id = 'singleton' and s.active)`);
    expect(world.statements.find(sql => sql.includes("/* communication worker target */"))).toContain('"CommunicationEmergencyStop"');
  });

  it("on: nothing is claimed and no provider is contacted; rows stay QUEUED (held)", async () => {
    world.stop = true;
    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    const result = await processCommunicationOutbox(5, new Date());
    expect(result.processed).toEqual([]);
    expect(world.claimed).toBe(0);
    expect(world.sends).toBe(0);
  });

  it("started between claim and send: the claim is released to QUEUED and nothing is sent", async () => {
    world.stopFromDispatch = true;
    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    const result = await processCommunicationOutbox(5, new Date());
    expect(world.claimed).toBe(1);
    expect(world.released).toBe(1);
    expect(world.sends).toBe(0);
    expect(result.processed).toEqual([{ id: "outbox-1", status: "PAUSED" }]);
  });
});
