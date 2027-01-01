import { beforeEach, describe, expect, it, vi } from "vitest";

// CQ-04: the create and update routes of the six records check what they are sent, and hand on exactly that.
const wrote = vi.hoisted(() => ({ calls: [] as unknown[], fail: null as Error | null }));
const save = vi.hoisted(() => (at: number) => vi.fn(async (...given: unknown[]) => { if (wrote.fail) throw wrote.fail; wrote.calls.push(given[at]); return { id: "r1" }; }));
const user = { id: "u1", tenantId: "t1", isTenantAdmin: true, roles: [] };
vi.mock("@/lib/server/auth", () => ({ requireCurrentUser: async () => user, requireInternalUser: async () => user }));
vi.mock("@/lib/server/template-access", () => ({ assertLeadAction: vi.fn(), assertTypedAction: vi.fn(), assertOpportunityRecordsAction: vi.fn(), assertActivityRecordAction: vi.fn() }));
vi.mock("@/lib/server/entitlements", () => ({ assertFeatureEnabled: vi.fn() }));
vi.mock("@/lib/server/portals/record-link", () => ({ portalLinkOf: vi.fn() }));
vi.mock("@/lib/server/contact-flag-intake", () => ({ flagAccessForUser: () => ({}), prepareApiFlagIntake: () => ({ ok: true, intake: null, results: () => null }) }));
vi.mock("@/lib/server/crm", () => ({
  listLeadsForTenant: vi.fn(), getLeadForTenant: vi.fn(), createLeadForTenant: save(1), updateLeadForTenant: save(2),
  listOpportunitiesForTenantByType: vi.fn(), getOpportunityForTenant: vi.fn(), deleteOpportunityForTenant: vi.fn(), createOpportunityForTenant: save(1), updateOpportunityForTenant: save(2),
  listActivitiesForTenant: vi.fn(), createActivityForTenant: save(1), updateActivityForTenant: save(2),
  listNotesForTenant: vi.fn(), deleteNoteForTenant: vi.fn(), createNoteForTenant: save(3), updateNoteForTenant: save(2),
}));
vi.mock("@/lib/server/tasks", () => ({ listTasksForTenant: vi.fn(), listTasksPageForTenant: vi.fn(), bulkUpdateTasksForTenant: vi.fn(), deleteTaskForTenant: vi.fn(), getTaskForTenant: async () => ({ id: "r1" }), createTaskForTenant: save(1), updateTaskForTenant: save(2) }));
vi.mock("@/lib/server/task-links", () => ({ assertTaskLinksAllowed: vi.fn() }));
vi.mock("@/lib/repositories/cases-postgres", () => ({ listCasesForTenant: vi.fn(), getCaseForTenant: vi.fn(), assertCaseLinksVisible: vi.fn(), withCreatorAsOwnerIfUnreachable: async (_user: unknown, body: unknown) => body, createCaseForTenant: save(1), updateCaseForTenant: save(2) }));
vi.mock("@/lib/server/case-filters", () => ({ caseFilters: vi.fn() }));
vi.mock("@/lib/server/case-access", () => ({ assertCaseOpenable: vi.fn(), canOpenCase: async () => true, CASE_NOT_FOUND_MESSAGE: "Case not found" }));
vi.mock("@/lib/server/record-privacy", () => ({ maskCaseForUser: (_user: unknown, record: unknown) => record }));

const ROUTES: Record<string, () => Promise<any>> = {
  leads: () => import("@/app/api/leads/route"), lead: () => import("@/app/api/leads/[id]/route"),
  opportunities: () => import("@/app/api/opportunities/route"), opportunity: () => import("@/app/api/opportunities/[id]/route"),
  activities: () => import("@/app/api/activities/route"), activity: () => import("@/app/api/activities/[id]/route"),
  tasks: () => import("@/app/api/tasks/route"), task: () => import("@/app/api/tasks/[id]/route"),
  cases: () => import("@/app/api/cases/route"), case: () => import("@/app/api/cases/[id]/route"),
  notes: () => import("@/app/api/notes/route"), note: () => import("@/app/api/notes/[id]/route"),
};
async function send(to: keyof typeof ROUTES, body: unknown) {
  const method = ["lead", "opportunity", "activity", "task", "case", "note"].includes(to) ? "PATCH" : "POST", handlers = await ROUTES[to]();
  const response: Response = await handlers[method](new Request(`http://crm.test/api/${to}`, { method, body: typeof body === "string" ? body : JSON.stringify(body) }), { params: Promise.resolve({ id: "r1" }) });
  return { status: response.status, body: await response.json() };
}
beforeEach(() => { wrote.calls = []; wrote.fail = null; });

describe("what is wrong is refused with the field's name, and nothing is written", () => {
  it.each([
    ["leads", { name: " \u202e " }, "name"], ["leads", { name: "Asha", email: "asha@" }, "email"], ["leads", { name: "x".repeat(201) }, "name"], ["lead", { name: "" }, "name"], ["lead", { email: { a: 1 } }, "email"],
    ["opportunities", { title: "Seat", leadId: "l1" }, "opportunityTypeId"], ["opportunities", { title: "Seat", leadId: "l1", opportunityTypeId: "o1", amount: "a lot" }, "amount"], ["opportunity", { expectedCloseDate: "soon" }, "expectedCloseDate"],
    ["activities", { notes: "Hi" }, "typeId"], ["activity", { dueAt: "tomorrow-ish" }, "dueAt"],
    ["tasks", { title: " " }, "title"], ["tasks", { title: "Call", description: ["a"] }, "description"], ["task", { title: null }, "title"], ["task", { status: "DONE" }, "status"], ["tasks", { title: "Call", recurrenceRule: "weekly" }, "recurrenceRule"],
    ["cases", { subject: "" }, "subject"], ["cases", { subject: "Help", requesterEmail: "me" }, "requesterEmail"], ["case", { subject: "x".repeat(501) }, "subject"],
    ["notes", { entityType: "LEAD", entityId: "l1", content: "  " }, "content"], ["note", { content: { a: 1 } }, "content"],
  ])("%s %j", async (to, body, field) => {
    const answer = await send(to, body);
    expect(answer).toMatchObject({ status: 400, body: { code: "USER_MESSAGE", message: expect.any(String), fieldErrors: { [field]: expect.any(String) } } });
    expect(wrote.calls).toEqual([]);
  });
  it.each(Object.keys(ROUTES))("%s without a body it can read", async (to) => {
    expect((await send(to, "{")).status).toBe(400);
    expect((await send(to, "[]")).status).toBe(400);
    expect(wrote.calls).toEqual([]);
  });
});

describe("what works today goes on as it was sent", () => {
  it.each([
    ["leads", { name: "Asha", email: "", phone: null, tags: ["a"], customFields: { city: "Pune" }, doNotCall: true }],
    ["lead", { company: null }], ["lead", { email: "still wrong" }], ["lead", { status: "NEW", other: 1 }], ["lead", {}],
    ["opportunities", { title: "Seat", leadId: "l1", opportunityTypeId: "o1", amount: "50000", expectedCloseDate: null, stageId: "" }], ["opportunity", { stageId: "s2", stageChangeNote: "Paid" }], ["opportunity", { amount: 0 }],
    ["activities", { typeId: "a1", leadId: "l1", dueAt: "2027-01-05T10:00", customFields: {} }], ["activity", { notes: "" }],
    ["tasks", { title: "Call", dueAt: "", ownerId: null, escalateAfterMinutes: "30" }], ["task", { status: "COMPLETED" }], ["task", {}],
    ["tasks", { title: "Call", recurrenceRule: { frequency: "WEEKLY", anchor: "DUE_DATE" }, metadata: { comments: [] }, requireCompletionNote: true, priority: "HIGH" }], ["task", { recurrenceRule: null }],
    ["cases", { subject: "Help", relatedLeadId: "l1", requesterEmail: "wrong on the lead" }], ["case", { ownerId: null }],
  ])("%s %j", async (to, body) => {
    expect((await send(to, body)).status).toBe(200);
    expect(wrote.calls).toEqual([body]);
  });
  it("a note's spaces around it are taken off, as before", async () => {
    await send("notes", { entityType: "LEAD", entityId: "l1", content: " Hi " });
    await send("note", { content: " Ho " });
    expect(wrote.calls).toEqual(["Hi", "Ho"]);
  });
});

describe("each route keeps its own answers", () => {
  it.each([
    ["leads", "LEAD_STATUS_UNKNOWN", 400, /lead status/], ["leads", "IDEMPOTENCY_KEY_CONFLICT", 409, /Idempotency-Key/], ["lead", "LEAD_STATUS_UNKNOWN", 400, /lead status/],
    ["opportunities", "FEATURE_DISABLED:opportunityEnabled", 400, /not enabled/], ["opportunity", "FEATURE_DISABLED:opportunityEnabled", 400, /not enabled/],
    ["activities", "ACTIVITY_LINK_REQUIRED", 400, /lead or opportunity/], ["activities", "ACTIVITY_TYPE_SYSTEM", 400, /logged by the CRM/], ["activity", "ACTIVITY_NOT_FOUND", 404, /not found/], ["activity", "ACTIVITY_RECORD_NOT_ACCESSIBLE", 404, /not found/],
    ["task", "TASK_COMPLETION_NOTE_REQUIRED", 400, /completion note/], ["task", "TASK_BLOCKED_BY_INCOMPLETE_DEPENDENCY", 400, /blocked/],
    ["cases", "CASE_CONFIG_MISSING", 400, /configuration/], ["cases", "CASE_LINK_NOT_ACCESSIBLE", 403, /can't open/], ["cases", "MODULE_DISABLED:SERVICE_DESK", 403, /not enabled/], ["case", "CASE_NOT_FOUND", 404, /not found/], ["case", "CASE_STATUS_NOT_FOUND", 400, /status/],
    ["notes", "RECORD_NOT_FOUND", 404, /not found/], ["note", "NOTE_NOT_FOUND", 404, /not found/],
  ])("%s, %s", async (to, error, status, message) => {
    wrote.fail = new Error(error);
    const right: Record<string, unknown> = { leads: { name: "A" }, opportunities: { title: "a", leadId: "l", opportunityTypeId: "o" }, activities: { typeId: "a" }, cases: { subject: "a" }, notes: { entityType: "LEAD", entityId: "l", content: "a" }, note: { content: "a" } };
    const answer = await send(to, right[to] ?? {});
    expect(answer.status).toBe(status);
    expect(answer.body.message).toMatch(message);
  });
});
