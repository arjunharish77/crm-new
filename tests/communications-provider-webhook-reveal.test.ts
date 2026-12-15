import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// G5 §3.6 rule 1: a messaging connector's delivery-webhook URL carries its token. The provider list
// (and the answer to an ordinary save) carries only `webhookConfigured` and the URL with the token
// masked. The full URL is shown once at create and at "New URL" (REVEAL, reason create/rotate), and
// otherwise only through the audited, admin-only, rate-limited reveal.
const db = vi.hoisted(() => ({ rows: [] as Array<Record<string, any>>, inserted: true }));
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn() }));
const crm = vi.hoisted(() => ({ createAuditLog: vi.fn(async () => undefined) }));
const rate = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));
const access = vi.hoisted(() => ({ recordSecretReveal: vi.fn(async () => undefined), recordCredentialChange: vi.fn(async () => undefined) }));

vi.mock("@/lib/server/auth", () => ({
  requireCurrentUser: auth.requireCurrentUser,
  requireTenantAdmin: async (request: Request) => {
    const user = await auth.requireCurrentUser(request);
    if (!user.isPlatformAdmin && !user.isTenantAdmin) throw new Error("FORBIDDEN");
    return user;
  },
}));
vi.mock("@/lib/server/crm", () => crm);
vi.mock("@/lib/server/secret-access", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/secret-access")>()), ...access }));
vi.mock("@/lib/server/rate-limit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/rate-limit")>()), ...rate }));
vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => []) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));
vi.mock("@/lib/server/outbound-request-guard", () => ({ assertSafeOutboundUrl: vi.fn(async () => undefined), assertSafeSmtpDestination: vi.fn(async () => undefined), UnsafeDestinationError: class extends Error {} }));
// CommunicationProviderConfig rows, read and written through the SQL the code really sends.
vi.mock("@/lib/db/query", () => {
  const find = (tenantId: unknown, id: unknown) => db.rows.find((row) => row.tenantId === tenantId && row.id === id) ?? null;
  return {
    query: vi.fn(async (sql: string, params: any[] = []) => (sql.includes('from "CommunicationProviderConfig"') ? db.rows.filter((row) => row.tenantId === params[0]).map((row) => ({ ...row })) : [])),
    queryOne: vi.fn(async (sql: string, params: any[] = []) => {
      const text = sql.trim().toLowerCase();
      if (!sql.includes('"CommunicationProviderConfig"')) return null;
      if (text.startsWith("insert")) {
        const [id, tenantId, channel, providerType, name, config, secretConfig, isActive, , , webhookToken] = params;
        const existing = db.rows.find((row) => row.tenantId === tenantId && row.channel === channel && row.name === name);
        if (existing && !db.inserted) {
          Object.assign(existing, { providerType, config, isActive });
          return { ...existing, inserted: false };
        }
        const row = { id, tenantId, channel, providerType, name, config, secretConfig, isActive, webhookToken, createdAt: "2026-12-13T10:00:00.000Z", updatedAt: "2026-12-13T10:00:00.000Z" };
        db.rows.push(row);
        return { ...row, inserted: true };
      }
      if (text.startsWith("update")) {
        const row = find(params[0], params[1]);
        if (!row) return null;
        row.webhookToken = params[3];
        return { ...row };
      }
      if (text.startsWith("select")) {
        const row = find(params[0], params[1]);
        return row ? { id: row.id, tenantId: row.tenantId, webhookToken: row.webhookToken } : null;
      }
      return null;
    }),
    queryOneAsSystem: vi.fn(async () => null),
    queryAsSystem: vi.fn(async () => []),
    execute: vi.fn(async () => 1),
    executeAsSystem: vi.fn(async () => 1),
    jsonbParam: (value: unknown) => JSON.stringify(value),
  };
});

import { GET as listRoute, PUT as saveRoute } from "@/app/api/communications/providers/route";
import { POST as rotateRoute } from "@/app/api/communications/providers/[id]/webhook-token/route";
import { POST as revealRoute } from "@/app/api/communications/providers/[id]/webhook-token/reveal/route";
import { DialogsProvider } from "@/components/common/dialogs-provider";
import { ProviderDeliveryWebhook } from "@/app/dashboard/settings/integrations/section-messaging";
import { readStoredSecret, sealSecret, type SecretContext } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";

const TENANT = "tenant-1";
const PROVIDER = "provider-1";
const TOKEN = "a1".repeat(32);
const tokenCtx = (rowId: string): SecretContext => ({ purpose: "comm_provider.webhook_token", tenantId: TENANT, ref: credentialRef("comm_provider.webhook_token", rowId) });
const BASE = "https://crm.example.com/api/communications/webhooks/provider";

const admin = { id: "admin-1", tenantId: TENANT, isTenantAdmin: true } as any;
const member = { id: "member-1", tenantId: TENANT, role: { permissions: { modules: { integrations: "full" } } } } as any;

const req = (url: string, init?: RequestInit) => new Request(`http://localhost${url}`, init);
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const reveal = (id = PROVIDER) => revealRoute(req(`/api/communications/providers/${id}/webhook-token/reveal`, { method: "POST" }), params(id));

function expectNoToken(text: string, extra: string[] = []) {
  for (const token of [TOKEN, ...extra]) expect(text).not.toContain(token);
  expect(text).not.toMatch(/"v[12]:/);
}

beforeEach(() => {
  process.env.APP_URL = "https://crm.example.com";
  db.inserted = true;
  db.rows = [{ id: PROVIDER, tenantId: TENANT, channel: "WHATSAPP", providerType: "GENERIC_HTTP", name: "BSP", config: {}, secretConfig: {}, isActive: true, webhookToken: sealSecret(TOKEN, tokenCtx(PROVIDER)), createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z" }];
  auth.requireCurrentUser.mockReset().mockResolvedValue(admin);
  crm.createAuditLog.mockReset().mockResolvedValue(undefined);
  rate.checkRateLimit.mockReset().mockResolvedValue({ allowed: true, remaining: 4, resetSeconds: 60 });
  access.recordSecretReveal.mockReset().mockResolvedValue(undefined);
  access.recordCredentialChange.mockReset().mockResolvedValue(undefined);
});

describe("GET /api/communications/providers", () => {
  it("lists the webhook URL with the token masked: no token, no ciphertext, no REVEAL, never cached", async () => {
    const response = await listRoute(req("/api/communications/providers"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const text = await response.text();
    expectNoToken(text);
    const [row] = JSON.parse(text);
    expect(row).toMatchObject({ id: PROVIDER, webhookConfigured: true, webhookUrlMasked: `${BASE}/${PROVIDER}/********` });
    expect(row).not.toHaveProperty("webhookUrl");
    expect(row).not.toHaveProperty("webhookToken");
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });

  it("is refused to a non-admin", async () => {
    auth.requireCurrentUser.mockResolvedValue(member);
    expect((await listRoute(req("/api/communications/providers"))).status).toBe(403);
  });
});

describe("PUT /api/communications/providers", () => {
  const save = (body: Record<string, unknown>) => saveRoute(req("/api/communications/providers", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

  it("creating a connector returns its full URL once, with REVEAL reason create", async () => {
    const response = await save({ channel: "SMS", providerType: "GENERIC_HTTP", name: "New SMS" });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    const created = db.rows.find((row) => row.name === "New SMS")!;
    const token = readStoredSecret(created.webhookToken, tokenCtx(created.id))!;
    expect(body.webhookUrl).toBe(`${BASE}/${created.id}/${token}`);
    expect(body).not.toHaveProperty("inserted");
    expect(body).not.toHaveProperty("webhookToken");
    expect(access.recordSecretReveal).toHaveBeenCalledWith(expect.objectContaining({ purpose: "comm_provider.webhook_token", tenantId: TENANT, rowId: created.id, field: "webhookToken", reason: "create" }));
    expect(JSON.stringify([crm.createAuditLog.mock.calls, access.recordSecretReveal.mock.calls])).not.toContain(token);

    const list = await (await listRoute(req("/api/communications/providers"))).text();
    expectNoToken(list, [token]);
  });

  it("saving an existing connector returns only the masked URL and writes no REVEAL", async () => {
    db.inserted = false;
    const body = await (await save({ channel: "WHATSAPP", providerType: "GENERIC_HTTP", name: "BSP" })).json();
    expect(body).not.toHaveProperty("webhookUrl");
    expect(body.webhookUrlMasked).toBe(`${BASE}/${PROVIDER}/********`);
    expectNoToken(JSON.stringify(body));
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });

  it("a create whose REVEAL row can't be written is still saved, without the URL", async () => {
    access.recordSecretReveal.mockRejectedValue(new Error("audit down"));
    const response = await save({ channel: "SMS", providerType: "GENERIC_HTTP", name: "New SMS" });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).not.toHaveProperty("webhookUrl");
    const created = db.rows.find((row) => row.name === "New SMS")!;
    expectNoToken(JSON.stringify(body), [readStoredSecret(created.webhookToken, tokenCtx(created.id))!]);
  });
});

describe("POST /api/communications/providers/[id]/webhook-token (New URL)", () => {
  it("returns the new URL once with REVEAL reason rotate; the old token is gone", async () => {
    const response = await rotateRoute(req(`/api/communications/providers/${PROVIDER}/webhook-token`, { method: "POST" }), params(PROVIDER));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    const token = readStoredSecret(db.rows[0].webhookToken, tokenCtx(PROVIDER))!;
    expect(token).not.toBe(TOKEN);
    expect(body.webhookUrl).toBe(`${BASE}/${PROVIDER}/${token}`);
    expect(body.webhookUrlMasked).toBe(`${BASE}/${PROVIDER}/********`);
    expect(access.recordSecretReveal).toHaveBeenCalledWith(expect.objectContaining({ purpose: "comm_provider.webhook_token", rowId: PROVIDER, field: "webhookToken", reason: "rotate" }));
  });

  it("does not show the new URL when the REVEAL row can't be written", async () => {
    access.recordSecretReveal.mockRejectedValue(new Error("audit down"));
    const response = await rotateRoute(req(`/api/communications/providers/${PROVIDER}/webhook-token`, { method: "POST" }), params(PROVIDER));
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).toContain("Use Reveal");
    expectNoToken(text, [readStoredSecret(db.rows[0].webhookToken, tokenCtx(PROVIDER))!]);
  });

  it("is rate limited per user (5 a minute), and nothing changes", async () => {
    rate.checkRateLimit.mockResolvedValue({ allowed: false, remaining: 0, resetSeconds: 21 });
    const response = await rotateRoute(req(`/api/communications/providers/${PROVIDER}/webhook-token`, { method: "POST" }), params(PROVIDER));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("21");
    expect(rate.checkRateLimit).toHaveBeenCalledWith({ key: "comm-provider-webhook-rotate:admin-1", limit: 5, windowSeconds: 60 });
    expect(readStoredSecret(db.rows[0].webhookToken, tokenCtx(PROVIDER))).toBe(TOKEN);
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });

  it("is refused to a non-admin, and nothing changes", async () => {
    auth.requireCurrentUser.mockResolvedValue(member);
    expect((await rotateRoute(req(`/api/communications/providers/${PROVIDER}/webhook-token`, { method: "POST" }), params(PROVIDER))).status).toBe(403);
    expect(readStoredSecret(db.rows[0].webhookToken, tokenCtx(PROVIDER))).toBe(TOKEN);
  });
});

describe("POST /api/communications/providers/[id]/webhook-token/reveal", () => {
  it("shows a workspace admin the full URL after writing one REVEAL (field name only)", async () => {
    const response = await reveal();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ id: PROVIDER, webhookUrl: `${BASE}/${PROVIDER}/${TOKEN}` });
    expect(access.recordSecretReveal).toHaveBeenCalledTimes(1);
    expect(access.recordSecretReveal).toHaveBeenCalledWith({ actor: admin, purpose: "comm_provider.webhook_token", tenantId: TENANT, rowId: PROVIDER, field: "webhookToken", reason: "reveal" });
    expect(JSON.stringify(access.recordSecretReveal.mock.calls)).not.toContain(TOKEN);
    expect(rate.checkRateLimit).toHaveBeenCalledWith({ key: "comm-provider-webhook-reveal:admin-1", limit: 5, windowSeconds: 60 });
  });

  it("works for a platform admin too", async () => {
    auth.requireCurrentUser.mockResolvedValue({ id: "pa-1", tenantId: TENANT, isPlatformAdmin: true });
    expect((await reveal()).status).toBe(200);
  });

  it("is refused to a non-admin (even with Integrations = Full), without auditing or reading the token", async () => {
    auth.requireCurrentUser.mockResolvedValue(member);
    const response = await reveal();
    expect(response.status).toBe(403);
    expectNoToken(await response.text());
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });

  it("is rate limited per user (5 a minute)", async () => {
    rate.checkRateLimit.mockResolvedValue({ allowed: false, remaining: 0, resetSeconds: 30 });
    const response = await reveal();
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("30");
    expectNoToken(await response.text());
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });

  it("never returns the URL unaudited", async () => {
    access.recordSecretReveal.mockRejectedValue(new Error("audit down"));
    const response = await reveal();
    expect(response.status).toBe(500);
    expectNoToken(await response.text());
  });

  it("404 for another workspace's or an unknown connector, 404 without a token, 409 when it can't be read", async () => {
    expect((await reveal("provider-unknown")).status).toBe(404);
    db.rows[0].tenantId = "tenant-other";
    expect((await reveal()).status).toBe(404);
    db.rows[0].tenantId = TENANT;
    db.rows[0].webhookToken = null;
    expect((await reveal()).status).toBe(404);
    db.rows[0].webhookToken = "v1:AAAA:AAAA:AAAA";
    expect((await reveal()).status).toBe(409);
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });
});

describe("messaging connectors screen", () => {
  const provider = { id: PROVIDER, name: "BSP", channel: "WHATSAPP", providerType: "GENERIC_HTTP", isActive: true, webhookConfigured: true, webhookUrlMasked: `${BASE}/${PROVIDER}/********` } as any;
  const render = (shown: Record<string, unknown> | null) => renderToStaticMarkup(createElement(DialogsProvider, null, createElement(ProviderDeliveryWebhook, {
    provider, s: { shownProviderWebhook: shown, setShownProviderWebhook: () => undefined, setCommunicationProviders: () => undefined } as any,
  })));

  it("shows the masked URL with Reveal and New URL, never the token", () => {
    const out = render(null);
    expect(out).toContain(`${BASE}/${PROVIDER}/********`);
    expect(out).toContain("Reveal");
    expect(out).toContain("New URL");
    expectNoToken(out);
  });

  it("shows the full URL with Copy and Hide and the one-time note right after create or New URL", () => {
    const out = render({ providerId: PROVIDER, value: `${BASE}/${PROVIDER}/${TOKEN}`, once: true });
    expect(out).toContain(TOKEN);
    expect(out).toContain("Copy this URL now");
    expect(out).toContain('aria-label="Copy delivery webhook url"');
    expect(out).toContain('aria-label="Hide delivery webhook url"');
  });

  it("a URL shown for another connector is not shown in this row", () => {
    expectNoToken(render({ providerId: "provider-2", value: `${BASE}/provider-2/${TOKEN}`, once: false }));
  });
});
