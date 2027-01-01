import { describe, expect, it } from "vitest";
import { describeAutomationStep } from "@/lib/automation-run-errors";
import { HELD_CONTACT } from "@/lib/mcp/request-view";
import { isContactField } from "@/lib/server/mcp/contact-fields";
import { findTool, MCP_TOOLS } from "@/mcp/registry";
import { requestOf } from "@/mcp/types";

// What AI apps are told about the tools that change things (audit Jan 2027, SVC-10 and the annotation of SVC-11).
describe("everyday tools", () => {
  it("say when they replace values that are there", () => {
    const replacing = MCP_TOOLS.filter((tool) => tool.overwrites).map((tool) => tool.name);
    expect(replacing).toEqual(expect.arrayContaining(["create_lead", "update_lead", "update_opportunity", "move_opportunity_stage", "update_task", "log_call_outcome", "update_case", "update_application_fields", "move_application_stage"]));
    expect(MCP_TOOLS.filter((tool) => tool.overwrites && tool.level !== "everyday")).toEqual([]);
    expect(MCP_TOOLS.filter((tool) => tool.level === "everyday" && /^(?:update|change|edit|move)_/.test(tool.name) && !tool.overwrites).map((tool) => tool.name)).toEqual([]);
  });

  it("leave a changed phone or email to a person, and say so", () => {
    for (const name of ["update_lead", "update_opportunity", "update_application_fields"]) {
      const tool = findTool(name)!;
      expect(requestOf(tool), name).not.toBeNull();
      expect(tool.description, name).toMatch(/person'?s? confirm/);
    }
    expect(requestOf(findTool("add_note")!)).toBeNull();
  });

  it("can't ask for the CRM's own request", () => expect(findTool(HELD_CONTACT)).toBeNull());
});

describe("a field that holds a phone number or an address", () => {
  it("is known by its type, or by its name where it is text", () => {
    expect(isContactField({ key: "father", label: "Father", type: "PHONE" })).toBe(true);
    expect(isContactField({ key: "x", label: "Parent email", type: "TEXT" })).toBe(true);
    expect(isContactField({ key: "alternate_mobile", label: "Other", type: "NUMBER" })).toBe(true);
    expect(isContactField({ key: "email_opt_in", label: "Email opt in", type: "BOOLEAN" })).toBe(false);
    expect(isContactField({ key: "city", label: "City", type: "TEXT" })).toBe(false);
  });
});

describe("the run history", () => {
  it("says in words that a message waits, or was declined", () => {
    expect(describeAutomationStep({ type: "send_email", status: "WAITING", result: "Waiting for a person's confirm" })).toBe("Waiting for a person's confirm.");
    expect(describeAutomationStep({ type: "send_email", status: "DECLINED", result: "A person declined it" })).toBe("A person declined it.");
  });
});
