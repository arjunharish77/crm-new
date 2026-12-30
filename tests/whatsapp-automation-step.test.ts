import { describe, expect, it } from "vitest";
import { automationRouteError, isAutomationValidationError } from "@/lib/server/automation-route-errors";
import { AUTOMATION_NODE_TYPES } from "@/lib/repositories/automations-postgres";
import { PORTAL_BLANK_SOURCES, portalBlanksOf, stepVariables, WHATSAPP_STEP, whatsAppStepProblem, withPortalWords } from "@/lib/whatsapp/automation-step";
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
  it("takes the details of a portal, only those its trigger has", () => {
    const of = (trigger?: string) => portalBlanksOf(trigger).map((field) => field.source);
    expect(of("PORTAL_FEE_DUE")).toEqual(expect.arrayContaining(["portal.feeName", "portal.amountDue", "portal.dueDate", "portal.link", "portal.linkEnd"]));
    expect(of("PORTAL_DOCUMENT_REFUSED")).toContain("portal.documentName");
    expect(of("PORTAL_DOCUMENT_REFUSED")).not.toContain("portal.feeName");
    expect([of("LEAD_CREATED"), of()]).toEqual([[], []]);
    const step = (source: string) => ({ ...filled, variables: { ...filled.variables, "body.2": { source } } });
    expect(whatsAppStepProblem(step("portal.feeName"), template, "PORTAL_FEE_DUE")).toBeNull();
    for (const trigger of ["PORTAL_DOCUMENT_REFUSED", "LEAD_CREATED", undefined]) expect(whatsAppStepProblem(step("portal.feeName"), template, trigger), String(trigger)).toBe("PORTAL_DETAIL");
    // A source nobody offers isn't read at all, so its blank is empty.
    expect(whatsAppStepProblem(step("portal.secret"), template, "PORTAL_FEE_DUE")).toBe("BLANKS_REQUIRED");
  });
  it("fills them with what happened, or with the blank's own words when there is nothing", () => {
    const data = { templateId: "t", variables: { "body.1": { source: "lead.firstName", fallback: "there" }, "body.2": { source: "portal.feeName" }, "body.3": { source: "portal.dueDate", fallback: "soon" } } };
    expect(withPortalWords(data, { "portal.feeName": "Seat fee", "portal.dueDate": " " })).toEqual({ templateId: "t", variables: { "body.1": { source: "lead.firstName", fallback: "there" }, "body.2": { source: "text", value: "Seat fee" }, "body.3": { source: "text", value: "soon" } } });
    expect(new Set(PORTAL_BLANK_SOURCES).size).toBe(PORTAL_BLANK_SOURCES.length);
  });
  it("says in words what to fix when publishing", async () => {
    const error = new Error("AUTOMATION_WHATSAPP_STEP_INVALID:BLANKS_REQUIRED");
    expect(isAutomationValidationError(error)).toBe(true);
    const response = automationRouteError(error, "x");
    expect([response.status, (await response.json()).message]).toEqual([400, "A WhatsApp step needs fixing: choose what fills every blank of the template."]);
  });
});
