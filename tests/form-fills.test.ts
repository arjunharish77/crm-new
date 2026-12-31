import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listAvailableFormsForPlacement: vi.fn(),
  submitContextualForm: vi.fn(),
  filterVisibleLeadIds: vi.fn(),
  getLeadForTenant: vi.fn(),
  listCustomFieldDefinitions: vi.fn(),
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
vi.mock("@/lib/repositories/leads-postgres", () => ({ filterVisibleLeadIds: mocks.filterVisibleLeadIds, getLeadForTenant: mocks.getLeadForTenant }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({ listCustomFieldDefinitions: mocks.listCustomFieldDefinitions }));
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
      // The question about the lead is answered by the lead's own edit, not here.
      { questions: new Set(["f-lead"]), answers: {}, undecided: new Set() },
    );
  });

  it("fills in the lead from the opportunity on an opportunity page", async () => {
    const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
    await submitContextualFormForUser(rep, { formId: "form-1", placement: "OPPORTUNITY_DETAIL", context: { opportunityId: "opp-1" }, answers: { "task.title": "Call" } });
    expect(mocks.submitContextualForm).toHaveBeenCalledWith(expect.anything(), "form-1", expect.anything(), { leadId: "lead-1", opportunityId: "opp-1", activityId: null }, expect.any(Function), expect.objectContaining({ questions: new Set(["f-lead", "f-opp"]) }));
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
    expect(mocks.filterVisibleLeadIds).toHaveBeenCalledWith(rep, ["lead-2"], undefined);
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

  describe("a question about a new record that is shown by an answer about the lead", () => {
    const hostel = { id: "f-hostel", label: "Hostel?", type: "RADIO", options: ["Yes", "No"], mapping: "lead.hostel", sourceModule: "lead" };
    const secret = { id: "f-loose", label: "Coming back?", type: "TEXT", sourceModule: "lead" };
    const task = (id: string, fieldId: string) => ({ id, label: id, type: "TEXT", required: true, mapping: `task.${id}`, sourceModule: "task", logic: { action: "SHOW", fieldId, operator: "equals", value: "Yes" } });
    const title = { id: "f-title", label: "Title", type: "TEXT", mapping: "opportunity.title", sourceModule: "opportunity" };
    beforeEach(() => {
      mocks.listAvailableFormsForPlacement.mockResolvedValue([{ id: "form-1", isActive: true, config: { fields: [hostel, secret, title, task("title", "f-hostel"), task("description", "f-loose")] } }]);
      mocks.getLeadForTenant.mockResolvedValue({ id: "lead-1", customFields: { hostel: "Yes" } });
      mocks.listCustomFieldDefinitions.mockResolvedValue([{ id: "h", key: "hostel", label: "Hostel", type: "DROPDOWN", options: ["Yes", "No"], entityTypeId: null }]);
    });
    const fill = async (user: any, answers: Record<string, unknown>) => {
      const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
      return submitContextualFormForUser(user, { formId: "form-1", placement: "OPPORTUNITY_CREATE", context: { leadId: "lead-1" }, answers });
    };
    const given = () => mocks.submitContextualForm.mock.calls[0][5];

    it("follows the lead's own value, read as this person sees it", async () => {
      await fill(rep, { "opportunity.title": "New", "task.title": "Book a room" });
      expect(mocks.getLeadForTenant).toHaveBeenCalledWith(rep, "lead-1");
      expect(given()).toEqual({ questions: new Set(["f-hostel", "f-loose"]), answers: { "f-hostel": "Yes" }, undecided: new Set(["description"]) });
    });

    it("a field hidden from the person counts as empty, and says nothing", async () => {
      const limited = { ...rep, role: { permissions: { modules: {}, fieldPermissions: { leads: { hostel: "hidden" } } } } };
      // Even if the record were to hold it: the permission decides.
      const result = await fill(limited, { "opportunity.title": "New", "task.title": "Guess" });
      expect(given().answers).toEqual({});
      expect(result.warnings).toEqual(["“title” wasn't saved: the question isn't asked for the record as it is now."]);
    });

    it("an answer about the lead sent past the browser is refused, never believed", async () => {
      mocks.getLeadForTenant.mockResolvedValue({ id: "lead-1", customFields: { hostel: "No" } });
      await expect(fill(rep, { "opportunity.title": "New", "lead.hostel": "Yes", "task.title": "Forged" })).rejects.toThrow("FORM_FILL_EDIT_RECORD");
      await expect(fill(rep, { "task.title": "Forged" })).rejects.toThrow("FORM_FILL_EMPTY");
      expect(mocks.submitContextualForm).not.toHaveBeenCalled();
    });

    it("reads no record when nothing depends on one, or the person can't open it", async () => {
      await expect((async () => {
        const { submitContextualFormForUser } = await import("@/lib/server/form-fills");
        return submitContextualFormForUser(rep, { formId: "form-1", placement: "OPPORTUNITY_CREATE", context: { leadId: "lead-9" }, answers: { "opportunity.title": "New" } });
      })()).rejects.toThrow("FORM_FILL_RECORD_NOT_FOUND");
      mocks.listAvailableFormsForPlacement.mockResolvedValue([FORM]);
      await fill(rep, { "opportunity.title": "New" });
      expect(mocks.getLeadForTenant).not.toHaveBeenCalled();
    });
  });

  it("the server never takes in the browser-only date module", () => {
    const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
    // record-answers.ts uses "@/lib/date-format" ("use client"): its functions can't be called in a route.
    expect(read("src/lib/server/form-fills.ts")).not.toMatch(/record-answers|"@\/lib\/date-format"/);
    expect(read("src/lib/forms/record-questions.ts")).not.toMatch(/from "@\/lib\/date-format"|record-answers"/);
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
