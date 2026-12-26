import { describe, expect, it } from "vitest";
import { automationRouteError, isAutomationValidationError } from "@/lib/server/automation-route-errors";
import { AUTOMATION_NODE_TYPES } from "@/lib/repositories/automations-postgres";
import { stepVariables, WHATSAPP_STEP, whatsAppStepProblem } from "@/lib/whatsapp/automation-step";
import { NODE_TYPES, nodeAllowedForScope } from "@/app/dashboard/automations-v2/[id]/builder-shared";

const template = { status: "APPROVED", category: "UTILITY", components: [{ type: "BODY", text: "Hi {{1}}, about {{2}}" }] };
const filled = { templateId: "t", variables: { "body.1": { source: "lead.firstName" }, "body.2": { source: "text", value: "fees" } } };

describe("the automation step Send WhatsApp Template", () => {
  it("is known to the builder and the engine, for records that have a lead", () => {
    expect(AUTOMATION_NODE_TYPES.has(WHATSAPP_STEP)).toBe(true);
    expect(NODE_TYPES.some((item) => item.type === WHATSAPP_STEP)).toBe(true);
    expect(["lead", "opportunity", "task_lead", "case", "app_event"].map((scope) => nodeAllowedForScope(WHATSAPP_STEP, scope))).toEqual([true, true, true, false, false]);
  });
  it("needs a template that can be sent and something in every blank", () => {
    expect(whatsAppStepProblem({}, template)).toBe("TEMPLATE_REQUIRED");
    for (const other of [null, { ...template, status: "PAUSED" }, { ...template, isHidden: true }]) expect(whatsAppStepProblem(filled, other)).toBe("TEMPLATE_UNAVAILABLE");
    // W15: a login-code template is sent from an automation, and from nowhere else; the step supplies the code.
    expect(whatsAppStepProblem(filled, { ...template, category: "AUTHENTICATION" })).toBe("BLANKS_REQUIRED");
    expect(whatsAppStepProblem({ ...filled, variables: { code: { source: "lead.login_code" } } }, { ...template, category: "AUTHENTICATION" })).toBeNull();
    expect(whatsAppStepProblem({ ...filled, variables: { "body.1": { source: "lead.name" } } }, template)).toBe("BLANKS_REQUIRED");
    expect(whatsAppStepProblem({ ...filled, variables: { ...filled.variables, "body.2": { source: "text", value: "  " } } }, template)).toBe("BLANKS_REQUIRED");
    expect(whatsAppStepProblem(filled, template)).toBeNull();
  });
  it("reads only sources it knows from a saved workflow", () => {
    expect(stepVariables({ variables: { a: { source: "lead.course", value: "x" }, b: { source: "tenant.secret" }, c: null, d: { source: "text", value: 5 } } })).toEqual({ a: { source: "lead.course" }, d: { source: "text", value: "5" } });
    for (const variables of [undefined, [], "x"]) expect(stepVariables({ variables })).toEqual({});
  });
  it("says in words what to fix when publishing", async () => {
    const error = new Error("AUTOMATION_WHATSAPP_STEP_INVALID:BLANKS_REQUIRED");
    expect(isAutomationValidationError(error)).toBe(true);
    const response = automationRouteError(error, "x");
    expect([response.status, (await response.json()).message]).toEqual([400, "A WhatsApp step needs fixing: choose what fills every blank of the template."]);
  });
});
