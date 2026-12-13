import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parsePlatformAlert } from "@/lib/server/platform-alert-contract";
const sample = () => ({ kind: "USAGE_LIMIT", source: { metric: "MONTHLY_MESSAGES", period: "2026-12", level: 80, occurrenceId: randomUUID() }, title: "Usage warning", message: "Your workspace has reached its warning threshold.", data: { event: "USAGE_LIMIT_WARNING", metric: "MONTHLY_MESSAGES", level: 80, limit: 20 } });
describe("internal platform-alert v1 payload", () => {
  it("accepts an exact usage source and data pair", () => { expect(parsePlatformAlert(sample()).kind).toBe("USAGE_LIMIT"); });
  it("accepts a trial expiry without inventing a callback/user identity", () => {
    expect(parsePlatformAlert({ kind: "MODULE_TRIAL", source: { moduleKey: "PARTNERS", event: "MODULE_TRIAL_EXPIRED", occurrenceId: randomUUID() }, title: "Trial ended", message: "Data is kept.", data: { event: "MODULE_TRIAL_EXPIRED", moduleKey: "PARTNERS", dependents: [] } }).kind).toBe("MODULE_TRIAL");
  });
  it.each([
    { tenantId: "foreign" }, { userId: "victim" }, { endpoint: "https://provider.invalid" }, { category: "UNKNOWN" },
    { title: "<script>bad()</script>" }, { message: "bad\u0000control" }, { message: "x".repeat(33 * 1024) },
    { source: { metric: "STORAGE", period: "current", level: 80, occurrenceId: randomUUID() } },
    { data: { event: "USAGE_LIMIT_REACHED", metric: "MONTHLY_MESSAGES", level: 80, limit: 20 } },
  ])("rejects routing, content, size or source mismatch %j", patch => {
    expect(() => parsePlatformAlert({ ...sample(), ...patch })).toThrow("INVALID_PLATFORM_ALERT");
  });
  it("never includes validation payload/secrets in its public error", () => {
    expect(() => parsePlatformAlert({ secret: "do-not-disclose" })).toThrow(/^INVALID_PLATFORM_ALERT$/);
  });
});
