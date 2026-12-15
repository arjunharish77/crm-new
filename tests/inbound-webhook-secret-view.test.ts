import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// G5 §3.6 rule 1 (credential contract): the inbound (lead capture / case messages) signing secret is
// never in GET. It is shown once by Create/Rotate (REVEAL, reason create/rotate) and otherwise only
// through the audited, admin-only, rate-limited Reveal.
const db = vi.hoisted(() => ({ row: null as null | Record<string, any>, inserts: 0 }));
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn() }));
const crm = vi.hoisted(() => ({ createAuditLog: vi.fn(async () => undefined), createLeadForTenant: vi.fn() }));
const gate = vi.hoisted(() => ({ assertTenantModule: vi.fn(), assertModuleEnabled: vi.fn() }));
const rate = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));
const access = vi.hoisted(() => ({ recordSecretReveal: vi.fn(async () => undefined) }));

vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/crm", () => crm);
vi.mock("@/lib/server/secret-access", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/secret-access")>()), ...access }));
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()), ...gate }));
vi.mock("@/lib/server/rate-limit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/rate-limit")>()), ...rate }));
// One INBOUND_WEBHOOK IntegrationSetting row, read and written through the SQL the code really sends.
vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async () => []),
  execute: vi.fn(async () => 1),
  queryOneAsSystem: vi.fn(async () => null),
  jsonbParam: (value: unknown) => value,
  queryOne: vi.fn(async (sql: string, params: any[] = []) => {
    if (!sql.includes('"IntegrationSetting"')) return null;
    const text = sql.trim().toLowerCase();
    if (text.startsWith("select")) return db.row ? structuredClone(db.row) : null;
    if (text.startsWith("insert")) {
      db.inserts += 1;
      db.row = { id: params[0], config: structuredClone(params[2]), isActive: true, updatedAt: params[3] };
      return structuredClone(db.row);
    }
    if (text.startsWith("update") && db.row) {
      db.row = { ...db.row, config: structuredClone(params[0]), updatedAt: params[1] };
      return structuredClone(db.row);
    }
    return null;
  }),
}));

import { GET as settingsGet } from "@/app/api/integrations/inbound/settings/route";
import { POST as rotateRoute } from "@/app/api/integrations/inbound/settings/rotate/route";
import { POST as revealRoute } from "@/app/api/integrations/inbound/settings/reveal/route";
import { POST as testRoute } from "@/app/api/integrations/inbound/settings/test/route";
import { DialogsProvider } from "@/components/common/dialogs-provider";
import { InboundSigningSecret } from "@/app/dashboard/settings/integrations/section-lead-capture";
import { readStoredSecret, sealSecret, type SecretContext } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";

const TENANT = "tenant-a";
const SETTING = "setting-1";
const SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";
const OLD_SECRET = "fedcba9876543210fedcba9876543210fedcba9876543210";
const ctx: SecretContext = { purpose: "inbound_webhook.secret", tenantId: TENANT, ref: credentialRef("inbound_webhook.secret", SETTING) };
const open = (value: unknown) => readStoredSecret(value as string, ctx);

const admin = { id: "admin-1", tenantId: TENANT, isTenantAdmin: true } as any;
const fullRole = { id: "int-1", tenantId: TENANT, role: { permissions: { modules: { integrations: "full" } } } } as any;
const rep = { id: "rep-1", tenantId: TENANT, role: { permissions: { modules: { integrations: "read" } } } } as any;

const req = (url: string, init?: RequestInit) => new Request(`http://localhost${url}`, init);
const post = (url: string) => req(url, { method: "POST" });

function expectNoSecret(text: string, extra: string[] = []) {
  for (const secret of [SECRET, OLD_SECRET, ...extra]) expect(text).not.toContain(secret);
  expect(text).not.toMatch(/"v[12]:/);
}

beforeEach(() => {
  db.inserts = 0;
  db.row = {
    id: SETTING, isActive: true, updatedAt: "2026-12-01T10:00:00.000Z",
    config: { currentSecret: sealSecret(SECRET, ctx), previousSecret: sealSecret(OLD_SECRET, ctx), previousSecretExpiresAt: "2026-12-02T10:00:00.000Z", secretChangedAt: "2026-12-01T09:00:00.000Z" },
  };
  auth.requireCurrentUser.mockReset().mockResolvedValue(admin);
  crm.createAuditLog.mockReset().mockResolvedValue(undefined);
  gate.assertTenantModule.mockReset().mockResolvedValue(undefined);
  gate.assertModuleEnabled.mockReset().mockResolvedValue(undefined);
  rate.checkRateLimit.mockReset().mockResolvedValue({ allowed: true, remaining: 4, resetSeconds: 60 });
  access.recordSecretReveal.mockReset().mockResolvedValue(undefined);
});

describe("GET /api/integrations/inbound/settings", () => {
  it("returns configured and lastChangedAt only: no secret, no ciphertext, no REVEAL, never cached", async () => {
    const response = await settingsGet(req("/api/integrations/inbound/settings"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const text = await response.text();
    expectNoSecret(text);
    expect(JSON.parse(text)).toEqual({ configured: true, lastChangedAt: "2026-12-01T09:00:00.000Z", hasPreviousSecret: true, previousSecretExpiresAt: "2026-12-02T10:00:00.000Z", isActive: true });
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });

  it("falls back to the row's updatedAt for a secret saved before lastChangedAt existed", async () => {
    delete db.row!.config.secretChangedAt;
    expect((await (await settingsGet(req("/api/integrations/inbound/settings"))).json()).lastChangedAt).toBe("2026-12-01T10:00:00.000Z");
  });

  it("no longer creates a secret on read", async () => {
    db.row = null;
    const body = await (await settingsGet(req("/api/integrations/inbound/settings"))).json();
    expect(body).toEqual({ configured: false, lastChangedAt: null, hasPreviousSecret: false, previousSecretExpiresAt: null, isActive: false });
    expect(db.inserts).toBe(0);
  });

  it("is refused to a rep without Integrations = Full", async () => {
    auth.requireCurrentUser.mockResolvedValue(rep);
    expect((await settingsGet(req("/api/integrations/inbound/settings"))).status).toBe(403);
  });
});

describe("POST /api/integrations/inbound/settings/rotate (create or rotate, shown once)", () => {
  it("creates the first secret, shows it once with REVEAL reason create, and later reads never contain it", async () => {
    db.row = null;
    const response = await rotateRoute(post("/api/integrations/inbound/settings/rotate"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body.currentSecret).toMatch(/^[0-9a-f]{48}$/);
    expect(body).toMatchObject({ created: true, configured: true, hasPreviousSecret: false });
    expect(db.inserts).toBe(1);
    const createdCtx = { ...ctx, ref: credentialRef("inbound_webhook.secret", db.row!.id) };
    expect(readStoredSecret(db.row!.config.currentSecret, createdCtx)).toBe(body.currentSecret);
    expect(access.recordSecretReveal).toHaveBeenCalledTimes(1);
    expect(access.recordSecretReveal).toHaveBeenCalledWith(expect.objectContaining({ purpose: "inbound_webhook.secret", tenantId: TENANT, rowId: db.row!.id, field: "currentSecret", reason: "create" }));
    expect(JSON.stringify([crm.createAuditLog.mock.calls, access.recordSecretReveal.mock.calls])).not.toContain(body.currentSecret);

    const again = await (await settingsGet(req("/api/integrations/inbound/settings"))).text();
    expect(again).not.toContain(body.currentSecret);
    expect(JSON.parse(again)).toMatchObject({ configured: true, lastChangedAt: body.lastChangedAt });
  });

  it("rotates an existing secret with REVEAL reason rotate; the old one stays valid for the grace period", async () => {
    const response = await rotateRoute(post("/api/integrations/inbound/settings/rotate"));
    const body = await response.json();
    expect(body.created).toBe(false);
    expect(body.hasPreviousSecret).toBe(true);
    expect(open(db.row!.config.currentSecret)).toBe(body.currentSecret);
    expect(open(db.row!.config.previousSecret)).toBe(SECRET);
    expect(access.recordSecretReveal).toHaveBeenCalledWith(expect.objectContaining({ rowId: SETTING, reason: "rotate" }));
    expect(crm.createAuditLog).toHaveBeenCalledWith(admin, "UPDATE", "INBOUND_WEBHOOK_SECRET", SETTING, null, null, { action: "rotate" });
  });

  it("does not show the new secret when the REVEAL row can't be written", async () => {
    access.recordSecretReveal.mockRejectedValue(new Error("audit down"));
    const response = await rotateRoute(post("/api/integrations/inbound/settings/rotate"));
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).toContain("Use Reveal");
    expect(text).not.toContain(open(db.row!.config.currentSecret)!);
  });

  it("is rate limited per user (5 a minute), and nothing changes", async () => {
    rate.checkRateLimit.mockResolvedValue({ allowed: false, remaining: 0, resetSeconds: 17 });
    const response = await rotateRoute(post("/api/integrations/inbound/settings/rotate"));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("17");
    expect(rate.checkRateLimit).toHaveBeenCalledWith({ key: "inbound-secret-rotate:admin-1", limit: 5, windowSeconds: 60 });
    expect(open(db.row!.config.currentSecret)).toBe(SECRET);
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });

  it("is refused to a rep, and nothing changes", async () => {
    auth.requireCurrentUser.mockResolvedValue(rep);
    expect((await rotateRoute(post("/api/integrations/inbound/settings/rotate"))).status).toBe(403);
    expect(open(db.row!.config.currentSecret)).toBe(SECRET);
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });
});

describe("POST /api/integrations/inbound/settings/reveal", () => {
  const reveal = () => revealRoute(post("/api/integrations/inbound/settings/reveal"));

  it.each([["a workspace admin", admin], ["Integrations = Full", fullRole]])("shows the current secret to %s after writing one REVEAL (field name only)", async (_label, user) => {
    auth.requireCurrentUser.mockResolvedValue(user);
    const response = await reveal();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ currentSecret: SECRET, lastChangedAt: "2026-12-01T09:00:00.000Z" });
    expect(access.recordSecretReveal).toHaveBeenCalledTimes(1);
    expect(access.recordSecretReveal).toHaveBeenCalledWith({ actor: expect.objectContaining({ id: user.id }), purpose: "inbound_webhook.secret", tenantId: TENANT, rowId: SETTING, field: "currentSecret", reason: "reveal" });
    expect(JSON.stringify(access.recordSecretReveal.mock.calls)).not.toContain(SECRET);
    expect(rate.checkRateLimit).toHaveBeenCalledWith({ key: `inbound-secret-reveal:${user.id}`, limit: 5, windowSeconds: 60 });
  });

  it("is refused to a rep, without auditing or reading the secret", async () => {
    auth.requireCurrentUser.mockResolvedValue(rep);
    const response = await reveal();
    expect(response.status).toBe(403);
    expectNoSecret(await response.text());
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
    expect(rate.checkRateLimit).not.toHaveBeenCalled();
  });

  it("needs the Data Platform module", async () => {
    gate.assertTenantModule.mockRejectedValue(new Error("MODULE_DISABLED:DATA_PLATFORM"));
    const response = await reveal();
    expect(response.status).toBe(403);
    expectNoSecret(await response.text());
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });

  it("is rate limited per user (5 a minute)", async () => {
    rate.checkRateLimit.mockResolvedValue({ allowed: false, remaining: 0, resetSeconds: 42 });
    const response = await reveal();
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("42");
    expectNoSecret(await response.text());
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });

  it("never returns the secret unaudited", async () => {
    access.recordSecretReveal.mockRejectedValue(new Error("audit down"));
    const response = await reveal();
    expect(response.status).toBe(500);
    expectNoSecret(await response.text());
  });

  it("says so when there is no secret yet, or it can't be read", async () => {
    db.row = null;
    expect((await reveal()).status).toBe(404);
    db.row = { id: SETTING, isActive: true, config: { currentSecret: "v1:AAAA:AAAA:AAAA" } };
    expect((await reveal()).status).toBe(409);
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });
});

describe("test payload console", () => {
  it("no longer creates a secret nobody has seen: it asks for Create secret first", async () => {
    db.row = null;
    const response = await testRoute(req("/api/integrations/inbound/settings/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Test" }) }));
    expect(response.status).toBe(400);
    expect((await response.json()).message).toContain("Create the signing secret first");
    expect(db.inserts).toBe(0);
  });
});

describe("lead capture screen", () => {
  const settings = (inboundSettings: Record<string, unknown> | null) => ({
    inboundSettings, rotatingInboundSecret: false, handleRotateInboundSecret: async () => null, handleRevealInboundSecret: async () => null, copyToClipboard: () => undefined,
  }) as any;
  const render = (inboundSettings: Record<string, unknown> | null) => renderToStaticMarkup(createElement(DialogsProvider, null, createElement(InboundSigningSecret, { s: settings(inboundSettings) })));

  it("shows the mask, Reveal, Rotate and Last changed for a saved secret, never a value", () => {
    const out = render({ configured: true, lastChangedAt: "2026-12-01T09:00:00.000Z", hasPreviousSecret: true, previousSecretExpiresAt: "2026-12-02T10:00:00.000Z", isActive: true });
    expect(out).toContain("••••••••");
    expect(out).toContain("Reveal");
    expect(out).toContain("Rotate secret");
    expect(out).toContain("Last changed");
    expect(out).toContain("Previous secret still valid");
    expectNoSecret(out);
  });

  it("offers Create secret (and no Reveal) when there is none", () => {
    const out = render({ configured: false, lastChangedAt: null, hasPreviousSecret: false, previousSecretExpiresAt: null, isActive: false });
    expect(out).toContain("Create secret");
    expect(out).toContain("No secret created yet");
    expect(out).not.toContain(">Reveal<");
  });
});
