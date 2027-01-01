import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { checkInput } from "@/lib/server/check-input";
import { serverError } from "@/lib/server/http";
import { explain } from "@/lib/server/mcp/explain";
import { UserError } from "@/lib/user-error";

// CQ-05 (audit of January 2027): a refusal because of what somebody typed was thrown as `new Error("SOME_CODE")` and
// reached the person as a bare 500. It is a UserError now: its sentence is written once, where the rule is.
beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => undefined); });

describe("a UserError is answered by serverError", () => {
  it("as it was written, with its stable code, and never logged as a fault", async () => {
    const response = serverError("Failed to save", new UserError("NAME_MISSING", "Give it a name."));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", errorCode: "NAME_MISSING", message: "Give it a name." });
    expect(console.error).not.toHaveBeenCalled();
  });
  it("with its own status and the words beside each field", async () => {
    const response = serverError("Failed to save", new UserError("TAKEN", "This name is taken.", 409, { name: "Choose another name." }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", errorCode: "TAKEN", message: "This name is taken.", fieldErrors: { name: "Choose another name." } });
  });
  it("and its code never meets the rules for other errors", async () => {
    // FORBIDDEN and *_NOT_FOUND have their own answers when they are an error's message: a UserError keeps its own.
    expect(await serverError("Failed", new UserError("THING_NOT_FOUND", "Choose another thing.", 404)).json()).toMatchObject({ message: "Choose another thing." });
  });
  it("in an AI app too", () => {
    expect(explain(new UserError("A", "Give it a name."))).toEqual({ outcome: "INVALID", text: "Give it a name." });
    expect(explain(new UserError("A", "Not for you.", 403))).toEqual({ outcome: "REFUSED", text: "Not for you." });
    expect(explain(new UserError("A", "It is gone.", 404))).toEqual({ outcome: "NOT_FOUND", text: "It is gone." });
  });
});

describe("checkInput says what is wrong in a plain sentence", () => {
  const schema = z.object({
    firstName: z.string().trim().min(1).max(10), email: z.email().optional(), age: z.number().int().min(1).max(120).optional(),
    priority: z.enum(["LOW", "HIGH"]).optional(), tags: z.array(z.string()).max(2).optional(), own: z.string().regex(/^a/, { error: "Start it with an a." }).optional(),
    rows: z.array(z.object({ amount: z.number() })).optional(),
  }).strict();
  const wrong = (value: unknown, labels?: Record<string, string>) => {
    try { checkInput(schema, value, labels); } catch (error) { if (error instanceof UserError) return error; throw error; }
    throw new Error("it was let through");
  };
  it("gives the cleaned value back", () => { expect(checkInput(schema, { firstName: " Asha " })).toEqual({ firstName: "Asha" }); });
  it.each([
    [{}, "First name is missing.", "firstName"],
    [{ firstName: "  " }, "First name is missing.", "firstName"],
    [{ firstName: null }, "First name is missing.", "firstName"],
    [{ firstName: 5 }, "First name must be text.", "firstName"],
    [{ firstName: "x".repeat(11) }, "First name can have at most 10 characters.", "firstName"],
    [{ firstName: "A", email: "nobody" }, "Email isn't a valid email address.", "email"],
    [{ firstName: "A", age: "5" }, "Age must be a number.", "age"],
    [{ firstName: "A", age: 1.5 }, "Age must be a whole number.", "age"],
    [{ firstName: "A", age: 0 }, "Age must be at least 1.", "age"],
    [{ firstName: "A", age: 121 }, "Age can be at most 120.", "age"],
    [{ firstName: "A", priority: "SOON" }, "Priority must be one of: LOW, HIGH.", "priority"],
    [{ firstName: "A", tags: ["a", "b", "c"] }, "Tags can have at most 2 entries.", "tags"],
    [{ firstName: "A", own: "b" }, "Start it with an a.", "own"],
    [{ firstName: "A", rows: [{ amount: 1 }, {}] }, "Amount is missing.", "rows.1.amount"],
    [{ firstName: "A", colour: "red" }, "\"colour\" isn't a field here.", "colour"],
  ])("%j", (value, sentence, field) => {
    const error = wrong(value);
    expect([error.code, error.status, error.message]).toEqual(["INVALID_INPUT", 400, sentence]);
    expect(error.fieldErrors).toEqual({ [field]: sentence });
  });
  it("names up to three fields, and uses the label of the screen", () => {
    expect(wrong({ email: "x" }, { firstName: "Student's name" }).message).toBe("Student's name is missing. Email isn't a valid email address.");
  });
  it("says so when nothing came at all", () => {
    expect(wrong(null).message).toBe("Nothing was sent. Try again.");
    expect(checkInput(z.string().nullable(), null)).toBeNull();
  });
});

// Every code of the audit's list that was turned into a UserError, with its file.
const TURNED: Record<string, string[]> = {
  "src/lib/repositories/marketplace-postgres.ts": ["APP_ACTION_KEY_AND_NAME_REQUIRED", "APP_REPORT_KEY_AND_NAME_REQUIRED", "APP_REPORT_ACCESS_NOT_GRANTED"],
  "src/lib/repositories/opportunities-postgres.ts": ["BULK_LIMIT_EXCEEDED"],
  "src/lib/repositories/case-inbound-postgres.ts": ["CASE_INBOUND_ADDRESS_REQUIRED"],
  "src/lib/repositories/case-macros-postgres.ts": ["CASE_MACRO_NAME_REQUIRED", "CASE_MACRO_BODY_REQUIRED"],
  "src/lib/repositories/cases-postgres.ts": ["CASE_TYPE_NAME_REQUIRED", "CASE_STATUS_NAME_REQUIRED", "CASE_PRIORITY_NAME_REQUIRED", "CASE_QUEUE_NAME_REQUIRED", "CASE_SLA_POLICY_NAME_REQUIRED"],
  "src/lib/repositories/knowledge-base-postgres.ts": ["KB_ARTICLE_TITLE_AND_BODY_REQUIRED"],
  "src/lib/repositories/task-playbooks-postgres.ts": ["LEAD_OR_OPPORTUNITY_REQUIRED", "PLAYBOOK_NAME_REQUIRED"],
  "src/lib/repositories/reports-dashboards-postgres.ts": ["REPORT_NAME_REQUIRED", "REPORT_MODULE_REQUIRED"],
  "src/lib/server/ai-assistant.ts": ["AI_PROMPT_TEMPLATE_KEY_REQUIRED"],
  "src/lib/server/calculated-metrics.ts": ["CALCULATED_METRIC_NAME_REQUIRED"],
  "src/lib/server/communications.ts": ["RECIPIENT_REQUIRED", "PROVIDER_NAME_REQUIRED", "SENDER_IDENTITY_NAME_REQUIRED", "CONSENT_ENTITY_REQUIRED", "TEMPLATE_NAME_BODY_REQUIRED", "SNIPPET_KEY_BODY_REQUIRED", "TEMPLATE_CHANNEL_MISMATCH", "COMMUNICATION_EVENT_ENTITY_REQUIRED"],
  "src/lib/server/crm.ts": ["IMPORT_TEMPLATE_NAME_REQUIRED", "WEBHOOK_NAME_URL_REQUIRED"],
  "src/lib/server/exports.ts": ["EXPORT_TEMPLATE_NAME_REQUIRED", "FIELD_KEY_REQUIRED"],
  "src/lib/server/marketing-communications.ts": ["CAMPAIGN_NAME_REQUIRED"],
  "src/lib/server/marketing-cost.ts": ["COST_ENTRY_AMOUNT_REQUIRED"],
  "src/lib/server/metrics.ts": ["METRIC_NAME_REQUIRED"],
  "src/lib/server/next-best-action.ts": ["NBA_RECOMMENDATION_NOT_PENDING_APPROVAL"],
  "src/lib/server/partner-change-requests.ts": ["PARTNER_CHANGE_REQUEST_NOT_PENDING"],
  "src/lib/server/report-annotations.ts": ["ANNOTATION_LABEL_REQUIRED", "ANNOTATION_DATE_REQUIRED"],
};
describe("the input problems of the audit's list carry their sentence", () => {
  for (const [file, codes] of Object.entries(TURNED)) {
    const source = readFileSync(file, "utf8");
    it.each(codes)(`${file}: %s`, (code) => {
      expect(source.includes(`new Error("${code}")`)).toBe(false);
      const sentences = [...source.matchAll(new RegExp(`new UserError\\("${code}", (?:"([^"]+)"|\`([^\`]+)\`)`, "g"))].map((match) => match[1] ?? match[2]);
      expect(sentences.length).toBeGreaterThan(0);
      for (const sentence of sentences) {
        expect(sentence).toMatch(/^[A-Z].*\.$/);
        // Words some routes look for in any error's text, to answer it in their own way.
        expect(sentence).not.toMatch(/required|unsupported|not found|not visible|group-by|first step|definition|invalid|no governance/i);
      }
    });
  }
});
