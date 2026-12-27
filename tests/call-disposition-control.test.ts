import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Call dispositions, 16 Dec 2026 (owner decisions): per-outcome field rules (hidden / shown / mandatory)
// with sub-outcomes of their own, added fields that can write into lead or opportunity fields, a
// "Call Disposition" activity for every outcome, and lead status / opportunity stage mapping behind one
// workspace switch.

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const leadsRepo = vi.hoisted(() => ({ getLeadForTenant: vi.fn(), updateLeadForTenant: vi.fn() }));
const opportunitiesRepo = vi.hoisted(() => ({ getOpportunityForTenant: vi.fn(), updateOpportunityForTenant: vi.fn() }));
const activitiesRepo = vi.hoisted(() => ({ createActivityForTenant: vi.fn(), ensureSystemActivityType: vi.fn() }));
const automations = vi.hoisted(() => ({ runAutomationsForEvent: vi.fn() }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/repositories/leads-postgres", () => leadsRepo);
vi.mock("@/lib/repositories/opportunities-postgres", () => opportunitiesRepo);
vi.mock("@/lib/repositories/activities-postgres", () => activitiesRepo);
vi.mock("@/lib/repositories/tasks-postgres", () => ({ createTaskForTenant: vi.fn().mockResolvedValue({ id: "task-1" }) }));
vi.mock("@/lib/repositories/automations-postgres", () => automations);
vi.mock("@/lib/server/call-queues", () => ({ removeCallFromQueue: vi.fn() }));
vi.mock("@/lib/server/call-campaigns", () => ({ recordCallCampaignAttemptOutcome: vi.fn(), assertCanLogCampaignMemberOutcome: vi.fn() }));
vi.mock("@/lib/server/call-log-access", () => ({ getCallLogForUser: vi.fn() }));
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
}));

import { dispositionFormFields, effectiveFieldModes, effectiveLeadStatus, effectiveOpportunityStage, normalizeDispositionValue, BUILT_IN_DISPOSITION_FIELDS } from "@/lib/call-disposition-fields";
import { DispositionInputError, logCallDispositionForTenant } from "@/lib/server/dispositions";

const user = { id: "user-1", tenantId: "tenant-a" };
const keys = ["interestLevel", "nextAction", "callbackAt", "reasonLost", "course", "notes"];

describe("field and mapping rules", () => {
  it("keeps the old behaviour for an outcome without settings", () => {
    const modes = effectiveFieldModes({ id: "o", requiredFields: ["reasonLost"] }, null, keys);
    expect(modes).toEqual({ interestLevel: "SHOWN", nextAction: "SHOWN", callbackAt: "SHOWN", reasonLost: "REQUIRED", course: "HIDDEN", notes: "SHOWN" });
  });

  it("uses the outcome's own settings; missing keys are hidden", () => {
    expect(effectiveFieldModes({ id: "o", fieldSettings: { course: "REQUIRED", notes: "SHOWN" } }, null, keys)).toMatchObject({ course: "REQUIRED", notes: "SHOWN", reasonLost: "HIDDEN" });
  });

  it("a sub-outcome uses its outcome's fields until it has its own", () => {
    const outcome = { id: "o", fieldSettings: { course: "REQUIRED" as const } };
    expect(effectiveFieldModes(outcome, { id: "s", parentOutcomeId: "o", fieldSettings: null }, keys).course).toBe("REQUIRED");
    expect(effectiveFieldModes(outcome, { id: "s", parentOutcomeId: "o", fieldSettings: { course: "HIDDEN" } }, keys).course).toBe("HIDDEN");
  });

  it("lead status: sub-outcome null = same as outcome, '' = don't change", () => {
    const outcome = { id: "o", leadStatusKey: "INTERESTED" };
    expect(effectiveLeadStatus(outcome, null)).toBe("INTERESTED");
    expect(effectiveLeadStatus(outcome, { id: "s", leadStatusKey: null })).toBe("INTERESTED");
    expect(effectiveLeadStatus(outcome, { id: "s", leadStatusKey: "" })).toBeNull();
    expect(effectiveLeadStatus(outcome, { id: "s", leadStatusKey: "QUALIFIED" })).toBe("QUALIFIED");
    expect(effectiveLeadStatus({ id: "o", leadStatusKey: "" }, null)).toBeNull();
  });

  it("opportunity stage is per type", () => {
    const outcome = { id: "o", opportunityStages: { mba: "stage-applied", bba: "" } };
    expect(effectiveOpportunityStage(outcome, null, "mba")).toBe("stage-applied");
    expect(effectiveOpportunityStage(outcome, null, "bba")).toBeNull();
    expect(effectiveOpportunityStage(outcome, { id: "s", opportunityStages: { mba: "stage-paid" } }, "mba")).toBe("stage-paid");
  });

  it("checks values by type", () => {
    const dropdown = { key: "course", label: "Course", type: "DROPDOWN" as const, options: ["MBA", "BBA"], builtIn: false };
    expect(normalizeDispositionValue(dropdown, "MBA")).toEqual({ value: "MBA" });
    expect(normalizeDispositionValue(dropdown, "PhD")).toEqual({ error: "Choose one of the options for Course." });
    expect(normalizeDispositionValue({ ...dropdown, type: "NUMBER" }, "12.5")).toEqual({ value: 12.5 });
    expect(normalizeDispositionValue({ ...dropdown, type: "MULTI_SELECT" }, ["MBA", "BBA", "MBA"])).toEqual({ value: ["MBA", "BBA"] });
    expect(normalizeDispositionValue({ ...dropdown, type: "BOOLEAN" }, false)).toEqual({ value: false });
    expect(normalizeDispositionValue({ ...dropdown, type: "DATE" }, "2026-12-31")).toEqual({ value: "2026-12-31" });
    expect(normalizeDispositionValue({ ...dropdown, type: "TEXT" }, "  ")).toEqual({ value: null });
  });

  it("lists the form fields: built-ins first, added ones, Notes last", () => {
    const fields = dispositionFormFields([{ key: "course", label: "Course", type: "TEXT", options: [], builtIn: false, order: 1 }]);
    expect(fields.map((field) => field.key)).toEqual(["interestLevel", "nextAction", "callbackAt", "reasonLost", "course", "notes"]);
    expect(BUILT_IN_DISPOSITION_FIELDS).toHaveLength(5);
  });
});

describe("logging a disposition", () => {
  let outcomes: Record<string, any>;
  let fields: any[];
  let mappingEnabled: boolean;
  let hasChildren: boolean;

  beforeEach(() => {
    outcomes = {
      interested: { id: "interested", groupId: "g", parentOutcomeId: null, name: "Interested", leadStatusKey: "INTERESTED", opportunityStages: { mba: "stage-applied" }, fieldSettings: { course: "REQUIRED", notes: "SHOWN", reasonLost: "HIDDEN" }, subOutcomeRequired: true },
      fees: { id: "fees", groupId: "g", parentOutcomeId: "interested", name: "Wants fee details", leadStatusKey: null, opportunityStages: null, fieldSettings: null },
    };
    fields = [{ id: "f1", key: "course", label: "Course", type: "DROPDOWN", options: ["MBA", "BBA"], targetEntity: "LEAD", targetField: "customFields.course", isActive: true, order: 1 }];
    mappingEnabled = true;
    hasChildren = true;
    dbMocks.query.mockReset().mockImplementation(async (sql: string) => (String(sql).includes('from "DispositionField"') ? fields : []));
    dbMocks.execute.mockReset().mockResolvedValue(1);
    dbMocks.queryOne.mockReset().mockImplementation(async (sql: string, values: unknown[]) => {
      const text = String(sql);
      if (text.includes('from "DispositionOutcome" where "tenantId" = $1 and id = $2')) return outcomes[String(values[1])] ?? null;
      if (text.includes('"parentOutcomeId" = $2')) return hasChildren ? { found: 1 } : null;
      if (text.includes('insert into "CallDisposition"')) return { id: "disposition-1" };
      if (text.includes('from "DispositionSettings"')) return { mappingEnabled };
      return null;
    });
    leadsRepo.getLeadForTenant.mockReset().mockResolvedValue({ id: "lead-1", name: "Asha" });
    leadsRepo.updateLeadForTenant.mockReset().mockResolvedValue({ id: "lead-1" });
    opportunitiesRepo.getOpportunityForTenant.mockReset().mockResolvedValue({ id: "opp-1", leadId: "lead-1", opportunityTypeId: "mba", stageId: "stage-new" });
    opportunitiesRepo.updateOpportunityForTenant.mockReset().mockResolvedValue({ id: "opp-1" });
    activitiesRepo.createActivityForTenant.mockReset().mockResolvedValue({ id: "activity-1" });
    activitiesRepo.ensureSystemActivityType.mockReset().mockResolvedValue("type-cd");
    automations.runAutomationsForEvent.mockReset().mockResolvedValue([]);
  });

  const insertValues = () => dbMocks.queryOne.mock.calls.find(([sql]) => String(sql).includes('insert into "CallDisposition"'))![1] as unknown[];

  it("refuses an outcome without its required sub-outcome", async () => {
    await expect(logCallDispositionForTenant(user, { dispositionOutcomeId: "interested", leadId: "lead-1" })).rejects.toThrow("DISPOSITION_SUB_OUTCOME_REQUIRED");
  });

  it("refuses a missing mandatory added field, and an option that isn't on the list", async () => {
    await expect(logCallDispositionForTenant(user, { dispositionOutcomeId: "fees", leadId: "lead-1" })).rejects.toMatchObject({ userMessage: "Course is required for this outcome." });
    await expect(logCallDispositionForTenant(user, { dispositionOutcomeId: "fees", leadId: "lead-1", fieldValues: { course: "PhD" } })).rejects.toBeInstanceOf(DispositionInputError);
  });

  it("saves only shown fields, records a Call Disposition activity, and updates the lead", async () => {
    const result: any = await logCallDispositionForTenant(user, { dispositionOutcomeId: "fees", leadId: "lead-1", reasonLost: "dropped (hidden here)", notes: "Asked about EMI", fieldValues: { course: "MBA" } });
    const values = insertValues();
    expect(values[7]).toBeNull(); // reasonLost is hidden for this outcome
    expect(values[11]).toBe("Asked about EMI");
    expect(JSON.parse(String(values[15]))).toEqual({ course: "MBA" });
    expect(activitiesRepo.ensureSystemActivityType).toHaveBeenCalledWith(user, "CALL_DISPOSITION");
    const activity = activitiesRepo.createActivityForTenant.mock.calls[0];
    expect(activity[1]).toMatchObject({ typeId: "type-cd", leadId: "lead-1" });
    expect(activity[1].notes).toContain("Outcome: Interested > Wants fee details");
    expect(activity[1].notes).toContain("Course: MBA");
    expect(activity[2]).toEqual({ system: true, linksChecked: true });
    // A system action (21 Dec 2026): the CRM's own actor, not limited by the agent's template or field rules.
    expect(leadsRepo.updateLeadForTenant).toHaveBeenCalledWith({ id: "user-1", tenantId: "tenant-a", changeSource: { kind: "SYSTEM", id: "disposition-1", label: "Call disposition" } }, "lead-1", { status: "INTERESTED", customFields: { course: "MBA" } });
    expect(result.mapping.lead).toBe("updated");
  });

  it("from an opportunity: moves its stage for its type and updates its lead", async () => {
    hasChildren = false;
    await logCallDispositionForTenant(user, { dispositionOutcomeId: "fees", opportunityId: "opp-1", fieldValues: { course: "BBA" } });
    const system = { id: "user-1", tenantId: "tenant-a", changeSource: { kind: "SYSTEM", id: "disposition-1", label: "Call disposition" } };
    expect(opportunitiesRepo.updateOpportunityForTenant).toHaveBeenCalledWith(system, "opp-1", { stageId: "stage-applied" });
    expect(leadsRepo.updateLeadForTenant).toHaveBeenCalledWith(system, "lead-1", { status: "INTERESTED", customFields: { course: "BBA" } });
    expect(activitiesRepo.createActivityForTenant.mock.calls[0][1]).toMatchObject({ leadId: "lead-1", opportunityId: "opp-1" });
  });

  it("with the workspace switch off, only records the outcome", async () => {
    mappingEnabled = false;
    const result: any = await logCallDispositionForTenant(user, { dispositionOutcomeId: "fees", leadId: "lead-1", fieldValues: { course: "MBA" } });
    expect(leadsRepo.updateLeadForTenant).not.toHaveBeenCalled();
    expect(opportunitiesRepo.updateOpportunityForTenant).not.toHaveBeenCalled();
    expect(result.mapping).toEqual({ lead: "off", opportunity: "off", notes: [] });
    expect(activitiesRepo.createActivityForTenant).toHaveBeenCalled();
  });

  it("a failed lead update never undoes the saved outcome", async () => {
    leadsRepo.updateLeadForTenant.mockRejectedValueOnce(new Error("LEAD_STATUS_UNKNOWN"));
    const result: any = await logCallDispositionForTenant(user, { dispositionOutcomeId: "fees", leadId: "lead-1", fieldValues: { course: "MBA" } });
    expect(result.id).toBe("disposition-1");
    expect(result.mapping.lead).toBe("skipped");
    expect(result.mapping.notes[0]).toContain("The lead wasn't updated");
  });
});

describe("wiring", () => {
  const read = (path: string) => readFileSync(path, "utf8");

  it("buttons say Disposition", () => {
    expect(read("src/app/dashboard/leads/[id]/page.tsx")).toContain('<PhoneCall className="size-4" />Disposition</Button>');
    expect(read("src/app/dashboard/opportunities/[id]/page.tsx")).toContain('<PhoneCall className="size-4" />Disposition</Button>');
    expect(read("src/components/telephony/log-call-outcome-dialog.tsx")).toContain('title="Disposition"');
  });

  it("the manual Call and Email types are gone and Call Disposition is a system type", () => {
    const activities = read("src/lib/repositories/activities-postgres.ts");
    expect(activities).not.toMatch(/name: "(Call|Email) \(logged manually\)"/);
    expect(activities).toContain('CALL_DISPOSITION: { name: "Call Disposition"');
    const migration = read("migrations/0206_call_disposition_control.sql");
    expect(migration).toContain("'CALL_DISPOSITION'");
    expect(migration).toContain("name in ('Call (logged manually)', 'Email (logged manually)')");
  });

  it("recent outcomes carry the lead and opportunity names", () => {
    // The names follow who may open the record (callOutcomeScope; scripts/linked-record-access-smoke.ts).
    expect(read("src/lib/server/dispositions.ts")).toContain('${scope.leadName} as "leadName", ${scope.opportunityTitle} as "opportunityTitle"');
  });
});

describe("review fixes (21 Dec 2026)", () => {
  const read = (path: string) => readFileSync(path, "utf8");

  it("an outcome's rules are checked before it is inserted", () => {
    const source = read("src/lib/server/dispositions.ts");
    const create = source.slice(source.indexOf("export async function createDispositionOutcomeForTenant"));
    expect(create.indexOf("const rules = await outcomeRuleColumns(tenantId, input);")).toBeLessThan(create.indexOf('insert into "DispositionOutcome"'));
  });

  it("added date-and-time answers are sent as an exact moment", () => {
    expect(read("src/components/telephony/log-call-outcome-dialog.tsx")).toContain('field.type === "DATETIME" ? workspaceDateTimeInputToIso(String(values[field.key]))');
  });

  it("click-to-call says 'can't be called back' only for a call-back", () => {
    expect(read("src/app/api/integrations/telephony/click-to-call/route.ts")).toContain('if (body?.callLogId && error instanceof Error');
  });

  it("an outcome reset to the old behaviour takes its mandatory fields", () => {
    expect(read("src/lib/server/dispositions.ts")).toContain('if ("requiredFields" in input && !(input.fieldSettings && typeof input.fieldSettings === "object"))');
  });
});
