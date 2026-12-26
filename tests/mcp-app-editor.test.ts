import { describe, expect, it } from "vitest";
import { McpAppError, readMcpAppDetails } from "@/lib/mcp/app-editor";
import { findAppForClientId, redirectAllowed } from "@/lib/mcp/app-rules";
import { MCP_ACCESS_OPTIONS, askedName, askedValue, outcomeWords, recordCountWords } from "@/lib/mcp/words";
import { auditSentenceText } from "@/lib/display/audit";

// What a Super Admin may save as an approved AI app, and the words of the AI apps screens.
const app = { name: "Good app", clientId: "https://ai.example.com/client.json", clientIdRule: "EXACT", redirectUris: ["https://ai.example.com/back"], loopback: false, addressRanges: [], isActive: true };

describe("an approved AI app", () => {
  it("takes the apps that come with the CRM as they are", () => {
    for (const ready of [
      { name: "Claude", clientId: "https://claude.ai/", clientIdRule: "UNDER", redirectUris: ["https://claude.ai/api/mcp/auth_callback"], loopback: false, addressRanges: ["160.79.104.0/21", "153.61.208.0/20"], isActive: true },
      { name: "Claude Code", clientId: "https://claude.ai/oauth/claude-code-client-metadata", clientIdRule: "EXACT", redirectUris: [], loopback: true, addressRanges: [], isActive: true },
      { name: "ChatGPT", clientId: "https://chatgpt.com/oauth/client.json", clientIdRule: "EXACT", redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"], loopback: false, addressRanges: [], isActive: true },
    ]) expect(readMcpAppDetails(ready)).toEqual(ready);
  });

  it("saves only what sign-in can match", () => {
    const saved = { id: "x", ...readMcpAppDetails({ ...app, name: "  Good   app ", redirectUris: [" https://ai.example.com/back ", "", "https://ai.example.com/back"], addressRanges: ["2001:4860::/32", "203.0.112.7"] }) };
    expect(saved).toMatchObject({ name: "Good app", redirectUris: ["https://ai.example.com/back"], addressRanges: ["2001:4860::/32", "203.0.112.7/32"] });
    expect(findAppForClientId([saved], app.clientId)?.id).toBe("x");
    expect(redirectAllowed(saved, "https://ai.example.com/back")).toBe(true);
  });

  it.each([
    ["not https", { clientId: "http://ai.example.com/client.json" }],
    ["a pattern in the host", { clientId: "https://*.example.com/client.json" }],
    ["a pattern in the path", { clientId: "https://ai.example.com/*" }],
    ["a whole website as one page", { clientId: "https://ai.example.com/" }],
    ["a port", { clientId: "https://ai.example.com:8443/c" }],
    ["a name before the host", { clientId: "https://user@ai.example.com/c" }],
    ["a path that moves up", { clientId: "https://ai.example.com/a/../c" }],
    ["escapes", { clientId: "https://ai.example.com/%2e%2e/c" }],
    ["a question mark", { clientId: "https://ai.example.com/c?x=1" }],
    ["capitals in the host", { clientId: "https://AI.example.com/c" }],
    ["this computer", { clientId: "https://localhost/c" }],
    ["a number address", { clientId: "https://203.0.112.7/c" }],
    ["shared hosting", { clientId: "https://github.io/", clientIdRule: "UNDER", redirectUris: ["https://github.io/back"] }],
    ["an ending such as com", { clientId: "https://com/", clientIdRule: "UNDER" }],
    ["everything under a page without a slash", { clientId: "https://ai.example.com/app", clientIdRule: "UNDER" }],
    ["another way to match", { clientIdRule: "ANY" }],
    ["a whole website that sends people elsewhere", { clientId: "https://ai.example.com/", clientIdRule: "UNDER", redirectUris: ["https://other.example.org/back"] }],
    ["a whole website that may use any program on a computer", { clientId: "https://ai.example.com/", clientIdRule: "UNDER", loopback: true }],
    ["nowhere to go back to", { redirectUris: [] }],
    ["going back without https", { redirectUris: ["http://ai.example.com/back"] }],
    ["going back to a pattern", { redirectUris: ["https://ai.example.com/*"] }],
    ["going back to a whole website", { redirectUris: ["https://ai.example.com/"] }],
    ["going back with a question mark", { redirectUris: ["https://ai.example.com/back?next=x"] }],
    ["going back to a script", { redirectUris: ["javascript:alert(1)"] }],
    ["eleven return addresses", { redirectUris: Array.from({ length: 11 }, (_, index) => `https://ai.example.com/back${index}`) }],
    ["the whole internet", { addressRanges: ["0.0.0.0/0"] }],
    ["the whole internet, version 6", { addressRanges: ["::/0"] }],
    ["a wide range", { addressRanges: ["160.0.0.0/8"] }],
    ["an office range", { addressRanges: ["10.1.0.0/16"] }],
    ["a computer's own address", { addressRanges: ["127.0.0.1"] }],
    ["a local range, version 6", { addressRanges: ["fe80::/64"] }],
    ["an office range written as version 6", { addressRanges: ["::ffff:10.0.0.0/120"] }],
    ["words for a range", { addressRanges: ["nonsense"] }],
    ["no name", { name: "" }],
    ["a name with a hidden character", { name: "Cl\u202Eaude" }],
    ["a name with markup", { name: "<b>Claude</b>" }],
    ["no choice of on or off", { isActive: "yes" }],
  ])("refuses %s", (_, change) => {
    expect(() => readMcpAppDetails({ ...app, ...change })).toThrow(McpAppError);
  });
});

describe("the words of the AI apps screens", () => {
  it("say what was asked for without a code or a name", () => {
    expect([askedName("createdFrom"), askedName("leadId"), askedName("recordType")]).toEqual(["Created from", "Lead", "Record type"]);
    expect([askedValue("(typed text)"), askedValue("0b7c5f0a-1111-4222-8333-444455556666"), askedValue(true), askedValue(["A_B", "A_B"])]).toEqual(["typed text (not kept)", "one chosen", "yes", "a b"]);
    expect([recordCountWords("LEAD", 1), recordCountWords("OPPORTUNITY", 2), recordCountWords("MIXED", 3), recordCountWords(null, 0)]).toEqual(["1 lead", "2 opportunities", "3 records", ""]);
    expect(outcomeWords("LIMIT").label).toBe("Limit reached");
    expect(MCP_ACCESS_OPTIONS.map((option) => option.label)).toEqual(["Off", "Read only", "Read and change"]);
  });

  it("read as sentences in the audit log", () => {
    const line = (action: string, entityType: string, recordName = "") => auditSentenceText("Asha", { action, entityType, entityId: "x", recordName });
    expect(line("CONNECT", "MCP_CONNECTION", "Claude")).toBe("Asha connected AI app Claude");
    expect(line("DISCONNECT", "MCP_CONNECTION", "Claude")).toBe("Asha disconnected AI app Claude");
    expect(line("UPDATE", "MCP_SETTINGS")).toBe("Asha changed AI app settings");
    expect(line("UPDATE", "MCP_ACCESS", "Ravi")).toBe("Asha changed AI app access Ravi");
    expect(line("EXPORT", "MCP_ACTIVITY")).toBe("Asha exported AI app activity");
  });
});
