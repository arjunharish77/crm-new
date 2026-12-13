import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkFormSubmission, checkFormValues, type FormLayout } from "@/lib/forms/form-schema";
import { strictPhoneCheck } from "@/lib/server/phone";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

describe("browser and server use one set of form rules (U04)", () => {
  it("the public renderer works out visibility, checks and payload with the shared module", () => {
    const source = read("src/components/forms/public-form-renderer.tsx");
    expect(source).toContain('from "@/lib/forms/form-schema"');
    expect(source).toMatch(/formVisibility\(/);
    expect(source).toMatch(/checkFormValues\(/);
    expect(source).toMatch(/formFieldKind\(/);
    expect(source).not.toMatch(/isFieldSelfVisible|isMissingRequiredValue|function normalizeOptions|matchesLogicRule\(/);
    // A server refusal is shown question by question.
    expect(source).toContain("body?.fieldErrors");
  });

  it("the contextual panel uses the same visibility and checks", () => {
    const source = read("src/components/forms/contextual-forms-panel.tsx");
    expect(source).toMatch(/formVisibility\(/);
    expect(source).toMatch(/checkFormValues\(/);
    expect(source).not.toContain("matchesLogicRule(");
  });

  it("what the browser sends after its own check passes the server's check unchanged", () => {
    const layout: FormLayout = {
      fields: [
        { id: "level", label: "Level", type: "RADIO", options: ["UG", "PG"], mapping: "lead.level" },
        { id: "stream", label: "Stream", type: "SELECT", options: ["Science"], required: true, logic: { action: "SHOW", fieldId: "level", operator: "equals", value: "UG" } },
        { id: "lab", label: "Lab slot", type: "TEXT", required: true, logic: { action: "SHOW", fieldId: "stream", operator: "equals", value: "Science" } },
        { id: "phone", label: "Phone", type: "PHONE", mapping: "lead.phone" },
      ],
    };
    // The browser still holds answers typed before Level changed to PG.
    const browser = checkFormValues(layout, { level: "PG", stream: "Science", lab: "", phone: "+91 98765 43210" });
    expect(browser.ok).toBe(true);
    const server = checkFormSubmission(layout, browser.answers, { phone: strictPhoneCheck });
    expect(server.ok).toBe(true);
    // The server only tidies the phone into its stored form; every other answer is unchanged.
    expect(server.answers).toEqual({ ...browser.answers, "lead.phone": "+919876543210" });
  });
});
