import { beforeEach, describe, expect, it, vi } from "vitest";
import { fallbackIdempotencyKey } from "@/lib/automation-engagement";

// Communications P3 WP-3N: the durable engagement processor against an in-memory stand-in for its SQL
// (cursor, exactly-once ledger, wait wake-up, confirmed-failure fallback and its firing). The native check
// (scripts/automation-engagement-e2e.ts) runs the real SQL on PostgreSQL 16 in both RLS modes.

type Ev = { id: string; outboxId: string; source: "PROVIDER" | "LIFECYCLE"; eventType: string; bounceType?: string | null; detailCode?: string | null; recordedAt: Date; occurredAt: Date;
  entityType?: string; entityId?: string; suspectedAutomated?: boolean; linkLabel?: string | null; link?: { automationId: string; nodeId: string; entityType: string; entityId: string; fallbackState: string } };

const db = vi.hoisted(() => ({
  now: new Date("2026-12-14T12:00:00Z"),
  triggers: [] as Array<{ tenantId: string; type: string }>,
  waitTenants: [] as string[],
  pendingTenants: [] as string[],
  cursor: null as null | { cursorAt: Date; cursorId: string },
  unsubscribeCursor: null as null | { cursorAt: Date; cursorId: string },
  events: [] as Ev[],
  deliveries: new Set<string>(),
  automations: [] as Array<Record<string, unknown>>,
  queueRows: [] as Array<{ id: string; waitingNodeId: string; since: string; engaged: boolean }>,
  workflow: null as unknown,
  linkStates: new Map<string, { state: string; reason?: string; dueAt?: Date; delay: number }>(),
  evidence: { status: "FAILED", needsManualDecision: false, error: null as string | null, unknownSeen: false, creditHeld: false },
  due: [] as Array<{ tenantId: string; outboxId: string }>,
  backlogFull: false,
  enqueued: [] as Array<{ eventType: string; executions: Array<{ automationId: string; executionId: string }>; record: Record<string, unknown> }>,
  queued: [] as Array<Record<string, unknown>>,
}));

function snapshot() {
  return { cursor: db.cursor ? { ...db.cursor } : null, unsubscribeCursor: db.unsubscribeCursor ? { ...db.unsubscribeCursor } : null, deliveries: new Set(db.deliveries), linkStates: new Map([...db.linkStates].map(([k, v]) => [k, { ...v }])), enqueued: [...db.enqueued], queueRows: db.queueRows.map((row) => ({ ...row })) };
}

async function answer(sql: string, params: unknown[] = []): Promise<any[]> {
  if (sql.includes("now() - make_interval")) return [{ upper: new Date(db.now.getTime() - Number(params[0]) * 1000) }];
  // Two sources, two cursors: MESSAGE_EVENT is db.cursor, UNSUBSCRIBE is db.unsubscribeCursor.
  const key = params[1] === "UNSUBSCRIBE" ? "unsubscribeCursor" : "cursor";
  if (sql.includes('insert into "AutomationEngagementCursor"')) { if (!db[key]) db[key] = { cursorAt: new Date(String(params[2])), cursorId: "" }; return []; }
  if (sql.includes('from "AutomationEngagementCursor" where')) return db[key] ? [db[key]] : [];
  if (sql.includes('update "AutomationEngagementCursor"')) { db[key] = { cursorAt: new Date(String(params[2])), cursorId: String(params[3]) }; return []; }
  if (sql.includes('from "CommunicationOutbox" o where')) return [db.evidence];
  if (sql.includes('from "CommunicationMessageEvent" e')) {
    const [, at, id, upper, types, limit] = params as [string, string, string, string, string[], number];
    const after = (event: Ev) => event.recordedAt.getTime() > new Date(at).getTime() || (event.recordedAt.getTime() === new Date(at).getTime() && event.id > id);
    return db.events
      .filter((event) => after(event) && event.recordedAt.getTime() <= new Date(upper).getTime())
      .filter((event) => (event.source === "PROVIDER" && types.includes(event.eventType)) || (event.link?.fallbackState === "PENDING" && ["BOUNCE", "REJECT", "RENDERING_FAILURE", "FAILED", "EXPIRED"].includes(event.eventType)))
      .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map((event) => ({
        id: event.id, outboxId: event.outboxId, source: event.source, eventType: event.eventType, bounceType: event.bounceType ?? null, detailCode: event.detailCode ?? null,
        occurredAt: event.occurredAt, recordedAt: event.recordedAt, entityType: event.entityType ?? "LEAD", entityId: event.entityId ?? "lead-1", category: "MARKETING", templateId: "tpl-1",
        campaignRunId: null, campaignVariantKey: null, campaignId: null, campaignVersionId: null, linkKey: event.eventType === "CLICK" ? "link-1" : null, linkLabel: event.linkLabel ?? null,
        suspectedAutomated: event.suspectedAutomated ?? false, clientClass: "BROWSER",
        linkAutomationId: event.link?.automationId ?? null, linkNodeId: event.link?.nodeId ?? null, linkEntityType: event.link?.entityType ?? null, linkEntityId: event.link?.entityId ?? null,
        linkFallbackState: event.link ? (db.linkStates.get(event.outboxId)?.state ?? event.link.fallbackState) : null,
      }));
  }
  if (sql.includes('from "Lead" where')) return [{ id: params[1], email: "lead@example.com", name: "Asha" }];
  if (sql.includes('insert into "AutomationEngagementDelivery"')) {
    const key = sql.includes("'WAIT'") ? `${params[2]}|WAIT|${params[3]}` : `${params[3]}|TRIGGER|${params[4]}`;
    if (db.deliveries.has(key)) return [];
    db.deliveries.add(key);
    return [{ id: params[0] }];
  }
  if (sql.includes('from "AutomationQueue" q')) return db.queueRows.filter((row) => !row.engaged).map((row) => ({ id: row.id, waitingNodeId: row.waitingNodeId, since: row.since }));
  if (sql.includes('select workflow from "AutomationV2"')) return db.workflow ? [{ workflow: db.workflow }] : [];
  if (sql.includes('select workflow from "AutomationVersion"')) return db.workflow ? [{ workflow: db.workflow }] : [];
  if (sql.includes('update "AutomationQueue"')) {
    const row = db.queueRows.find((item) => item.id === params[0] && !item.engaged);
    if (!row) return [];
    row.engaged = true;
    return [{}];
  }
  if (sql.includes('from "CommunicationOutbox" o where')) return [db.evidence];
  if (sql.includes('update "AutomationMessageLink"')) {
    const outboxId = String(params[1]);
    const current = db.linkStates.get(outboxId) ?? { state: "PENDING", delay: 0 };
    if (sql.includes("'SKIPPED_UNCERTAIN'")) { db.linkStates.set(outboxId, { ...current, state: "SKIPPED_UNCERTAIN", reason: String(params[2] ?? "UNCERTAIN_ACCEPTANCE") }); return [{}]; }
    if (sql.includes("'DUE', \"fallbackReason\"")) {
      if (current.state !== "PENDING") return [];
      db.linkStates.set(outboxId, { ...current, state: "DUE", reason: String(params[2]), dueAt: new Date(new Date(String(params[3])).getTime() + current.delay * 60_000) });
      return [{}];
    }
    if (sql.includes("'FIRED'")) { db.linkStates.set(outboxId, { ...current, state: "FIRED" }); return [{}]; }
    if (sql.includes("'SKIPPED'")) { db.linkStates.set(outboxId, { ...current, state: "SKIPPED", reason: String(params[2]) }); return [{}]; }
  }
  if (sql.includes('from "AutomationMessageLink"') && sql.includes("for update skip locked")) {
    const current = db.linkStates.get(String(params[1]));
    return current?.state === "DUE" ? [{ automationId: "auto-1", automationVersion: 2, nodeId: "email", entityType: "LEAD", entityId: "lead-1", fallbackReason: current.reason }] : [];
  }
  return [];
}

vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => answer(sql, params)),
  queryOne: vi.fn(async (sql: string, params: unknown[] = []) => (await answer(sql, params))[0] ?? null),
  execute: vi.fn(async (sql: string, params: unknown[] = []) => (await answer(sql, params)).length),
  queryAsSystem: vi.fn(async (sql: string) => {
    if (sql.includes("trigger->>'type' = any")) return db.triggers;
    if (sql.includes('from "AutomationQueue" q')) return db.waitTenants.map((tenantId) => ({ tenantId }));
    if (sql.includes("l.\"fallbackState\" = 'PENDING'")) return db.pendingTenants.map((tenantId) => ({ tenantId }));
    if (sql.includes('"AutomationEngagementCursor" c')) return db.cursor ? [{ tenantId: "tenant-1" }] : [];
    if (sql.includes("l.\"fallbackState\" = 'DUE'")) return db.due;
    return [];
  }),
  executeAsSystem: vi.fn(async () => 0),
  jsonbParam: (value: unknown) => JSON.stringify(value ?? null),
}));
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (_user: unknown, callback: (client: unknown) => Promise<unknown>) => {
    const saved = snapshot();
    try {
      return await callback({ query: vi.fn() });
    } catch (error) {
      Object.assign(db, saved); // rollback
      throw error;
    }
  }),
}));
vi.mock("@/lib/repositories/automations-postgres", () => ({
  findTriggeredAutomations: vi.fn(async () => db.automations),
  enqueueAutomationEventOnClient: vi.fn(async (_c: unknown, _u: unknown, eventType: string, _t: string, _i: string, record: Record<string, unknown>, executions: Array<{ automationId: string; executionId: string }>) => {
    if (db.backlogFull) return false;
    db.enqueued.push({ eventType, executions, record });
    return true;
  }),
  processAutomationEventBacklog: vi.fn(async () => ({ processed: 0, failed: 0 })),
  buildSendStepMessage: vi.fn(async () => ({ channel: "EMAIL", recipient: "lead@example.com", subject: "S", body: "B", template: null, emailIntent: null, deliveryControls: null,
    fallback: { channel: "SMS", recipient: "+919999999999", subject: null, body: "Fallback text", delayMinutes: 10, immediate: true } })),
}));
vi.mock("@/lib/server/communications", () => ({ queueCommunicationForTenant: vi.fn(async (_u: unknown, input: Record<string, unknown>) => { db.queued.push(input); return { id: "fb-1", status: "QUEUED" }; }) }));

const at = (seconds: number) => new Date(db.now.getTime() - seconds * 1000);
const clickTrigger = { id: "auto-1", trigger: { type: "COMMUNICATION_CLICKED" }, publishedAt: at(3600) };

beforeEach(() => {
  Object.assign(db, {
    triggers: [], waitTenants: [], pendingTenants: [], cursor: null, unsubscribeCursor: null, events: [], deliveries: new Set(), automations: [], queueRows: [], workflow: null,
    linkStates: new Map(), evidence: { status: "FAILED", needsManualDecision: false, error: null, unknownSeen: false, creditHeld: false }, due: [], backlogFull: false, enqueued: [], queued: [],
  });
});

async function run(options: Record<string, unknown> = {}) {
  const { processAutomationEngagement } = await import("@/lib/server/automation-engagement");
  return processAutomationEngagement({ settleSeconds: 30, initialLookbackSeconds: 600, ...options });
}

describe("engagement triggers: durable cursor, exactly once per event per automation", () => {
  it("a click starts the click-triggered automation once with campaign/link context; a re-read starts nothing", async () => {
    db.triggers = [{ tenantId: "tenant-1", type: "COMMUNICATION_CLICKED" }];
    db.automations = [clickTrigger];
    db.events = [{ id: "e1", outboxId: "m1", source: "PROVIDER", eventType: "CLICK", recordedAt: at(120), occurredAt: at(120), linkLabel: "Book a visit" }];
    const first = await run();
    expect(first).toMatchObject({ tenants: 1, events: 1, triggered: 1, failed: 0 });
    expect(db.enqueued).toHaveLength(1);
    expect(db.enqueued[0].eventType).toBe("COMMUNICATION_CLICKED");
    expect(db.enqueued[0].record).toMatchObject({ id: "lead-1", email: "lead@example.com", eventType: "CLICKED", communication: { messageId: "m1", eventId: "e1", linkKey: "link-1", linkLabel: "Book a visit", suspectedAutomated: false, estimate: false } });
    // The cursor moved to the read's upper bound (now - settle).
    expect(db.cursor).toEqual({ cursorAt: at(30), cursorId: "" });
    // Re-read the same event (cursor moved back, or a second worker): the ledger refuses it.
    db.cursor = { cursorAt: at(3600), cursorId: "" };
    const again = await run();
    expect(again.triggered).toBe(0);
    expect(db.enqueued).toHaveLength(1);
  });

  it("rows newer than now - settle wait for the next run (uncommitted writers can't be skipped)", async () => {
    db.triggers = [{ tenantId: "tenant-1", type: "COMMUNICATION_CLICKED" }];
    db.automations = [clickTrigger];
    db.events = [{ id: "e1", outboxId: "m1", source: "PROVIDER", eventType: "CLICK", recordedAt: at(5), occurredAt: at(5) }];
    expect((await run()).triggered).toBe(0);
    db.now = new Date(db.now.getTime() + 60_000);
    expect((await run()).triggered).toBe(1);
    db.now = new Date("2026-12-14T12:00:00Z");
  });

  it("a full batch moves the cursor to its last row and the next run continues after it", async () => {
    db.triggers = [{ tenantId: "tenant-1", type: "COMMUNICATION_OPENED" }];
    db.automations = [{ ...clickTrigger, trigger: { type: "COMMUNICATION_OPENED" } }];
    db.events = ["a", "b", "c"].map((id, i) => ({ id, outboxId: `m-${id}`, source: "PROVIDER" as const, eventType: "OPEN", recordedAt: at(300 - i), occurredAt: at(300 - i) }));
    expect((await run({ batchSize: 2 })).triggered).toBe(2);
    expect(db.cursor).toEqual({ cursorAt: at(299), cursorId: "b" });
    expect((await run({ batchSize: 2 })).triggered).toBe(1);
    expect(db.enqueued.map((item) => item.record.communication)).toMatchObject([{ eventId: "a", estimate: true }, { eventId: "b" }, { eventId: "c" }]);
  });

  it("suspected-automated clicks are skipped unless the trigger includes them; events before the automation went live are skipped", async () => {
    db.triggers = [{ tenantId: "tenant-1", type: "COMMUNICATION_CLICKED" }];
    db.automations = [clickTrigger];
    db.events = [
      { id: "s1", outboxId: "m1", source: "PROVIDER", eventType: "CLICK", recordedAt: at(200), occurredAt: at(200), suspectedAutomated: true },
      { id: "old", outboxId: "m2", source: "PROVIDER", eventType: "CLICK", recordedAt: at(4000), occurredAt: at(4000) },
    ];
    db.cursor = { cursorAt: at(5000), cursorId: "" };
    expect((await run()).triggered).toBe(0);
    db.cursor = { cursorAt: at(5000), cursorId: "" };
    db.automations = [{ ...clickTrigger, trigger: { type: "COMMUNICATION_CLICKED", includeSuspectedAutomated: true } }];
    expect((await run()).triggered).toBe(1);
  });

  it("a full automation backlog rolls the batch back: cursor and ledger unchanged, retried next run", async () => {
    db.triggers = [{ tenantId: "tenant-1", type: "COMMUNICATION_CLICKED" }];
    db.automations = [clickTrigger];
    db.events = [{ id: "e1", outboxId: "m1", source: "PROVIDER", eventType: "CLICK", recordedAt: at(120), occurredAt: at(120) }];
    db.cursor = { cursorAt: at(3600), cursorId: "" };
    db.backlogFull = true;
    expect((await run()).failed).toBe(1);
    expect(db.cursor).toEqual({ cursorAt: at(3600), cursorId: "" });
    expect(db.deliveries.size).toBe(0);
    db.backlogFull = false;
    expect((await run()).triggered).toBe(1);
  });

  it("a workspace with only a cursor left is fast-forwarded without reading events", async () => {
    db.cursor = { cursorAt: at(9000), cursorId: "x" };
    db.events = [{ id: "e1", outboxId: "m1", source: "PROVIDER", eventType: "CLICK", recordedAt: at(120), occurredAt: at(120) }];
    const result = await run();
    expect(result.events).toBe(0);
    expect(db.cursor).toEqual({ cursorAt: at(30), cursorId: "" });
  });
});

describe("wait for engagement: wakes the waiting step once", () => {
  it("a matching click of a message this automation sent wakes its waiting step; a replay doesn't wake it again", async () => {
    db.waitTenants = ["tenant-1"];
    db.workflow = { nodes: [{ id: "wait", data: { type: "wait_for_engagement", events: ["CLICKED"], sendNodeId: "email" } }] };
    db.queueRows = [{ id: "q1", waitingNodeId: "wait", since: at(600).toISOString(), engaged: false }];
    const link = { automationId: "auto-1", nodeId: "email", entityType: "LEAD", entityId: "lead-1", fallbackState: "NONE" };
    db.events = [{ id: "c1", outboxId: "m1", source: "PROVIDER", eventType: "CLICK", recordedAt: at(120), occurredAt: at(120), link }];
    expect((await run()).woken).toBe(1);
    expect(db.queueRows[0].engaged).toBe(true);
    db.cursor = { cursorAt: at(3600), cursorId: "" };
    db.queueRows[0].engaged = false; // even if the row looked unwoken, the ledger refuses the same event twice
    expect((await run()).woken).toBe(0);
  });

  it("another step's message or a suspected-automated click doesn't wake it", async () => {
    db.waitTenants = ["tenant-1"];
    db.workflow = { nodes: [{ id: "wait", data: { type: "wait_for_engagement", events: ["CLICKED"], sendNodeId: "email" } }] };
    db.queueRows = [{ id: "q1", waitingNodeId: "wait", since: at(600).toISOString(), engaged: false }];
    db.events = [
      { id: "c1", outboxId: "m1", source: "PROVIDER", eventType: "CLICK", recordedAt: at(120), occurredAt: at(120), link: { automationId: "auto-1", nodeId: "other", entityType: "LEAD", entityId: "lead-1", fallbackState: "NONE" } },
      { id: "c2", outboxId: "m2", source: "PROVIDER", eventType: "CLICK", recordedAt: at(110), occurredAt: at(110), suspectedAutomated: true, link: { automationId: "auto-1", nodeId: "email", entityType: "LEAD", entityId: "lead-1", fallbackState: "NONE" } },
    ];
    expect((await run()).woken).toBe(0);
  });
});

describe("delayed fallback on the routed path: confirmed failures only", () => {
  const link = { automationId: "auto-1", nodeId: "email", entityType: "LEAD", entityId: "lead-1", fallbackState: "PENDING" };
  const failed = (over: Partial<Ev> = {}): Ev => ({ id: "f1", outboxId: "m1", source: "LIFECYCLE", eventType: "FAILED", recordedAt: at(120), occurredAt: at(120), link, ...over });

  it("a FAILED message with nothing showing a possible acceptance becomes DUE after its delay", async () => {
    db.pendingTenants = ["tenant-1"];
    db.linkStates.set("m1", { state: "PENDING", delay: 10 });
    db.events = [failed()];
    expect((await run()).fallbacksDue).toBe(1);
    expect(db.linkStates.get("m1")).toMatchObject({ state: "DUE", reason: "SEND_FAILED", dueAt: new Date(at(120).getTime() + 10 * 60_000) });
  });

  it("no fallback after UNKNOWN_ACCEPTANCE (credit hold seen): SKIPPED_UNCERTAIN, never due", async () => {
    db.pendingTenants = ["tenant-1"];
    db.linkStates.set("m1", { state: "PENDING", delay: 0 });
    db.evidence = { ...db.evidence, creditHeld: true };
    db.events = [failed()];
    expect((await run())).toMatchObject({ fallbacksDue: 0, fallbacksSkipped: 1 });
    expect(db.linkStates.get("m1")?.state).toBe("SKIPPED_UNCERTAIN");
  });

  it("a hard bounce is a confirmed failure; delivery and a soft bounce change nothing", async () => {
    db.pendingTenants = ["tenant-1"];
    db.linkStates.set("m1", { state: "PENDING", delay: 0 });
    db.events = [
      { id: "d1", outboxId: "m1", source: "PROVIDER", eventType: "DELIVERY", recordedAt: at(300), occurredAt: at(300), link },
      { id: "b1", outboxId: "m1", source: "PROVIDER", eventType: "BOUNCE", bounceType: "TRANSIENT", recordedAt: at(200), occurredAt: at(200), link },
    ];
    expect((await run()).fallbacksDue).toBe(0);
    expect(db.linkStates.get("m1")?.state).toBe("PENDING");
    db.events.push({ id: "b2", outboxId: "m1", source: "PROVIDER", eventType: "BOUNCE", bounceType: "PERMANENT", recordedAt: at(100), occurredAt: at(100), link });
    db.cursor = { cursorAt: at(3600), cursorId: "" };
    expect((await run()).fallbacksDue).toBe(1);
    expect(db.linkStates.get("m1")).toMatchObject({ state: "DUE", reason: "HARD_BOUNCE" });
  });

  it("firing: rebuilt from the automation version, queued once with a fixed idempotency key, then FIRED", async () => {
    db.workflow = { nodes: [{ id: "email", data: { type: "send_email" } }] };
    db.linkStates.set("m1", { state: "DUE", reason: "HARD_BOUNCE", delay: 10, dueAt: at(60) });
    db.due = [{ tenantId: "tenant-1", outboxId: "m1" }];
    const { processDueAutomationFallbacks } = await import("@/lib/server/automation-engagement");
    expect(await processDueAutomationFallbacks()).toMatchObject({ examined: 1, fired: 1 });
    expect(db.queued).toHaveLength(1);
    expect(db.queued[0]).toMatchObject({ channel: "SMS", recipient: "+919999999999", body: "Fallback text", sourceType: "AUTOMATION", idempotencyKey: fallbackIdempotencyKey("tenant-1", "m1"), payload: { fallbackFromOutboxId: "m1", fallbackReason: "HARD_BOUNCE" } });
    expect(db.queued[0]).not.toHaveProperty("fallback");
    expect(db.linkStates.get("m1")?.state).toBe("FIRED");
    // Run again: nothing is due any more.
    expect((await processDueAutomationFallbacks()).fired).toBe(0);
    expect(db.queued).toHaveLength(1);
  });

  it("firing re-checks uncertainty for a status failure: an UNKNOWN_ACCEPTANCE recorded since -> SKIPPED_UNCERTAIN, nothing sent", async () => {
    db.workflow = { nodes: [{ id: "email", data: { type: "send_email" } }] };
    db.linkStates.set("m1", { state: "DUE", reason: "SEND_FAILED", delay: 0, dueAt: at(60) });
    db.due = [{ tenantId: "tenant-1", outboxId: "m1" }];
    db.evidence = { ...db.evidence, unknownSeen: true };
    const { processDueAutomationFallbacks } = await import("@/lib/server/automation-engagement");
    expect(await processDueAutomationFallbacks()).toMatchObject({ fired: 0, skipped: 1 });
    expect(db.queued).toHaveLength(0);
    expect(db.linkStates.get("m1")?.state).toBe("SKIPPED_UNCERTAIN");
  });

  it("the step was removed from the version: SKIPPED, nothing sent", async () => {
    db.workflow = { nodes: [] };
    db.linkStates.set("m1", { state: "DUE", reason: "HARD_BOUNCE", delay: 0, dueAt: at(60) });
    db.due = [{ tenantId: "tenant-1", outboxId: "m1" }];
    const { processDueAutomationFallbacks } = await import("@/lib/server/automation-engagement");
    expect(await processDueAutomationFallbacks()).toMatchObject({ skipped: 1 });
    expect(db.linkStates.get("m1")).toMatchObject({ state: "SKIPPED", reason: "STEP_NOT_FOUND" });
  });
});
