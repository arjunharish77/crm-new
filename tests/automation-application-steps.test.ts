import { describe, expect, it } from "vitest";
import { APPLICATION_FIELDS, NODE_TYPES, messageTokens, nodeAllowedForScope, summarizeAutomationChanges } from "@/app/dashboard/automations-v2/[id]/builder-shared";
import { TRIGGER_TYPES } from "@/components/automations/trigger-types";
import { usesCurrentValues } from "@/lib/server/automation-current-values";

const allowed = (scope: string) => NODE_TYPES.filter((node) => nodeAllowedForScope(node.type, scope)).map((node) => node.type);

describe("automations that an application starts", () => {
  it("offers five triggers", () => {
    expect(TRIGGER_TYPES.filter((trigger) => trigger.scope === "application").map((trigger) => trigger.value))
      .toEqual(["APPLICATION_CREATED", "APPLICATION_UPDATED", "APPLICATION_STAGE_CHANGED", "APPLICATION_DOCUMENT_UPLOADED", "APPLICATION_DOCUMENT_REVIEWED"]);
  });
  it("offers the application's own steps there and on a portal, with the steps for its lead and opportunity", () => {
    expect(allowed("application")).toEqual(expect.arrayContaining(["change_application_stage", "update_application", "send_email", "send_whatsapp_template", "create_task", "tag_lead", "change_stage"]));
    expect(allowed("application")).not.toContain("close_case");
    for (const scope of ["lead", "opportunity", "activity_lead", "task_lead", "case", "communication"]) for (const step of ["change_application_stage", "update_application"]) expect(allowed(scope)).not.toContain(step);
    expect(allowed("portal")).toEqual(expect.arrayContaining(["change_application_stage", "update_application", "update_lead", "change_stage"]));
  });
  it("offers the workspace's own fields of an application in messages", () => {
    const own = [{ key: "abc_id", label: "ABC id" }];
    for (const scope of ["application", "portal"]) expect(messageTokens(scope, own).map((row) => row.token)).toContain("{{application.customFields.abc_id}}");
    expect(messageTokens("lead", own).some((row) => row.token.includes("abc_id"))).toBe(false);
  });
  it("offers the application's details in messages only there", () => {
    expect(messageTokens("application").map((row) => row.token)).toContain("{{application.rejectionReason}}");
    expect(messageTokens("lead").some((row) => row.token.includes("application"))).toBe(false);
  });
  it("matches stages by name, so one automation covers every programme", () => {
    expect(APPLICATION_FIELDS.map((field) => field.key)).toEqual(expect.arrayContaining(["stageName", "fromStageName"]));
    expect(APPLICATION_FIELDS.some((field) => field.key === "stageId")).toBe(false);
  });
});

describe("use up-to-date details", () => {
  it("is off for an automation from before, on when saved so, and always on for applications", () => {
    expect(usesCurrentValues("LEAD", { config: {} })).toBe(false);
    expect(usesCurrentValues("LEAD", null)).toBe(false);
    expect(usesCurrentValues("LEAD", { config: { currentValues: true } })).toBe(true);
    expect(usesCurrentValues("APPLICATION", { config: {} })).toBe(true);
  });
  it("is named in the summary before publishing, and only itself", () => {
    const live = { name: "A", trigger: { type: "LEAD_CREATED" }, workflow: { config: { maxStepsPerRun: 100 }, nodes: [], edges: [] } };
    const draft = { ...live, workflow: { ...live.workflow, config: { maxStepsPerRun: 100, currentValues: true } } };
    expect(summarizeAutomationChanges(live, 1, draft)).toEqual(["Use up-to-date details: on"]);
    expect(summarizeAutomationChanges(draft, 1, live)).toEqual(["Use up-to-date details: off"]);
    expect(summarizeAutomationChanges(live, 1, { ...live, workflow: { ...live.workflow, config: { maxStepsPerRun: 50 } } })).toEqual(["Safety guards or exit conditions changed"]);
    expect(summarizeAutomationChanges(live, 1, live)).toEqual(["No changes from what runs now"]);
  });
});
