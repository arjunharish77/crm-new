import { describe, expect, it } from "vitest";
import { assertDemoPassword, assertSafeTarget, DEFAULT_DEMO_PASSWORD, DEMO_MODULES_OFF, DEMO_WORKSPACE, demoModuleSelection, demoPassword, isLocalDatabase, parseDemoArgs, SMOKE_WORKSPACE } from "../scripts/demo/config";

describe("demo workspace config", () => {
  it("has a fixed id and name, and a separate smoke workspace", () => {
    expect(DEMO_WORKSPACE).toEqual({ id: "7d3f6a2e-5b1c-4e8a-9f20-1a2b3c4d5e6f", name: "Unnati Demo University", emailDomain: "unnati-demo.example" });
    expect(SMOKE_WORKSPACE.id).not.toBe(DEMO_WORKSPACE.id);
    expect(SMOKE_WORKSPACE.emailDomain).toBe("unnati-demo-smoke.example");
  });
  it("parses flags and refuses unknown ones", () => {
    expect(parseDemoArgs([])).toEqual({ reset: false, confirmProduction: false, size: "full" });
    expect(parseDemoArgs(["--reset", "--confirm-production", "--size=small"])).toEqual({ reset: true, confirmProduction: true, size: "small" });
    expect(() => parseDemoArgs(["--rest"])).toThrow(/Unknown option --rest/);
    expect(() => parseDemoArgs(["--size=huge"])).toThrow(/--size must be full or small/);
  });
  it("needs --confirm-production for any non-local database", () => {
    expect(isLocalDatabase("postgresql://u:p@localhost:5432/crm")).toBe(true);
    expect(isLocalDatabase("postgresql://u:p@127.0.0.1/crm")).toBe(true);
    expect(isLocalDatabase("postgresql://u:p@db.internal:5432/crm")).toBe(false);
    const local = ["postgresql://a@localhost/x", "postgresql://b@127.0.0.1/x"];
    expect(() => assertSafeTarget(local, parseDemoArgs([]))).not.toThrow();
    const prod = ["postgresql://a@localhost/x", "postgresql://b@postgres:5432/crm"];
    expect(() => assertSafeTarget(prod, parseDemoArgs([]))).toThrow(/postgres.*--confirm-production/);
    expect(() => assertSafeTarget(prod, parseDemoArgs(["--confirm-production"]))).not.toThrow();
  });
  it("turns on every built module except Voice bots", () => {
    const selection = demoModuleSelection(["LEADS", "TELEPHONY", "SERVICE_DESK", "VOICE_BOT", "COUNSELING", "QUALITY_MANAGEMENT", "DEVOPS_OPS", "PRODUCT_CATALOG"]);
    expect(selection).toEqual({ LEADS: true, TELEPHONY: true, SERVICE_DESK: true, VOICE_BOT: false, COUNSELING: false, QUALITY_MANAGEMENT: false, DEVOPS_OPS: false, PRODUCT_CATALOG: true });
    expect(DEMO_MODULES_OFF).toContain("VOICE_BOT");
    expect(DEMO_MODULES_OFF).toContain("MCP");
  });
  it("uses DEMO_PASSWORD when set", () => {
    expect(demoPassword({})).toEqual({ password: DEFAULT_DEMO_PASSWORD, isDefault: true });
    expect(demoPassword({ DEMO_PASSWORD: "Another-Strong#1" })).toEqual({ password: "Another-Strong#1", isDefault: false });
  });
  it("throws for a non-local URL with the default password", () => {
    expect(() => assertDemoPassword(["postgresql://b@db.internal:5432/crm"], { isDefault: true })).toThrow(/Set DEMO_PASSWORD/);
  });
  it("passes for a non-local URL with an explicit password", () => {
    expect(() => assertDemoPassword(["postgresql://b@db.internal:5432/crm"], { isDefault: false })).not.toThrow();
  });
  it("passes for a local URL with the default password", () => {
    expect(() => assertDemoPassword(["postgresql://a@localhost:5432/crm", "postgresql://b@127.0.0.1/x"], { isDefault: true })).not.toThrow();
  });
});
