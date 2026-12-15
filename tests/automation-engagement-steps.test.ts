import { beforeEach, describe, expect, it, vi } from "vitest";
import { routedSendIdempotencyKey } from "@/lib/automation-engagement";
import { splitTestIndex, splitTestKey } from "@/lib/automation-split-test";

// Communications P3 WP-3N: the automation engine's side of the workflow integration — the template-version
// send step, the routed-message link, the deferral (throttle / quiet hours on the routed path), the "wait for
// engagement" step, the publish-time template check with markTemplateVersionUsed, and split_test staying
// deterministic in front of routed sends.

const state = vi.hoisted(() => ({
  template: null as Record<string, unknown> | null,
  queueResult: { id: "outbox-1", status: "QUEUED" } as Record<string, unknown>,
  executes: [] as Array<{ sql: string; params: unknown[] }>,
  marked: [] as string[],
}));
const queueMock = vi.hoisted(() => vi.fn(async (_user: any, _input: any, _client?: any) => state.queueResult));

vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async () => []),
  queryOne: vi.fn(async (sql: string) => {
    if (sql.includes('from "CommunicationTemplate"')) return state.template;
    if (sql.includes('select "publishedVersion" from "AutomationV2"')) return { publishedVersion: 3 };
    return null;
  }),
  execute: vi.fn(async (sql: string, params: unknown[] = []) => { state.executes.push({ sql, params }); return 1; }),
  queryAsSystem: vi.fn(async () => []),
  queryOneAsSystem: vi.fn(async () => null),
  executeAsSystem: vi.fn(async () => 1),
  jsonbParam: (value: unknown) => JSON.stringify(value ?? null),
}));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn(async (_user: unknown, callback: (client: unknown) => unknown) => callback({ query: vi.fn(async () => ({ rows: [], rowCount: 0 })) })) }));
vi.mock("@/lib/server/communications", () => ({ queueCommunicationForTenant: queueMock }));
vi.mock("@/lib/server/communication-template-catalogue", () => ({ markTemplateVersionUsed: vi.fn(async (_tx: unknown, _tenantId: string, id: string) => { state.marked.push(id); }) }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/webhook-outbox", () => ({ enqueueAutomationWebhookDelivery: vi.fn(), enqueueWebhookEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimitWithAlert: vi.fn(async () => ({ allowed: true })), checkRateLimit: vi.fn(async () => ({ allowed: true })) }));

const user = { id: "user-1", tenantId: "tenant-1" };
const lead = { id: "lead-1", email: "lead@example.com", phone: "+919999999999", name: "Asha" };
const approved = { id: "tpl-1", name: "Welcome", channel: "EMAIL", approvalStatus: "APPROVED", isActive: true, purpose: "MARKETING" };
const run = { executionId: "exec-1", idempotencyBase: "exec-1" };
const automation = (nodes: any[], edges: any[]) => ({ id: "auto-1", name: "Journey", trigger: { type: "MANUAL" }, workflow: { nodes, edges } });
const trigger = { id: "trigger", data: { type: "trigger" } };
const queueInserts = () => state.executes.filter((call) => call.sql.includes('insert into "AutomationQueue"'));
const linkInserts = () => state.executes.filter((call) => call.sql.includes('insert into "AutomationMessageLink"'));

async function runFlow(flow: ReturnType<typeof automation>, record: Record<string, unknown> = lead, options: Record<string, unknown> = {}) {
  const { executeAutomationWorkflow } = await import("@/lib/repositories/automations-postgres");
  return executeAutomationWorkflow(user, flow, "LEAD", String(record.id ?? "lead-1"), record, "LIVE", { run, ...options });
}

beforeEach(() => {
  state.template = null;
  state.queueResult = { id: "outbox-1", status: "QUEUED" };
  state.executes = [];
  state.marked = [];
  queueMock.mockClear();
});

describe("template-version send step", () => {
  it("sends the approved version by id with its purpose as the category, a stable routed idempotency key and no step text", async () => {
    state.template = approved;
    state.queueResult = { id: "msg-1", status: "QUEUED", dispatcher: "COMM_SERVICE" };
    const flow = automation([trigger, { id: "email", data: { type: "send_email", channel: "EMAIL", contentMode: "TEMPLATE", templateId: "tpl-1", emailCategory: "MARKETING", subject: "ignored", message: "ignored" } }], [{ source: "trigger", target: "email" }]);
    const log = await runFlow(flow);
    expect(queueMock).toHaveBeenCalledTimes(1);
    const input = queueMock.mock.calls[0][1];
    expect(input).toMatchObject({ channel: "EMAIL", recipient: "lead@example.com", subject: null, body: "", templateId: "tpl-1", templateStep: true, emailIntent: { category: "MARKETING", purposeKey: null }, sourceType: "AUTOMATION" });
    expect(input.automationId).toBe("auto-1"); // WP-3J: routing rules can match the workflow
    expect(input.idempotencyKey).toBe(routedSendIdempotencyKey({ tenantId: "tenant-1", automationId: "auto-1", nodeId: "email", idempotencyBase: "exec-1", entityType: "LEAD", entityId: "lead-1" }));
    expect(log.find((step) => step.node === "email")).toMatchObject({ status: "COMPLETED", result: "Template queued: Welcome" });
  });

  it("is checked again at run time: an unapproved or mismatched version fails the step with a stable code", async () => {
    state.template = { ...approved, approvalStatus: "PENDING_APPROVAL" };
    const flow = automation([trigger, { id: "email", data: { type: "send_email", contentMode: "TEMPLATE", templateId: "tpl-1" } }], [{ source: "trigger", target: "email" }]);
    await expect(runFlow(flow)).rejects.toThrow("AUTOMATION_TEMPLATE_STEP_INVALID:TEMPLATE_NOT_APPROVED");
    state.template = approved;
    const mismatch = automation([trigger, { id: "email", data: { type: "send_email", contentMode: "TEMPLATE", templateId: "tpl-1", emailCategory: "TRANSACTIONAL" } }], [{ source: "trigger", target: "email" }]);
    await expect(runFlow(mismatch)).rejects.toThrow("AUTOMATION_TEMPLATE_STEP_INVALID:CATEGORY_MISMATCH");
    expect(queueMock).not.toHaveBeenCalled();
  });

  it("a plain-text step is unchanged (no template fields, legacy text merged)", async () => {
    const flow = automation([trigger, { id: "email", data: { type: "send_email", channel: "EMAIL", subject: "Hi {{lead.name}}", message: "Hello {{lead.name}}" } }], [{ source: "trigger", target: "email" }]);
    const log = await runFlow(flow);
    const input = queueMock.mock.calls[0][1];
    expect(input).toMatchObject({ subject: "Hi Asha", body: "Hello Asha", emailIntent: null });
    expect(input.templateStep).toBeUndefined();
    expect(log.find((step) => step.node === "email")?.result).toBeUndefined();
  });

  it("publishing checks template steps and binds the versions (markTemplateVersionUsed); a bad version is refused", async () => {
    const { assertTemplateStepsValid, AutomationTemplateStepInvalidError } = await import("@/lib/repositories/automations-postgres");
    const workflow = { nodes: [trigger, { id: "email", data: { type: "send_email", contentMode: "TEMPLATE", templateId: "tpl-1", emailCategory: "MARKETING" } }] };
    state.template = approved;
    await assertTemplateStepsValid("tenant-1", workflow, { query: vi.fn() } as never);
    expect(state.marked).toEqual(["tpl-1"]);
    state.template = { ...approved, channel: "SMS" };
    await expect(assertTemplateStepsValid("tenant-1", workflow, { query: vi.fn() } as never)).rejects.toBeInstanceOf(AutomationTemplateStepInvalidError);
    // TEMPLATE mode with no version chosen is refused too.
    await expect(assertTemplateStepsValid("tenant-1", { nodes: [{ id: "e", data: { type: "send_email", contentMode: "TEMPLATE" } }] }, undefined)).rejects.toThrow("TEMPLATE_NOT_FOUND");
  });
});

describe("routed message link", () => {
  const flow = automation([trigger, { id: "email", data: { type: "send_email", channel: "EMAIL", subject: "S", message: "M", fallbackChannel: "SMS", fallbackMessage: "SMS text", fallbackDelayMinutes: 15, throttlePerMinute: 10, label: "Welcome" } }], [{ source: "trigger", target: "email" }]);

  it("a routed QUEUED message is linked to the automation, step, version and record (throttle key, fallback PENDING with its delay)", async () => {
    state.queueResult = { id: "msg-9", status: "QUEUED", dispatcher: "COMM_SERVICE" };
    await runFlow(flow);
    expect(linkInserts()).toHaveLength(1);
    expect(linkInserts()[0].params).toEqual(["tenant-1", "msg-9", "auto-1", 3, "email", "LEAD", "lead-1", "tenant-1:LEAD:Welcome", "PENDING", 15]);
  });

  it("legacy rows and refused routed messages are not linked", async () => {
    await runFlow(flow); // legacy result (no dispatcher)
    state.queueResult = { id: null, status: "SUPPRESSED", dispatcher: "COMM_SERVICE", refusal: "DO_NOT_EMAIL" };
    await runFlow(flow);
    expect(linkInserts()).toHaveLength(0);
  });
});

describe("deferral on the routed path (throttle / quiet hours)", () => {
  it("DEFERRED: the step waits (a resume row for the same step at the given time) and the branch stops there", async () => {
    state.queueResult = { id: null, status: "DEFERRED", dispatcher: "COMM_SERVICE", deferUntil: "2026-12-15T03:30:00.000Z", deferReason: "QUIET_HOURS" };
    const flow = automation([
      trigger,
      { id: "email", data: { type: "send_email", channel: "EMAIL", subject: "S", message: "M", quietHours: { start: "21:00", end: "09:00" } } },
      { id: "after", data: { type: "send_email", channel: "SMS", message: "after" } },
    ], [{ source: "trigger", target: "email" }, { source: "email", target: "after" }]);
    const log = await runFlow(flow);
    expect(queueMock).toHaveBeenCalledTimes(1); // "after" didn't run
    expect(log.find((step) => step.node === "email")).toMatchObject({ status: "WAITING", result: "Waiting (quiet hours)", runAt: "2026-12-15T03:30:00.000Z", resumeNodeIds: ["email"] });
    expect(queueInserts()).toHaveLength(1);
    const params = queueInserts()[0].params;
    expect(params[7]).toBe(JSON.stringify(["email"]));
    expect(params[8]).toBe("email");
    expect(params[9]).toBe("2026-12-15T03:30:00.000Z");
    expect(linkInserts()).toHaveLength(0);
  });
});

describe("wait for engagement step", () => {
  const nodes = [
    trigger,
    { id: "wait", data: { type: "wait_for_engagement", events: ["CLICKED"], timeoutDuration: 2, timeoutUnit: "days" } },
    { id: "wait-engaged", data: { type: "branch", label: "Engaged" } },
    { id: "wait-no", data: { type: "branch", label: "No engagement" } },
    { id: "follow", data: { type: "send_email", channel: "SMS", message: "Thanks for clicking" } },
    { id: "nudge", data: { type: "send_email", channel: "SMS", message: "Did you see our email?" } },
  ];
  const edges = [
    { source: "trigger", target: "wait" },
    { source: "wait", target: "wait-engaged", label: "Engaged" },
    { source: "wait", target: "wait-no", label: "No engagement" },
    { source: "wait-engaged", target: "follow" },
    { source: "wait-no", target: "nudge" },
  ];

  it("first arrival: waits until the deadline, recording when it started", async () => {
    const log = await runFlow(automation(nodes, edges));
    expect(log.find((step) => step.node === "wait")?.status).toBe("WAITING");
    expect(queueMock).not.toHaveBeenCalled();
    const params = queueInserts()[0].params;
    const record = JSON.parse(String(params[6]));
    expect(params[8]).toBe("wait");
    expect(record.__engagementWaits.wait.deadline).toBe(params[9]);
    expect(new Date(String(params[9])).getTime() - new Date(record.__engagementWaits.wait.since).getTime()).toBe(2 * 86_400_000);
  });

  it("woken by an engagement: follows Engaged", async () => {
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const record = { ...lead, __engagementWaits: { wait: { since, deadline: new Date(Date.now() + 86_400_000).toISOString() } }, __engagement: { wait: { eventType: "CLICKED", linkLabel: "Book" } } };
    const log = await runFlow(automation(nodes, edges), record, { startNodeIds: ["wait"] });
    expect(log.find((step) => step.node === "wait")?.result).toBe("Engaged");
    expect(queueMock.mock.calls.map((call) => call[1].body)).toEqual(["Thanks for clicking"]);
  });

  it("at the deadline without engagement: follows No engagement", async () => {
    const record = { ...lead, __engagementWaits: { wait: { since: new Date(Date.now() - 3 * 86_400_000).toISOString(), deadline: new Date(Date.now() - 1000).toISOString() } } };
    const log = await runFlow(automation(nodes, edges), record, { startNodeIds: ["wait"] });
    expect(log.find((step) => step.node === "wait")?.result).toBe("No engagement");
    expect(queueMock.mock.calls.map((call) => call[1].body)).toEqual(["Did you see our email?"]);
  });

  it("TEST runs don't wait (No engagement)", async () => {
    const { executeAutomationWorkflow } = await import("@/lib/repositories/automations-postgres");
    const log = await executeAutomationWorkflow(user, automation(nodes, edges), "LEAD", "lead-1", lead, "TEST", {});
    expect(log.find((step) => step.node === "wait")?.status).toBe("TEST_WAIT_SKIPPED");
    expect(queueInserts()).toHaveLength(0);
  });
});

describe("split_test in front of routed template sends (WP-3I determinism, WP-3N routed path)", () => {
  it("each record takes the same variant (template) on every run, and the variant equals the independent roll", async () => {
    const templates: Record<string, Record<string, unknown>> = { "tpl-a": { ...approved, id: "tpl-a", name: "A" }, "tpl-b": { ...approved, id: "tpl-b", name: "B" } };
    const { queryOne } = await import("@/lib/db/query");
    vi.mocked(queryOne).mockImplementation((async (sql: string, params: unknown[] = []) => {
      if (sql.includes('from "CommunicationTemplate"')) return templates[String(params[1])] ?? null;
      if (sql.includes('select "publishedVersion" from "AutomationV2"')) return { publishedVersion: 3 };
      return null;
    }) as never);
    state.queueResult = { id: "msg", status: "QUEUED", dispatcher: "COMM_SERVICE" };
    const flow = automation([
      trigger,
      { id: "split", data: { type: "split_test" } },
      { id: "send-a", data: { type: "send_email", contentMode: "TEMPLATE", templateId: "tpl-a" } },
      { id: "send-b", data: { type: "send_email", contentMode: "TEMPLATE", templateId: "tpl-b" } },
    ], [{ source: "trigger", target: "split" }, { source: "split", target: "send-a" }, { source: "split", target: "send-b" }]);
    const chosen = async () => {
      const picks: string[] = [];
      for (let i = 0; i < 40; i += 1) {
        queueMock.mockClear();
        await runFlow(flow, { ...lead, id: `lead-${i}` });
        picks.push(String(queueMock.mock.calls[0][1].templateId));
      }
      return picks;
    };
    const first = await chosen();
    const second = await chosen();
    expect(second).toEqual(first);
    expect(new Set(first)).toEqual(new Set(["tpl-a", "tpl-b"]));
    first.forEach((pick, i) => {
      const index = splitTestIndex(splitTestKey({ automationId: "auto-1", entityType: "LEAD", entityId: `lead-${i}`, nodeId: "split" }), 2);
      expect(pick).toBe(index === 0 ? "tpl-a" : "tpl-b");
    });
    // Every routed send was linked to the variant's step.
    expect(new Set(linkInserts().map((call) => call.params[4]))).toEqual(new Set(["send-a", "send-b"]));
  });
});
