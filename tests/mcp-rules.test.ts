import { createHash } from "crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findAppForClientId, redirectAllowed, type McpAppRow } from "@/lib/mcp/app-rules";
import { effectiveMcpLimits, MCP_DEFAULT_LIMITS } from "@/lib/mcp/limits";
import { isEntitlementStatusOn, isModuleOnByDefault } from "@/lib/module-availability";
import { describeChangeSource, isSystemSource, userIdForWrite } from "@/lib/change-source";
import { isAddressOfApp } from "@/lib/server/mcp/apps";
import { cleanAsked } from "@/lib/server/mcp/activity";
import { isMcpAddress, mcpAddress, mcpResourceMetadataAddress } from "@/lib/server/mcp/address";
import { fingerprintOf, newMcpSecret, verifierMatches } from "@/lib/server/mcp/secrets";

const app = (row: Partial<McpAppRow>): McpAppRow => ({ id: "x", name: "X", clientId: "https://x.test/client.json", clientIdRule: "EXACT", redirectUris: [], loopback: false, addressRanges: [], isActive: true, ...row });
const claude = app({ id: "claude", clientId: "https://claude.ai/", clientIdRule: "UNDER", redirectUris: ["https://claude.ai/api/mcp/auth_callback"], addressRanges: ["160.79.104.0/21"] });
const claudeCode = app({ id: "claude-code", clientId: "https://claude.ai/oauth/claude-code-client-metadata", loopback: true });
const chatgpt = app({ id: "chatgpt", clientId: "https://chatgpt.com/oauth/client.json", redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"] });
const apps = [claude, claudeCode, chatgpt];

describe("approved AI apps", () => {
  it("recognises an app by the identity address its maker publishes", () => {
    expect(findAppForClientId(apps, "https://chatgpt.com/oauth/client.json")?.id).toBe("chatgpt");
    expect(findAppForClientId(apps, "https://claude.ai/oauth/claude-code-client-metadata")?.id).toBe("claude-code");
    expect(findAppForClientId(apps, "https://claude.ai/oauth/any-other")?.id).toBe("claude");
  });
  it("refuses look-alikes", () => {
    for (const id of ["https://claude.ai.evil.test/x", "https://evil.test/https://claude.ai/", "https://claude.ai@evil.test/x", "http://claude.ai/x", "https://claude.ai:8443/x", "https://claude.ai/../x",
      "https://claude.ai/x?y=1", "https://claude.ai/x#y", "https://CLAUDE.ai/x", "https://claude.ai\\@evil.test/", "https://chatgpt.com/oauth/client.json/", "https://chatgpt.com/oauth/other.json", "", null, 5]) {
      expect(findAppForClientId(apps, id), String(id)).toBeNull();
    }
  });
  it("doesn't find an app that was switched off", () => {
    expect(findAppForClientId([{ ...chatgpt, isActive: false }], chatgpt.clientId)).toBeNull();
  });
  it("sends people back only to an approved address", () => {
    expect(redirectAllowed(claude, "https://claude.ai/api/mcp/auth_callback")).toBe(true);
    for (const uri of ["https://claude.ai/api/mcp/auth_callback/", "https://claude.ai/api/mcp/auth_callback?x=1", "https://evil.test/", "http://localhost/callback", null]) expect(redirectAllowed(claude, uri), String(uri)).toBe(false);
  });
  it("lets an app on the person's own computer use any port, and nothing else", () => {
    for (const uri of ["http://localhost/callback", "http://localhost:51234/callback", "http://127.0.0.1:8080/callback"]) expect(redirectAllowed(claudeCode, uri), uri).toBe(true);
    for (const uri of ["http://localhost:0/callback", "http://localhost:99999/callback", "http://localhost:80/other", "https://localhost/callback", "http://localhost.evil.test/callback", "http://127.0.0.1:80@evil.test/callback", "http://localhost:80/callback?x", "http://localhost:80/callback\n"]) expect(redirectAllowed(claudeCode, uri), uri).toBe(false);
  });
  it("knows a maker's own addresses, and an empty list allows none", () => {
    expect(isAddressOfApp(claude, "160.79.104.10")).toBe(true);
    expect(isAddressOfApp(claude, "160.79.112.1")).toBe(false);
    expect(isAddressOfApp(claude, null)).toBe(false);
    expect(isAddressOfApp(chatgpt, "160.79.104.10")).toBe(false);
  });
});

describe("secrets", () => {
  it("keeps only a fingerprint, and accepts each secret only for its own purpose", () => {
    const pass = newMcpSecret("access");
    expect(pass.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(pass.value).not.toContain(pass.hash);
    expect(fingerprintOf("access", pass.value)).toBe(pass.hash);
    for (const kind of ["renew", "code", "agent"] as const) expect(fingerprintOf(kind, pass.value)).toBeNull();
    for (const bad of [`${pass.value}x`, pass.value.slice(0, -1), "", null, {}, `${pass.value}\n`]) expect(fingerprintOf("access", bad)).toBeNull();
  });
  it("checks the PKCE verifier", () => {
    const verifier = "a".repeat(43);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    expect(verifierMatches(verifier, challenge)).toBe(true);
    for (const bad of ["b".repeat(43), "a".repeat(42), "a".repeat(129), "", null, challenge]) expect(verifierMatches(bad, challenge)).toBe(false);
  });
});

describe("the MCP address", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("is the only address a pass works at", () => {
    vi.stubEnv("MCP_PUBLIC_URL", "https://api.crm.test/mcp");
    expect(mcpAddress()).toBe("https://api.crm.test/mcp");
    expect(mcpResourceMetadataAddress()).toBe("https://api.crm.test/.well-known/oauth-protected-resource/mcp");
    for (const good of ["https://api.crm.test/mcp", "https://api.crm.test/mcp/", "https://API.crm.test/mcp"]) expect(isMcpAddress(good), good).toBe(true);
    for (const bad of ["https://api.crm.test/", "https://api.crm.test/mcp/x", "http://api.crm.test/mcp", "https://other.test/mcp", "https://api.crm.test/mcp?x=1", "", null]) expect(isMcpAddress(bad), String(bad)).toBe(false);
  });
});

describe("limits", () => {
  it("uses the person's number, then the workspace's, then the usual one", () => {
    expect(effectiveMcpLimits("PERSON", {})).toEqual(MCP_DEFAULT_LIMITS.PERSON);
    expect(effectiveMcpLimits("AGENT", {}).recordsPerDay).toBe(5_000);
    const limits = effectiveMcpLimits("PERSON", { workspace: { PERSON: { recordsPerDay: 500, changesPerDay: 0 } }, own: { recordsPerDay: 900 } });
    expect(limits).toMatchObject({ recordsPerDay: 900, changesPerDay: 0, requestsPerMinute: 60 });
  });
  it("never goes above the platform's ceiling, whatever is stored", () => {
    expect(effectiveMcpLimits("PERSON", { ceilings: { recordsPerDay: 100 }, own: { recordsPerDay: 1e9 } }).recordsPerDay).toBe(100);
    expect(effectiveMcpLimits("PERSON", { own: { recordsPerDay: -1, requestsPerMinute: "many", bulkRecords: 1.5 } })).toEqual(MCP_DEFAULT_LIMITS.PERSON);
  });
});

describe("the log", () => {
  it("keeps names of filters, ids, dates and choices, and never what was typed", () => {
    const id = "3f2b8f2e-1111-4222-8333-444455556666";
    expect(cleanAsked({ search: "Priya", phone: 9876543210, owner: id, from: "2026-12-01", open: true, status: "CONTACTED", limit: 25, extra: { a: 1 } }, ["status"]))
      .toEqual({ search: "(typed text)", phone: "(value)", owner: id, from: "2026-12-01", open: true, status: "CONTACTED", limit: 25, extra: "(value)" });
    expect(cleanAsked({ status: ["NEW", "someone@example.test", "+91 98765 43210"] }, ["status"])).toEqual({ status: ["NEW", "(typed text)", "(typed text)"] });
    expect(cleanAsked({ "bad name": 1 })).toEqual({});
  });
});

describe("the module and the history", () => {
  it("is off without a row, and a trial ends on time", () => {
    expect(isModuleOnByDefault("MCP")).toBe(false);
    expect(isEntitlementStatusOn("MCP", null)).toBe(false);
    expect(isEntitlementStatusOn("MCP", "TRIAL", new Date(Date.now() - 1000))).toBe(false);
    expect(isEntitlementStatusOn("MCP", "TRIAL", new Date(Date.now() + 60_000))).toBe(true);
  });
  it("names the person and the app, or the agent", () => {
    const byApp = { kind: "AI_APP" as const, id: "claude", label: "Claude" };
    const byAgent = { kind: "AI_AGENT" as const, id: "a1", label: "Follow-up helper" };
    expect(describeChangeSource(byApp, { name: "Asha" })).toMatchObject({ text: "Asha (with Claude)", isPerson: true });
    expect(describeChangeSource(byAgent, { name: "Asha" })).toMatchObject({ text: "AI agent: Follow-up helper", isPerson: false });
    expect(userIdForWrite({ id: "u1", changeSource: byApp })).toBe("u1");
    expect(isSystemSource(byAgent)).toBe(true);
  });
});
