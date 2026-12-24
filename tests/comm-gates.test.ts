import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-A (P2_PLAN §7.3; spec §4, D23; T02/T26/T30 parts): the registry, the pure
// tenant gate, the "missing row = off" rule and inline trial expiry in the existing module
// registry, and the emergency stop on the legacy enqueue and worker paths.

import {
  COMMUNICATION_ACTIONS,
  COMMUNICATION_ENTRY_POINTS,
  COMMUNICATION_FEATURES,
  COMMUNICATION_MODULE_KEYS,
  communicationActionPermitted,
  communicationFeatureState,
  decideTenantCommunicationGate,
  type CommunicationGateSnapshot,
} from "@/lib/communication-gates/registry";
import { NOT_BUILT_MODULE_KEYS, OFF_BY_DEFAULT_MODULE_KEYS, isEntitlementStatusOn, isModuleOnByDefault, isModuleShownToTenant, moduleAvailability, moduleStatusWhenNoRow } from "@/lib/module-availability";
import { MODULE_DEPENDENCIES } from "@/lib/module-dependencies";
import { evaluateCommunicationAction } from "@/lib/server/comm-gates";
import { readFileSync } from "node:fs";

const NOW = new Date("2026-12-13T10:00:00Z");
const future = "2026-12-20T00:00:00Z";
const past = "2026-12-12T00:00:00Z";
const base = (over: Partial<CommunicationGateSnapshot> = {}): CommunicationGateSnapshot => ({ emergencyStop: false, tenantStatus: "ACTIVE", entitlements: {}, domainsEnabled: false, ...over });
const on = { status: "ENABLED", trialEndsAt: null };

describe("registry", () => {
  it("lists the P2_PLAN §7.3 keys; only the domain key lives outside the module catalogue", () => {
    expect(COMMUNICATION_FEATURES.map(f => f.key)).toEqual([
      "COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_WORKFLOW", "COMMUNICATIONS_EMAIL_API", "COMMUNICATIONS_EMAIL_CAMPAIGNS", "COMMUNICATIONS_EMAIL_DOMAINS",
      "COMMUNICATIONS_WHATSAPP",
    ]);
    expect(COMMUNICATION_MODULE_KEYS).not.toContain("COMMUNICATIONS_EMAIL_DOMAINS");
    // Owner decision Q12: no BYO SES key.
    expect(COMMUNICATION_FEATURES.some(f => /BYO/.test(f.key))).toBe(false);
  });

  it("matches the migration's catalogue rows and the module dependency rules", () => {
    const sql = ["0179_communication_gates", "0209_whatsapp_foundation"].map((name) => readFileSync(`migrations/${name}.sql`, "utf8")).join("\n");
    for (const key of COMMUNICATION_MODULE_KEYS) expect(sql).toContain(`('${key}',`);
    for (const feature of COMMUNICATION_FEATURES.filter(f => f.storage === "MODULE" && f.requires.length)) {
      expect(MODULE_DEPENDENCIES[feature.key]).toEqual(feature.requires);
    }
    // Every entry point that needs a feature also needs its parent.
    for (const features of Object.values(COMMUNICATION_ENTRY_POINTS)) expect(features[0]).toBe("COMMUNICATIONS_EMAIL");
    // WhatsApp stands on its own: a workspace can have it without email.
    expect(COMMUNICATION_FEATURES.find(f => f.key === "COMMUNICATIONS_WHATSAPP")).toMatchObject({ requires: [], built: true });
  });

  it("covers the spec §4 actions and maps each onto an existing permission name", () => {
    for (const action of ["communication.send", "communication.bulk_send", "communication.campaign.manage", "communication.campaign.approve", "communication.template.publish",
      "communication.sender.manage", "communication.connector.manage", "communication.consent.manage", "communication.inbox.reply", "communication.report.export",
      "communication.billing.adjust", "platform.communication.pause", "communication.domain.manage", "communication.workflow_send", "communication.api_send"]) {
      expect(COMMUNICATION_ACTIONS).toHaveProperty([action]);
    }
    expect(COMMUNICATION_ACTIONS["communication.consent.manage"].features).toEqual([]);
    expect(COMMUNICATION_ACTIONS["platform.communication.pause"].permission).toEqual({ kind: "PLATFORM_ADMIN" });
  });
});

describe("module registry rules (audit F13 exception)", () => {
  it("a Communications key with no row is OFF; other keys keep missing = ENABLED", () => {
    for (const key of COMMUNICATION_MODULE_KEYS) {
      expect(moduleStatusWhenNoRow(key)).toBe("DISABLED");
      expect(isEntitlementStatusOn(key, null)).toBe(false);
      expect(isEntitlementStatusOn(key, undefined)).toBe(false);
      expect(isModuleOnByDefault(key)).toBe(false);
      expect(OFF_BY_DEFAULT_MODULE_KEYS as readonly string[]).toContain(key);
    }
    expect(moduleStatusWhenNoRow("MARKETING")).toBe("ENABLED");
    expect(isEntitlementStatusOn("MARKETING", null)).toBe(true);
  });

  it("checks a Communications trial inline against trialEndsAt; other modules keep the job-only rule", () => {
    expect(isEntitlementStatusOn("COMMUNICATIONS_EMAIL", "TRIAL", future, NOW)).toBe(true);
    expect(isEntitlementStatusOn("COMMUNICATIONS_EMAIL", "TRIAL", past, NOW)).toBe(false);
    expect(isEntitlementStatusOn("COMMUNICATIONS_EMAIL", "TRIAL", null, NOW)).toBe(false);
    expect(isEntitlementStatusOn("MARKETING", "TRIAL", past, NOW)).toBe(true);
    expect(isEntitlementStatusOn("COMMUNICATIONS_EMAIL", "SUSPENDED", null, NOW)).toBe(false);
  });

  it("campaigns are built since P3 WP-3A (switchable, default off); tenants don't see off keys", () => {
    expect(NOT_BUILT_MODULE_KEYS as readonly string[]).not.toContain("COMMUNICATIONS_EMAIL_CAMPAIGNS");
    expect(moduleAvailability("COMMUNICATIONS_EMAIL_CAMPAIGNS", { modelScoringEnabled: true })).toBe("AVAILABLE");
    expect(isModuleShownToTenant("COMMUNICATIONS_EMAIL_CAMPAIGNS", "DISABLED", "AVAILABLE")).toBe(false);
    expect(moduleAvailability("COMMUNICATIONS_EMAIL", { modelScoringEnabled: true })).toBe("AVAILABLE");
    expect(isModuleShownToTenant("COMMUNICATIONS_EMAIL", "DISABLED", "AVAILABLE")).toBe(false);
    expect(isModuleShownToTenant("COMMUNICATIONS_EMAIL", "TRIAL", "AVAILABLE")).toBe(true);
  });
});

describe("decideTenantCommunicationGate (the function the claim path calls)", () => {
  const individual = { features: COMMUNICATION_ENTRY_POINTS.INDIVIDUAL, now: NOW };

  it("default: no rows means FEATURE_DISABLED, cancelled", () => {
    expect(decideTenantCommunicationGate(base(), individual)).toEqual({ ok: false, code: "FEATURE_DISABLED", feature: "COMMUNICATIONS_EMAIL", contractCode: "FEATURE_DISABLED", action: "CANCELLED" });
  });

  it("platform safety first: the emergency stop holds, even with everything on", () => {
    const snapshot = base({ emergencyStop: true, entitlements: { COMMUNICATIONS_EMAIL: on } });
    expect(decideTenantCommunicationGate(snapshot, individual)).toEqual({ ok: false, code: "COMMUNICATIONS_PAUSED", contractCode: "FEATURE_DISABLED", action: "HOLD" });
    expect(decideTenantCommunicationGate({ ...snapshot, tenantStatus: "SUSPENDED" }, individual)).toMatchObject({ code: "COMMUNICATIONS_PAUSED" });
  });

  it("a suspended or missing workspace is held", () => {
    const snapshot = base({ tenantStatus: "SUSPENDED", entitlements: { COMMUNICATIONS_EMAIL: on } });
    expect(decideTenantCommunicationGate(snapshot, individual)).toMatchObject({ ok: false, code: "TENANT_INACTIVE", contractCode: "FORBIDDEN", action: "HOLD" });
    expect(decideTenantCommunicationGate(base({ tenantStatus: null }), individual)).toMatchObject({ code: "TENANT_INACTIVE" });
  });

  it("an expired trial stops at once (T02/T30), before the trial job runs", () => {
    expect(decideTenantCommunicationGate(base({ entitlements: { COMMUNICATIONS_EMAIL: { status: "TRIAL", trialEndsAt: future } } }), individual)).toEqual({ ok: true });
    expect(decideTenantCommunicationGate(base({ entitlements: { COMMUNICATIONS_EMAIL: { status: "TRIAL", trialEndsAt: past } } }), individual))
      .toMatchObject({ ok: false, code: "TRIAL_EXPIRED", feature: "COMMUNICATIONS_EMAIL", action: "CANCELLED" });
  });

  it("each entry point needs its own key as well as the parent", () => {
    const snapshot = base({ entitlements: { COMMUNICATIONS_EMAIL: on } });
    expect(decideTenantCommunicationGate(snapshot, { features: COMMUNICATION_ENTRY_POINTS.BULK, now: NOW })).toMatchObject({ code: "FEATURE_DISABLED", feature: "COMMUNICATIONS_EMAIL_BULK" });
    expect(decideTenantCommunicationGate(snapshot, { features: COMMUNICATION_ENTRY_POINTS.WORKFLOW, now: NOW })).toMatchObject({ feature: "COMMUNICATIONS_EMAIL_WORKFLOW" });
    expect(decideTenantCommunicationGate(snapshot, { features: COMMUNICATION_ENTRY_POINTS.API, now: NOW })).toMatchObject({ feature: "COMMUNICATIONS_EMAIL_API" });
    // The parent switched off with the child left on (e.g. by a direct edit) still refuses.
    expect(decideTenantCommunicationGate(base({ entitlements: { COMMUNICATIONS_EMAIL_BULK: on } }), { features: COMMUNICATION_ENTRY_POINTS.BULK, now: NOW })).toMatchObject({ feature: "COMMUNICATIONS_EMAIL" });
    expect(decideTenantCommunicationGate(base({ entitlements: { COMMUNICATIONS_EMAIL: on, COMMUNICATIONS_EMAIL_BULK: on } }), { features: COMMUNICATION_ENTRY_POINTS.BULK, now: NOW })).toEqual({ ok: true });
  });

  it("campaigns (P3 WP-3A): off with no row, on with a row saying ENABLED", () => {
    const snapshot = base({ entitlements: { COMMUNICATIONS_EMAIL: on, COMMUNICATIONS_EMAIL_BULK: on, COMMUNICATIONS_EMAIL_CAMPAIGNS: on } });
    expect(decideTenantCommunicationGate(snapshot, { features: COMMUNICATION_ENTRY_POINTS.CAMPAIGN, now: NOW })).toEqual({ ok: true });
    expect(communicationFeatureState("COMMUNICATIONS_EMAIL_CAMPAIGNS", on, NOW)).toBe("ON");
    expect(decideTenantCommunicationGate(base({ entitlements: { COMMUNICATIONS_EMAIL: on, COMMUNICATIONS_EMAIL_BULK: on } }), { features: COMMUNICATION_ENTRY_POINTS.CAMPAIGN, now: NOW }))
      .toMatchObject({ code: "FEATURE_DISABLED", feature: "COMMUNICATIONS_EMAIL_CAMPAIGNS" });
  });

  it("the domain key reads the domain settings switch", () => {
    expect(decideTenantCommunicationGate(base(), { features: ["COMMUNICATIONS_EMAIL_DOMAINS"], now: NOW })).toMatchObject({ code: "FEATURE_DISABLED" });
    expect(decideTenantCommunicationGate(base({ domainsEnabled: true }), { features: ["COMMUNICATIONS_EMAIL_DOMAINS"], now: NOW })).toEqual({ ok: true });
  });
});

describe("action permission (API half)", () => {
  const user = (over: Record<string, unknown> = {}) => ({ kind: "USER" as const, ...over });
  it("maps onto role module levels and the workspace admin rule", () => {
    expect(communicationActionPermitted("communication.send", user())).toBe(true); // unset module = allowed (module-access.ts)
    expect(communicationActionPermitted("communication.send", user({ moduleLevels: { leads: "read" } }), "leads")).toBe(false);
    expect(communicationActionPermitted("communication.send", user({ moduleLevels: { leads: "write" } }), "leads")).toBe(true);
    expect(communicationActionPermitted("communication.send", user({ moduleLevels: { opportunities: "none" } }))).toBe(false);
    expect(communicationActionPermitted("communication.bulk_send", user())).toBe(false);
    expect(communicationActionPermitted("communication.bulk_send", user({ isTenantAdmin: true }))).toBe(true);
    expect(communicationActionPermitted("communication.send", user({ isPartner: true, isTenantAdmin: true }))).toBe(false);
    expect(communicationActionPermitted("communication.report.export", user({ moduleLevels: { reports: "none" } }))).toBe(false);
  });
  it("API keys need API access; platform actions need a platform admin; a platform admin is not a workspace sender", () => {
    expect(communicationActionPermitted("communication.api_send", { kind: "API_KEY", apiAccessEnabled: false })).toBe(false);
    expect(communicationActionPermitted("communication.api_send", { kind: "API_KEY", apiAccessEnabled: true })).toBe(true);
    expect(communicationActionPermitted("communication.api_send", user({ isTenantAdmin: true }))).toBe(false);
    expect(communicationActionPermitted("platform.communication.pause", user({ isTenantAdmin: true }))).toBe(false);
    expect(communicationActionPermitted("platform.communication.pause", { kind: "PLATFORM_ADMIN" })).toBe(true);
    expect(communicationActionPermitted("communication.send", { kind: "PLATFORM_ADMIN" })).toBe(false);
  });
  it("evaluateCommunicationAction: unbuilt -> ACTION_UNAVAILABLE; stop blocks sends, not setup; consent always manageable", () => {
    const admin = { kind: "USER" as const, isTenantAdmin: true };
    const snapshot = base({ emergencyStop: true, entitlements: { COMMUNICATIONS_EMAIL: on } });
    expect(evaluateCommunicationAction("communication.inbox.reply", snapshot, admin, { now: NOW, recordModule: "leads" })).toEqual({ allowed: false, code: "ACTION_UNAVAILABLE" });
    // WhatsApp connections are built; with the WhatsApp key off they are FEATURE_DISABLED.
    expect(evaluateCommunicationAction("communication.connector.manage", snapshot, admin, { now: NOW })).toMatchObject({ allowed: false, code: "FEATURE_DISABLED" });
    // P3 WP-3A: campaign actions are built; with the campaigns key off they are FEATURE_DISABLED.
    expect(evaluateCommunicationAction("communication.campaign.manage", snapshot, admin, { now: NOW })).toMatchObject({ allowed: false, code: "FEATURE_DISABLED" });
    expect(evaluateCommunicationAction("communication.send", snapshot, admin, { now: NOW })).toEqual({ allowed: false, code: "COMMUNICATIONS_PAUSED" });
    expect(evaluateCommunicationAction("communication.sender.manage", snapshot, admin, { now: NOW })).toEqual({ allowed: true });
    expect(evaluateCommunicationAction("communication.consent.manage", base(), admin, { now: NOW })).toEqual({ allowed: true });
    expect(evaluateCommunicationAction("communication.send", base(), admin, { now: NOW })).toMatchObject({ allowed: false, code: "FEATURE_DISABLED" });
    expect(evaluateCommunicationAction("communication.send", base({ entitlements: { COMMUNICATIONS_EMAIL: on } }), { kind: "USER", moduleLevels: { leads: "read" } }, { now: NOW, recordModule: "leads" })).toEqual({ allowed: false, code: "FORBIDDEN" });
  });
});

// ---------------------------------------------------------------------------------------------
// The existing module registry with the new keys (SQL-matching fake, like module-entitlements.test).
// ---------------------------------------------------------------------------------------------
const state = vi.hoisted(() => ({ entitlements: [] as any[] }));
vi.mock("@/lib/db/query", () => {
  const rows = (sql: string, params: any[] = []) => {
    if (sql.includes('from "TenantModuleEntitlement"') && sql.includes('"moduleKey" = $2')) return state.entitlements.filter(r => r.tenantId === params[0] && r.moduleKey === params[1]);
    if (sql.includes('from "TenantModuleEntitlement"')) return state.entitlements.filter(r => r.tenantId === params[0]);
    if (sql.includes('from "PlatformModule"')) return [{ key: "COMMUNICATIONS_EMAIL", name: "Email through Unnatify", category: "COMMUNICATIONS", isCore: false }, { key: "MARKETING", name: "Marketing", category: "MARKETING", isCore: false }];
    if (sql.includes('from "ModulePausedItem"')) return [];
    return [];
  };
  return {
    query: vi.fn(async (sql: string, params: any[] = []) => rows(sql, params)),
    queryOne: vi.fn(async (sql: string, params: any[] = []) => rows(sql, params)[0] ?? null),
    queryAsSystem: vi.fn(async (sql: string, params: any[] = []) => rows(sql, params)),
    queryOneAsSystem: vi.fn(async (sql: string, params: any[] = []) => rows(sql, params)[0] ?? null),
    execute: vi.fn(async () => 0),
  };
});

describe("module-entitlements with the Communications keys", () => {
  beforeEach(() => { state.entitlements = []; });

  it("missing row: Communications OFF, Marketing ON (catalogue, gate and effective states agree)", async () => {
    const { getTenantModuleEntitlements, isModuleEnabledForTenant, getEffectiveModuleStates } = await import("@/lib/server/module-entitlements");
    const catalog = await getTenantModuleEntitlements("t1");
    expect(catalog.find((m: any) => m.key === "COMMUNICATIONS_EMAIL")?.status).toBe("DISABLED");
    expect(catalog.find((m: any) => m.key === "MARKETING")?.status).toBe("ENABLED");
    expect(await isModuleEnabledForTenant("t1", "COMMUNICATIONS_EMAIL")).toBe(false);
    expect(await isModuleEnabledForTenant("t1", "MARKETING")).toBe(true);
    const { states, entitled } = await getEffectiveModuleStates("t1");
    expect(states.COMMUNICATIONS_EMAIL).toBe(false);
    expect(states.MARKETING).toBe(true);
    expect(entitled("COMMUNICATIONS_EMAIL")).toBe(false);
  });

  it("an expired Communications trial is off inline; a running one is on", async () => {
    const { isModuleEnabledForTenant, getEffectiveModuleStates } = await import("@/lib/server/module-entitlements");
    state.entitlements = [{ tenantId: "t1", moduleKey: "COMMUNICATIONS_EMAIL", status: "TRIAL", trialEndsAt: new Date(Date.now() - 1000).toISOString() }];
    expect(await isModuleEnabledForTenant("t1", "COMMUNICATIONS_EMAIL")).toBe(false);
    expect((await getEffectiveModuleStates("t1")).states.COMMUNICATIONS_EMAIL).toBe(false);
    state.entitlements[0].trialEndsAt = new Date(Date.now() + 86_400_000).toISOString();
    expect(await isModuleEnabledForTenant("t1", "COMMUNICATIONS_EMAIL")).toBe(true);
  });
});
