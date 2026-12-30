import { describe, expect, it } from "vitest";
import { messageTokens } from "@/app/dashboard/automations-v2/[id]/builder-shared";
import { TRIGGER_TYPES, triggerGroups, triggerLabel } from "@/components/automations/trigger-types";
import { abandonedHours, changedFieldsOf, isPortalTrigger, PORTAL_TRIGGERS, portalEventFits, portalFieldsOf, portalSettingKeys, portalSettingsOf } from "@/lib/automation-portal-triggers";
import { isPortalRecord, usesCurrentValues } from "@/lib/server/automation-current-values";
import { TRIGGER_NAMES } from "@/lib/server/mcp/automation-catalogue";
import { automationDraftsModule } from "@/mcp/modules/automation-drafts";

const facts = { portalId: "p1", formId: "f1", programId: "g1", feeId: "e1", name: "Admissions", formName: "Form", number: "7", link: "", submissionId: "s1", formState: "SUBMITTED" };

describe("the triggers of a portal", () => {
  it("stand in the builder's list in their own group, and an AI app can choose every one", () => {
    const groups = triggerGroups(TRIGGER_TYPES);
    expect(groups.find((group) => group.title === "Portal")!.triggers.map((trigger) => trigger.value)).toEqual(PORTAL_TRIGGERS.map((trigger) => trigger.value));
    expect(groups.flatMap((group) => group.triggers)).toHaveLength(TRIGGER_TYPES.length);
    for (const { value, label } of PORTAL_TRIGGERS) { expect(triggerLabel(value)).toBe(label); expect(TRIGGER_NAMES).toContain(value); }
    expect(TRIGGER_NAMES).toEqual(expect.arrayContaining(["APPLICATION_CREATED", "APPLICATION_UPDATED", "APPLICATION_STAGE_CHANGED"]));
    expect([isPortalTrigger("LEAD_CREATED"), isPortalTrigger(undefined)]).toEqual([false, false]);
  });
  it("start for any portal, form, fee and program unless one is chosen", () => {
    expect(portalEventFits({ type: "PORTAL_FEE_DUE" }, facts)).toBe(true);
    for (const key of ["portalId", "formId", "feeId", "programId"] as const) {
      expect(portalEventFits({ type: "PORTAL_FEE_DUE", [key]: facts[key] }, facts), key).toBe(true);
      expect(portalEventFits({ type: "PORTAL_FEE_DUE", [key]: "other" }, facts), key).toBe(false);
      expect(portalEventFits({ type: "PORTAL_FEE_DUE", [key]: "other" }, { ...facts, [key]: null }), key).toBe(false);
    }
    expect(portalEventFits({ type: "PORTAL_FEE_DUE" }, null)).toBe(false);
    // A setting of another trigger that stayed behind changes nothing.
    expect(portalEventFits({ type: "PORTAL_FORM_STARTED", feeId: "other", sentIn: "AGAIN" }, facts)).toBe(true);
  });
  it("tell the first time from again, and a part of a fee from all of it", () => {
    const sent = (sentIn: string | undefined, isAgain: boolean) => portalEventFits({ type: "PORTAL_FORM_SUBMITTED", sentIn }, { ...facts, isAgain });
    expect([sent(undefined, false), sent(undefined, true), sent("FIRST", false), sent("FIRST", true), sent("AGAIN", false), sent("AGAIN", true)]).toEqual([true, true, true, false, false, true]);
    const paid = (includePart: boolean, isPart: boolean) => portalEventFits({ type: "PORTAL_FEE_PAID", includePart }, { ...facts, isPart });
    expect([paid(false, false), paid(false, true), paid(true, true)]).toEqual([true, false, true]);
  });
  it("keep only their own settings when saved", () => {
    const all = { portalId: "p1", formId: "", feeId: "e1", programId: "g1", sentIn: "AGAIN", includePart: true, after: 5, afterUnit: "hours", opportunityTypeId: "x" };
    expect(portalSettingsOf("PORTAL_FORM_SUBMITTED", all)).toEqual({ portalId: "p1", programId: "g1", sentIn: "AGAIN" });
    expect(portalSettingsOf("PORTAL_FEE_PAID", all)).toEqual({ portalId: "p1", feeId: "e1", programId: "g1", includePart: true });
    expect(portalSettingsOf("PORTAL_FORM_ABANDONED", all)).toEqual({ portalId: "p1", programId: "g1", after: 5, afterUnit: "hours" });
    expect(portalSettingsOf("PORTAL_FORM_ABANDONED", {})).toEqual({ after: 3, afterUnit: "days" });
    expect(portalSettingsOf("LEAD_CREATED", all)).toEqual({});
    expect(portalSettingKeys("PORTAL_QUESTION_ASKED")).toEqual(["portalId", "formId", "programId"]);
  });
  it("count a form as left after the hours or days chosen, within bounds", () => {
    expect([abandonedHours({}), abandonedHours({ after: 2, afterUnit: "days" }), abandonedHours({ after: 6, afterUnit: "hours" }), abandonedHours({ after: 0, afterUnit: "hours" }), abandonedHours({ after: 9_999, afterUnit: "days" }), abandonedHours({ after: "x" })]).toEqual([72, 48, 6, 1, 2160, 24]);
  });
  it("offer only the details their events have, and never an answer or a reason", () => {
    const keys = (type: string) => portalFieldsOf(type).map((field) => field.key);
    expect(keys("PORTAL_FEE_DUE")).toEqual(expect.arrayContaining(["portal.feeName", "portal.amountDue", "portal.dueDate"]));
    expect(keys("PORTAL_FORM_STARTED").some((key) => /fee|amount|document/i.test(key))).toBe(false);
    expect(keys("PORTAL_DOCUMENT_REFUSED")).toContain("portal.documentName");
    for (const { value } of PORTAL_TRIGGERS) for (const { token } of messageTokens("portal", [], value)) expect(token).not.toMatch(/reason|answer|question/i);
    expect(messageTokens("portal", [], "PORTAL_FEE_DUE").map((row) => row.token)).toEqual(expect.arrayContaining(["{{portal.name}}", "{{portal.formName}}", "{{portal.number}}", "{{portal.link}}", "{{portal.feeName}}", "{{portal.amountDue}}", "{{portal.dueDate}}", "{{lead.name}}"]));
  });
  it("always read the details as they are now", () => {
    expect(isPortalRecord({ portal: facts })).toBe(true);
    expect(usesCurrentValues("LEAD", { config: {} }, { portal: facts })).toBe(true);
    expect(usesCurrentValues("LEAD", { config: {} }, { id: "l" })).toBe(false);
  });
});

describe("application changed", () => {
  it("knows the standard fields and the workspace's own, once each", () => {
    expect(changedFieldsOf({ changedFields: ["stageId", "stageId", "customFields.abc_id", "ownerId", "score", "customFields.", "customFields.a.b", 5] })).toEqual(["stageId", "customFields.abc_id", "ownerId"]);
    expect(changedFieldsOf({})).toEqual([]);
  });
});

describe("the AI apps' trigger settings", () => {
  const input = automationDraftsModule.tools.find((tool) => tool.name === "save_automation_draft")!.input;
  it("are taken as the builder has them, and nothing else is", () => {
    const save = (trigger: Record<string, unknown>) => input.safeParse({ name: "x", trigger, steps: [{ step: "stop" }] }).success;
    expect(save({ type: "APPLICATION_UPDATED", changedFields: ["stageId", "customFields.abc_id"] })).toBe(true);
    expect(save({ type: "PORTAL_FORM_ABANDONED", portalId: "p1", after: 12, afterUnit: "hours" })).toBe(true);
    expect(save({ type: "PORTAL_FORM_SUBMITTED", sentIn: "SOMETIMES" })).toBe(false);
    expect(save({ type: "PORTAL_FEE_PAID", isTest: true })).toBe(false);
  });
});
