import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.fn();
const queryOneMock = vi.fn();
const executeMock = vi.fn();
const queueCommunicationForTenantMock = vi.fn(async (_user: any, _input: any, _client?: any) => ({ id: "outbox-1", status: "QUEUED" }));
const assignCaseToUserMock = vi.fn(async (_user: any, _caseId: string, _input: any) => ({ id: "case-1", ownerId: "user-1" }));
const addCommentToCaseMock = vi.fn(async (_user: any, _caseId: string, _input: any) => ({ id: "comment-1" }));
const addLeadsToLeadListForTenantMock = vi.fn(async (_user: any, _listId: string, _leadIds: string[]) => ({ id: "list-1", addedLeadIds: _leadIds }));
const distributeRecordMock = vi.fn(async (_user: any, _type: string, _id: string, _record: any, _unit?: any) => ({ assignedUserId: "user-7", ruleId: "rule-1", strategy: "ROUND_ROBIN", reason: "Matched rule" }));
const calculateCommissionMock = vi.fn(async (_user: any, _opportunity: any, _trigger: string, _options?: any) => ({ id: "ledger-1", commissionAmount: 5600 }));
const awardPointsMock = vi.fn(async (..._args: any[]) => [{ id: "points-1", points: 10 }, { id: "points-2", points: 5 }]);
const evaluateBadgesMock = vi.fn(async (..._args: any[]) => [{ id: "user-badge-1", badge: { name: "Fast starter" } }]);
const removeLeadFromLeadListForTenantMock = vi.fn(async (_user: any, _listId: string, _leadId: string) => undefined);

const callAutomationWebhookMock = vi.fn(async (_request: any) => ({ ok: true, status: 200 as number | null, code: null as string | null, at: "2026-12-03T10:00:00.000Z", durationMs: 5 }));
vi.mock("@/lib/server/automation-webhook", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/automation-webhook")>()),
  callAutomationWebhook: callAutomationWebhookMock,
}));

const enqueueAutomationWebhookDeliveryMock = vi.fn(async (..._args: any[]) => "delivery-1");
vi.mock("@/lib/server/webhook-outbox", () => ({
  enqueueAutomationWebhookDelivery: enqueueAutomationWebhookDeliveryMock,
  enqueueWebhookEvent: vi.fn(async () => undefined),
}));

const assertSafeOutboundUrlMock = vi.fn(async (_url: string) => undefined);
vi.mock("@/lib/server/outbound-request-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/outbound-request-guard")>()),
  assertSafeOutboundUrl: assertSafeOutboundUrlMock,
}));

const checkRateLimitWithAlertMock = vi.fn(async (_opts: any) => ({ allowed: true, remaining: 999, resetSeconds: 60 }));
const checkRateLimitMock = vi.fn(async (_opts: any) => ({ allowed: true, remaining: 999, resetSeconds: 60 }));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimitWithAlert: checkRateLimitWithAlertMock, checkRateLimit: checkRateLimitMock }));

vi.mock("@/lib/db/query", () => ({
  query: queryMock,
  queryOne: queryOneMock,
  execute: executeMock,
  queryAsSystem: queryMock,
  queryOneAsSystem: queryOneMock,
  executeAsSystem: executeMock,
  jsonbParam: (value: unknown) => JSON.stringify(value ?? null),
}));

vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (_user, callback) => callback(undefined)),
}));

vi.mock("@/lib/server/communications", () => ({
  queueCommunicationForTenant: queueCommunicationForTenantMock,
}));

const createCaseForTenantMock = vi.fn(async (_user: any, _input: any) => ({ id: "case-9" }));
const addToStaticListOnClientMock = vi.fn(async (_user: any, _listId: string, leadIds: string[], _client: any) => leadIds);
const removeOnClientMock = vi.fn(async (..._args: any[]) => undefined);
vi.mock("@/lib/repositories/lead-lists-postgres", () => ({
  addLeadsToStaticListOnClient: addToStaticListOnClientMock,
  removeLeadFromLeadListForTenant: removeOnClientMock,
}));
vi.mock("@/lib/repositories/cases-postgres", () => ({
  createCaseForTenant: createCaseForTenantMock,
  assignCaseToUser: assignCaseToUserMock,
  addCommentToCase: addCommentToCaseMock,
}));

vi.mock("@/lib/server/distribution-engine", () => ({ distributeRecord: distributeRecordMock }));

vi.mock("@/lib/server/commission", () => ({ calculateAndRecordCommissionForOpportunity: calculateCommissionMock }));

vi.mock("@/lib/server/gamification", () => ({
  awardPointsForEvent: awardPointsMock,
  resolveTargetUserId: (entityType: string, record: any) => (entityType === "ACTIVITY" ? record.createdBy : record.ownerId) ?? null,
}));
vi.mock("@/lib/server/badges", () => ({ evaluateBadgesForEvent: evaluateBadgesMock }));

vi.mock("@/lib/server/crm", () => ({
  createAuditLog: vi.fn(async () => undefined),
  addLeadsToLeadListForTenant: addLeadsToLeadListForTenantMock,
  removeLeadFromLeadListForTenant: removeLeadFromLeadListForTenantMock,
}));

describe("direct Postgres automations repository", () => {
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue([]);
    queryOneMock.mockReset();
    executeMock.mockReset();
    queueCommunicationForTenantMock.mockClear();
    queueCommunicationForTenantMock.mockResolvedValue({ id: "outbox-1", status: "QUEUED" });
    assignCaseToUserMock.mockClear();
    addCommentToCaseMock.mockClear();
    addLeadsToLeadListForTenantMock.mockClear();
    removeLeadFromLeadListForTenantMock.mockClear();
    distributeRecordMock.mockClear();
    calculateCommissionMock.mockClear();
    awardPointsMock.mockClear();
    evaluateBadgesMock.mockClear();
    callAutomationWebhookMock.mockReset().mockResolvedValue({ ok: true, status: 200, code: null, at: "2026-12-03T10:00:00.000Z", durationMs: 5 });
    enqueueAutomationWebhookDeliveryMock.mockClear();
    assertSafeOutboundUrlMock.mockReset().mockResolvedValue(undefined);
    checkRateLimitWithAlertMock.mockReset().mockResolvedValue({ allowed: true, remaining: 999, resetSeconds: 60 });
    checkRateLimitMock.mockReset().mockResolvedValue({ allowed: true, remaining: 999, resetSeconds: 60 });
  });

  it("lists automations with execution counts", async () => {
    queryMock
      .mockResolvedValueOnce([
        {
          id: "automation-1",
          name: "Admissions SLA",
          trigger: { type: "LEAD_CREATED" },
          workflow: { nodes: [], edges: [] },
          isActive: true,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ])
      .mockResolvedValueOnce([{ automationId: "automation-1", count: 4 }]);

    const { listAutomationsForTenant } = await import("@/lib/repositories/automations-postgres");
    const result = await listAutomationsForTenant({ id: "user-1", tenantId: "tenant-1" });

    expect(result[0]._count.executions).toBe(4);
    expect(queryMock.mock.calls[0][0]).toContain('from "AutomationV2"');
    expect(queryMock.mock.calls[0][0]).toContain('"tenantId" = $1');
  });

  it("runs matching automations and records execution logs", async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: "automation-1",
        name: "Tag hot leads",
        trigger: { type: "LEAD_CREATED", conditions: [{ field: "source", operator: "equals", value: "FORM" }] },
        workflow: {
          nodes: [
            { id: "trigger", data: { type: "trigger" } },
            { id: "tag", data: { type: "tag_lead", value: "HOT" } },
          ],
          edges: [{ source: "trigger", target: "tag" }],
        },
        isActive: true,
      },
    ]);
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('from "Lead"') ? { id: "lead-1", tags: ["FORM"] } : null));
    executeMock.mockResolvedValue(undefined);

    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    const result = await runAutomationsForEvent(
      { id: "user-1", tenantId: "tenant-1" },
      "LEAD_CREATED",
      "LEAD",
      "lead-1",
      { id: "lead-1", source: "FORM" },
    );

    expect(result).toEqual([{ automationId: "automation-1", status: "COMPLETED" }]);
    expect(executeMock.mock.calls.some((call) => String(call[0]).includes('update "Lead" set'))).toBe(true);
    expect(executeMock.mock.calls.some((call) => String(call[0]).includes('insert into "AutomationExecution"'))).toBe(true);
  });

  it("routes the send_email action node through the consent-aware queueCommunicationForTenant instead of a raw insert", async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: "automation-1",
        name: "Welcome email",
        trigger: { type: "LEAD_CREATED" },
        workflow: {
          nodes: [
            { id: "trigger", data: { type: "trigger" } },
            { id: "email", data: { type: "send_email", channel: "EMAIL", subject: "Welcome", message: "Hi there" } },
          ],
          edges: [{ source: "trigger", target: "email" }],
        },
        isActive: true,
      },
    ]);
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes("TenantConfig") ? null : { count: 0 })); // phone settings lookup is not the count
    executeMock.mockResolvedValue(undefined);

    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    const result = await runAutomationsForEvent(
      { id: "user-1", tenantId: "tenant-1" },
      "LEAD_CREATED",
      "LEAD",
      "lead-1",
      { id: "lead-1", email: "lead@example.com" },
    );

    expect(result).toEqual([{ automationId: "automation-1", status: "COMPLETED" }]);
    expect(queueCommunicationForTenantMock).toHaveBeenCalledTimes(1);
    const [callUser, input] = queueCommunicationForTenantMock.mock.calls[0];
    expect(callUser.tenantId).toBe("tenant-1");
    expect(input).toMatchObject({
      channel: "EMAIL",
      recipient: "lead@example.com",
      subject: "Welcome",
      body: "Hi there",
      sourceType: "AUTOMATION",
      entityType: "LEAD",
      entityId: "lead-1",
    });
    // The old behavior inserted directly into CommunicationOutbox, bypassing consent/
    // suppression checks entirely -- confirms that raw path is gone, not just that the
    // new path also happens to run.
    expect(executeMock.mock.calls.some((call) => String(call[0]).includes('insert into "CommunicationOutbox"'))).toBe(false);
  });

  it("passes fallback/throttle config through to queueCommunicationForTenant's new fields (gap checklist Module 8, item 8)", async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: "automation-1",
        name: "Welcome email with fallback",
        trigger: { type: "LEAD_CREATED" },
        workflow: {
          nodes: [
            { id: "trigger", data: { type: "trigger" } },
            {
              id: "email",
              data: {
                type: "send_email",
                channel: "EMAIL",
                subject: "Welcome",
                message: "Hi there",
                fallbackChannel: "SMS",
                fallbackTo: "+919999999999",
                fallbackMessage: "Fallback SMS text",
                fallbackDelayMinutes: 15,
                fallbackCondition: "FAILED_ONLY",
                throttlePerMinute: 30,
              },
            },
          ],
          edges: [{ source: "trigger", target: "email" }],
        },
        isActive: true,
      },
    ]);
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes("TenantConfig") ? null : { count: 0 })); // phone settings lookup is not the count
    executeMock.mockResolvedValue(undefined);

    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    await runAutomationsForEvent(
      { id: "user-1", tenantId: "tenant-1" },
      "LEAD_CREATED",
      "LEAD",
      "lead-1",
      { id: "lead-1", email: "lead@example.com", phone: "+919999999999" },
    );

    const [, input] = queueCommunicationForTenantMock.mock.calls[0];
    expect(input.fallback).toMatchObject({
      channel: "SMS",
      recipient: "+919999999999",
      body: "Fallback SMS text",
      delayMinutes: 15,
      // FAILED_ONLY must suppress the immediate blocked-at-enqueue fallback branch --
      // it should only ever fire from the delayed FAILED-branch path.
      immediate: false,
    });
    expect(input.deliveryControls).toMatchObject({ throttlePerMinute: 30, throttleKey: "tenant-1:LEAD:send_email" });
  });

  it("omits fallback/deliveryControls entirely when the node has none configured", async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: "automation-1",
        name: "Plain email",
        trigger: { type: "LEAD_CREATED" },
        workflow: {
          nodes: [
            { id: "trigger", data: { type: "trigger" } },
            { id: "email", data: { type: "send_email", channel: "EMAIL", subject: "Welcome", message: "Hi there" } },
          ],
          edges: [{ source: "trigger", target: "email" }],
        },
        isActive: true,
      },
    ]);
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes("TenantConfig") ? null : { count: 0 })); // phone settings lookup is not the count
    executeMock.mockResolvedValue(undefined);

    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1", email: "lead@example.com" });

    const [, input] = queueCommunicationForTenantMock.mock.calls[0];
    expect(input.fallback).toBeNull();
    expect(input.deliveryControls).toBeNull();
  });

  it("routes the assign_case action node through assignCaseToUser, with a default reason when none is configured", async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: "automation-1",
        name: "Auto-assign new cases",
        trigger: { type: "CASE_CREATED" },
        workflow: {
          nodes: [
            { id: "trigger", data: { type: "trigger" } },
            { id: "assign", data: { type: "assign_case", ownerId: "user-2" } },
          ],
          edges: [{ source: "trigger", target: "assign" }],
        },
        isActive: true,
      },
    ]);
    queryOneMock.mockResolvedValueOnce({ count: 0 });
    executeMock.mockResolvedValue(undefined);

    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    const result = await runAutomationsForEvent(
      { id: "user-1", tenantId: "tenant-1" },
      "CASE_CREATED",
      "CASE",
      "case-1",
      { id: "case-1" },
    );

    expect(result).toEqual([{ automationId: "automation-1", status: "COMPLETED" }]);
    expect(assignCaseToUserMock).toHaveBeenCalledTimes(1);
    const [callUser, caseId, input] = assignCaseToUserMock.mock.calls[0];
    expect(callUser.tenantId).toBe("tenant-1");
    expect(caseId).toBe("case-1");
    expect(input).toEqual({ newOwnerId: "user-2", reason: "Assigned by automation" });
  });

  it("routes the add_case_comment action node through addCommentToCase as an internal note by default", async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: "automation-1",
        name: "Note on resolve",
        trigger: { type: "CASE_RESOLVED" },
        workflow: {
          nodes: [
            { id: "trigger", data: { type: "trigger" } },
            { id: "comment", data: { type: "add_case_comment", body: "Auto-closed after 7 days" } },
          ],
          edges: [{ source: "trigger", target: "comment" }],
        },
        isActive: true,
      },
    ]);
    queryOneMock.mockResolvedValueOnce({ count: 0 });
    executeMock.mockResolvedValue(undefined);

    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    await runAutomationsForEvent(
      { id: "user-1", tenantId: "tenant-1" },
      "CASE_RESOLVED",
      "CASE",
      "case-1",
      { id: "case-1" },
    );

    expect(addCommentToCaseMock).toHaveBeenCalledTimes(1);
    const [, caseId, input] = addCommentToCaseMock.mock.calls[0];
    expect(caseId).toBe("case-1");
    expect(input).toEqual({ body: "Auto-closed after 7 days", isInternal: true });
  });

  it("routes the add_to_list action node through addLeadsToLeadListForTenant (previously a silent no-op)", async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: "automation-1",
        name: "Add to nurture list",
        trigger: { type: "LEAD_CREATED" },
        workflow: {
          nodes: [
            { id: "trigger", data: { type: "trigger" } },
            { id: "add", data: { type: "add_to_list", listId: "list-1" } },
          ],
          edges: [{ source: "trigger", target: "add" }],
        },
        isActive: true,
      },
    ]);
    queryOneMock.mockResolvedValueOnce({ count: 0 });
    executeMock.mockResolvedValue(undefined);

    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    await runAutomationsForEvent(
      { id: "user-1", tenantId: "tenant-1" },
      "LEAD_CREATED",
      "LEAD",
      "lead-1",
      { id: "lead-1" },
    );

    expect(addLeadsToLeadListForTenantMock).toHaveBeenCalledTimes(1);
    const [callUser, listId, leadIds] = addLeadsToLeadListForTenantMock.mock.calls[0];
    expect(callUser.tenantId).toBe("tenant-1");
    expect(listId).toBe("list-1");
    expect(leadIds).toEqual(["lead-1"]);
    expect(removeLeadFromLeadListForTenantMock).not.toHaveBeenCalled();
  });

  describe("steps that write beside a record the run has locked", () => {
    const user = { id: "user-1", tenantId: "tenant-1" };
    const runStep = async (data: Record<string, unknown>, entityType = "LEAD", record: Record<string, unknown> = { id: "lead-1" }) => {
      const { executeAutomationWorkflow } = await import("@/lib/repositories/automations-postgres");
      const client = { query: vi.fn(async () => ({ rows: [] })) };
      const afterCommit: Array<() => Promise<unknown>> = [];
      const automation = { id: "automation-1", trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [{ id: "n", data }], edges: [] } };
      await executeAutomationWorkflow(user, automation, entityType, record.id as string, record, "LIVE", { client: client as any, afterCommit: afterCommit as any });
      return { client, afterCommit };
    };

    it("add_to_list writes on the run's own client and starts the automations it triggers after the commit", async () => {
      addToStaticListOnClientMock.mockClear();
      addLeadsToLeadListForTenantMock.mockClear();
      const { client, afterCommit } = await runStep({ type: "add_to_list", listId: "list-1" });
      expect(addToStaticListOnClientMock).toHaveBeenCalledTimes(1);
      expect(addToStaticListOnClientMock.mock.calls[0][3]).toBe(client);
      expect(addLeadsToLeadListForTenantMock).not.toHaveBeenCalled();
      expect(afterCommit).toHaveLength(1); // LEAD_ADDED_TO_LIST, not run inside the parent's transaction
    });

    it("add_to_list starts nothing when the lead was already a member", async () => {
      addToStaticListOnClientMock.mockResolvedValueOnce([]);
      const { afterCommit } = await runStep({ type: "add_to_list", listId: "list-1" });
      expect(afterCommit).toHaveLength(0);
    });

    it("remove_from_list deletes on the run's own client", async () => {
      removeOnClientMock.mockClear();
      const { client } = await runStep({ type: "remove_from_list", listId: "list-1" });
      expect(removeOnClientMock.mock.calls[0][3]).toBe(client);
    });

    it("create_case waits until the run has committed", async () => {
      createCaseForTenantMock.mockClear();
      const { afterCommit } = await runStep({ type: "create_case", subject: "Follow up" });
      expect(createCaseForTenantMock).not.toHaveBeenCalled();
      await afterCommit[0]();
      expect(createCaseForTenantMock).toHaveBeenCalledTimes(1);
      expect(createCaseForTenantMock.mock.calls[0][1]).toMatchObject({ subject: "Follow up", relatedLeadId: "lead-1" });
    });
  });

  it("routes the remove_from_list action node through removeLeadFromLeadListForTenant, resolving the lead via record.leadId for an Opportunity-triggered workflow", async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: "automation-1",
        name: "Remove from nurture list on close",
        trigger: { type: "STAGE_CHANGED" },
        workflow: {
          nodes: [
            { id: "trigger", data: { type: "trigger" } },
            { id: "remove", data: { type: "remove_from_list", listId: "list-1" } },
          ],
          edges: [{ source: "trigger", target: "remove" }],
        },
        isActive: true,
      },
    ]);
    queryOneMock.mockResolvedValueOnce({ count: 0 });
    executeMock.mockResolvedValue(undefined);

    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    await runAutomationsForEvent(
      { id: "user-1", tenantId: "tenant-1" },
      "STAGE_CHANGED",
      "OPPORTUNITY",
      "opp-1",
      { id: "opp-1", leadId: "lead-1" },
    );

    expect(removeLeadFromLeadListForTenantMock).toHaveBeenCalledTimes(1);
    const [callUser, listId, leadId] = removeLeadFromLeadListForTenantMock.mock.calls[0];
    expect(callUser.tenantId).toBe("tenant-1");
    expect(listId).toBe("list-1");
    expect(leadId).toBe("lead-1");
    expect(addLeadsToLeadListForTenantMock).not.toHaveBeenCalled();
  });

  it("skips assign_case/add_case_comment nodes when the triggering entity isn't a Case", async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: "automation-1",
        name: "Misconfigured",
        trigger: { type: "LEAD_CREATED" },
        workflow: {
          nodes: [
            { id: "trigger", data: { type: "trigger" } },
            { id: "assign", data: { type: "assign_case", ownerId: "user-2" } },
          ],
          edges: [{ source: "trigger", target: "assign" }],
        },
        isActive: true,
      },
    ]);
    queryOneMock.mockResolvedValueOnce({ count: 0 });
    executeMock.mockResolvedValue(undefined);

    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    const result = await runAutomationsForEvent(
      { id: "user-1", tenantId: "tenant-1" },
      "LEAD_CREATED",
      "LEAD",
      "lead-1",
      { id: "lead-1" },
    );

    expect(result).toEqual([{ automationId: "automation-1", status: "COMPLETED" }]);
    expect(assignCaseToUserMock).not.toHaveBeenCalled();
  });

  // Gap checklist Module 16's app event bus, "triggers" half -- built per explicit user
  // decision. fireAppAutomationTrigger (marketplace-inbound.ts) always calls this with
  // eventType/entityType "APP_EVENT"; these tests cover triggerMatches' own APP_EVENT branch.
  it("matches an APP_EVENT trigger scoped to one specific app and event name", async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: "automation-1",
        name: "Order webhook automation",
        trigger: { type: "APP_EVENT", appId: "app-1", eventName: "order.completed" },
        workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }], edges: [] },
        isActive: true,
      },
    ]);
    queryOneMock.mockResolvedValueOnce({ count: 0 });
    executeMock.mockResolvedValue(undefined);

    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    const result = await runAutomationsForEvent(
      { id: "app-1", tenantId: "tenant-1" },
      "APP_EVENT",
      "APP_EVENT",
      "evt-1",
      { appId: "app-1", eventName: "order.completed", payload: { orderId: "o-1" } },
    );

    expect(result).toEqual([{ automationId: "automation-1", status: "COMPLETED" }]);
  });

  it("does not match an APP_EVENT trigger scoped to a different app", async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: "automation-1",
        name: "Order webhook automation",
        trigger: { type: "APP_EVENT", appId: "app-2", eventName: "order.completed" },
        workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }], edges: [] },
        isActive: true,
      },
    ]);

    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    const result = await runAutomationsForEvent(
      { id: "app-1", tenantId: "tenant-1" },
      "APP_EVENT",
      "APP_EVENT",
      "evt-1",
      { appId: "app-1", eventName: "order.completed", payload: {} },
    );

    expect(result).toEqual([]);
    expect(executeMock.mock.calls.some((call) => String(call[0]).includes('insert into "AutomationExecution"'))).toBe(false);
  });

  it("matches every app-originated event when the trigger declares no appId/eventName filter", async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: "automation-1",
        name: "Catch-all app event automation",
        trigger: { type: "APP_EVENT" },
        workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }], edges: [] },
        isActive: true,
      },
    ]);
    queryOneMock.mockResolvedValueOnce({ count: 0 });
    executeMock.mockResolvedValue(undefined);

    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    const result = await runAutomationsForEvent(
      { id: "app-1", tenantId: "tenant-1" },
      "APP_EVENT",
      "APP_EVENT",
      "evt-1",
      { appId: "app-1", eventName: "anything.at.all", payload: {} },
    );

    expect(result).toEqual([{ automationId: "automation-1", status: "COMPLETED" }]);
  });

  describe("webhook step settings are checked when an automation goes live", () => {
    const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true } as any;
    const withHook = (data: Record<string, unknown>) => ({ nodes: [{ id: "w", data: { type: "webhook", ...data } }], edges: [] });
    beforeEach(() => {
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).startsWith('insert into "AutomationV2"') ? { id: "automation-9", name: "N", trigger: {}, workflow: {} } : null));
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);
    });

    it.each([
      [{}, "URL_REQUIRED"],
      [{ url: "hooks.example.com/in" }, "URL_INVALID"],
      [{ url: "https://hooks.example.com/in", method: "DELETE" }, "METHOD_INVALID"],
      [{ url: "https://hooks.example.com/in", deliveryMode: "later" }, "DELIVERY_MODE_INVALID"],
    ])("refuses %j (%s)", async (data, problem) => {
      const { createAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(createAutomationForTenant(admin, { name: "N", workflow: withHook(data) })).rejects.toThrow(`AUTOMATION_WEBHOOK_STEP_INVALID:${problem}`);
    });

    it("refuses an address inside our network", async () => {
      assertSafeOutboundUrlMock.mockRejectedValueOnce(new Error("This destination is not allowed"));
      const { createAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(createAutomationForTenant(admin, { name: "N", workflow: withHook({ url: "http://10.0.0.5/hook" }) })).rejects.toThrow("AUTOMATION_WEBHOOK_STEP_INVALID:UNSAFE_URL");
      expect(assertSafeOutboundUrlMock).toHaveBeenCalledWith("http://10.0.0.5/hook");
    });

    it("accepts both modes and a step saved before the setting existed; drafts aren't checked", async () => {
      const { createAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      for (const data of [{ url: "https://hooks.example.com/in" }, { url: "https://hooks.example.com/in", method: "GET", deliveryMode: "wait" }, { url: "https://hooks.example.com/in", deliveryMode: "background" }]) {
        await expect(createAutomationForTenant(admin, { name: "N", workflow: withHook(data) })).resolves.toBeDefined();
      }
      await expect(createAutomationForTenant(admin, { name: "N", asDraft: true, workflow: withHook({}) })).resolves.toBeDefined();
    });

    it("keeps the admin gate in front: a non-admin is refused before any webhook check", async () => {
      const { createAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(createAutomationForTenant({ id: "u", tenantId: "tenant-1" } as any, { name: "N", workflow: withHook({}) })).rejects.toThrow("AUTOMATION_PUBLISH_FORBIDDEN");
    });

    it("a saved step that still holds an old body value stays valid", async () => {
      const { assertWebhookStepsValid } = await import("@/lib/repositories/automations-postgres");
      await expect(assertWebhookStepsValid(withHook({ url: "https://hooks.example.com/in", body: "{\"a\":1}" }))).resolves.toBeUndefined();
    });
  });

  describe("over the per-minute event limit, events queue up and run shortly after", () => {
    const user = { id: "user-1", tenantId: "tenant-1", name: "Asha" };
    const automation = (id: string, triggerType: string) => ({
      id, name: id, trigger: { type: triggerType }, isActive: true,
      workflow: { nodes: [{ id: "n", data: { type: "notify_user", title: id } }], edges: [] },
    });
    const backlogInserts = () => executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "AutomationEventBacklog"'));
    const runWrites = () => executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "AutomationExecution"'));
    const notifiedRecords = () => executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "Notification"')).map((call) => call[1][5].entityId);

    it("over the limit: the event is queued, each matching automation shows a QUEUED run, and nothing runs now", async () => {
      checkRateLimitWithAlertMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 30 });
      queryMock.mockResolvedValueOnce([automation("welcome", "LEAD_CREATED"), automation("other", "LEAD_UPDATED")]);
      queryOneMock.mockResolvedValue(null);
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result).toEqual([{ automationId: "welcome", status: "QUEUED", reason: "TENANT_EVENT_RATE_LIMIT" }]);
      const [, params] = backlogInserts()[0];
      expect(params.slice(1, 6)).toEqual(["tenant-1", { id: "user-1", tenantId: "tenant-1", name: "Asha", email: null }, "LEAD_CREATED", "LEAD", "lead-1"]);
      const executions = JSON.parse(params[7]);
      expect(executions).toEqual([{ automationId: "welcome", executionId: expect.any(String) }]);
      const queued = runWrites();
      expect(queued).toHaveLength(1);
      expect(queued[0][1][0]).toBe(executions[0].executionId);
      expect(queued[0][1][3]).toBe("QUEUED");
      expect(queued[0][1][6]).toMatchObject({ eventType: "LEAD_CREATED", queuedBy: "TENANT_EVENT_RATE_LIMIT" });
      expect(notifiedRecords()).toEqual([]);
    });

    it("while events are queued, a new event queues behind them even under the limit (keeps the order)", async () => {
      queryMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes('from "AutomationV2"')) return [automation("welcome", "LEAD_CREATED")];
        if (text.includes('"AutomationEventBacklog"')) return [{ pending: true }];
        return [];
      });
      queryOneMock.mockResolvedValue(null);
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-2", { id: "lead-2" });
      expect(result[0]).toMatchObject({ status: "QUEUED" });
      expect(checkRateLimitWithAlertMock).not.toHaveBeenCalled();
      expect(backlogInserts()).toHaveLength(1);
    });

    it("an event that matches no automation is neither run nor queued, and uses no budget", async () => {
      checkRateLimitWithAlertMock.mockResolvedValue({ allowed: false, remaining: 0, resetSeconds: 30 });
      queryMock.mockResolvedValueOnce([automation("other", "LEAD_UPDATED")]);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      expect(await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" })).toEqual([]);
      expect(checkRateLimitWithAlertMock).not.toHaveBeenCalled();
      expect(backlogInserts()).toHaveLength(0);
    });

    it("a full backlog drops the event visibly instead of growing the table", async () => {
      checkRateLimitWithAlertMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 30 });
      queryMock.mockResolvedValueOnce([automation("welcome", "LEAD_CREATED")]);
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('from "AutomationEventBacklog"') ? { count: 50_000 } : null));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result).toEqual([{ automationId: "welcome", status: "SKIPPED", reason: "AUTOMATION_BACKLOG_FULL" }]);
      expect(backlogInserts()).toHaveLength(0);
      errorSpy.mockRestore();
    });

    it("QUEUED runs don't count toward the per-record run cap", async () => {
      queryMock.mockResolvedValueOnce([automation("welcome", "LEAD_CREATED")]);
      queryOneMock.mockResolvedValue({ count: 0 });
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      const capQuery = queryOneMock.mock.calls.find((call) => String(call[0]).includes("count(*)") && String(call[0]).includes('"AutomationExecution"'));
      expect(String(capQuery![0])).toContain("status <> 'QUEUED'");
    });

    describe("the backlog worker", () => {
      const event = (overrides: Record<string, unknown> = {}) => ({
        id: "backlog-1", tenantId: "tenant-1", actor: { id: "user-1", tenantId: "tenant-1" }, eventType: "LEAD_CREATED", entityType: "LEAD",
        entityId: "lead-1", record: { id: "lead-1" }, executions: [{ automationId: "welcome", executionId: "run-q1" }], attempts: 1, ...overrides,
      });
      const route = (options: { events: any[]; executionStatus?: string; automationActive?: boolean; claimLost?: boolean }) => {
        const waiting = [...options.events];
        queryMock.mockImplementation(async (sql: string) => {
          const text = String(sql);
          if (text.includes('group by b."tenantId"')) return [{ tenantId: "tenant-1" }];
          if (text.includes(`update "AutomationExecution" set status = 'RUNNING'`)) return options.claimLost ? [] : [{ id: "claimed" }];
          return [];
        });
        queryOneMock.mockImplementation(async (sql: string) => {
          const text = String(sql);
          if (text.startsWith('update "AutomationEventBacklog"')) return waiting.shift() ?? null;
          if (text.includes('select status from "AutomationExecution"')) return { status: options.executionStatus ?? "QUEUED" };
          if (text.includes('from "AutomationV2"')) return options.automationActive === false ? null : automation("welcome", "LEAD_CREATED");
          if (text.includes("count(*)")) return { count: 0 };
          return null;
        });
        executeMock.mockResolvedValue(1);
      };
      const doneUpdates = () => executeMock.mock.calls.filter((call) => String(call[0]).startsWith(`update "AutomationEventBacklog" set status = 'DONE'`));

      it("runs queued events one at a time in order, each into its own QUEUED run row, then marks them done", async () => {
        route({ events: [
          event({ id: "b1", entityId: "lead-1", record: { id: "lead-1" }, executions: [{ automationId: "welcome", executionId: "run-1" }] }),
          event({ id: "b2", entityId: "lead-2", record: { id: "lead-2" }, executions: [{ automationId: "welcome", executionId: "run-2" }] }),
        ] });
        const { processAutomationEventBacklog } = await import("@/lib/repositories/automations-postgres");
        expect(await processAutomationEventBacklog({ tenantId: "tenant-1" })).toEqual({ processed: 2, failed: 0 });
        expect(runWrites().map((call) => [call[1][0], call[1][3]])).toEqual([["run-1", "COMPLETED"], ["run-2", "COMPLETED"]]);
        expect(notifiedRecords()).toEqual(["lead-1", "lead-2"]);
        expect(doneUpdates().map((call) => call[1][0])).toEqual(["b1", "b2"]);
        const claim = String(queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "AutomationEventBacklog"'))![0]);
        expect(claim).toContain("order by seq asc limit 1");
        expect(claim).toContain(`b.status = 'PENDING' or b."leaseExpiresAt" <= now()`);
      });

      it("does not run an execution another worker already claimed", async () => {
        route({ events: [event()], claimLost: true });
        const { processAutomationEventBacklog } = await import("@/lib/repositories/automations-postgres");
        await processAutomationEventBacklog({ tenantId: "tenant-1" });
        expect(runWrites()).toHaveLength(0);
      });

      it("shares the live per-minute budget: when it is used up, the workspace waits for the next tick", async () => {
        route({ events: [event()] });
        checkRateLimitMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 20 });
        const { processAutomationEventBacklog } = await import("@/lib/repositories/automations-postgres");
        expect(await processAutomationEventBacklog({ tenantId: "tenant-1" })).toEqual({ processed: 0, failed: 0 });
        expect(checkRateLimitMock).toHaveBeenCalledWith({ key: "automation:tenant:tenant-1", limit: 1000, windowSeconds: 60 });
        expect(queryOneMock.mock.calls.some((call) => String(call[0]).startsWith('update "AutomationEventBacklog"'))).toBe(false);
      });

      it("takes turns between workspaces: 25 events from one, then the next", async () => {
        queryMock.mockImplementation(async (sql: string) => (String(sql).includes('group by b."tenantId"') ? [{ tenantId: "tenant-a" }, { tenantId: "tenant-b" }] : []));
        const claims: string[] = [];
        queryOneMock.mockImplementation(async (sql: string, params: any[]) => {
          if (!String(sql).startsWith('update "AutomationEventBacklog"')) return null;
          claims.push(params[0]);
          return event({ id: `b${claims.length}`, tenantId: params[0], actor: { id: "user-1", tenantId: params[0] }, executions: [] });
        });
        executeMock.mockResolvedValue(1);
        const { processAutomationEventBacklog } = await import("@/lib/repositories/automations-postgres");
        expect(await processAutomationEventBacklog({ maxEvents: 60, sliceSize: 25 })).toEqual({ processed: 60, failed: 0 });
        expect(claims.slice(0, 25)).toEqual(Array(25).fill("tenant-a"));
        expect(claims.slice(25, 50)).toEqual(Array(25).fill("tenant-b"));
        expect(claims.slice(50)).toEqual(Array(10).fill("tenant-a"));
      });

      it("an automation switched off meanwhile: its queued run is closed as Not run, not dropped silently", async () => {
        route({ events: [event()], automationActive: false });
        const { processAutomationEventBacklog } = await import("@/lib/repositories/automations-postgres");
        await processAutomationEventBacklog({ tenantId: "tenant-1" });
        const closed = runWrites()[0];
        expect([closed[1][0], closed[1][3], closed[1][11]]).toEqual(["run-q1", "CANCELLED", "AUTOMATION_NOT_ACTIVE"]);
        expect(notifiedRecords()).toEqual([]);
      });

      it("after a worker stopped part-way through an event, runs already finished are not run again", async () => {
        route({ events: [event()], executionStatus: "COMPLETED" });
        const { processAutomationEventBacklog } = await import("@/lib/repositories/automations-postgres");
        await processAutomationEventBacklog({ tenantId: "tenant-1" });
        expect(runWrites()).toHaveLength(0);
        expect(doneUpdates()).toHaveLength(1);
      });

      it("an event abandoned too many times is closed visibly, its queued runs marked FAILED", async () => {
        route({ events: [event({ attempts: 4 })] });
        const { processAutomationEventBacklog } = await import("@/lib/repositories/automations-postgres");
        expect(await processAutomationEventBacklog({ tenantId: "tenant-1" })).toEqual({ processed: 0, failed: 1 });
        expect(executeMock.mock.calls.some((call) => String(call[0]).includes("AUTOMATION_QUEUE_ABANDONED") && call[1][0] === "run-q1")).toBe(true);
        expect(doneUpdates()[0][1]).toEqual(["backlog-1", "AUTOMATION_QUEUE_ABANDONED"]);
      });

      it("one automation crashing doesn't stop the event's other automations (per-item isolation)", async () => {
        route({ events: [event({ executions: [{ automationId: "bad", executionId: "run-bad" }, { automationId: "welcome", executionId: "run-ok" }] })] });
        queryOneMock.mockImplementation(async (sql: string, params: any[]) => {
          const text = String(sql);
          if (text.startsWith('update "AutomationEventBacklog"')) return queryOneMock.mock.calls.filter((c) => String(c[0]).startsWith('update "AutomationEventBacklog"')).length === 1 ? event({ executions: [{ automationId: "bad", executionId: "run-bad" }, { automationId: "welcome", executionId: "run-ok" }] }) : null;
          if (text.includes('select status from "AutomationExecution"')) return { status: "QUEUED" };
          if (text.includes('from "AutomationV2"')) {
            if (params[0] === "bad") return { id: "bad", name: "bad", trigger: {}, isActive: true, workflow: null };
            return automation("welcome", "LEAD_CREATED");
          }
          if (text.includes("count(*)")) return { count: 0 };
          return null;
        });
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
        executeMock.mockImplementation(async (sql: string, params: any[]) => {
          if (String(sql).includes('insert into "AutomationExecution"') && !String(sql).includes("'FAILED'") && params[0] === "run-bad") throw new Error("boom");
          return 1;
        });
        const { processAutomationEventBacklog } = await import("@/lib/repositories/automations-postgres");
        expect(await processAutomationEventBacklog({ tenantId: "tenant-1" })).toEqual({ processed: 0, failed: 1 });
        const byId = Object.fromEntries(runWrites().map((call) => [call[1][0], String(call[0]).includes("'FAILED'") ? "FAILED" : call[1][3]]));
        expect(byId["run-bad"]).toBe("FAILED");
        expect(byId["run-ok"]).toBe("COMPLETED");
        expect(doneUpdates()).toHaveLength(1);
        errorSpy.mockRestore();
      });
    });
  });

  describe("delayed steps queue", () => {
    const claimedJob = (overrides: Record<string, unknown> = {}) => ({
      id: "queue-1", tenantId: "tenant-1", userId: "user-1", automationId: "automation-1", entityType: "LEAD", entityId: "lead-1",
      record: { id: "lead-1" }, resumeNodeIds: ["step"], attempts: 1, ...overrides,
    });
    const routeQueue = (options: { claim: any; stepData?: Record<string, unknown>; moduleDisabled?: boolean; completeRows?: number }) => {
      queryMock.mockImplementation(async (sql: string) => (String(sql).includes('from "AutomationQueue"') ? [{ id: "queue-1" }] : []));
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.startsWith('update "AutomationQueue"') && text.includes("returning")) return options.claim;
        if (text.includes('from "User"')) return { id: "user-1", tenantId: "tenant-1" };
        if (text.includes('from "AutomationV2"')) return { id: "automation-1", tenantId: "tenant-1", isActive: true, trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [{ id: "step", data: options.stepData ?? { type: "notify_user", title: "Follow up" } }], edges: [] } };
        if (text.includes('from "TenantModuleEntitlement"')) return options.moduleDisabled ? { status: "DISABLED" } : null;
        return null;
      });
      executeMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("set status = 'COMPLETED'")) return options.completeRows ?? 1;
        if (text.includes('insert into "Notification"') && (options.stepData as any)?.fail) throw Object.assign(new Error("insert or update on table violates foreign key constraint"), { code: "23503" });
        return 1;
      });
    };
    const queueUpdates = () => executeMock.mock.calls.filter((call) => String(call[0]).startsWith('update "AutomationQueue"'));

    it("claims a due row atomically and runs it only if the claim succeeded", async () => {
      routeQueue({ claim: null });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      expect(await processDueAutomationJobs(10)).toEqual({ processed: 0, failed: 0 });
      const claim = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "AutomationQueue"'));
      expect(String(claim![0])).toContain("status = 'RUNNING'");
      expect(String(claim![0])).toContain("attempts = attempts + 1");
      expect(String(claim![0])).toContain('"leaseExpiresAt" <= now()');
      expect(executeMock.mock.calls.some((call) => String(call[0]).includes('insert into "Notification"'))).toBe(false);
    });

    it("two workers that read the same due row run it once", async () => {
      routeQueue({ claim: claimedJob() });
      // The atomic claim hands the row to the first caller only.
      const base = queryOneMock.getMockImplementation()!;
      let claimed = false;
      queryOneMock.mockImplementation(async (sql: string, ...rest: unknown[]) => {
        if (String(sql).startsWith('update "AutomationQueue"') && String(sql).includes("returning")) {
          if (claimed) return null;
          claimed = true;
        }
        return base(sql, ...rest);
      });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      const results = await Promise.all([processDueAutomationJobs(10), processDueAutomationJobs(10)]);
      expect(results.reduce((sum, result) => sum + result.processed, 0)).toBe(1);
      expect(executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "Notification"'))).toHaveLength(1);
    });

    it("runs a claimed step, records the run, and completes the row only while it still holds the claim", async () => {
      routeQueue({ claim: claimedJob() });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      expect(await processDueAutomationJobs(10)).toEqual({ processed: 1, failed: 0 });
      expect(executeMock.mock.calls.some((call) => String(call[0]).includes('insert into "Notification"'))).toBe(true);
      expect(executeMock.mock.calls.some((call) => String(call[0]).includes('insert into "AutomationExecution"'))).toBe(true);
      const complete = queueUpdates().find((call) => String(call[0]).includes("set status = 'COMPLETED'"));
      expect(String(complete![0])).toContain("status = 'RUNNING' and attempts = $2");
      expect(complete![1]).toEqual(["queue-1", 1]);
    });

    it("a database error in the step is retried later -- written outside the aborted transaction", async () => {
      routeQueue({ claim: claimedJob({ attempts: 1 }), stepData: { type: "notify_user", fail: true } });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      expect(await processDueAutomationJobs(10)).toEqual({ processed: 0, failed: 1 });
      const retry = queueUpdates().find((call) => call[1][0] === "PENDING");
      expect(retry).toBeDefined();
      expect(retry![2]).toBeUndefined(); // no transaction client: its own statement
      expect(new Date(retry![1][2]).getTime()).toBeGreaterThan(Date.now());
      const failedRun = executeMock.mock.calls.find((call) => String(call[0]).includes('insert into "AutomationExecution"') && String(call[0]).includes("'FAILED'"));
      expect(failedRun![1][6].steps.at(-1)).toMatchObject({ node: "step", status: "FAILED" });
    });

    it("the third failure marks the row FAILED and keeps its runAt", async () => {
      routeQueue({ claim: claimedJob({ attempts: 3 }), stepData: { type: "notify_user", fail: true } });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      await processDueAutomationJobs(10);
      const final = queueUpdates().find((call) => call[1][0] === "FAILED");
      expect(final![1][2]).toBeNull(); // coalesce($3, "runAt") keeps the NOT NULL column
    });

    it("a row whose claim ran out too often is failed without running again", async () => {
      routeQueue({ claim: claimedJob({ attempts: 4 }) });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      expect(await processDueAutomationJobs(10)).toEqual({ processed: 0, failed: 1 });
      expect(executeMock.mock.calls.some((call) => String(call[0]).includes('insert into "Notification"'))).toBe(false);
      expect(queueUpdates().some((call) => call[1][0] === "FAILED")).toBe(true);
    });

    it("if the row was taken away meanwhile (cancelled, or reclaimed), nothing is recorded as done or failed", async () => {
      routeQueue({ claim: claimedJob(), completeRows: 0 });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      expect(await processDueAutomationJobs(10)).toEqual({ processed: 0, failed: 0 });
      expect(queueUpdates().some((call) => call[1][0] === "PENDING" || call[1][0] === "FAILED")).toBe(false);
    });

    it("cancels instead of running when the tenant switched Automations off", async () => {
      routeQueue({ claim: claimedJob(), moduleDisabled: true });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      expect(await processDueAutomationJobs(10)).toEqual({ processed: 0, failed: 0 });
      expect(queueUpdates().some((call) => String(call[0]).includes("set status = $1") && call[1][0] === "CANCELLED")).toBe(true);
      expect(executeMock.mock.calls.some((call) => String(call[0]).includes('insert into "Notification"'))).toBe(false);
    });
  });

  it("an update_field step that sets a lead phone writes E.164 with both parts and clears the review flag", async () => {
    // TenantConfig has no default country: IN
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('from "Lead"') ? { id: "lead-1", phone: null } : null));
    queryMock.mockResolvedValue([]);
    executeMock.mockResolvedValue(undefined);

    const { executeAutomationWorkflow } = await import("@/lib/repositories/automations-postgres");
    await executeAutomationWorkflow(
      { id: "user-1", tenantId: "tenant-1" },
      { id: "automation-1", workflow: { nodes: [{ id: "set", data: { type: "update_field", field: "phone", value: "9876543210" } }], edges: [] } },
      "LEAD",
      "lead-1",
      { id: "lead-1" },
      "LIVE",
      { startNodeIds: ["set"] },
    );

    const call = executeMock.mock.calls.find((c) => String(c[0]).startsWith('update "Lead" set'));
    expect(call).toBeDefined();
    expect(String(call![0])).toMatch(/"phone" = \$\d+, "updatedAt" = \$\d+, "phoneCountryCode" = \$\d+, "phoneNational" = \$\d+, "phoneReviewReason" = \$\d+/);
    expect(call![1]).toEqual(expect.arrayContaining(["+919876543210", "91", "9876543210", null]));
  });

  it("an update_field step cannot set the phone parts on their own", async () => {
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('as "typeId"') ? { id: "lead-1", typeId: null } : null));
    queryMock.mockResolvedValue([]);
    executeMock.mockResolvedValue(undefined);

    const { executeAutomationWorkflow } = await import("@/lib/repositories/automations-postgres");
    const result: any = await executeAutomationWorkflow(
      { id: "user-1", tenantId: "tenant-1" },
      { id: "automation-1", workflow: { nodes: [{ id: "set", data: { type: "update_field", updates: [{ field: "phoneCountryCode", value: "1" }, { field: "company", value: "Acme" }] } }], edges: [] } },
      "LEAD",
      "lead-1",
      { id: "lead-1" },
      "LIVE",
      { startNodeIds: ["set"] },
    ).catch((error: Error) => ({ error: error.message }));

    expect(JSON.stringify(result)).toContain("AUTOMATION_FIELD_NOT_WRITABLE:Lead.phoneCountryCode");
    expect(executeMock.mock.calls.some((c) => String(c[0]).startsWith('update "Lead" set'))).toBe(false);
  });

  describe("update steps only write allowed fields", () => {
    const updateAutomation = (updates: Array<Record<string, unknown>>, options: { type?: string; triggerType?: string } = {}) => ({
      id: "automation-1",
      name: "Update",
      trigger: { type: options.triggerType ?? "LEAD_CREATED" },
      isActive: true,
      workflow: {
        nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "update", data: { type: options.type ?? "update_lead", updates } }],
        edges: [{ source: "trigger", target: "update" }],
      },
    });
    const routeQueries = (automation: any, customFields: any[] = []) => {
      queryMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes('from "AutomationV2"')) return [automation];
        if (text.includes('from "FieldDefinition"')) return customFields;
        return [];
      });
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("count(*)")) return { count: 0 };
        if (text.includes('as "typeId"')) return { id: "lead-1", typeId: null };
        if (text.includes('select * from "Lead"')) return { id: "lead-1", tenantId: "tenant-1", company: text.includes("for no key update") ? null : "Acme School", status: "NEW" };
        return null;
      });
      executeMock.mockResolvedValue(1);
    };
    const run = async (eventType = "LEAD_CREATED", entityType = "LEAD", entityId = "lead-1", record: Record<string, unknown> = { id: "lead-1" }) => {
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      return runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, eventType, entityType, entityId, record);
    };
    const statements = (prefix: string) => executeMock.mock.calls.filter((call) => String(call[0]).startsWith(prefix));

    it("refuses a system column such as tenantId and writes nothing to the lead", async () => {
      routeQueries(updateAutomation([{ field: "tenantId", value: "other-tenant" }]));
      const result = await run();
      expect(result[0]).toMatchObject({ status: "FAILED", error: "AUTOMATION_FIELD_NOT_WRITABLE:Lead.tenantId" });
      expect(statements('update "Lead"')).toHaveLength(0);
    });

    it("refuses a field name that tries to break out of the quoted identifier", async () => {
      routeQueries(updateAutomation([{ field: 'status" = (select current_user), "name', value: "x" }]));
      const result = await run();
      expect(result[0].status).toBe("FAILED");
      expect(String(result[0].error)).toMatch(/^AUTOMATION_FIELD_NOT_WRITABLE:Lead\./);
      expect(statements('update "Lead"')).toHaveLength(0);
    });

    it("writes allowed fields with quoted names, custom fields through CustomFieldValue, and an audit row", async () => {
      routeQueries(
        updateAutomation([{ field: "lead.company", value: "Acme School" }, { field: "intake_term", value: "Fall 2027" }]),
        [{ id: "fd-1", key: "intake_term", label: "Intake term", type: "TEXT", options: null, entityTypeId: null, isRequired: false, order: 0 }],
      );
      const result = await run();
      expect(result[0].status).toBe("COMPLETED");
      const [leadSql, leadValues] = statements('update "Lead"')[0];
      expect(leadSql).toContain('"company" = $1');
      expect(leadValues[0]).toBe("Acme School");
      expect(statements('insert into "CustomFieldValue"')).toHaveLength(1);
      const audit = statements('insert into "AuditLog"').find((call) => call[1][3] === "UPDATE");
      expect(audit).toBeDefined();
      expect(audit![1][8]).toMatchObject({ company: { before: null, after: "Acme School" } });
      expect(audit![1][9]).toEqual({ source: { kind: "AUTOMATION", id: "automation-1", label: "Update" } });
    });

    it("refuses a field that is neither an allowed field nor a custom field of the record", async () => {
      routeQueries(updateAutomation([{ field: "predictiveScore.scoreBand", value: "HOT" }]));
      const result = await run();
      expect(result[0]).toMatchObject({ status: "FAILED", error: "AUTOMATION_FIELD_NOT_WRITABLE:Lead.predictiveScore.scoreBand" });
    });

    it("refuses an invalid value for a custom field's type", async () => {
      routeQueries(
        updateAutomation([{ field: "seats", value: "not a number" }]),
        [{ id: "fd-2", key: "seats", label: "Seats", type: "NUMBER", options: null, entityTypeId: null, isRequired: false, order: 0 }],
      );
      const result = await run();
      expect(result[0].status).toBe("FAILED");
      expect(statements('insert into "CustomFieldValue"')).toHaveLength(0);
    });

    it("update_field on an activity trigger updates the activity's lead, not a lead with the activity's id", async () => {
      routeQueries(updateAutomation([{ field: "status", value: "CONTACTED" }], { type: "update_field", triggerType: "ACTIVITY_CREATED" }));
      await run("ACTIVITY_CREATED", "ACTIVITY", "activity-9", { id: "activity-9", leadId: "lead-1" });
      const [, values] = statements('update "Lead"')[0];
      expect(values).toContain("lead-1");
      expect(values).not.toContain("activity-9");
    });
  });

  it("publishing fails (instead of reporting success) when its audit row can't be written (BE-12)", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes("for update")) return { id: "automation-1", tenantId: "tenant-1", name: "A", trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [], edges: [] }, draft: { name: "A", trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [], edges: [] } }, publishedVersion: 1 };
      if (text.includes('update "AutomationV2"')) return { id: "automation-1", publishedVersion: 2 };
      return null;
    });
    executeMock.mockImplementation(async (sql: string) => {
      if (String(sql).includes('insert into "AuditLog"')) throw new Error("audit insert failed");
      return 1;
    });

    const { publishAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
    await expect(publishAutomationForTenant({ id: "user-1", tenantId: "tenant-1", isTenantAdmin: true } as any, "automation-1")).rejects.toThrow("audit insert failed");
  });

  describe("publishing checks update-step fields", () => {
    const draftWith = (nodes: any[]) => ({ name: "A", trigger: { type: "LEAD_CREATED" }, workflow: { nodes, edges: [] } });
    const routePublish = (draft: any, customFieldRows: any[] = [], eligibleOwners: string[] = []) => {
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("for update")) return { id: "automation-1", tenantId: "tenant-1", ...draft, draft, publishedVersion: 1 };
        if (text.includes('update "AutomationV2"')) return { id: "automation-1", publishedVersion: 2 };
        return null;
      });
      queryMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes('from "FieldDefinition"')) return customFieldRows;
        if (text.includes('from "User" u')) return eligibleOwners.map((id) => ({ id }));
        return [];
      });
      executeMock.mockResolvedValue(1);
    };
    const admin = { id: "user-1", tenantId: "tenant-1", isTenantAdmin: true } as any;

    it("refuses to publish an update step that sets a system column", async () => {
      routePublish(draftWith([{ id: "u", data: { type: "update_lead", updates: [{ field: "tenantId", value: "x" }] } }]));
      const { publishAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(publishAutomationForTenant(admin, "automation-1")).rejects.toThrow("AUTOMATION_FIELD_NOT_WRITABLE:Lead.tenantId");
    });

    it("refuses a clear_field step on a field automations can't change", async () => {
      routePublish(draftWith([{ id: "c", data: { type: "clear_field", field: "opportunity.deletedAt" } }]));
      const { publishAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(publishAutomationForTenant(admin, "automation-1")).rejects.toThrow("AUTOMATION_FIELD_NOT_WRITABLE:Opportunity.deletedAt");
    });

    it("publishes standard fields and the tenant's own custom fields", async () => {
      routePublish(
        draftWith([{ id: "u", data: { type: "update_lead", updates: [{ field: "status", value: "CONTACTED" }, { field: "lead.intake_term", value: "Fall" }] } }]),
        [{ object: "lead", key: "intake_term" }],
      );
      const { publishAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(publishAutomationForTenant(admin, "automation-1")).resolves.toMatchObject({ publishedVersion: 2 });
    });

    it("an update_field step (lead or opportunity, decided at run time) may use a field of either", async () => {
      routePublish(draftWith([{ id: "u", data: { type: "update_field", field: "amount", value: 10 } }]));
      const { publishAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(publishAutomationForTenant(admin, "automation-1")).resolves.toBeDefined();
    });

    it("a builder draft can still be created with an unfinished step; a live create is checked", async () => {
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('insert into "AutomationV2"') ? { id: "automation-9", name: "N", trigger: {}, workflow: {} } : null));
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);
      const { createAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      const workflow = { nodes: [{ id: "u", data: { type: "update_lead", updates: [{ field: "id", value: "x" }] } }], edges: [] };
      await expect(createAutomationForTenant(admin, { name: "N", asDraft: true, workflow })).resolves.toBeDefined();
      await expect(createAutomationForTenant(admin, { name: "N", workflow })).rejects.toThrow("AUTOMATION_FIELD_NOT_WRITABLE:Lead.id");
    });

    it("refuses a literal owner who is not an eligible user of the workspace, but not a token", async () => {
      const step = (value: string) => [{ id: "u", data: { type: "update_lead", updates: [{ field: "ownerId", value }] } }];
      const { publishAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      routePublish(draftWith(step("user-9")), [], ["user-2"]);
      await expect(publishAutomationForTenant(admin, "automation-1")).rejects.toThrow("AUTOMATION_FIELD_NOT_WRITABLE:Lead.ownerId");
      routePublish(draftWith(step("user-2")), [], ["user-2"]);
      await expect(publishAutomationForTenant(admin, "automation-1")).resolves.toBeDefined();
      routePublish(draftWith(step("{{lead.ownerId}}")), [], []);
      await expect(publishAutomationForTenant(admin, "automation-1")).resolves.toBeDefined();
      routePublish(draftWith([{ id: "o", data: { type: "assign_owner", ownerId: "partner-1" } }]), [], []);
      await expect(publishAutomationForTenant(admin, "automation-1")).rejects.toThrow("AUTOMATION_FIELD_NOT_WRITABLE:Lead.ownerId");
    });
  });

  describe("every step type has a handler", () => {
    it("no action step in AUTOMATION_NODE_TYPES falls through to 'not implemented'", async () => {
      queryMock.mockResolvedValue([]);
      queryOneMock.mockResolvedValue(null);
      executeMock.mockResolvedValue(1);
      const { AUTOMATION_NODE_TYPES, AUTOMATION_FLOW_NODE_TYPES, executeAutomationWorkflow } = await import("@/lib/repositories/automations-postgres");
      const unhandled: string[] = [];
      for (const type of AUTOMATION_NODE_TYPES) {
        if (AUTOMATION_FLOW_NODE_TYPES.has(type)) continue;
        const automation = { id: "automation-1", trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [{ id: "n", data: { type } }], edges: [] } };
        try {
          await executeAutomationWorkflow({ id: "user-1", tenantId: "tenant-1" }, automation, "LEAD", "lead-1", { id: "lead-1" }, "LIVE");
        } catch (error) {
          if (String((error as Error)?.message).startsWith("AUTOMATION_STEP_NOT_IMPLEMENTED")) unhandled.push(type);
        }
      }
      expect(unhandled).toEqual([]);
    });

    it("a saved lead-score step fails the run as retired and changes nothing", async () => {
      queryMock.mockResolvedValueOnce([{
        id: "automation-1", name: "Old", trigger: { type: "LEAD_CREATED" }, isActive: true,
        workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "x", data: { type: "increment_score", value: 5 } }], edges: [{ source: "trigger", target: "x" }] },
      }]);
      queryOneMock.mockResolvedValue(null);
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result[0]).toMatchObject({ status: "FAILED", error: "AUTOMATION_STEP_RETIRED:increment_score" });
      expect(executeMock.mock.calls.some((call) => String(call[0]).startsWith('update "Lead"'))).toBe(false);
    });

    it("refuses to run any automation for a workspace that is not active", async () => {
      queryMock.mockResolvedValueOnce([{
        id: "automation-1", name: "Tag", trigger: { type: "LEAD_CREATED" }, isActive: true,
        workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "x", data: { type: "notify_user", title: "Hi" } }], edges: [{ source: "trigger", target: "x" }] },
      }]);
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes('from "Tenant"')) return { status: "SUSPENDED" };
        if (text.includes("count(*)")) return { count: 0 };
        return null;
      });
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result[0]).toMatchObject({ status: "FAILED", error: "TENANT_NOT_ACTIVE" });
      expect(executeMock.mock.calls.some((call) => String(call[0]).includes('into "Notification"'))).toBe(false);
    });

    it("a step type the engine doesn't know fails the run and the step log says which step", async () => {
      queryMock.mockResolvedValueOnce([{
        id: "automation-1", name: "Old", trigger: { type: "LEAD_CREATED" }, isActive: true,
        workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "x", data: { type: "retired_step", label: "Retired" } }], edges: [{ source: "trigger", target: "x" }] },
      }]);
      queryOneMock.mockResolvedValue(null);
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result[0]).toMatchObject({ status: "FAILED", error: "AUTOMATION_STEP_NOT_IMPLEMENTED:retired_step" });
      const failedInsert = executeMock.mock.calls.find((call) => String(call[0]).includes("'FAILED'") && String(call[0]).includes('"AutomationExecution"'));
      const steps = failedInsert![1][6].steps;
      expect(steps.map((step: any) => [step.node, step.status])).toEqual([["trigger", "COMPLETED"], ["x", "FAILED"]]);
      expect(steps[1].error).toBe("AUTOMATION_STEP_NOT_IMPLEMENTED:retired_step");
    });

    it("a step with incomplete settings is skipped, not reported as unimplemented", async () => {
      queryMock.mockResolvedValue([]);
      queryOneMock.mockResolvedValue(null);
      const { executeAutomationWorkflow } = await import("@/lib/repositories/automations-postgres");
      for (const data of [{ type: "add_to_list" }, { type: "webhook" }, { type: "call_app_action" }]) {
        const automation = { id: "a", trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [{ id: "n", data }], edges: [] } };
        await expect(executeAutomationWorkflow({ id: "u", tenantId: "t" }, automation, "LEAD", "lead-1", { id: "lead-1" }, "LIVE")).resolves.toHaveLength(1);
      }
    });
  });

  describe("distribute steps", () => {
    const automationWith = (type: string, triggerType = "LEAD_CREATED") => ({
      id: "automation-1", name: "Distribute", trigger: { type: triggerType }, isActive: true,
      workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "d", data: { type } }], edges: [{ source: "trigger", target: "d" }] },
    });

    it("distribute_lead distributes the current lead row and logs who got it", async () => {
      queryMock.mockResolvedValueOnce([automationWith("distribute_lead")]);
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("count(*)")) return { count: 0 };
        if (text.startsWith('select * from "Lead"')) return { id: "lead-1", source: "Website", ownerId: null };
        return null;
      });
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result[0].status).toBe("COMPLETED");
      expect(distributeRecordMock).toHaveBeenCalledWith(expect.anything(), "LEAD", "lead-1", expect.objectContaining({ source: "Website" }), expect.objectContaining({ afterCommit: expect.any(Array) }));
      const insert = executeMock.mock.calls.find((call) => String(call[0]).includes('insert into "AutomationExecution"'));
      expect(insert![1][7].steps[1].result).toBe("Assigned to user-7");
    });

    it("distribute_lead on an opportunity trigger distributes the opportunity's lead", async () => {
      queryMock.mockResolvedValueOnce([automationWith("distribute_lead", "OPPORTUNITY_CREATED")]);
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("count(*)")) return { count: 0 };
        if (text.startsWith('select * from "Lead"')) return { id: "lead-5" };
        return null;
      });
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "OPPORTUNITY_CREATED", "OPPORTUNITY", "opp-1", { id: "opp-1", leadId: "lead-5" });
      expect(distributeRecordMock.mock.calls[0][1]).toBe("LEAD");
      expect(distributeRecordMock.mock.calls[0][2]).toBe("lead-5");
    });

    it("work deferred until after commit runs only after the run is recorded", async () => {
      const order: string[] = [];
      distributeRecordMock.mockImplementationOnce(async (_u, _t, _id, _r, unit) => {
        unit.afterCommit.push(async () => { order.push("after-commit"); });
        return { assignedUserId: "user-7", ruleId: "rule-1", strategy: "ROUND_ROBIN", reason: "Matched rule" };
      });
      queryMock.mockResolvedValueOnce([automationWith("distribute_opportunity", "OPPORTUNITY_CREATED")]);
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("count(*)")) return { count: 0 };
        if (text.startsWith('select * from "Opportunity"')) return { id: "opp-1" };
        return null;
      });
      executeMock.mockImplementation(async (sql: string) => {
        if (String(sql).includes('insert into "AutomationExecution"')) order.push("execution-recorded");
        return 1;
      });
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "OPPORTUNITY_CREATED", "OPPORTUNITY", "opp-1", { id: "opp-1" });
      expect(order).toEqual(["execution-recorded", "after-commit"]);
    });

    it("work deferred by a run that then fails is dropped", async () => {
      const ran: string[] = [];
      distributeRecordMock.mockImplementationOnce(async (_u, _t, _id, _r, unit) => {
        unit.afterCommit.push(async () => { ran.push("after-commit"); });
        return { assignedUserId: "user-7", ruleId: "rule-1", strategy: "ROUND_ROBIN", reason: "x" };
      });
      queryMock.mockResolvedValueOnce([{
        ...automationWith("distribute_lead"),
        workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "d", data: { type: "distribute_lead" } }, { id: "x", data: { type: "retired_step" } }], edges: [{ source: "trigger", target: "d" }, { source: "d", target: "x" }] },
      }]);
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("count(*)")) return { count: 0 };
        if (text.startsWith('select * from "Lead"')) return { id: "lead-1" };
        return null;
      });
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result[0].status).toBe("FAILED");
      expect(ran).toEqual([]);
    });
  });

  it("calculate_commission records the commission for the current opportunity row, on the run's client", async () => {
    queryMock.mockResolvedValueOnce([{
      id: "automation-1", name: "Commission", trigger: { type: "OPPORTUNITY_STAGE_CHANGED" }, isActive: true,
      workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "c", data: { type: "calculate_commission" } }], edges: [{ source: "trigger", target: "c" }] },
    }]);
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes("count(*)")) return { count: 0 };
      if (text.startsWith('select * from "Opportunity"')) return { id: "opp-1", ownerId: "partner-1", amount: 70000 };
      return null;
    });
    executeMock.mockResolvedValue(1);
    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    const result = await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "OPPORTUNITY_STAGE_CHANGED", "OPPORTUNITY", "opp-1", { id: "opp-1", amount: 1 });
    expect(result[0].status).toBe("COMPLETED");
    expect(calculateCommissionMock).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-1" }), expect.objectContaining({ id: "opp-1", amount: 70000 }), "OPPORTUNITY_STAGE_CHANGED", { client: undefined });
    const insert = executeMock.mock.calls.find((call) => String(call[0]).includes('insert into "AutomationExecution"'));
    expect(insert![1][7].steps[1].result).toBe("Commission recorded: 5600");
  });

  it("award_points then evaluate_badges: both run on the run's client against the current record", async () => {
    queryMock.mockResolvedValueOnce([{
      id: "automation-1", name: "Points", trigger: { type: "LEAD_CREATED" }, isActive: true,
      workflow: {
        nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "p", data: { type: "award_points" } }, { id: "b", data: { type: "evaluate_badges" } }],
        edges: [{ source: "trigger", target: "p" }, { source: "p", target: "b" }],
      },
    }]);
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes("count(*)")) return { count: 0 };
      if (text.startsWith('select * from "Lead"')) return { id: "lead-1", ownerId: "rep-9" };
      return null;
    });
    executeMock.mockResolvedValue(1);
    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    const result = await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1", ownerId: null });
    expect(result[0].status).toBe("COMPLETED");
    expect(awardPointsMock).toHaveBeenCalledWith(expect.anything(), "LEAD", expect.objectContaining({ ownerId: "rep-9" }), "LEAD_CREATED", { client: undefined });
    expect(evaluateBadgesMock).toHaveBeenCalledWith(expect.anything(), "rep-9", false, "LEAD_CREATED", expect.any(Date), { client: undefined });
    const insert = executeMock.mock.calls.find((call) => String(call[0]).includes('insert into "AutomationExecution"'));
    expect(insert![1][7].steps.map((step: any) => step.result).slice(1)).toEqual(["Points awarded: 15", "Badges earned: Fast starter"]);
  });

  describe("only workspace admins make automations live (owner decision 3)", () => {
    // Automations and Integrations both at Full, but not Admin & Settings: not a workspace admin.
    const editor = { id: "user-2", tenantId: "tenant-1", isTenantAdmin: false, role: { permissions: { modules: { automations: "full", integrations: "full" } } } } as any;
    const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true } as any;
    const platformAdmin = { id: "platform-1", tenantId: "tenant-1", isPlatformAdmin: true } as any;
    const live = { name: "A", description: null, trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [], edges: [] } };
    const existing = { id: "automation-1", tenantId: "tenant-1", ...live, draft: { ...live, name: "B" }, publishedVersion: 1, isActive: false, deletedAt: null, createdBy: "user-2" };
    const otherWorkflow = { nodes: [{ id: "n", data: { type: "notify_user", title: "Hi" } }], edges: [] };

    beforeEach(() => {
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.startsWith('insert into "AutomationV2"')) return { ...existing, id: "automation-9" };
        if (text.startsWith('update "AutomationV2"')) return { ...existing, publishedVersion: 2 };
        if (text.includes('from "AutomationV2"')) return existing;
        return null;
      });
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);
    });
    const wroteAutomation = () => queryOneMock.mock.calls.some((call) => /^(insert into|update) "AutomationV2"/.test(String(call[0])));

    it("a non-admin can't publish, even with Automations and Integrations at Full", async () => {
      const { publishAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(publishAutomationForTenant(editor, "automation-1")).rejects.toThrow("AUTOMATION_PUBLISH_FORBIDDEN");
      expect(wroteAutomation()).toBe(false);
    });

    it("…nor create a live automation; a draft, or one created switched off (journeys), is fine", async () => {
      const { createAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(createAutomationForTenant(editor, { name: "N", workflow: otherWorkflow })).rejects.toThrow("AUTOMATION_PUBLISH_FORBIDDEN");
      expect(wroteAutomation()).toBe(false);
      await expect(createAutomationForTenant(editor, { name: "N", asDraft: true, workflow: otherWorkflow })).resolves.toBeDefined();
      await expect(createAutomationForTenant(editor, { name: "[Journey] J", isActive: false, trigger: { type: "MANUAL" } })).resolves.toBeDefined();
    });

    it("…nor switch one on or change what it runs; renaming and switching off are fine", async () => {
      const { updateAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      await expect(updateAutomationForTenant(editor, "automation-1", { isActive: true })).rejects.toThrow("AUTOMATION_PUBLISH_FORBIDDEN");
      await expect(updateAutomationForTenant(editor, "automation-1", { workflow: otherWorkflow })).rejects.toThrow("AUTOMATION_PUBLISH_FORBIDDEN");
      await expect(updateAutomationForTenant(editor, "automation-1", { trigger: { type: "LEAD_UPDATED" } })).rejects.toThrow("AUTOMATION_PUBLISH_FORBIDDEN");
      await expect(updateAutomationForTenant(editor, "automation-1", { name: "Renamed" })).resolves.toBeDefined();
      await expect(updateAutomationForTenant(editor, "automation-1", { isActive: false })).resolves.toBeDefined();
      // The same workflow sent back unchanged (a full-object PATCH) is not a change.
      await expect(updateAutomationForTenant(editor, "automation-1", { workflow: { edges: [], nodes: [] } })).resolves.toBeDefined();
    });

    it("workspace admins and platform admins can do all of it", async () => {
      const { createAutomationForTenant, publishAutomationForTenant, updateAutomationForTenant } = await import("@/lib/repositories/automations-postgres");
      // Platform audit writers recheck saved active membership, not only the UI actor flag.
      const priorLookup = queryOneMock.getMockImplementation();
      queryOneMock.mockImplementation((sql: string, ...args: any[]) => sql.includes('from "PlatformAdmin"')
        ? Promise.resolve({ id: "saved-platform-membership" }) : priorLookup?.(sql, ...args));
      for (const user of [admin, platformAdmin]) {
        await expect(publishAutomationForTenant(user, "automation-1")).resolves.toBeDefined();
        await expect(createAutomationForTenant(user, { name: "N", workflow: otherWorkflow })).resolves.toBeDefined();
        await expect(updateAutomationForTenant(user, "automation-1", { isActive: true, workflow: otherWorkflow })).resolves.toBeDefined();
      }
    });
  });

  describe("webhook step, wait for the response", () => {
    const user = { id: "user-1", tenantId: "tenant-1" };
    const hookAutomation = (hook: Record<string, unknown> = {}) => ({
      id: "automation-1", name: "Hook", trigger: { type: "LEAD_CREATED" }, isActive: true,
      workflow: {
        nodes: [
          { id: "trigger", data: { type: "trigger" } },
          { id: "before", data: { type: "notify_user", title: "Before" } },
          { id: "w", data: { type: "webhook", url: "https://hooks.example.com/in", method: "POST", ...hook } },
          { id: "after", data: { type: "notify_user", title: "After" } },
        ],
        edges: [{ source: "trigger", target: "before" }, { source: "before", target: "w" }, { source: "w", target: "after" }],
      },
    });
    // Counts transactions and whether one is open when the webhook is called.
    const transactions = { open: 0, count: 0 };
    const openDuringCall: boolean[] = [];
    const answer = (ok: boolean, status: number | null, code: string | null) => ({ ok, status, code, at: "2026-12-03T10:00:00.000Z", durationMs: 5 });

    beforeEach(async () => {
      transactions.open = 0;
      transactions.count = 0;
      openDuringCall.length = 0;
      const { withTransaction } = await import("@/lib/db/transaction");
      vi.mocked(withTransaction).mockImplementation(async (_user: any, callback: any) => {
        transactions.open += 1;
        transactions.count += 1;
        try {
          return await callback(undefined);
        } finally {
          transactions.open -= 1;
        }
      });
      callAutomationWebhookMock.mockImplementation(async () => {
        openDuringCall.push(transactions.open > 0);
        return answer(true, 200, null);
      });
    });
    afterEach(async () => {
      const { withTransaction } = await import("@/lib/db/transaction");
      vi.mocked(withTransaction).mockImplementation(async (_user: any, callback: any) => callback(undefined));
    });

    const routeRun = (automations: any[], child?: any) => {
      queryMock.mockResolvedValueOnce(automations);
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("count(*)")) return { count: 0 };
        if (child && text.includes('from "AutomationV2" where id = $1')) return child;
        return null;
      });
    };
    const titles = () => executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "Notification"')).map((call) => call[1][3]);
    const runWrites = () => executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "AutomationExecution"'));
    const failedWrite = () => runWrites().find((call) => String(call[0]).includes("'FAILED'"));
    const steps = (log: any) => log.steps.map((step: any) => [step.node, step.status]);

    it("commits the steps before the webhook, calls it with no transaction open, then runs the rest", async () => {
      routeRun([hookAutomation()]);
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1", email: "a@b.in" });
      expect(result[0]).toEqual({ automationId: "automation-1", status: "COMPLETED" });
      expect(openDuringCall).toEqual([false]);
      expect(transactions.count).toBe(2);
      expect(titles()).toEqual(["Before", "After"]);
      const [request] = callAutomationWebhookMock.mock.calls[0];
      expect(request).toMatchObject({ url: "https://hooks.example.com/in", method: "POST" });
      expect(JSON.parse(request.body)).toMatchObject({ entityType: "LEAD", entityId: "lead-1", record: { email: "a@b.in" } });
      // One run, one id: saved as RUNNING before the call, then updated with how it ended.
      const writes = runWrites();
      expect(writes.map((call) => call[1][3])).toEqual(["RUNNING", "COMPLETED"]);
      expect(writes[1][1][0]).toBe(writes[0][1][0]);
      expect(String(writes[1][0])).toContain("on conflict (id) do update");
      expect(steps(writes[1][1][7])).toEqual([["trigger", "COMPLETED"], ["before", "COMPLETED"], ["w", "COMPLETED"], ["after", "COMPLETED"]]);
      expect(writes[1][1][7].steps[2].result).toBe("HTTP 200");
      expect(request.deliveryId).toBe(`${writes[0][1][0]}:w`);
    });

    it("a failing webhook stops the run at that step and keeps what the earlier steps did", async () => {
      routeRun([hookAutomation()]);
      executeMock.mockResolvedValue(1);
      callAutomationWebhookMock.mockImplementation(async () => answer(false, 503, "AUTOMATION_WEBHOOK_HTTP_503"));
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result[0]).toEqual({ automationId: "automation-1", status: "FAILED", error: "AUTOMATION_WEBHOOK_HTTP_503" });
      expect(titles()).toEqual(["Before"]);
      // The first segment's transaction returned normally (committed); the FAILED row is written on its own.
      expect(transactions.count).toBe(2);
      const failed = failedWrite()!;
      expect(failed[1][0]).toBe(runWrites()[0][1][0]);
      expect(steps(failed[1][6])).toEqual([["trigger", "COMPLETED"], ["before", "COMPLETED"], ["w", "FAILED"]]);
      expect(failed[1][6].steps[2].error).toBe("AUTOMATION_WEBHOOK_HTTP_503");
      expect(failed[1][10]).toBe("AUTOMATION_WEBHOOK_HTTP_503");
    });

    it("a database error after the webhook rolls back only that part; what ran before the call stays", async () => {
      routeRun([hookAutomation()]);
      executeMock.mockImplementation(async (sql: string, params: any[]) => {
        if (String(sql).includes('insert into "Notification"') && params?.[3] === "After") throw Object.assign(new Error("insert failed"), { code: "23503" });
        return 1;
      });
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result[0]).toMatchObject({ status: "FAILED", error: "insert failed" });
      expect(runWrites()[0][1][3]).toBe("RUNNING");
      expect(steps(failedWrite()![1][6])).toEqual([["trigger", "COMPLETED"], ["before", "COMPLETED"], ["w", "COMPLETED"], ["after", "FAILED"]]);
    });

    it("inside 'Run another automation' the call is made in place, and a failure still keeps the earlier steps", async () => {
      const child = { id: "automation-2", name: "Child", trigger: { type: "MANUAL" }, isActive: true, workflow: { nodes: [{ id: "cw", data: { type: "webhook", url: "https://hooks.example.com/child" } }], edges: [] } };
      const parent = {
        id: "automation-1", name: "Parent", trigger: { type: "LEAD_CREATED" }, isActive: true,
        workflow: {
          nodes: [
            { id: "trigger", data: { type: "trigger" } },
            { id: "before", data: { type: "notify_user", title: "Before" } },
            { id: "sub", data: { type: "run_automation", targetAutomationId: "automation-2" } },
            { id: "after", data: { type: "notify_user", title: "After" } },
          ],
          edges: [{ source: "trigger", target: "before" }, { source: "before", target: "sub" }, { source: "sub", target: "after" }],
        },
      };
      routeRun([parent], child);
      executeMock.mockResolvedValue(1);
      callAutomationWebhookMock.mockImplementation(async () => {
        openDuringCall.push(transactions.open > 0);
        return answer(false, null, "AUTOMATION_WEBHOOK_TIMEOUT");
      });
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result[0]).toMatchObject({ status: "FAILED", error: "AUTOMATION_WEBHOOK_TIMEOUT" });
      expect(openDuringCall).toEqual([true]);
      expect(titles()).toEqual(["Before"]);
      // Not rolled back: the FAILED row was written inside the same (single) transaction.
      expect(transactions.count).toBe(1);
      expect(failedWrite()![1][6].steps.at(-1)).toMatchObject({ node: "sub", status: "FAILED", error: "AUTOMATION_WEBHOOK_TIMEOUT" });
    });
  });

  describe("interrupted and crashing runs", () => {
    const user = { id: "user-1", tenantId: "tenant-1" };
    const answer = { ok: true, status: 200, code: null, at: "2026-12-03T10:00:00.000Z", durationMs: 5 };
    afterEach(async () => {
      const { withTransaction } = await import("@/lib/db/transaction");
      vi.mocked(withTransaction).mockImplementation(async (_user: any, callback: any) => callback(undefined));
    });
    const claimed = (id: string) => ({ id, tenantId: "tenant-1", userId: "user-1", automationId: "automation-1", entityType: "LEAD", entityId: "lead-1", record: { id: "lead-1" }, resumeNodeIds: ["step"], attempts: 1 });
    const routeQueue = (ids: string[], workflow: any) => {
      queryMock.mockImplementation(async (sql: string) => (String(sql).includes('from "AutomationQueue"') ? ids.map((id) => ({ id })) : []));
      queryOneMock.mockImplementation(async (sql: string, params: any[]) => {
        const text = String(sql);
        if (text.startsWith('update "AutomationQueue"') && text.includes("returning")) return claimed(params[0]);
        if (text.includes('from "User"')) return { id: "user-1", tenantId: "tenant-1" };
        if (text.includes('from "AutomationV2"')) return { id: "automation-1", tenantId: "tenant-1", isActive: true, trigger: { type: "LEAD_CREATED" }, workflow };
        return null;
      });
      executeMock.mockResolvedValue(1);
    };
    const notifyStep = { id: "step", data: { type: "notify_user", title: "Follow up" } };

    it("the worker sweep fails runs left RUNNING for 15 minutes, with the system pool, and the tenant-scoped sweep doesn't", async () => {
      routeQueue([], { nodes: [notifyStep], edges: [] });
      const { processDueAutomationJobs, processDueAutomationJobsForTenant } = await import("@/lib/repositories/automations-postgres");
      await processDueAutomationJobsForTenant(user);
      expect(executeMock.mock.calls.some((call) => String(call[0]).includes("AUTOMATION_RUN_INTERRUPTED"))).toBe(false);
      await processDueAutomationJobs(10);
      const sweep = executeMock.mock.calls.find((call) => String(call[0]).includes("AUTOMATION_RUN_INTERRUPTED"))!;
      expect(String(sweep[0])).toContain(`status = 'RUNNING'`);
      expect(String(sweep[0])).toContain("interval '15 minutes'");
    });

    it("a delayed step paused at a webhook checkpoints the webhook and the parallel branches still to run", async () => {
      routeQueue(["queue-1"], {
        nodes: [
          { id: "step", data: { type: "notify_user", title: "Start" } },
          { id: "w", data: { type: "webhook", url: "https://hooks.example.com/in" } },
          { id: "other", data: { type: "notify_user", title: "Parallel" } },
        ],
        edges: [{ source: "step", target: "w" }, { source: "step", target: "other" }],
      });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      expect(await processDueAutomationJobs(10)).toEqual({ processed: 1, failed: 0 });
      const checkpoint = executeMock.mock.calls.find((call) => String(call[0]).includes('set "resumeNodeIds" = $3, "updatedAt"'))!;
      expect(JSON.parse(checkpoint[1][2])).toEqual(["w", "other"]);
    });

    it("an error that escapes the runner fails that run only; the other automations still run", async () => {
      const { withTransaction } = await import("@/lib/db/transaction");
      let calls = 0;
      vi.mocked(withTransaction).mockImplementation(async (_user: any, callback: any) => {
        calls += 1;
        if (calls <= 3) throw new Error("pool is down"); // the run, its FAILED write, then the crash record
        return callback(undefined);
      });
      const hook = (id: string) => ({ id, name: id, trigger: { type: "LEAD_CREATED" }, isActive: true, workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }], edges: [] } });
      queryMock.mockResolvedValueOnce([hook("a1"), hook("a2")]);
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes("count(*)") ? { count: 0 } : null));
      executeMock.mockResolvedValue(1);
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      const result = await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
      expect(result).toEqual([{ automationId: "a1", status: "FAILED", error: "pool is down" }, { automationId: "a2", status: "COMPLETED" }]);
    });

    it("an error that escapes the runner for one queued row is recorded for it, and the next row still runs", async () => {
      const { withTransaction } = await import("@/lib/db/transaction");
      let calls = 0;
      vi.mocked(withTransaction).mockImplementation(async (_user: any, callback: any) => {
        calls += 1;
        if (calls >= 2 && calls <= 4) throw new Error("pool is down"); // after the first row's user lookup
        return callback(undefined);
      });
      routeQueue(["queue-1", "queue-2"], { nodes: [notifyStep], edges: [] });
      const { processDueAutomationJobs } = await import("@/lib/repositories/automations-postgres");
      expect(await processDueAutomationJobs(10)).toEqual({ processed: 1, failed: 1 });
      const retry = executeMock.mock.calls.find((call) => String(call[0]).startsWith('update "AutomationQueue"') && call[1][0] === "PENDING");
      expect(retry![1][3]).toBe("queue-1");
    });
  });

  it("a background webhook step queues its delivery in the run's transaction and the run carries on", async () => {
    queryMock.mockResolvedValueOnce([{
      id: "automation-1", name: "Hook", trigger: { type: "LEAD_CREATED" }, isActive: true,
      workflow: {
        nodes: [
          { id: "trigger", data: { type: "trigger" } },
          { id: "w", data: { type: "webhook", url: "https://hooks.example.com/in", method: "POST", deliveryMode: "background" } },
          { id: "after", data: { type: "notify_user", title: "After" } },
        ],
        edges: [{ source: "trigger", target: "w" }, { source: "w", target: "after" }],
      },
    }]);
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes("count(*)") ? { count: 0 } : null));
    executeMock.mockResolvedValue(1);
    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    const result = await runAutomationsForEvent({ id: "user-1", tenantId: "tenant-1" }, "LEAD_CREATED", "LEAD", "lead-1", { id: "lead-1" });
    expect(result[0]).toEqual({ automationId: "automation-1", status: "COMPLETED" });
    expect(callAutomationWebhookMock).not.toHaveBeenCalled();
    const runWrite = executeMock.mock.calls.find((call) => String(call[0]).includes('insert into "AutomationExecution"'))!;
    const [input, client] = enqueueAutomationWebhookDeliveryMock.mock.calls[0];
    expect(input).toMatchObject({ tenantId: "tenant-1", automationId: "automation-1", executionId: runWrite[1][0], nodeId: "w", url: "https://hooks.example.com/in", method: "POST" });
    expect(input.payload).toMatchObject({ entityType: "LEAD", entityId: "lead-1" });
    expect(client).toBeUndefined(); // the mocked withTransaction hands the run's client (undefined here) through
    expect(runWrite[1][7].steps.map((step: any) => [step.node, step.status, step.result ?? null])).toEqual([
      ["trigger", "COMPLETED", null], ["w", "COMPLETED", "Queued for background delivery (delivery-1)"], ["after", "COMPLETED", null],
    ]);
  });

  it("run history includes each run's background webhook deliveries", async () => {
    queryMock.mockResolvedValueOnce([]);
    const { listAutomationExecutionsForTenant } = await import("@/lib/repositories/automations-postgres");
    await listAutomationExecutionsForTenant({ id: "user-1", tenantId: "tenant-1" }, "automation-1");
    const sql = String(queryMock.mock.calls[0][0]);
    expect(sql).toContain('from "WebhookOutbox" w where w."automationExecutionId" = e.id');
    expect(sql).toContain('as "webhookDeliveries"');
  });
});

// B19: the add-opportunity step must give the opportunity a stage (the column is required).
describe("add_opportunity step stage", () => {
  const run = async () => {
    const { executeAutomationWorkflow } = await import("@/lib/repositories/automations-postgres");
    const automation = { id: "automation-1", trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [{ id: "n", data: { type: "add_opportunity", opportunityTypeId: "type-1", stageId: "stage-2" } }], edges: [] } };
    return executeAutomationWorkflow({ id: "user-1", tenantId: "tenant-1" }, automation, "LEAD", "lead-1", { id: "lead-1" }, "LIVE");
  };
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue([]);
    executeMock.mockReset().mockResolvedValue(1);
  });

  it("inserts the opportunity in the stage the step chose (one of this type's open stages)", async () => {
    queryOneMock.mockReset().mockImplementation(async (sql: string) => (String(sql).includes('from "StageDefinition"') ? { id: "stage-2" } : String(sql).includes('"ObjectDefinition"') ? { id: "object-1" } : null));
    await run();
    const stageLookup = queryOneMock.mock.calls.find(([sql]) => String(sql).includes('from "StageDefinition"'))!;
    expect(stageLookup[1]).toEqual(["tenant-1", "type-1", "stage-2"]);
    expect(String(stageLookup[0])).toContain('t."tenantId" = s."tenantId"');
    const insert = executeMock.mock.calls.find(([sql]) => String(sql).includes('insert into "Opportunity"'))!;
    expect(insert[1].at(-1)).toBe("stage-2");
  });

  it("fails loudly instead of inserting when the type has no open stage", async () => {
    queryOneMock.mockReset().mockImplementation(async (sql: string) => (String(sql).includes('"ObjectDefinition"') ? { id: "object-1" } : null));
    const result: any = await run().catch((error: Error) => error);
    expect(JSON.stringify(result?.message ?? result)).toContain("AUTOMATION_OPPORTUNITY_TYPE_HAS_NO_STAGE");
    expect(executeMock.mock.calls.some(([sql]) => String(sql).includes('insert into "Opportunity"'))).toBe(false);
  });
});
