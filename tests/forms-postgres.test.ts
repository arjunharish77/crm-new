import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.fn();
const queryOneMock = vi.fn();
const executeMock = vi.fn();

vi.mock("@/lib/db/query", () => ({
  query: queryMock,
  queryOne: queryOneMock,
  execute: executeMock,
  jsonbParam: (value: unknown) => JSON.stringify(value),
}));

// The opportunity itself is made by the capture step (scripts/capture-rules-smoke.ts).
const captureOpportunity = vi.hoisted(() => vi.fn(async ({ typeId }: any) => ({ result: "CREATED", opportunityId: "opp-1", typeId, fields: [], opportunity: {} })));
vi.mock("@/lib/server/capture/capture", async (actual) => ({ ...(await actual<typeof import("@/lib/server/capture/capture")>()), captureOpportunity }));
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (_user, callback) => callback({ query: vi.fn().mockResolvedValue({ rows: [] }) })),
}));

describe("direct Postgres forms repository", () => {
  beforeEach(() => {
    queryMock.mockReset();
    queryOneMock.mockReset();
    executeMock.mockReset();
  });

  it("lists forms with tenant scope and submission counts", async () => {
    queryMock
      .mockResolvedValueOnce([
        {
          id: "form-1",
          name: "Application Form",
          description: null,
          fields: [],
          config: {},
          isActive: true,
          submitButtonText: "Apply",
          successMessage: "Thanks",
          redirectUrl: null,
          spamProtection: true,
          rateLimit: 10,
          duplicateAction: "CREATE",
          theme: "default",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ])
      .mockResolvedValueOnce([{ formId: "form-1", count: 7 }]);

    const { listFormsForTenant } = await import("@/lib/repositories/forms-postgres");
    const result = await listFormsForTenant({ id: "user-1", tenantId: "tenant-1" });

    expect(result[0]._count.submissions).toBe(7);
    expect(result[0].config.sourceModules).toEqual(["lead"]);
    expect(queryMock.mock.calls[0][0]).toContain('from "Form" where "tenantId" = $1');
    expect(queryMock.mock.calls[1][1]).toEqual(["tenant-1", ["form-1"]]);
  });

  it("filters available placement forms by team visibility", async () => {
    queryMock
      .mockResolvedValueOnce([
        {
          id: "form-1",
          name: "Activity Note",
          description: null,
          fields: [],
          config: { placements: ["ACTIVITY_DETAIL"], visibilityMode: "TEAMS", visibleTeamIds: ["team-1"] },
          isActive: true,
          submitButtonText: "Submit",
          successMessage: "Thanks",
          redirectUrl: null,
          spamProtection: true,
          rateLimit: 10,
          duplicateAction: "CREATE",
          theme: "default",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ])
      .mockResolvedValueOnce([{ formId: "form-1", count: 1 }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ teamId: "team-1" }]);
    queryOneMock.mockResolvedValueOnce({ id: "user-1", roleId: "role-1" });

    const { listAvailableFormsForPlacement } = await import("@/lib/repositories/forms-postgres");
    const result = await listAvailableFormsForPlacement({ id: "user-1", tenantId: "tenant-1" }, "ACTIVITY_DETAIL");

    expect(result.map((form: any) => form.id)).toEqual(["form-1"]);
  });

  describe("submitPublicForm", () => {
    // Rather than a fixed positional sequence of mockResolvedValueOnce() calls (fragile --
    // any new query added to the implementation shifts every later assertion), route by a
    // distinctive substring of the SQL text. This survives internal call-order changes
    // (e.g. the new automation/audit/distribution calls added alongside the entity inserts).
    function setupMocks(options: {
      form: Record<string, any>;
      opportunityTypes?: Array<{ id: string; stages: Array<{ id: string; name: string }> }>;
      leadOwnerId?: string | null;
    }) {
      const { form, opportunityTypes = [], leadOwnerId = null } = options;

      queryOneMock.mockImplementation(async (sql: string, values: any[] = []) => {
        const text = String(sql);
        if (text.includes('from "Form" where id')) return form;
        if (text.includes('from "User" where') && text.includes("'ACTIVE'")) return { id: "fallback-user" };
        if (text.includes('from "Lead" where "tenantId" = $1 and email')) return null;
        if (text.includes('select "ownerId" from "Lead"')) return { ownerId: leadOwnerId };
        if (text.includes('from "ObjectDefinition"')) return { id: "object-def-1" };
        if (text.includes('from "ActivityType"')) return { id: "activity-type-1" };
        if (text.includes('insert into "Lead"')) {
          return { id: "lead-1", name: "Website Lead", email: "student@example.com", ownerId: null };
        }
        if (text.includes('insert into "Opportunity"')) {
          return { id: "opp-1", tenantId: form.tenantId, leadId: "lead-1", ownerId: null };
        }
        if (text.includes('insert into "Activity"')) {
          return { id: "activity-1", leadId: "lead-1", opportunityId: "opp-1" };
        }
        if (text.includes('insert into "Task"')) {
          return { id: "task-1", leadId: "lead-1", opportunityId: "opp-1" };
        }
        if (text.includes('insert into "FormSubmission"')) return { id: "submission-1" };
        return null;
      });

      queryMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes('from "OpportunityType"')) return opportunityTypes;
        if (text.includes('from "AssignmentRule"')) return [];
        if (text.includes('from "AutomationV2"')) return [];
        return [];
      });

      executeMock.mockResolvedValue(1);
    }

    const BASE_FORM = {
      id: "form-1",
      tenantId: "tenant-1",
      name: "Website Application",
      description: null,
      fields: [] as any[],
      config: { duplicateAction: "CREATE" },
      isActive: true,
      submitButtonText: "Submit",
      successMessage: "Thanks",
      redirectUrl: null,
      spamProtection: true,
      rateLimit: 10,
      duplicateAction: "CREATE",
      defaultOwnerId: "owner-1",
      theme: "default",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    it("submits a public form and creates related lead, opportunity, activity, and submission rows", async () => {
      setupMocks({
        form: {
          ...BASE_FORM,
          fields: [
            { id: "email", label: "Email", mapping: "lead.email" },
            { id: "course", label: "Course", mapping: "opportunity.title", sourceModule: "opportunity" },
            { id: "notes", label: "Notes", mapping: "activity.notes", sourceModule: "activity" },
            { id: "task", label: "Task", mapping: "task.title", sourceModule: "task" },
          ],
        },
        opportunityTypes: [{ id: "type-1", stages: [{ id: "stage-1", name: "New" }] }],
        leadOwnerId: "rep-1",
      });

      const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
      const result = await submitPublicForm("form-1", {
        "lead.email": "student@example.com",
        "opportunity.title": "MBA Application",
        "activity.notes": "Requested counselling",
        "task.title": "Call student",
        utm_campaign: "summer-intake",
      });

      expect(result).toEqual({ success: true, leadId: "lead-1", opportunityId: "opp-1", warnings: [] });
      expect(queryOneMock.mock.calls.some((call) => String(call[0]).includes('insert into "Lead"'))).toBe(true);
      expect(captureOpportunity).toHaveBeenCalledWith(expect.objectContaining({ leadId: "lead-1", typeId: "type-1", opportunity: expect.objectContaining({ title: "MBA Application" }) }));
      expect(queryOneMock.mock.calls.some((call) => String(call[0]).includes('insert into "Activity"'))).toBe(true);
      expect(queryOneMock.mock.calls.some((call) => String(call[0]).includes('insert into "Task"'))).toBe(true);

      // The new opportunityId column (migration 0022) is set on FormSubmission, not just
      // buried in the data jsonb blob.
      const submissionCall = queryOneMock.mock.calls.find((call) => String(call[0]).includes('insert into "FormSubmission"'));
      expect(submissionCall).toBeTruthy();
      expect(String(submissionCall![0])).toContain('"opportunityId"');
      const submissionColumns = String(submissionCall![0]).match(/insert into "FormSubmission" \(([^)]+)\)/)?.[1] ?? "";
      const opportunityIdIndex = submissionColumns.split(",").map((c) => c.trim().replace(/"/g, "")).indexOf("opportunityId");
      expect(submissionCall![1][opportunityIdIndex]).toBe("opp-1");
    });

    it("resolves the Opportunity Type from the real selector field's submitted value, not whichever authoring-time tag was processed last (the bug being fixed)", async () => {
      setupMocks({
        form: {
          ...BASE_FORM,
          fields: [
            { id: "email", label: "Email", mapping: "lead.email" },
            // The real, end-user-facing selector -- never tagged with an opportunityTypeId itself.
            { id: "selector", label: "Opportunity Type", mapping: "opportunity.opportunityTypeId", sourceModule: "opportunity" },
            // Two fields sharing the same mapping, each authored under a DIFFERENT builder-context
            // type tag. Before the fix, whichever of these was processed last in form.config.fields
            // silently overwrote the runtime opportunityTypeId -- independent of what the field
            // below (the real selector) actually submitted.
            { id: "amountTypeA", label: "Amount", mapping: "opportunity.amount", sourceModule: "opportunity", opportunityTypeId: "type-a" },
            { id: "amountTypeB", label: "Amount", mapping: "opportunity.amount", sourceModule: "opportunity", opportunityTypeId: "type-b" },
          ],
        },
        opportunityTypes: [
          { id: "type-a", stages: [{ id: "stage-a", name: "New" }] },
          { id: "type-b", stages: [{ id: "stage-b", name: "New" }] },
        ],
        leadOwnerId: "rep-1",
      });

      const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
      await submitPublicForm("form-1", {
        "lead.email": "student@example.com",
        "opportunity.opportunityTypeId": "type-b",
        "opportunity.amount": "5000",
      });

      // Must match what the end user actually picked ("type-b"), not "type-a" (which would win
      // under the old bug purely because it happens to appear earlier in form.config.fields).
      expect(captureOpportunity).toHaveBeenCalledWith(expect.objectContaining({ typeId: "type-b", opportunity: expect.objectContaining({ amount: "5000" }) }));
    });

    it("skips creating an Opportunity and returns a warning when the tenant has no active Opportunity Type", async () => {
      setupMocks({
        form: {
          ...BASE_FORM,
          fields: [
            { id: "email", label: "Email", mapping: "lead.email" },
            { id: "course", label: "Course", mapping: "opportunity.title", sourceModule: "opportunity" },
          ],
        },
        opportunityTypes: [],
        leadOwnerId: "rep-1",
      });

      const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
      const result = await submitPublicForm("form-1", {
        "lead.email": "student@example.com",
        "opportunity.title": "MBA Application",
      });

      expect(result.success).toBe(true);
      expect(result.leadId).toBe("lead-1");
      expect(result.opportunityId).toBeNull();
      expect(result.warnings.length).toBeGreaterThan(0);
      expect(queryOneMock.mock.calls.some((call) => String(call[0]).includes('insert into "Opportunity"'))).toBe(false);
    });

    it("rejects a public submission when the Form Builder module is disabled for the tenant", async () => {
      setupMocks({
        form: {
          ...BASE_FORM,
          fields: [{ id: "email", label: "Email", mapping: "lead.email" }],
        },
      });
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes('from "Form" where id')) return BASE_FORM;
        if (text.includes('from "TenantModuleEntitlement"')) return { status: "DISABLED" };
        return null;
      });

      const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
      await expect(
        submitPublicForm("form-1", { "lead.email": "student@example.com" }),
      ).rejects.toThrow("FEATURE_DISABLED");
      expect(queryOneMock.mock.calls.some((call) => String(call[0]).includes('insert into "Lead"'))).toBe(false);
    });
  });

  describe("entitlement gating", () => {
    it("rejects creating a form when the Form Builder module is disabled for the tenant", async () => {
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes('from "TenantModuleEntitlement"')) return { status: "DISABLED" };
        return null;
      });

      const { createFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(
        createFormForTenant({ id: "user-1", tenantId: "tenant-1" }, { name: "New Form" }),
      ).rejects.toThrow("FEATURE_DISABLED");
    });

    it("rejects updating a form when the Form Builder module is disabled for the tenant", async () => {
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes('from "TenantModuleEntitlement"')) return { status: "DISABLED" };
        return null;
      });

      const { updateFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(
        updateFormForTenant({ id: "user-1", tenantId: "tenant-1" }, "form-1", { name: "Renamed" }),
      ).rejects.toThrow("FEATURE_DISABLED");
    });

    it("allows a platform admin to bypass the Form Builder gate", async () => {
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes('from "TenantModuleEntitlement"')) return { status: "DISABLED" };
        if (text.includes('"Form"')) {
          return {
            id: "form-1",
            tenantId: "tenant-1",
            name: "Website Application",
            description: null,
            fields: [],
            config: {},
            isActive: true,
            submitButtonText: "Submit",
            successMessage: "Thanks",
            redirectUrl: null,
            spamProtection: true,
            rateLimit: 10,
            duplicateAction: "CREATE",
            theme: "default",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          };
        }
        return null;
      });
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);

      const { updateFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(
        updateFormForTenant({ id: "admin-1", tenantId: "tenant-1", isPlatformAdmin: true }, "form-1", { name: "Renamed" }),
      ).resolves.toBeDefined();
    });
  });

  describe("form redirect address", () => {
    const admin = { id: "admin-1", tenantId: "tenant-1", isPlatformAdmin: true };
    const ROW = {
      id: "form-1", tenantId: "tenant-1", name: "Admissions", description: null, fields: [{ id: "f1", label: "Name" }], config: {},
      isActive: true, submitButtonText: "Submit", successMessage: "Thanks", redirectUrl: null, spamProtection: true, rateLimit: 10,
      duplicateAction: "CREATE", theme: "default", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null, draft: null, publishedVersion: 1, createdBy: "admin-1",
    };
    const formUpdates = () => queryOneMock.mock.calls.filter((call) => String(call[0]).startsWith('update "Form"'));

    beforeEach(() => {
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);
    });

    it("refuses a javascript: redirect on save and changes nothing", async () => {
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('"Form"') ? ROW : null));
      const { updateFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(updateFormForTenant(admin, "form-1", { config: { redirectUrl: "javascript:alert(document.cookie)" } })).rejects.toThrow("FORM_REDIRECT_URL_INVALID");
      expect(formUpdates()).toHaveLength(0);
    });

    it("stores an https redirect in both the column and the config", async () => {
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('"Form"') ? ROW : null));
      const { updateFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await updateFormForTenant(admin, "form-1", { config: { redirectUrl: " https://apply.example.edu/thanks " } });
      const update = formUpdates()[0];
      expect(update[1]).toContain("https://apply.example.edu/thanks");
      expect(update[1].some((value: unknown) => typeof value === "string" && value.includes('"redirectUrl":"https://apply.example.edu/thanks"'))).toBe(true);
    });

    it("refuses to publish a draft whose redirect isn't https", async () => {
      queryOneMock.mockImplementation(async (sql: string) =>
        String(sql).includes("for update") ? { ...ROW, draft: { fields: [{ id: "f1", label: "Name" }], config: { redirectUrl: "http://evil.example" } } } : null,
      );
      const { publishFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(publishFormForTenant(admin, "form-1")).rejects.toThrow("FORM_REDIRECT_URL_INVALID");
      expect(formUpdates()).toHaveLength(0);
    });
  });

  describe("only workspace admins change forms", () => {
    const ROW = {
      id: "form-1", tenantId: "tenant-1", name: "Admissions", description: null, fields: [{ id: "f1", label: "Name" }], config: {},
      isActive: true, submitButtonText: "Submit", successMessage: "Thanks", redirectUrl: null, spamProtection: true, rateLimit: 10,
      duplicateAction: "CREATE", theme: "default", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null, draft: { fields: [{ id: "f1", label: "Full name" }], config: {} }, publishedVersion: 1, createdBy: "creator-1",
    };
    const formTouches = () =>
      [...queryOneMock.mock.calls, ...queryMock.mock.calls, ...executeMock.mock.calls]
        .filter((call) => /(from|update|into) "Form(Version)?"/.test(String(call[0])));
    const person = (id: string, extra: Record<string, unknown> = {}) => ({ id, tenantId: "tenant-1", role: { permissions: { modules: {} } }, ...extra });

    beforeEach(() => {
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes('"ObjectDefinition"')) return { id: "object-lead" };
        if (text.includes('"Form"')) return ROW;
        return null;
      });
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);
    });

    it.each([
      ["the form's creator", person("creator-1")],
      ["a role with Forms at Full", person("head-1", { role: { permissions: { modules: { forms: "full" } } } })],
      ["a role with All records that isn't an admin", person("mgr-1", { role: { permissions: { recordAccess: "ALL" } } })],
      ["a partner", person("partner-1", { isPartner: true })],
      ["a partner wrongly flagged as admin", person("partner-2", { isPartner: true, isTenantAdmin: true })],
    ])("refuses %s on every write, before reading or writing the form", async (_label, user) => {
      const repo = await import("@/lib/repositories/forms-postgres");
      const writes: Array<() => Promise<unknown>> = [
        () => repo.createFormForTenant(user, { name: "New form" }),
        () => repo.updateFormForTenant(user, "form-1", { config: { duplicateAction: "UPDATE" } }),
        () => repo.saveFormDraftForTenant(user, "form-1", { fields: [] }),
        () => repo.discardFormDraftForTenant(user, "form-1"),
        () => repo.publishFormForTenant(user, "form-1"),
        () => repo.restoreFormVersionAsDraftForTenant(user, "form-1", 1),
        () => repo.archiveFormForTenant(user, "form-1"),
        () => repo.restoreFormForTenant(user, "form-1"),
        () => repo.deleteFormForTenant(user, "form-1"),
      ];
      for (const write of writes) await expect(write()).rejects.toThrow("FORM_ADMIN_ONLY");
      expect(formTouches()).toHaveLength(0);
    });

    it("still lets a non-admin open a form", async () => {
      const { getFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(getFormForTenant(person("rep-1"), "form-1")).resolves.toMatchObject({ id: "form-1" });
    });

    it("allows a workspace admin and a platform admin", async () => {
      const repo = await import("@/lib/repositories/forms-postgres");
      const admin = person("admin-9", { isTenantAdmin: true });
      await expect(repo.createFormForTenant(admin, { name: "New form" })).resolves.toMatchObject({ id: "form-1" });
      await expect(repo.updateFormForTenant(admin, "form-1", { name: "A" })).resolves.toBeDefined();
      await expect(repo.archiveFormForTenant(admin, "form-1")).resolves.toBeDefined();
      await expect(repo.updateFormForTenant(person("ops-1", { isPlatformAdmin: true }), "form-1", { name: "B" })).resolves.toBeDefined();
    });
  });

  it("public form endpoint returns only the published public shape", async () => {
    queryOneMock.mockImplementation(async (sql: string) =>
      String(sql).includes('from "Form" where id')
        ? {
            id: "form-1", tenantId: "tenant-1", name: "Admissions", description: "Apply now",
            fields: [{ id: "f1", label: "Name", mapping: "lead.name" }],
            config: { placements: ["LEAD_DETAIL"], visibleUserIds: ["user-secret-3"], customCss: ".x{}", redirectUrl: "javascript:alert(1)", tabs: [{ id: "t1", label: "One" }] },
            isActive: true, submitButtonText: "Apply", successMessage: "Thanks", redirectUrl: "javascript:alert(1)", spamProtection: true,
            rateLimit: 10, duplicateAction: "UPDATE", defaultOwnerId: "user-secret-2", theme: "default",
            createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null,
            draft: { fields: [{ id: "f9", label: "Unreleased scholarship question" }], config: {} }, publishedVersion: 3, createdBy: "user-secret-1",
          }
        : null,
    );
    queryMock.mockResolvedValue([]);
    const { getPublicForm } = await import("@/lib/repositories/forms-postgres");
    const view: any = await getPublicForm("form-1");

    expect(Object.keys(view).sort()).toEqual(["config", "description", "id", "isActive", "name", "slug"]);
    const text = JSON.stringify(view);
    expect(text).not.toMatch(/Unreleased|user-secret|placements|visibleUserIds|rateLimit|duplicateAction|spamProtection|publishedVersion|createdBy|defaultOwnerId/);
    expect(view.config.fields).toEqual([{ id: "f1", label: "Name", mapping: "lead.name" }]);
    expect(view.config.tabs).toEqual([{ id: "t1", label: "One" }]);
    expect(view.config.customCss).toBe(".x{}");
    expect(view.config.submitButtonText).toBe("Apply");
    expect(view.config.redirectUrl).toBeNull();
    expect(typeof view.config.defaultPhoneCountry).toBe("string");
  });

  it("form submission CSV neutralises formula-looking text and escapes quotes", async () => {
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes("count(*)") ? { count: 1 } : null));
    queryMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes('from "FormSubmission"')) return [{ id: "s1", createdAt: "2026-01-01T00:00:00.000Z", status: "PROCESSED", spamScore: 0, data: { "lead.name": "=cmd" }, leadId: "lead-1" }];
      if (text.includes('from "Lead"')) return [{ id: "lead-1", name: '=HYPERLINK("x")', email: "a@b.in", status: "NEW" }];
      return [];
    });
    const { exportFormSubmissionsForTenant } = await import("@/lib/repositories/forms-postgres");
    const csv = await exportFormSubmissionsForTenant({ id: "admin-1", tenantId: "tenant-1" } as any, "form-1");
    const row = csv.split("\n")[1];
    expect(row).toContain(`"'=HYPERLINK(""x"")"`);
    expect(row).toContain(`"{""lead.name"":""=cmd""}"`);
  });

  describe("a question's pattern must be safe to run", () => {
    const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true };
    const badFields = [{ id: "pan", label: "PAN", type: "TEXT", validation: { pattern: "(a+)+" } }];
    const ROW = {
      id: "form-1", tenantId: "tenant-1", name: "Admissions", description: null, fields: [{ id: "f1", label: "Name" }], config: {}, isActive: true,
      submitButtonText: "Submit", successMessage: "Thanks", redirectUrl: null, spamProtection: true, rateLimit: 10, duplicateAction: "CREATE",
      theme: "default", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null, publishedVersion: 1, createdBy: "admin-1",
      draft: { fields: badFields, config: {} },
    };
    const formWrites = () => queryOneMock.mock.calls.filter((call) => /^update "Form" set (?!draft)/.test(String(call[0])));

    beforeEach(() => {
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('"Form"') ? ROW : null));
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);
    });

    it("refuses to save fields with an unsafe pattern, naming the question", async () => {
      const { updateFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(updateFormForTenant(admin, "form-1", { config: { fields: badFields } })).rejects.toMatchObject({
        message: "FORM_PATTERN_INVALID:PAN",
        userMessage: 'Pattern on "PAN": A repeated group can only hold plain characters: no repeat (*, +, ?, {n,m}) or choice (|) inside it.',
      });
      expect(formWrites()).toHaveLength(0);
    });

    it("refuses to publish a draft with one", async () => {
      const { publishFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(publishFormForTenant(admin, "form-1")).rejects.toThrow("FORM_PATTERN_INVALID:PAN");
    });

    it("still saves a draft while it's being typed (a draft is never public)", async () => {
      const { saveFormDraftForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(saveFormDraftForTenant(admin, "form-1", { fields: badFields, config: {} })).resolves.toBeDefined();
    });
  });

  describe("notification emails are not a setting yet", () => {
    const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true };
    const ROW = {
      id: "form-1", tenantId: "tenant-1", name: "Admissions", description: null, fields: [{ id: "f1", label: "Name" }],
      config: { notificationEmails: "kept@school.edu" }, isActive: true, submitButtonText: "Submit", successMessage: "Thanks",
      redirectUrl: null, spamProtection: true, rateLimit: 10, duplicateAction: "CREATE", theme: "default",
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null, draft: null, publishedVersion: 1, createdBy: "admin-1",
    };
    const writtenJson = (fragment: string) =>
      queryOneMock.mock.calls.filter((call) => String(call[0]).startsWith(fragment)).flatMap((call) => call[1]).filter((value: unknown) => typeof value === "string").join("\n");

    beforeEach(() => {
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('"Form"') ? ROW : null));
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);
    });

    it("a save ignores notificationEmails and keeps the stored value", async () => {
      const { updateFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await updateFormForTenant(admin, "form-1", { config: { notificationEmails: "attacker@evil.example", successMessage: "Hi" } });
      const written = writtenJson('update "Form"');
      expect(written).toContain("kept@school.edu");
      expect(written).not.toContain("attacker@evil.example");
    });

    it("a draft doesn't carry it either", async () => {
      const { saveFormDraftForTenant } = await import("@/lib/repositories/forms-postgres");
      await saveFormDraftForTenant(admin, "form-1", { fields: [{ id: "f1", label: "Name" }], config: { notificationEmails: "x@y.in", successMessage: "Hi" } });
      expect(writtenJson('update "Form" set draft')).not.toContain("x@y.in");
    });

    it("the builder no longer shows it", async () => {
      const { readFileSync } = await import("node:fs");
      expect(readFileSync(`${process.cwd()}/src/components/forms/form-editor.tsx`, "utf8")).not.toContain("notificationEmails");
    });
  });

  describe("a lead-status question offers only the workspace's statuses", () => {
    const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true };
    const rowWithStatusOptions = (options: unknown[]) => ({
      id: "form-1", tenantId: "tenant-1", name: "Admissions", description: null, fields: [], config: {}, isActive: true,
      submitButtonText: "Submit", successMessage: "Thanks", redirectUrl: null, spamProtection: true, rateLimit: 10, duplicateAction: "CREATE",
      theme: "default", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null, publishedVersion: 1, createdBy: "admin-1",
      draft: { fields: [{ id: "s", label: "Status", type: "SELECT", mapping: "lead.status", sourceModule: "lead", options }], config: {} },
    });
    const route = (options: unknown[]) => {
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('"Form"') ? rowWithStatusOptions(options) : null));
      queryMock.mockImplementation(async (sql: string) =>
        String(sql).includes('from "LeadStatusDefinition"') ? [{ key: "NEW" }, { key: "COUNSELLED" }, { key: "QUALIFIED" }] : [],
      );
      executeMock.mockResolvedValue(1);
    };

    it("refuses to publish an option that isn't one of them", async () => {
      route(["NEW", "ENQUIRY"]);
      const { publishFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(publishFormForTenant(admin, "form-1")).rejects.toThrow("FORM_STATUS_OPTION_UNKNOWN:ENQUIRY");
    });

    it("publishes workspace statuses, archived ones included (an old form can be republished)", async () => {
      route([{ value: "NEW", label: "New" }, { value: "COUNSELLED", label: "Counselled" }, "QUALIFIED"]);
      const { publishFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(publishFormForTenant(admin, "form-1")).resolves.toBeDefined();
    });
  });
});
