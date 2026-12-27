import { describe, expect, it } from "vitest";
import {
  auditMetadataFor,
  describeChangeSource,
  isSystemSource,
  messageProviderSource,
  normalizeStoredSource,
  telephonySource,
  userIdForWrite,
} from "@/lib/change-source";

const priya = { name: "Priya Nair", email: "priya@example.com" };

describe("describeChangeSource", () => {
  it("names the person when no system made the change", () => {
    expect(describeChangeSource(null, priya)).toEqual({ text: "Priya Nair", href: null, kind: "USER", isPerson: true });
    expect(describeChangeSource({ kind: "USER" }, { name: null, email: "x@y.z" }).text).toBe("No name");
    expect(describeChangeSource(null, null).text).toBe("Unknown user");
  });

  it("names the specific source and links to it", () => {
    expect(describeChangeSource({ kind: "AUTOMATION", id: "a1", label: "Welcome flow" }, priya)).toEqual({
      text: "Automation: Welcome flow", href: "/dashboard/automations-v2/a1", kind: "AUTOMATION", isPerson: false,
    });
    expect(describeChangeSource({ kind: "WEB_FORM", id: "f1", label: "Admissions enquiry" }, priya).text).toBe("Web form: Admissions enquiry");
    expect(describeChangeSource({ kind: "WEB_FORM", id: "f1", label: "Admissions enquiry" }, priya).href).toBe("/dashboard/forms/f1");
    expect(describeChangeSource({ kind: "CAMPAIGN", id: "c1", label: "Diwali" }, priya).href).toBe("/dashboard/marketing/campaigns/c1");
    expect(describeChangeSource({ kind: "JOURNEY", id: "j1", label: "Nurture" }, priya).text).toBe("Journey: Nurture");
    expect(describeChangeSource({ kind: "IMPORT", id: "i1", label: "march.csv" }, priya).text).toBe("Import: march.csv");
    expect(describeChangeSource({ kind: "VOICE_BOT", botId: "b1", label: "Aarti" }, priya)).toMatchObject({ text: "Voice bot: Aarti", href: "/dashboard/voice-bots/b1" });
    expect(describeChangeSource(telephonySource("plivo", "update"), priya).text).toBe("Plivo (call update)");
    expect(describeChangeSource(messageProviderSource("EMAIL"), priya).text).toBe("Email provider (delivery update)");
    expect(describeChangeSource({ kind: "SCIM" }, priya).text).toBe("SCIM");
    expect(describeChangeSource({ kind: "SYSTEM" }, priya).text).toBe("System");
  });

  it("falls back to the kind when the name is unknown (deleted automation)", () => {
    expect(describeChangeSource({ kind: "AUTOMATION", id: "gone", label: null }, priya).text).toBe("Automation (deleted)");
  });

  it("hides links to admin-only settings from non-admins", () => {
    const key = { kind: "API_KEY" as const, id: "k1", label: "Zapier" };
    expect(describeChangeSource(key, priya, { isAdmin: true }).href).toBe("/dashboard/settings/security/api-keys");
    expect(describeChangeSource(key, priya, { isAdmin: false }).href).toBeNull();
    expect(describeChangeSource(key, priya).text).toBe("API key: Zapier");
  });

  it("shows a platform admin acting as the user", () => {
    expect(describeChangeSource(null, priya, { impersonator: { name: "Ops Admin" } }).text).toBe("Ops Admin (as Priya Nair)");
  });
});

describe("isSystemSource / userIdForWrite", () => {
  it("treats people and API keys as people", () => {
    expect(isSystemSource(undefined)).toBe(false);
    expect(isSystemSource({ kind: "USER" })).toBe(false);
    expect(isSystemSource({ kind: "API_KEY", id: "k" })).toBe(false);
    expect(isSystemSource({ kind: "AUTOMATION", id: "a" })).toBe(true);
  });

  it("gives no user id for a system write or a stand-in id", () => {
    expect(userIdForWrite({ id: "u1" })).toBe("u1");
    expect(userIdForWrite({ id: "u1", changeSource: { kind: "AUTOMATION", id: "a" } })).toBeNull();
    for (const id of ["system", "public-form", "automation-worker"]) expect(userIdForWrite({ id })).toBeNull();
  });
});

describe("auditMetadataFor", () => {
  it("keeps today's apiKeyId and impersonation fields and adds the source", () => {
    expect(auditMetadataFor({ apiKeyId: "k1" })).toEqual({ apiKeyId: "k1" });
    expect(auditMetadataFor({ isImpersonating: true, impersonatedBy: "pa-1" })).toEqual({ impersonatedBy: "pa-1" });
    expect(auditMetadataFor({})).toBeNull();
    expect(auditMetadataFor({ changeSource: { kind: "WEB_FORM", id: "f1", label: "x".repeat(500) } })).toEqual({
      source: { kind: "WEB_FORM", id: "f1", label: "x".repeat(200) },
    });
  });

  it("drops a source of an unknown kind", () => {
    expect(auditMetadataFor({ changeSource: { kind: "NOPE" } as any })).toBeNull();
  });
});

describe("normalizeStoredSource (legacy rows)", () => {
  it("reads the new object shape and the wave-E voice bot shape", () => {
    expect(normalizeStoredSource({ source: { kind: "AUTOMATION", id: "a1", label: "W" } })).toEqual({ kind: "AUTOMATION", id: "a1", label: "W" });
    expect(normalizeStoredSource({ source: { kind: "VOICE_BOT", label: "Aarti", botId: "b1", callId: "c1" } })).toEqual({ kind: "VOICE_BOT", label: "Aarti", botId: "b1", callId: "c1" });
  });

  it("maps the old strings", () => {
    expect(normalizeStoredSource({ source: "FORM" })).toEqual({ kind: "WEB_FORM", id: null, label: null });
    expect(normalizeStoredSource({ source: "distribution_engine" }, { ruleId: "r1" })).toEqual({ kind: "ASSIGNMENT_RULE", id: "r1", label: null });
    expect(normalizeStoredSource({ source: "manual_reassignment" })).toBeNull();
    expect(normalizeStoredSource(null, { source: "AUTOMATION", automationId: "a9" })).toEqual({ kind: "AUTOMATION", id: "a9", label: null });
    expect(normalizeStoredSource({ apiKeyId: "k1" })).toEqual({ kind: "API_KEY", id: "k1", label: null });
    expect(normalizeStoredSource(null, null)).toBeNull();
  });
});
