import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listAvailableFormsForPlacement: vi.fn(),
  submitContextualForm: vi.fn(),
  filterVisibleLeadIds: vi.fn(),
  getOpportunityForTenant: vi.fn(),
  isActivityVisibleForTenant: vi.fn(),
  queryOne: vi.fn(),
  requireCurrentUser: vi.fn(),
  submitContextualFormForUser: vi.fn(),
}));
vi.mock("@/lib/repositories/forms-postgres", () => ({
  listAvailableFormsForPlacement: mocks.listAvailableFormsForPlacement,
  submitContextualForm: mocks.submitContextualForm,
}));
vi.mock("@/lib/repositories/leads-postgres", () => ({ filterVisibleLeadIds: mocks.filterVisibleLeadIds }));
vi.mock("@/lib/repositories/opportunities-postgres", () => ({ getOpportunityForTenant: mocks.getOpportunityForTenant }));
vi.mock("@/lib/repositories/activities-postgres", () => ({ isActivityVisibleForTenant: mocks.isActivityVisibleForTenant }));
vi.mock("@/lib/db/query", () => ({ queryOne: mocks.queryOne }));

const FORM = {
  id: "form-1",
  isActive: true,
  config: {
    fields: [
      { id: "f-lead", label: "Name", mapping: "lead.name" },
      { id: "f-opp", label: "Course", mapping: "opportunity.title", sourceModule: "opportunity" },
      { id: "f-act", label: "Notes", mapping: "activity.notes", sourceModule: "activity" },
      { id: "f-task", label: "Follow up", mapping: "task.title", sourceModule: "task" },
    ],
  },
};
const rep = { id: "rep-1", tenantId: "tenant-1", role: { permissions: { modules: {} } } };

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.listAvailableFormsForPlacement.mockResolvedValue([FORM]);
  mocks.submitContextualForm.mockResolvedValue({ success: true, leadId: "lead-1", opportunityId: null, warnings: [] });
  mocks.filterVisibleLeadIds.mockImplementation(async (_user: unknown, ids: string[]) => new Set(ids.filter((id) => id === "lead-1")));
  mocks.getOpportunityForTenant.mockImplementation(async (_user: unknown, id: string) =>
    id === "opp-1" ? { id: "opp-1", leadId: "lead-1" } : id === "opp-other" ? { id: "opp-other", leadId: "lead-2" } : null,
  );
  mocks.isActivityVisibleForTenant.mockResolvedValue(true);
  mocks.queryOne.mockResolvedValue({ leadId: "lead-1", opportunityId: null });
});

describe("submitContextualFormForUser (signed-in contextual form fills)", () => {
  it("creates records linked to a lead the user can open, as the user", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await submitContextualFormForUser(rep, {
      formId: "form-1",
      placement: "LEAD_DETAIL",
      context: { leadId: "lead-1" },
      answers: { "activity.notes": "Asked about fees", "task.title": "Send fee sheet" },
    });
    expect(mocks.listAvailableFormsForPlacement).toHaveBeenCalledWith(rep, "LEAD_DETAIL");
    expect(mocks.submitContextualForm).toHaveBeenCalledWith(
      { id: "rep-1", tenantId: "tenant-1" },
      "form-1",
      { "activity.notes": "Asked about fees", "task.title": "Send fee sheet" },
      { leadId: "lead-1", opportunityId: null, activityId: null },
      expect.any(Function),
    );
  });

  it("fills in the lead from the opportunity on an opportunity page", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await submitContextualFormForUser(rep, { formId: "form-1", placement: "OPPORTUNITY_DETAIL", context: { opportunityId: "opp-1" }, answers: { "task.title": "Call" } });
    expect(mocks.submitContextualForm).toHaveBeenCalledWith(expect.anything(), "form-1", expect.anything(), { leadId: "lead-1", opportunityId: "opp-1", activityId: null }, expect.any(Function));
  });

  it("refuses a form that isn't offered to this user at this placement", async () => {
    mocks.listAvailableFormsForPlacement.mockResolvedValue([]);
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "LEAD_DETAIL", context: { leadId: "lead-1" }, answers: { "task.title": "x" } })).rejects.toThrow("FORM_NOT_AVAILABLE");
    expect(mocks.submitContextualForm).not.toHaveBeenCalled();
  });

  it("refuses a lead the user can't open", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "LEAD_DETAIL", context: { leadId: "lead-2" }, answers: { "task.title": "x" } })).rejects.toThrow("FORM_FILL_RECORD_NOT_FOUND");
    expect(mocks.submitContextualForm).not.toHaveBeenCalled();
  });

  it("hands the repository a lead-access check built on the user's own record scope", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await submitContextualFormForUser(rep, { formId: "form-1", placement: "LEAD_CREATE", context: {}, answers: { "lead.name": "A" } });
    const canOpenLead = mocks.submitContextualForm.mock.calls[0][4];
    expect(await canOpenLead("lead-1")).toBe(true);
    expect(await canOpenLead("lead-2")).toBe(false);
    expect(mocks.filterVisibleLeadIds).toHaveBeenCalledWith(rep, ["lead-2"]);
  });

  it("applies the user's own record scoping: a partner is checked against their own visible leads", async () => {
    const partner = { id: "partner-1", tenantId: "tenant-1", role: { permissions: { isPartnerRole: true, modules: {} } } };
    mocks.filterVisibleLeadIds.mockResolvedValue(new Set());
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(partner, { formId: "form-1", placement: "LEAD_DETAIL", context: { leadId: "lead-1" }, answers: { "task.title": "x" } })).rejects.toThrow("FORM_FILL_RECORD_NOT_FOUND");
    expect(mocks.filterVisibleLeadIds).toHaveBeenCalledWith(partner, ["lead-1"]);
    expect(mocks.submitContextualForm).not.toHaveBeenCalled();
  });

  it("refuses an opportunity the user can't open", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "OPPORTUNITY_DETAIL", context: { opportunityId: "opp-hidden" }, answers: { "task.title": "x" } })).rejects.toThrow("FORM_FILL_RECORD_NOT_FOUND");
  });

  it("refuses an opportunity that belongs to another lead", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "OPPORTUNITY_DETAIL", context: { leadId: "lead-1", opportunityId: "opp-other" }, answers: { "task.title": "x" } })).rejects.toThrow("FORM_FILL_RECORD_MISMATCH");
  });

  it("refuses an activity the user can't open", async () => {
    mocks.isActivityVisibleForTenant.mockResolvedValue(false);
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "ACTIVITY_DETAIL", context: { activityId: "act-9" }, answers: { "task.title": "x" } })).rejects.toThrow("FORM_FILL_RECORD_NOT_FOUND");
  });

  it("refuses answers about a record that already exists (they are saved by editing that record)", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "LEAD_DETAIL", context: { leadId: "lead-1" }, answers: { "lead.name": "Renamed" } })).rejects.toThrow("FORM_FILL_EDIT_RECORD");
  });

  it("refuses when the role can't write the records the answers create", async () => {
    const readOnlyTasks = { ...rep, role: { permissions: { modules: { tasks: "read" } } } };
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(readOnlyTasks, { formId: "form-1", placement: "LEAD_DETAIL", context: { leadId: "lead-1" }, answers: { "task.title": "x" } })).rejects.toThrow("FORM_FILL_MODULE_WRITE:tasks");
    expect(mocks.submitContextualForm).not.toHaveBeenCalled();
  });

  it("a create placement needs the right to create leads", async () => {
    const noLeads = { ...rep, role: { permissions: { modules: { leads: "read" } } } };
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(noLeads, { formId: "form-1", placement: "LEAD_CREATE", context: {}, answers: { "task.title": "x" } })).rejects.toThrow("FORM_FILL_MODULE_WRITE:leads");
  });

  it("refuses an unknown placement and an empty fill", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "ANYWHERE", context: {}, answers: { "task.title": "x" } })).rejects.toThrow("FORM_FILL_PLACEMENT_INVALID");
    await expect(submitContextualFormForUser(rep, { formId: "form-1", placement: "LEAD_DETAIL", context: { leadId: "lead-1" }, answers: { status: "WON" } })).rejects.toThrow("FORM_FILL_EMPTY");
  });

  it("hidden-only answers neither count as an answer nor need a permission", async () => {
    const form = {
      id: "form-1",
      isActive: true,
      config: {
        fields: [
          { id: "f-toggle", label: "Needs follow up", type: "TEXT", mapping: "activity.notes", sourceModule: "activity" },
          { id: "f-task", label: "Follow up", mapping: "task.title", sourceModule: "task", logic: { action: "SHOW", fieldId: "f-toggle", operator: "equals", value: "yes" } },
        ],
      },
    };
    mocks.listAvailableFormsForPlacement.mockResolvedValue([form]);
    const noTasks = { ...rep, role: { permissions: { modules: { tasks: "read" } } } };
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    // The task answer is hidden (the toggle is off), so the fill is empty, not a tasks-permission error.
    await expect(submitContextualFormForUser(noTasks, { formId: "form-1", placement: "LEAD_DETAIL", context: { leadId: "lead-1" }, answers: { "task.title": "stale" } })).rejects.toThrow("FORM_FILL_EMPTY");
    expect(mocks.submitContextualForm).not.toHaveBeenCalled();
  });

  it("the in-CRM panel uses the signed-in route, not the public submit", () => {
    const source = readFileSync(join(process.cwd(), "src/components/forms/contextual-forms-panel.tsx"), "utf8");
    expect(source).not.toContain("/submit`");
    expect(source).not.toContain("_context");
    expect(source).toContain('"/form-fills"');
    const route = readFileSync(join(process.cwd(), "src/app/api/form-fills/route.ts"), "utf8");
    expect(route).toMatch(/requireCurrentUser\(request\)/);
  });

  it("no client code sends record ids to the public submit endpoint", () => {
    const renderer = readFileSync(join(process.cwd(), "src/components/forms/public-form-renderer.tsx"), "utf8");
    expect(renderer).not.toContain("_context");
  });
});

describe("POST /api/form-fills", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doMock("@/lib/server/auth", () => ({ requireCurrentUser: mocks.requireCurrentUser }));
    vi.doMock("@/lib/server/form-fills", () => ({ submitContextualFormForUser: mocks.submitContextualFormForUser }));
    mocks.requireCurrentUser.mockResolvedValue(rep);
  });
  const post = async (body: unknown) => {
    const { POST } = await import("@/app/api/form-fills/route");
    return POST(new Request("http://localhost/api/form-fills", { method: "POST", body: JSON.stringify(body) }));
  };
  const valid = { formId: "form-1", placement: "LEAD_DETAIL", context: { leadId: "lead-1" }, answers: { "task.title": "x" } };

  it("is 401 when signed out", async () => {
    mocks.requireCurrentUser.mockRejectedValue(new Error("UNAUTHORIZED"));
    expect((await post(valid)).status).toBe(401);
  });

  it("is 403 for a lead the user can't open", async () => {
    mocks.submitContextualFormForUser.mockRejectedValue(new Error("FORM_FILL_RECORD_NOT_FOUND"));
    expect((await post(valid)).status).toBe(403);
  });

  it("is 403 when the role can't write the module", async () => {
    mocks.submitContextualFormForUser.mockRejectedValue(new Error("FORM_FILL_MODULE_WRITE:tasks"));
    expect((await post(valid)).status).toBe(403);
  });

  it("is 400 for a malformed body and 404 for a form that isn't offered", async () => {
    expect((await post({ formId: "form-1" })).status).toBe(400);
    mocks.submitContextualFormForUser.mockRejectedValue(new Error("FORM_NOT_AVAILABLE"));
    expect((await post(valid)).status).toBe(404);
  });

  it("returns the result on success", async () => {
    mocks.submitContextualFormForUser.mockResolvedValue({ success: true, leadId: "lead-1", opportunityId: null, warnings: [] });
    const response = await post(valid);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, leadId: "lead-1" });
    expect(mocks.submitContextualFormForUser).toHaveBeenCalledWith(rep, valid);
  });
});
