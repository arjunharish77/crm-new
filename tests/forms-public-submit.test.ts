import { beforeEach, describe, expect, it, vi } from "vitest";

// Everything a public form submission writes happens on its own transaction (assignment
// included); everything that opens its own connection runs after commit.
const events = vi.hoisted(() => [] as string[]);
const fakeClient = vi.hoisted(() => ({ query: vi.fn() }));
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const mocks = vi.hoisted(() => ({
  distributeRecord: vi.fn(),
  runAutomationsForEvent: vi.fn(),
  enqueueWebhookEvent: vi.fn(),
  enqueueAppEvent: vi.fn(),
  runLeadCreatedAfterCommit: vi.fn(),
  recordAttributionTouch: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock("@/lib/db/query", () => ({
  query: db.query,
  queryOne: db.queryOne,
  execute: db.execute,
  queryAsSystem: vi.fn(),
  jsonbParam: (value: unknown) => JSON.stringify(value ?? null),
}));
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (_user: unknown, fn: (client: unknown) => Promise<unknown>) => {
    events.push("begin");
    const result = await fn(fakeClient);
    events.push("commit");
    return result;
  }),
}));
vi.mock("@/lib/server/distribution-engine", () => ({ distributeRecord: mocks.distributeRecord }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: mocks.runAutomationsForEvent }));
vi.mock("@/lib/server/webhook-outbox", () => ({ enqueueWebhookEvent: mocks.enqueueWebhookEvent }));
vi.mock("@/lib/server/marketplace-events", () => ({ enqueueAppEvent: mocks.enqueueAppEvent }));
vi.mock("@/lib/repositories/leads-postgres", () => ({ runLeadCreatedAfterCommit: mocks.runLeadCreatedAfterCommit }));
// The capture step (what changes on a lead that is there, the opportunity, the timeline) is checked on a database:
// scripts/capture-rules-smoke.ts and scripts/form-duplicates-smoke.ts. Here: what a form asks of it.
const capture = vi.hoisted(() => ({ updateKnownLead: vi.fn(), captureOpportunity: vi.fn(), recordCapture: vi.fn(), followUpRepeat: vi.fn(), lockPerson: vi.fn() }));
vi.mock("@/lib/server/capture/capture", () => ({
  ...capture,
  findLead: async (...args: any[]) => ((await import("@/lib/repositories/forms-postgres")) as any).findFormDuplicateLead(...args),
}));
vi.mock("@/lib/server/capture/incoming", () => ({
  cleanLead: async (_tenantId: string, lead: Record<string, unknown>) => ({ payload: lead, incoming: ["name", "email", "phone"].filter((key) => lead[key]).map((key) => ({ key, label: key, value: lead[key] })) }),
}));
vi.mock("@/lib/server/capture/settings", () => ({ loadCaptureSettings: async () => ({ lead: { rules: {} }, opportunity: {}, answer: "UPDATED", answers: {}, tellOwner: true }) }));
vi.mock("@/lib/server/marketing-journeys", () => ({ recordAttributionTouch: mocks.recordAttributionTouch }));
vi.mock("@/lib/server/entitlements", () => ({
  assertFeatureEnabled: vi.fn(async () => undefined),
  isFeatureEnabledForTenant: vi.fn(async () => true),
}));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({ saveCustomFieldValues: vi.fn(async () => []), loadCustomFieldValues: vi.fn(async () => new Map()) }));
vi.mock("@/lib/repositories/lead-statuses-postgres", () => ({ resolveLeadStatusForWrite: vi.fn(async () => "NEW") }));
vi.mock("@/lib/server/phone", async () => ({
  strictPhoneCheck: (await vi.importActual<typeof import("@/lib/server/phone")>("@/lib/server/phone")).strictPhoneCheck,
  tenantPhoneColumns: vi.fn(async (_tenantId: unknown, value: unknown) => ({ phone: (value as string) ?? null, phoneCountryCode: null, phoneNational: null })),
  getTenantPhoneCountry: vi.fn(async () => "IN"),
}));
vi.mock("@/lib/server/date-format", () => ({ formatExportDateValue: (value: unknown) => value, getTenantTimeZone: vi.fn(async () => "UTC") }));

const FORM = {
  id: "form-1",
  tenantId: "tenant-1",
  name: "Admissions enquiry",
  description: null,
  fields: [
    { id: "email", label: "Email", mapping: "lead.email" },
    { id: "course", label: "Course", mapping: "opportunity.title", sourceModule: "opportunity" },
    { id: "notes", label: "Notes", mapping: "activity.notes", sourceModule: "activity" },
    { id: "task", label: "Task", mapping: "task.title", sourceModule: "task" },
  ],
  config: { duplicateAction: "CREATE" },
  isActive: true,
  submitButtonText: "Submit",
  successMessage: "Thanks",
  redirectUrl: null,
  spamProtection: false,
  rateLimit: 10,
  duplicateAction: "CREATE",
  defaultOwnerId: "owner-1",
  theme: "default",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function routeDb(overrides: { existingLead?: Record<string, unknown> | null; form?: Record<string, unknown>; duplicateRules?: unknown[] } = {}) {
  db.queryOne.mockImplementation(async (sql: string) => {
    const text = String(sql);
    if (text.includes('from "Form" where id')) return overrides.form ?? FORM;
    if (text.includes('from "User" where') && text.includes("'ACTIVE'")) return { id: "fallback-user" };
    if (text.includes("form-duplicate-match")) return overrides.existingLead ?? null;
    if (text.includes('select "ownerId" from "Lead"')) return { ownerId: "rep-1" };
    if (text.includes('from "ObjectDefinition"')) return { id: "object-def-1" };
    if (text.includes('from "ActivityType"')) return { id: "activity-type-1" };
    if (text.includes('insert into "Lead"')) return { id: "lead-1", name: "Website Lead", email: "student@example.com", ownerId: null, source: "FORM" };
    if (text.includes('insert into "Opportunity"')) return { id: "opp-1", tenantId: "tenant-1", leadId: "lead-1", ownerId: null };
    if (text.includes('insert into "Activity"')) return { id: "activity-1", leadId: "lead-1", opportunityId: "opp-1" };
    if (text.includes('insert into "Task"')) return { id: "task-1", leadId: "lead-1", opportunityId: "opp-1" };
    if (text.includes('insert into "FormSubmission"')) return { id: "submission-1" };
    if (text.includes('update "Lead"')) return { id: "lead-existing" };
    return null;
  });
  db.query.mockImplementation(async (sql: string) => {
    const text = String(sql);
    if (text.includes('from "DuplicateRule"')) return overrides.duplicateRules ?? [];
    return text.includes('from "OpportunityType"') ? [{ id: "type-1", stages: [{ id: "stage-1", name: "New" }] }] : [];
  });
  db.execute.mockResolvedValue(1);
}

beforeEach(() => {
  events.length = 0;
  db.query.mockReset();
  db.queryOne.mockReset();
  db.execute.mockReset();
  fakeClient.query.mockReset().mockResolvedValue({ rows: [] });
  mocks.distributeRecord.mockReset().mockImplementation(async (_user: unknown, entityType: string) => {
    events.push(`distribute:${entityType}`);
    return { assignedUserId: "rep-1", ruleId: "rule-1", strategy: "ROUND_ROBIN", reason: "Matched" };
  });
  mocks.runAutomationsForEvent.mockReset().mockImplementation(async (_user: unknown, eventType: string) => {
    events.push(`automation:${eventType}`);
    return [];
  });
  mocks.enqueueWebhookEvent.mockReset().mockImplementation(async (_tenantId: unknown, eventType: string) => {
    events.push(`webhook:${eventType}`);
  });
  mocks.enqueueAppEvent.mockReset().mockImplementation(async (_tenantId: unknown, eventType: string) => {
    events.push(`appEvent:${eventType}`);
  });
  mocks.runLeadCreatedAfterCommit.mockReset().mockImplementation(async () => {
    events.push("leadCreatedAfterCommit");
  });
  mocks.recordAttributionTouch.mockReset().mockImplementation(async () => {
    events.push("attribution");
  });
  mocks.checkRateLimit.mockReset().mockResolvedValue({ allowed: true, remaining: 9, resetSeconds: 3600 });
  for (const mock of Object.values(capture)) mock.mockReset();
  capture.updateKnownLead.mockImplementation(async ({ leadId, matchedBy }: any) => ({ result: "UPDATED", leadId, matchedBy, fields: [], ownerId: null, lead: {} }));
  capture.captureOpportunity.mockImplementation(async ({ typeId, unit }: any) => {
    events.push("captureOpportunity");
    unit.afterCommit.push(async () => { events.push("opportunityFollowUp"); });
    return { result: "CREATED", opportunityId: "opp-1", typeId, fields: [], opportunity: {} };
  });
  routeDb();
});

describe("submitPublicForm: where the person came from", () => {
  it("a form inside a website page takes the campaign tags of that page, and keeps no click id", async () => {
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", { "lead.email": "student@example.com", _metadata: { url: "https://crm.example/f/form-1", referrer: "https://example.com/mba?utm_campaign=june&gclid=click-1" } });
    expect(mocks.recordAttributionTouch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ recordId: "lead-1", source: "google", medium: "cpc", campaign: "june", channel: "FORM_SUBMISSION", metadata: { formId: "form-1" } }));
    expect(JSON.stringify(mocks.recordAttributionTouch.mock.calls)).not.toContain("click-1");
  });

  it("nothing is noted when there are no tags", async () => {
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", { "lead.email": "student@example.com", _metadata: { url: "https://crm.example/f/form-1", referrer: "https://example.com/mba" } });
    expect(mocks.recordAttributionTouch).not.toHaveBeenCalled();
  });
});

describe("submitPublicForm: transaction boundaries", () => {
  it("assigns on the submission's own transaction and runs automations, app events and attribution only after commit", async () => {
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", {
      "lead.email": "student@example.com",
      "opportunity.title": "MBA",
      "activity.notes": "Call me after 6",
      "task.title": "Call the student",
      utm_source: "google",
    });

    expect(result).toMatchObject({ success: true, leadId: "lead-1", opportunityId: "opp-1" });
    expect(mocks.distributeRecord).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-1" }), "LEAD", "lead-1", expect.anything(), expect.objectContaining({ tx: fakeClient }));
    expect(capture.captureOpportunity).toHaveBeenCalledWith(expect.objectContaining({ leadId: "lead-1", typeId: "type-1", alwaysNew: true, unit: expect.objectContaining({ tx: fakeClient }), opportunity: expect.objectContaining({ title: "MBA" }) }));
    expect(capture.recordCapture).toHaveBeenCalledWith(fakeClient, expect.objectContaining({ lead: expect.objectContaining({ result: "CREATED", leadId: "lead-1" }), opportunity: expect.objectContaining({ opportunityId: "opp-1" }) }));

    const commit = events.indexOf("commit");
    expect(commit).toBeGreaterThan(-1);
    for (const inside of ["distribute:LEAD", "webhook:LEAD_CREATED", "captureOpportunity"]) {
      expect(events.indexOf(inside), inside).toBeGreaterThan(-1);
      expect(events.indexOf(inside), inside).toBeLessThan(commit);
    }
    for (const after of [
      "leadCreatedAfterCommit",
      "opportunityFollowUp",
      "automation:ACTIVITY_CREATED",
      "automation:ACTIVITY_CREATED_ON_OPPORTUNITY",
      "automation:TASK_CREATED_ON_OPPORTUNITY",
      "automation:TASK_CREATED_ON_LEAD",
      "attribution",
    ]) {
      expect(events.indexOf(after), after).toBeGreaterThan(commit);
    }
    // The follow-up work gets the lead with the owner chosen inside the transaction.
    expect(mocks.runLeadCreatedAfterCommit).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "tenant-1" }),
      expect.objectContaining({ id: "lead-1", ownerId: "rep-1" }),
      { enquiryCall: true },
    );
  });

  it("keeps the enquiry when assignment fails: only the assignment's own writes are rolled back (savepoint)", async () => {
    mocks.distributeRecord.mockReset().mockRejectedValue(new Error("assignment exploded"));
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");

    const result = await submitPublicForm("form-1", { "lead.email": "student@example.com" });

    expect(result.leadId).toBe("lead-1");
    const statements = fakeClient.query.mock.calls.map((call) => String(call[0]));
    // Only the failed step is rolled back, and the savepoint it rolled back to was opened first.
    const rollbacks = statements.filter((statement) => statement.startsWith("rollback to savepoint best_effort_"));
    expect(rollbacks).toHaveLength(1);
    expect(statements).toContain(rollbacks[0].replace("rollback to ", ""));
    expect(events.indexOf("leadCreatedAfterCommit")).toBeGreaterThan(events.indexOf("commit"));
  });

  it("runs no follow-up work when the submission's transaction fails", async () => {
    const base = db.queryOne.getMockImplementation()!;
    db.queryOne.mockImplementation(async (sql: string, values?: unknown[]) =>
      String(sql).includes('insert into "FormSubmission"') ? Promise.reject(new Error("db down")) : base(sql, values),
    );
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");

    await expect(submitPublicForm("form-1", { "lead.email": "student@example.com", "task.title": "Call" })).rejects.toThrow("db down");
    expect(events).not.toContain("commit");
    expect(mocks.runLeadCreatedAfterCommit).not.toHaveBeenCalled();
    expect(mocks.runAutomationsForEvent).not.toHaveBeenCalled();
  });
});

describe("submitPublicForm: only the form's own answers are used", () => {
  const allCalls = () => [...db.query.mock.calls, ...db.queryOne.mock.calls, ...db.execute.mock.calls];
  const sqlCalls = (fragment: string) => allCalls().filter((call) => String(call[0]).includes(fragment));
  const allValuesText = () =>
    allCalls()
      .flatMap((call) => (Array.isArray(call[1]) ? call[1] : []))
      .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
      .join("\n");

  it("ignores _context record ids: nothing is looked up, updated or linked by them", async () => {
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", {
      "lead.email": "student@example.com",
      "opportunity.title": "MBA",
      "activity.notes": "Call me",
      "task.title": "Call",
      _context: { leadId: "victim-lead", opportunityId: "victim-opp", activityId: "victim-activity", ownerId: "victim-owner" },
    });

    expect(result.leadId).toBe("lead-1");
    const text = allValuesText();
    for (const id of ["victim-lead", "victim-opp", "victim-activity", "victim-owner"]) expect(text.includes(id), id).toBe(false);
    expect(sqlCalls('update "Opportunity"')).toHaveLength(0);
    expect(sqlCalls('update "Activity"')).toHaveLength(0);
  });

  it("ignores payload keys that are not fields on the form (status, source, raw module keys)", async () => {
    routeDb({ form: { ...FORM, fields: [{ id: "email", label: "Email", mapping: "lead.email" }] } });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", {
      "lead.email": "student@example.com",
      status: "WON",
      source: "Hacked",
      "lead.status": "WON",
      "opportunity.stageId": "stage-x",
      "task.title": "Injected",
    });

    expect(JSON.stringify(sqlCalls('insert into "Lead"')[0][1])).not.toMatch(/WON|Hacked/);
    expect(sqlCalls('insert into "Opportunity"')).toHaveLength(0);
    expect(sqlCalls('insert into "Task"')).toHaveLength(0);
    expect(JSON.stringify(sqlCalls('insert into "FormSubmission"')[0][1])).not.toMatch(/WON|Hacked|stage-x|Injected/);
  });

  const UPDATE_FORM = {
    ...FORM,
    config: { duplicateAction: "UPDATE" },
    duplicateAction: "UPDATE",
    fields: [
      { id: "name", label: "Name", mapping: "lead.name" },
      { id: "email", label: "Email", mapping: "lead.email" },
      { id: "phone", label: "Phone", mapping: "lead.phone" },
    ],
  };

  it("UPDATE mode: the capture rules get this form's answers only, and never a phone or email to replace", async () => {
    routeDb({ form: UPDATE_FORM, existingLead: { id: "lead-existing" } });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", { "lead.name": "Asha R", "lead.email": "student@example.com", "lead.phone": "+919999999999", status: "WON", source: "Hacked" });

    expect(result.leadId).toBe("lead-existing");
    expect(sqlCalls('insert into "Lead"')).toHaveLength(0);
    expect(sqlCalls('update "Lead"')).toHaveLength(0);
    expect(capture.updateKnownLead).toHaveBeenCalledTimes(1);
    const asked = capture.updateKnownLead.mock.calls[0][0];
    expect(asked).toMatchObject({ leadId: "lead-existing", matchedBy: "email", origin: { way: "FORM", unproven: ["phone", "email"], lenient: true } });
    expect(asked.cleaned.incoming.map((field: any) => [field.key, field.value])).toEqual([["name", "Asha R"], ["email", "student@example.com"], ["phone", "+919999999999"]]);
    expect(JSON.stringify(asked)).not.toMatch(/WON|Hacked/);
  });
});

describe("submitContextualForm (signed-in fill, records already checked by the caller)", () => {
  it("links new records to the given lead, attributes them to the user and makes no new lead", async () => {
    const { submitContextualForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitContextualForm({ id: "rep-9", tenantId: "tenant-1" }, "form-1", { "activity.notes": "Asked about fees", "task.title": "Send fee sheet" }, { leadId: "lead-7", opportunityId: null, activityId: null });

    expect(result.leadId).toBe("lead-7");
    expect(db.queryOne.mock.calls.some((call) => String(call[0]).includes('insert into "Lead"'))).toBe(false);
    const activityInsert = db.queryOne.mock.calls.find((call) => String(call[0]).includes('insert into "Activity"'))!;
    expect(activityInsert[1]).toContain("lead-7");
    expect(activityInsert[1]).toContain("rep-9"); // createdBy
    expect(events.indexOf("automation:ACTIVITY_CREATED")).toBeGreaterThan(events.indexOf("commit"));
  });

  it("never matches or updates a lead by the answers' email when the fill is on a record", async () => {
    routeDb({ existingLead: { id: "other-lead" } });
    const { submitContextualForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitContextualForm({ id: "rep-9", tenantId: "tenant-1" }, "form-1", { "lead.email": "student@example.com", "task.title": "x" }, { leadId: "lead-7", opportunityId: null, activityId: null });

    expect(result.leadId).toBe("lead-7");
    expect(db.queryOne.mock.calls.some((call) => String(call[0]).includes('from "Lead" where "tenantId" = $1 and email'))).toBe(false);
    expect(db.queryOne.mock.calls.some((call) => String(call[0]).includes('update "Lead"'))).toBe(false);
  });

  describe("email match on a signed-in fill", () => {
    const user = { id: "rep-9", tenantId: "tenant-1" };
    const answers = { "lead.name": "Asha", "lead.email": "student@example.com", "task.title": "Call" };
    const none = { leadId: null, opportunityId: null, activityId: null };
    const dupForm = { ...FORM, config: { duplicateAction: "UPDATE" }, duplicateAction: "UPDATE", fields: [
      { id: "name", label: "Name", mapping: "lead.name" },
      { id: "email", label: "Email", mapping: "lead.email" },
      { id: "task", label: "Task", mapping: "task.title", sourceModule: "task" },
    ] };
    const sql = (fragment: string) => [...db.query.mock.calls, ...db.queryOne.mock.calls].filter((call) => String(call[0]).includes(fragment));

    it("a lead the user can't open is no match: nothing updated or attached, a new lead is made", async () => {
      routeDb({ form: dupForm, existingLead: { id: "other-counsellors-lead" } });
      const { submitContextualForm } = await import("@/lib/repositories/forms-postgres");
      const result = await submitContextualForm(user, "form-1", answers, none, async () => false);

      expect(result.leadId).toBe("lead-1");
      expect(sql('insert into "Lead"')).toHaveLength(1);
      expect(sql('update "Lead"')).toHaveLength(0);
      const text = [...db.query.mock.calls, ...db.queryOne.mock.calls].flatMap((call) => (Array.isArray(call[1]) ? call[1] : [])).map(String).join("\n");
      expect(text.includes("other-counsellors-lead")).toBe(false);
    });

    it("a signed-in fill with no access check given never matches an existing lead", async () => {
      routeDb({ form: dupForm, existingLead: { id: "other-counsellors-lead" } });
      const { submitContextualForm } = await import("@/lib/repositories/forms-postgres");
      await submitContextualForm(user, "form-1", answers, none);
      expect(sql('update "Lead"')).toHaveLength(0);
      expect(sql('insert into "Lead"')).toHaveLength(1);
    });

    it("Skip on a lead the user can't open creates a new lead and notes nothing on the other lead", async () => {
      routeDb({ form: { ...dupForm, config: { duplicateAction: "SKIP" }, duplicateAction: "SKIP" }, existingLead: { id: "other-counsellors-lead" } });
      const { submitContextualForm } = await import("@/lib/repositories/forms-postgres");
      const result = await submitContextualForm(user, "form-1", answers, none, async () => false);
      expect(result.leadId).toBe("lead-1");
      expect(sql('insert into "Lead"')).toHaveLength(1);
      expect(capture.recordCapture).toHaveBeenCalledTimes(1);
      expect(capture.recordCapture.mock.calls[0][1].lead).toMatchObject({ result: "CREATED", leadId: "lead-1" });
      const submission = sql('insert into "FormSubmission"')[0];
      expect(submission[1]).not.toContain("other-counsellors-lead");
    });

    it("a lead the user can open matches as before", async () => {
      routeDb({ form: dupForm, existingLead: { id: "my-lead" } });
      const { submitContextualForm } = await import("@/lib/repositories/forms-postgres");
      const checked: string[] = [];
      const result = await submitContextualForm(user, "form-1", answers, none, async (id) => { checked.push(id); return true; });

      expect(checked).toEqual(["my-lead"]);
      expect(result.leadId).toBe("my-lead");
      expect(sql('insert into "Lead"')).toHaveLength(0);
      expect(capture.updateKnownLead).toHaveBeenCalledWith(expect.objectContaining({ leadId: "my-lead" }));
      expect(capture.updateKnownLead.mock.calls[0][0].origin.unproven).toBeUndefined();
      expect(sql('insert into "Task"')[0][1]).toContain("my-lead");
    });
  });
});

// BE-116 (audit of January 2027). Two presses at the same moment, on a real database: scripts/second-press-smoke.ts.
describe("the same answers again within a minute", () => {
  const EMAIL = { "lead.email": "student@example.com" }, ip = "203.0.113.9", session = "3f0c8a52-77aa-4c11-9d55-0a1b2c3d4e5f";
  const from = (name: string) => ({ _metadata: { session: name } });
  let kept: Record<string, unknown>;
  const leads = () => db.queryOne.mock.calls.filter(([sql]) => String(sql).includes('insert into "Lead"')).length;
  const submit = async (payload: Record<string, unknown>, meta = {}) => (await import("@/lib/repositories/forms-postgres")).submitPublicForm("form-1", payload, meta);
  beforeEach(() => {
    kept = {};
    const others = db.queryOne.getMockImplementation()!;
    db.queryOne.mockImplementation(async (sql: string, values: any[], ...rest: unknown[]) => {
      if (!sql.includes('"RequestIdempotencyKey"')) return others(sql, values, ...rest);
      const key = values[2].find((one: string) => kept[one]);
      return key ? { result: kept[key] } : null;
    });
    db.execute.mockImplementation(async (sql: string, values: any[]) => {
      if (sql.includes('"RequestIdempotencyKey"')) for (const key of values[2]) kept[key] = JSON.parse(values[4]);
      return 1;
    });
  });

  it("make one lead, and the visitor gets the same thank-you without using up the limit", async () => {
    const first = await submit(EMAIL, { ip }), counted = mocks.checkRateLimit.mock.calls.length;
    events.length = 0;
    expect(await submit({ ...EMAIL, _metadata: { timestamp: "later" } }, { ip })).toEqual(first);
    expect([leads(), events, mocks.checkRateLimit.mock.calls.length]).toEqual([1, [], counted]);
  });

  it("count for the same open page too, when its address has changed", async () => {
    await submit({ ...EMAIL, ...from(session) }, { ip });
    await submit({ ...EMAIL, ...from(session) }, { ip: "198.51.100.7" });
    expect(leads()).toBe(1);
  });

  it("are somebody else's from another address and page, and another entry with one answer changed", async () => {
    await submit({ ...EMAIL, ...from(session) }, { ip });
    await submit({ ...EMAIL, ...from("another-page-entirely") }, { ip: "198.51.100.7" });
    await submit({ ...EMAIL, "opportunity.title": "BBA", ...from(session) }, { ip });
    expect(leads()).toBe(3);
  });

  it("are two entries when nothing says who sent them", async () => {
    await submit(EMAIL); await submit({ ...EMAIL, ...from("x") }, { ip: "unknown" });
    expect([leads(), kept]).toEqual([2, {}]);
  });

  it("are looked for again once the first entry is in, and nothing is kept of an entry that failed", async () => {
    const real = db.queryOne.getMockImplementation()!;
    let looks = 0;
    db.queryOne.mockImplementation(async (sql: string, ...rest: unknown[]) => (sql.includes('"RequestIdempotencyKey"') ? ((looks += 1) > 1 ? { result: { success: true, leadId: "lead-of-the-first", opportunityId: null, warnings: [] } } : null) : real(sql, ...rest)));
    expect(await submit(EMAIL, { ip })).toMatchObject({ leadId: "lead-of-the-first" });
    expect([leads(), String(fakeClient.query.mock.calls[0][0])]).toEqual([0, expect.stringContaining("pg_advisory_xact_lock")]);

    db.queryOne.mockImplementation(async (sql: string, ...rest: unknown[]) => { if (sql.includes('insert into "FormSubmission"')) throw new Error("db down"); return real(sql, ...rest); });
    await expect(submit({ "lead.email": "other@example.com" }, { ip })).rejects.toThrow("db down");
    expect(kept).toEqual({});
  });

  it("the page says which one it is", async () => {
    const { readFileSync } = await import("node:fs");
    expect(readFileSync("src/components/forms/public-form-renderer.tsx", "utf8")).toContain("session: sessionId,");
  });
});

describe("public form abuse limits", () => {
  it("counts each visitor IP against the form's limit, plus a per-form ceiling", async () => {
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", { "lead.email": "student@example.com" }, { ip: "203.0.113.9" });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith({ key: "form-submit:form-1:ip:203.0.113.9", limit: 10, windowSeconds: 3600 });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith({ key: "form-submit:form-1", limit: 2000, windowSeconds: 3600 });
  });

  it("refuses a visitor over their limit before anything is written", async () => {
    mocks.checkRateLimit.mockImplementation(async ({ key }: { key: string }) => ({ allowed: !key.includes(":ip:"), remaining: 0, resetSeconds: 60 }));
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await expect(submitPublicForm("form-1", { "lead.email": "student@example.com" }, { ip: "203.0.113.9" })).rejects.toThrow("RATE_LIMITED");
    expect(events).not.toContain("begin");
  });

  it("without a known IP only the per-form ceiling applies", async () => {
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", { "lead.email": "student@example.com" }, { ip: "unknown" });
    expect(mocks.checkRateLimit).toHaveBeenCalledTimes(1);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith({ key: "form-submit:form-1", limit: 2000, windowSeconds: 3600 });
  });

  it("spam protection on: a filled honeypot is kept as SPAM, makes no lead, fires nothing, and still looks successful", async () => {
    routeDb({ form: { ...FORM, spamProtection: true } });
    const { FORM_HONEYPOT_FIELD } = await import("@/lib/forms/form-answers");
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", { "lead.email": "bot@example.com", [FORM_HONEYPOT_FIELD]: "http://spam.example" }, { ip: "203.0.113.9" });

    expect(result).toEqual({ success: true, leadId: null, opportunityId: null, warnings: [] });
    expect(events).toEqual([]);
    expect(mocks.distributeRecord).not.toHaveBeenCalled();
    expect(mocks.runAutomationsForEvent).not.toHaveBeenCalled();
    expect(db.queryOne.mock.calls.some((call) => String(call[0]).includes('insert into "Lead"'))).toBe(false);
    const spam = db.execute.mock.calls.find((call) => String(call[0]).includes('insert into "FormSubmission"'));
    expect(String(spam![0])).toContain("'SPAM'");
  });

  it("spam protection off: the honeypot is ignored", async () => {
    routeDb({ form: { ...FORM, spamProtection: false } });
    const { FORM_HONEYPOT_FIELD } = await import("@/lib/forms/form-answers");
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", { "lead.email": "student@example.com", [FORM_HONEYPOT_FIELD]: "x" }, { ip: "203.0.113.9" });
    expect(result.leadId).toBe("lead-1");
  });

  it("the submit route passes the visitor's IP", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(`${process.cwd()}/src/app/api/public/forms/[identifier]/submit/route.ts`, "utf8");
    expect(source).toContain("clientIpFromRequest(request)");
  });

  it("the first X-Forwarded-For entry is the visitor behind the proxy", async () => {
    const { clientIpFromRequest } = await vi.importActual<typeof import("@/lib/server/rate-limit")>("@/lib/server/rate-limit");
    const request = new Request("http://localhost/x", { headers: { "x-forwarded-for": "198.51.100.7, 10.0.0.2" } });
    expect(clientIpFromRequest(request)).toBe("198.51.100.7");
  });
});

describe("the published form's rules are enforced on the server (U04)", () => {
  const RULES_FORM = {
    ...FORM,
    fields: [
      { id: "name", label: "Name", type: "TEXT", mapping: "lead.name", required: true },
      { id: "email", label: "Email", type: "EMAIL", mapping: "lead.email", required: true },
      { id: "phone", label: "Phone", type: "PHONE", mapping: "lead.phone" },
      { id: "level", label: "Level", type: "RADIO", options: ["UG", "PG"], mapping: "lead.level" },
      { id: "college", label: "College", type: "TEXT", mapping: "lead.college", required: true, logic: { action: "SHOW", fieldId: "level", operator: "equals", value: "UG" } },
      { id: "course", label: "Course", type: "SELECT", options: ["MBA", "MCA"], mapping: "opportunity.title", sourceModule: "opportunity" },
    ],
  };
  const good = { "lead.name": "Asha", "lead.email": "asha@example.com", "lead.level": "PG" };
  const allValuesText = () =>
    [...db.query.mock.calls, ...db.queryOne.mock.calls, ...db.execute.mock.calls]
      .flatMap((call) => (Array.isArray(call[1]) ? call[1] : []))
      .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
      .join("\n");
  const failureOf = async (promise: Promise<unknown>) => promise.then(() => null, (error) => error);

  it("refuses a missing required answer, with a message for that question, before anything is written", async () => {
    routeDb({ form: RULES_FORM });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const { FormValidationError } = await import("@/lib/forms/form-schema");
    const error: any = await failureOf(submitPublicForm("form-1", { "lead.name": "Asha" }));
    expect(error).toBeInstanceOf(FormValidationError);
    expect(error.fieldErrors).toEqual({ email: "Enter Email." });
    expect(events).not.toContain("begin");
  });

  it("a question hidden by a condition isn't required, and an answer sent for it is not saved", async () => {
    routeDb({ form: RULES_FORM });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", { ...good, "lead.college": "Hidden college" });
    expect(result.leadId).toBe("lead-1");
    expect(allValuesText()).not.toContain("Hidden college");
  });

  it("the same question is required once its condition shows it", async () => {
    routeDb({ form: RULES_FORM });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const error: any = await failureOf(submitPublicForm("form-1", { ...good, "lead.level": "UG" }));
    expect(error.fieldErrors).toEqual({ college: "Enter College." });
  });

  it("refuses an option that isn't on the form, a bad email and a bad phone", async () => {
    routeDb({ form: RULES_FORM });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const { PHONE_ERROR } = await import("@/lib/phone-formats");
    const error: any = await failureOf(submitPublicForm("form-1", { ...good, "lead.email": "asha@", "lead.phone": "12ab", "opportunity.title": "PhD" }));
    expect(error.fieldErrors).toEqual({ email: "Enter a valid email address, like name@example.com.", phone: PHONE_ERROR, course: "Choose one of the options." });
    expect(events).not.toContain("begin");
  });

  it("stores the phone the shared phone validator's way", async () => {
    routeDb({ form: RULES_FORM });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", { ...good, "lead.phone": "+91 98765 43210" });
    const leadInsert = db.queryOne.mock.calls.find((call) => String(call[0]).includes('insert into "Lead"'))!;
    expect(leadInsert[1]).toContain("+919876543210");
  });

  it("scores a form-created lead by the workspace's rules at insert", async () => {
    routeDb({ form: RULES_FORM });
    const base = db.query.getMockImplementation()!;
    db.query.mockImplementation(async (sql: string, values: unknown[]) =>
      String(sql).includes('from "LeadScoringRule"') ? [{ fieldKey: "source", operator: "EQUALS", value: "FORM", scoreChange: 30, order: 0 }] : base(sql, values));
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", good);
    const leadInsert = db.queryOne.mock.calls.find((call) => String(call[0]).includes('insert into "Lead"'))!;
    expect(String(leadInsert[0])).toContain("score");
    expect(leadInsert[1]).toContain(30);
  });

  it("with Opportunities off, opportunity questions are neither required nor saved (as on the public page)", async () => {
    const entitlements = await import("@/lib/server/entitlements");
    vi.mocked(entitlements.isFeatureEnabledForTenant).mockImplementation(async (_tenantId: unknown, flag: unknown) => flag !== "opportunityEnabled");
    try {
      routeDb({ form: { ...RULES_FORM, fields: RULES_FORM.fields.map((field) => (field.id === "course" ? { ...field, required: true } : field)) } });
      const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
      const result = await submitPublicForm("form-1", { ...good, "opportunity.title": "MBA" });
      expect(result.opportunityId).toBeNull();
      expect(db.queryOne.mock.calls.some((call) => String(call[0]).includes('insert into "Opportunity"'))).toBe(false);
    } finally {
      vi.mocked(entitlements.isFeatureEnabledForTenant).mockImplementation(async () => true);
    }
  });

  it("the signed-in contextual fill is checked the same way", async () => {
    routeDb({ form: { ...FORM, fields: [{ id: "task", label: "Follow-up", type: "TEXT", mapping: "task.title", sourceModule: "task", required: true }, { id: "notes", label: "Notes", type: "TEXT", mapping: "activity.notes", sourceModule: "activity" }] } });
    const { submitContextualForm } = await import("@/lib/repositories/forms-postgres");
    const error: any = await failureOf(submitContextualForm({ id: "rep-9", tenantId: "tenant-1" }, "form-1", { "activity.notes": "Called" }, { leadId: "lead-7", opportunityId: null, activityId: null }));
    expect(error.fieldErrors).toEqual({ task: "Enter Follow-up." });
    expect(events).not.toContain("begin");
  });
});

describe("duplicate handling does what the builder says", () => {
  const insertedRow = (table: string) => {
    const call = db.queryOne.mock.calls.find((item) => String(item[0]).includes(`insert into "${table}"`));
    if (!call) return null;
    const columns = String(call[0]).match(/\(([^)]*)\) values/)![1].split(",").map((column) => column.trim().replace(/"/g, ""));
    return Object.fromEntries(columns.map((column, index) => [column, (call[1] as unknown[])[index]]));
  };
  const leadUpdates = () => capture.updateKnownLead.mock.calls;
  const noted = () => capture.recordCapture.mock.calls.map((call) => call[1]);
  const duplicateLookups = () => db.queryOne.mock.calls.filter((call) => String(call[0]).includes("form-duplicate-match"));
  const formWith = (duplicateAction: string, extraFields: unknown[] = []) => ({
    ...FORM,
    config: { duplicateAction },
    duplicateAction,
    fields: [...FORM.fields, { id: "name", label: "Name", mapping: "lead.name" }, ...extraFields],
  });
  const answers = { "lead.email": " Student@Example.COM ", "lead.name": "Asha R", "opportunity.title": "MBA", "activity.notes": "Asked about fees", "task.title": "Call back" };

  it("no duplicate rules in the workspace: matches by the normalised email", async () => {
    routeDb({ form: formWith("CREATE"), existingLead: null });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", answers);
    expect(duplicateLookups()).toHaveLength(1);
    expect(duplicateLookups()[0][1]).toEqual(["tenant-1", "student@example.com"]);
  });

  it("no duplicate rules and no email: matches by the shared phone key", async () => {
    routeDb({ form: formWith("CREATE", [{ id: "phone", label: "Phone", type: "PHONE", mapping: "lead.phone" }]), existingLead: null });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", { "lead.name": "Asha", "lead.phone": "98765 43210" });
    expect(duplicateLookups()[0][1]).toEqual(["tenant-1", "919876543210"]);
  });

  it("uses the workspace's duplicate rules when it has any (Settings → Duplicates)", async () => {
    routeDb({ form: formWith("CREATE"), existingLead: null, duplicateRules: [{ id: "r1", name: "Same email and name", fields: ["email", "name"], action: "WARN" }] });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", answers);
    expect(duplicateLookups()).toHaveLength(1);
    expect(String(duplicateLookups()[0][0])).toContain('lower(btrim(t."email")) = $2 and lower(btrim(t."name")) = $3');
    expect(duplicateLookups()[0][1]).toEqual(["tenant-1", "student@example.com", "asha r"]);
  });

  it("a rule applies only when the submission has all its fields (and then there is no fallback)", async () => {
    routeDb({ form: formWith("CREATE"), existingLead: { id: "lead-existing" }, duplicateRules: [{ id: "r1", name: "Same phone", fields: ["phone"], action: "WARN" }] });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", answers);
    expect(duplicateLookups()).toHaveLength(0);
    expect(result.leadId).toBe("lead-1");
    expect(insertedRow("FormSubmission")).toMatchObject({ isDuplicate: false });
  });

  it("Create under a BLOCK rule keeps the existing lead (the rule forbids a second one) and counts the duplicate", async () => {
    routeDb({ form: formWith("CREATE"), existingLead: { id: "lead-existing" }, duplicateRules: [{ id: "r1", name: "Same email", fields: ["email"], action: "BLOCK" }] });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", answers);
    expect(result.leadId).toBe("lead-existing");
    expect(insertedRow("Lead")).toBeNull();
    expect(leadUpdates()).toHaveLength(0);
    expect(insertedRow("FormSubmission")).toMatchObject({ leadId: "lead-existing", isDuplicate: true, duplicateLeadId: "lead-existing" });
    expect(noted()).toEqual([expect.objectContaining({ lead: expect.objectContaining({ result: "UNCHANGED", matchedBy: 'the duplicate rule "Same email"' }), note: expect.stringContaining("No second lead was created") })]);
  });

  it("Update: a lead that can't be updated keeps the submission, and says that nothing was changed", async () => {
    routeDb({ form: formWith("UPDATE"), existingLead: { id: "lead-existing" } });
    capture.updateKnownLead.mockRejectedValue(new Error("DUPLICATE_RULE_BLOCK: Same name"));
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await expect(submitPublicForm("form-1", answers)).resolves.toMatchObject({ leadId: "lead-existing" });
    expect(fakeClient.query.mock.calls.map((call) => String(call[0])).some((sql) => sql.startsWith("rollback to savepoint"))).toBe(true);
    expect(insertedRow("FormSubmission")).toMatchObject({ isDuplicate: true });
    expect(noted()[0].lead).toMatchObject({ result: "UNCHANGED" });
  });

  it("Create: makes a new lead anyway and marks the submission as a duplicate of the existing one", async () => {
    routeDb({ form: formWith("CREATE"), existingLead: { id: "lead-existing" } });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", answers);
    expect(result.leadId).toBe("lead-1");
    expect(insertedRow("Lead")).not.toBeNull();
    expect(leadUpdates()).toHaveLength(0);
    expect(insertedRow("FormSubmission")).toMatchObject({ leadId: "lead-1", isDuplicate: true, duplicateLeadId: "lead-existing" });
    expect(noted()).toEqual([expect.objectContaining({ lead: expect.objectContaining({ result: "CREATED", leadId: "lead-1" }), note: expect.stringContaining("recognised by email") })]);
  });

  it("Skip: leaves the lead alone, but still creates the form's opportunity, activity and task on it", async () => {
    routeDb({ form: formWith("SKIP"), existingLead: { id: "lead-existing" } });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", answers);
    expect(result.leadId).toBe("lead-existing");
    expect(insertedRow("Lead")).toBeNull();
    expect(leadUpdates()).toHaveLength(0);
    expect(capture.captureOpportunity).toHaveBeenCalledWith(expect.objectContaining({ leadId: "lead-existing", alwaysNew: true }));
    expect(insertedRow("Activity")).toMatchObject({ leadId: "lead-existing" });
    expect(insertedRow("Task")).toMatchObject({ leadId: "lead-existing" });
    expect(insertedRow("FormSubmission")).toMatchObject({ leadId: "lead-existing", isDuplicate: true, duplicateLeadId: "lead-existing" });
    expect(noted()).toEqual([expect.objectContaining({ tenantId: "tenant-1", lead: expect.objectContaining({ leadId: "lead-existing", result: "UNCHANGED", matchedBy: "email" }), note: "This form keeps existing leads as they are." })]);
    expect(capture.followUpRepeat).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ leadId: "lead-existing" }));
  });

  it("Update: by the capture rules, marked as a duplicate and noted on the lead", async () => {
    routeDb({ form: formWith("UPDATE"), existingLead: { id: "lead-existing" } });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", answers);
    expect(result.leadId).toBe("lead-existing");
    expect(leadUpdates()).toHaveLength(1);
    expect(insertedRow("FormSubmission")).toMatchObject({ isDuplicate: true, duplicateLeadId: "lead-existing" });
    expect(noted()[0].lead).toMatchObject({ result: "UPDATED" });
  });

  it("a timeline note that fails never loses the submission", async () => {
    capture.recordCapture.mockRejectedValue(new Error("activity type insert failed"));
    routeDb({ form: formWith("SKIP"), existingLead: { id: "lead-existing" } });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await expect(submitPublicForm("form-1", answers)).resolves.toMatchObject({ leadId: "lead-existing" });
    expect(insertedRow("FormSubmission")).toMatchObject({ isDuplicate: true });
  });

  it("no match: a new lead, not a duplicate", async () => {
    routeDb({ form: formWith("SKIP"), existingLead: null });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", answers);
    expect(insertedRow("FormSubmission")).toMatchObject({ leadId: "lead-1", isDuplicate: false, duplicateLeadId: null });
  });

  it("the builder and the analytics say what happens", async () => {
    const { readFileSync } = await import("node:fs");
    const editor = readFileSync(`${process.cwd()}/src/components/forms/form-editor.tsx`, "utf8");
    expect(editor).toContain("Keep the existing lead as it is");
    expect(editor).toContain("Settings, Duplicates");
    expect(editor).not.toContain("Always Create New Lead");
    expect(editor).not.toContain("Skip (Don&apos;t Create)");
    const analytics = readFileSync(`${process.cwd()}/src/components/forms/form-analytics.tsx`, "utf8");
    expect(analytics).not.toContain("merged or skipped");
  });
});

describe("form writes say which form made them", () => {
  const auditRows = () => db.execute.mock.calls.filter((call) => String(call[0]).includes('insert into "AuditLog"'));

  it("names the form on every audit row and on the form's activity", async () => {
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", { "lead.email": "student@example.com", "activity.notes": "Call me after 6" });
    const rows = auditRows();
    expect(rows.length).toBeGreaterThan(0);
    // `entry`: this one came without a code, so what it sets off later still counts (entry-origin.ts).
    for (const row of rows) expect(row[1][9]).toEqual({ source: { kind: "WEB_FORM", id: "form-1", label: "Admissions enquiry" }, entry: { source: "FORM", sourceId: "form-1" } });
    const activityInsert = db.queryOne.mock.calls.find((call) => String(call[0]).includes('insert into "Activity"'))!;
    expect(String(activityInsert[0])).toContain('"createdSource"');
    expect(activityInsert[1]).toContainEqual({ kind: "WEB_FORM", id: "form-1", label: "Admissions enquiry" });
  });
});
