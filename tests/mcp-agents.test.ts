import { describe, expect, it } from "vitest";
import { z } from "zod";
import { agentRecordsWords, agentState } from "@/lib/mcp/agents";
import { readRanges } from "@/lib/server/mcp/daily";
import { filtersInput, meansCaller, personId } from "@/mcp/inputs";
import { MCP_PROMPTS, MCP_TOOLS } from "@/mcp/registry";

describe("AI agents", () => {
  const now = Date.parse("2026-12-26T10:00:00Z");
  const agent = (more = {}) => ({ isActive: true, expiresAt: "2027-03-01T00:00:00Z", responsibleOk: true, scopeOk: true, templateOk: true, ...more });

  it("says why an agent doesn't work, the off button first", () => {
    expect(agentState(agent(), now)).toBe("WORKING");
    expect(agentState(agent({ expiresAt: "2026-12-30T00:00:00Z" }), now)).toBe("ENDING");
    expect(agentState(agent({ expiresAt: "2026-12-26T10:00:00Z" }), now)).toBe("ENDED");
    expect(agentState(agent({ responsibleOk: false }), now)).toBe("PERSON_GONE");
    expect(agentState(agent({ scopeOk: false }), now)).toBe("PERSON_GONE");
    expect(agentState(agent({ templateOk: false }), now)).toBe("TEMPLATE_GONE");
    expect(agentState(agent({ isActive: false, templateOk: false }), now)).toBe("OFF");
  });

  it("names whose records it uses", () => {
    expect(agentRecordsWords("ALL", "Asha")).toBe("All records");
    expect(agentRecordsWords("TEAM", "Asha")).toBe("Records of Asha's team");
    expect(agentRecordsWords("OWN", null)).toBe("Records of one person");
  });

  it("knows every input that means the caller, however the field is declared", () => {
    const input = z.strictObject({ search: z.string().optional(), a: personId, b: personId.optional(), c: personId.optional().describe("other words"), ...filtersInput });
    for (const name of ["a", "b", "c"]) expect(meansCaller(input, { [name]: "me" })).toBe(true);
    expect(meansCaller(input, { a: "someone", search: "me" })).toBe(false);
    expect(meansCaller(input, { filters: [{ field: "ownerId", operator: "equals", value: "@me" }] })).toBe(true);
    expect(meansCaller(input, { filters: [{ field: "ownerId", operator: "in", value: ["u1", "@myteam"] }] })).toBe(true);
    expect(meansCaller(input, { filters: [{ field: "name", operator: "equals", value: "me" }] })).toBe(false);
  });

  it("offers agents no tool that means a person's own day, views or calls, and no export", () => {
    const forAgents = MCP_TOOLS.filter((tool) => tool.callers.includes("AGENT")).map((tool) => tool.name);
    for (const name of ["my_day", "my_todo", "list_views", "open_view_tab", "get_dashboard_numbers", "start_call", "export_records"]) expect(forAgents).not.toContain(name);
  });
});

describe("guided prompts", () => {
  it("name tools that exist and that every caller they are for may have", () => {
    expect(new Set(MCP_PROMPTS.map((prompt) => prompt.name)).size).toBe(MCP_PROMPTS.length);
    for (const prompt of MCP_PROMPTS) for (const name of prompt.tools) {
      const tool = MCP_TOOLS.find((entry) => entry.name === name);
      expect(tool, `${prompt.name}: ${name}`).toBeTruthy();
      for (const caller of prompt.callers) expect(tool!.callers, `${prompt.name}: ${name}`).toContain(caller);
    }
  });
});

describe("the addresses an AI company publishes", () => {
  it("reads both shapes ChatGPT's lists have", () => {
    expect(readRanges({ prefixes: [{ ipv4Prefix: "100.31.168.162/32" }, { ipv4Prefix: "104.192.219.204/30" }, { ipv6Prefix: "2606:4700::/32" }] })).toEqual(["100.31.168.162/32", "104.192.219.204/30", "2606:4700::/32"]);
    expect(readRanges({ client_ip_ranges: ["12.105.90.64/27", "12.105.90.64/27"] })).toEqual(["12.105.90.64/27"]);
  });

  it("takes nothing from a list that is empty, unknown, broken or far too wide", () => {
    for (const body of [null, {}, [], "x", { prefixes: [] }, { client_ip_ranges: ["0.0.0.0/0"] }, { client_ip_ranges: ["10.0.0.0/8"] }, { client_ip_ranges: ["::/0"] }, { client_ip_ranges: ["12.105.90.64/27", "nonsense"] }, { prefixes: [{}] }])
      expect(readRanges(body)).toBeNull();
  });
});
