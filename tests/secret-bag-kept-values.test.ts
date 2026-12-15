import { beforeEach, describe, expect, it, vi } from "vitest";

// G5 §3.6 review fix: the "kept value" round trip of secret bags. Screens see each saved key as
// "********"; a save must keep the stored value, never write the marker over it (messaging connector
// secretConfig and AI provider secretConfig).
const db = vi.hoisted(() => ({ providers: [] as Array<Record<string, any>>, ai: null as null | Record<string, any> }));
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn() }));
const crm = vi.hoisted(() => ({ createAuditLog: vi.fn(async () => undefined) }));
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
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()), assertTenantModule: vi.fn(async () => undefined), assertModuleEnabled: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => []) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));
vi.mock("@/lib/server/outbound-request-guard", () => ({ assertSafeOutboundUrl: vi.fn(async () => undefined), assertSafeSmtpDestination: vi.fn(async () => undefined), UnsafeDestinationError: class extends Error {} }));
// CommunicationProviderConfig and AiProviderSettings rows, through the SQL the code really sends
// (including the "replace the secret bag?" flag).
vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async (sql: string, params: any[] = []) => (sql.includes('from "CommunicationProviderConfig"') ? db.providers.filter((row) => row.tenantId === params[0]).map((row) => ({ ...row })) : [])),
  queryOne: vi.fn(async (sql: string, params: any[] = []) => {
    const text = sql.trim().toLowerCase();
    if (sql.includes('"AiProviderSettings"')) return db.ai && db.ai.tenantId === params[0] ? structuredClone(db.ai) : null;
    if (!sql.includes('"CommunicationProviderConfig"')) return null;
    if (text.startsWith("select")) {
      const row = db.providers.find((item) => item.tenantId === params[0] && item.channel === params[1] && item.name === params[2]);
      return row ? { id: row.id, secretConfig: structuredClone(row.secretConfig) } : null;
    }
    if (text.startsWith("insert")) {
      const [id, tenantId, channel, providerType, name, config, secretConfig, isActive, , , webhookToken, replaceSecret] = params;
      const existing = db.providers.find((row) => row.tenantId === tenantId && row.channel === channel && row.name === name);
      if (existing) {
        Object.assign(existing, { providerType, config, isActive }, replaceSecret ? { secretConfig } : {});
        return { ...existing, inserted: false };
      }
      const row = { id, tenantId, channel, providerType, name, config, secretConfig, isActive, webhookToken };
      db.providers.push(row);
      return { ...row, inserted: true };
    }
    return null;
  }),
  queryOneAsSystem: vi.fn(async () => null),
  queryAsSystem: vi.fn(async () => []),
  execute: vi.fn(async (sql: string, params: any[] = []) => {
    if (sql.includes('insert into "AiProviderSettings"')) {
      const previous = db.ai?.secretConfig ?? {};
      db.ai = { tenantId: params[0], enabled: params[1], providerMode: params[2], endpointUrl: params[3], model: params[4], secretConfig: params[14] ? params[5] : previous, maxTokensPerRequest: params[6], timeoutMs: params[7], allowedModules: params[10], approvalRequiredForExternalSends: params[11] };
    }
    return 1;
  }),
  executeAsSystem: vi.fn(async () => 1),
  jsonbParam: (value: unknown) => value,
}));

import { GET as providersGet, PUT as providersPut } from "@/app/api/communications/providers/route";
import { GET as aiGet, PATCH as aiPatch } from "@/app/api/ai/settings/route";
import { mergeSecretBag, SecretBagKeptError } from "@/lib/server/secret-bag-merge";
import { SECRET_BAG_KEPT, secretBagChanges } from "@/lib/secret-bag";
import { decryptSecretAtRest, openSecretJson, sealSecretJson } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";

const TENANT = "tenant-1";
const admin = { id: "admin-1", tenantId: TENANT, isTenantAdmin: true } as any;
const PASSWORD = "smtp-password-REAL-1";
const USERNAME = "mailer@example.com";
const TOKEN = "bsp-token-REAL-2";
const providerCtx = (rowId: string) => ({ purpose: "comm_provider.secret_config" as const, tenantId: TENANT, ref: credentialRef("comm_provider.secret_config", rowId) });
const storedProviderBag = (name = "SMTP") => {
  const row = db.providers.find((item) => item.name === name)!;
  return openSecretJson(row.secretConfig, providerCtx(row.id));
};

const req = (url: string, init?: RequestInit) => new Request(`http://localhost${url}`, init);
const json = (method: string, url: string, body: unknown) => req(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const saveProvider = (body: Record<string, unknown>) => providersPut(json("PUT", "/api/communications/providers", body));

function expectNoStored(text: string) {
  for (const value of [PASSWORD, USERNAME, TOKEN, "sk-ai-REAL-3", "org-REAL-4"]) expect(text).not.toContain(value);
  expect(text).not.toMatch(/"v[12]:/);
}

beforeEach(() => {
  process.env.APP_URL = "https://crm.example.com";
  db.providers = [{ id: "p-1", tenantId: TENANT, channel: "EMAIL", providerType: "SMTP", name: "SMTP", config: { host: "smtp.example.com", port: 587 }, isActive: true, webhookToken: null, secretConfig: sealSecretJson({ username: USERNAME, password: PASSWORD, headers: { "X-Key": TOKEN } }, providerCtx("p-1")) }];
  db.ai = null;
  auth.requireCurrentUser.mockReset().mockResolvedValue(admin);
  crm.createAuditLog.mockReset().mockResolvedValue(undefined);
  access.recordCredentialChange.mockReset().mockResolvedValue(undefined);
  access.recordSecretReveal.mockReset().mockResolvedValue(undefined);
});

describe("mergeSecretBag", () => {
  const stored = () => ({ a: "1", b: "2" });
  it("keeps absent and masked keys, replaces typed ones, removes null ones", () => {
    expect(mergeSecretBag({ a: SECRET_BAG_KEPT, c: "3", b: null }, stored)).toEqual({ changed: true, bag: { a: "1", c: "3" }, changedKeys: ["c", "b"] });
  });
  it("{} or an all-masked bag changes nothing", () => {
    expect(mergeSecretBag({}, stored).changed).toBe(false);
    expect(mergeSecretBag({ a: SECRET_BAG_KEPT, b: SECRET_BAG_KEPT }, stored)).toEqual({ changed: false, bag: { a: "1", b: "2" }, changedKeys: [] });
    expect(mergeSecretBag(undefined, stored).changed).toBe(false);
  });
  it("refuses a masked key with nothing stored, naming the key only", () => {
    expect(() => mergeSecretBag({ z: SECRET_BAG_KEPT }, stored)).toThrow(SecretBagKeptError);
    try { mergeSecretBag({ z: SECRET_BAG_KEPT }, stored); } catch (error) { expect((error as SecretBagKeptError).key).toBe("z"); expect((error as Error).message).toBe("SECRET_KEPT_MISSING"); }
  });
  it("an unreadable stored bag can be replaced but not kept", () => {
    const broken = () => { throw new Error("SECRET_DECRYPT_FAILED"); };
    expect(() => mergeSecretBag({ a: SECRET_BAG_KEPT }, broken)).toThrow("SECRET_KEPT_UNREADABLE");
    expect(mergeSecretBag({ a: "new" }, broken)).toEqual({ changed: true, bag: { a: "new" }, changedKeys: ["a"] });
  });
  it("with emptyMeans=keep a blank value is treated as absent", () => {
    expect(mergeSecretBag({ a: "" }, stored, { emptyMeans: "keep" }).changed).toBe(false);
  });
  it("the screen helper sends only typed keys", () => {
    expect(secretBagChanges({ a: SECRET_BAG_KEPT, b: "new", c: null })).toEqual({ b: "new", c: null });
    expect(secretBagChanges({ a: SECRET_BAG_KEPT })).toEqual({});
  });
});

describe("messaging connector secretConfig round trip", () => {
  const listed = async () => (await (await providersGet(req("/api/communications/providers"))).json())[0];

  it("sending the listed (masked) connector back unchanged keeps every stored value", async () => {
    const row = await listed();
    expect(row.secretConfig).toEqual({ username: SECRET_BAG_KEPT, password: SECRET_BAG_KEPT, headers: SECRET_BAG_KEPT });
    const response = await saveProvider({ ...row, config: row.config });
    expect(response.status).toBe(200);
    expect(storedProviderBag()).toEqual({ username: USERNAME, password: PASSWORD, headers: { "X-Key": TOKEN } });
    expect(access.recordCredentialChange).not.toHaveBeenCalled();
    expectNoStored(await response.clone().text());
  });

  it("toggling enabled (save, toggle, save again) keeps the secrets", async () => {
    const first = await (await saveProvider({ ...(await listed()), isActive: true })).json();
    await saveProvider({ ...first, isActive: false });
    expect(db.providers[0].isActive).toBe(false);
    expect(storedProviderBag()).toEqual({ username: USERNAME, password: PASSWORD, headers: { "X-Key": TOKEN } });
  });

  it("what the screen sends (only changed keys) changes one key and keeps the others", async () => {
    const form = { ...(await listed()), secretConfig: { username: SECRET_BAG_KEPT, password: "new-password-5", headers: SECRET_BAG_KEPT } };
    const response = await saveProvider({ ...form, secretConfig: secretBagChanges(form.secretConfig) });
    expect(response.status).toBe(200);
    expect(storedProviderBag()).toEqual({ username: USERNAME, password: "new-password-5", headers: { "X-Key": TOKEN } });
    expect(access.recordCredentialChange).toHaveBeenCalledWith(expect.objectContaining({ purpose: "comm_provider.secret_config", fields: ["password"] }));
    const text = await response.text();
    expect(text).not.toContain("new-password-5");
    expectNoStored(text);
  });

  it("a full masked bag with one key changed (an API client) also keeps the others; null removes a key", async () => {
    await saveProvider({ channel: "EMAIL", providerType: "SMTP", name: "SMTP", config: {}, secretConfig: { username: SECRET_BAG_KEPT, password: SECRET_BAG_KEPT, headers: null } });
    expect(storedProviderBag()).toEqual({ username: USERNAME, password: PASSWORD });
  });

  it("a masked key with nothing stored behind it is refused, and nothing is written", async () => {
    const before = structuredClone(db.providers[0].secretConfig);
    const response = await saveProvider({ channel: "EMAIL", providerType: "SMTP", name: "SMTP", config: {}, secretConfig: { apiKey: SECRET_BAG_KEPT } });
    expect(response.status).toBe(400);
    expect((await response.json()).message).toContain('"apiKey"');
    expect(db.providers[0].secretConfig).toEqual(before);
    const fresh = await saveProvider({ channel: "SMS", providerType: "GENERIC_HTTP", name: "New", config: {}, secretConfig: { token: SECRET_BAG_KEPT } });
    expect(fresh.status).toBe(400);
    expect(db.providers.some((row) => row.name === "New")).toBe(false);
  });

  it("the stored marker is never written", async () => {
    await saveProvider({ ...(await listed()) });
    expect(JSON.stringify(storedProviderBag())).not.toContain(SECRET_BAG_KEPT);
  });
});

describe("AI provider secretConfig round trip", () => {
  const ctx = { purpose: "ai_provider.secret_config" as const, tenantId: TENANT, ref: credentialRef("ai_provider.secret_config", TENANT) };
  const patch = (body: Record<string, unknown>) => aiPatch(json("PATCH", "/api/ai/settings", body));
  const storedAi = () => Object.fromEntries(Object.entries(db.ai!.secretConfig as Record<string, string>).map(([key, value]) => [key, decryptSecretAtRest(value, ctx)]));
  const base = { enabled: true, providerMode: "EXTERNAL_API", endpointUrl: "https://ai.example.com/v1", model: "m" };

  beforeEach(async () => {
    await patch({ ...base, secretConfig: { apiKey: "sk-ai-REAL-3", orgId: "org-REAL-4" } });
  });

  it("GET masks, and sending it back (or toggling enabled) keeps every value", async () => {
    const response = await aiGet(req("/api/ai/settings"));
    const text = await response.text();
    expectNoStored(text);
    const settings = JSON.parse(text);
    expect(settings.secretConfig).toEqual({ apiKey: SECRET_BAG_KEPT, orgId: SECRET_BAG_KEPT });
    const saved = await patch({ ...settings, enabled: false });
    expect(saved.status).toBe(200);
    expectNoStored(await saved.text());
    expect(storedAi()).toEqual({ apiKey: "sk-ai-REAL-3", orgId: "org-REAL-4" });
  });

  it("changing one key keeps the others (it used to replace the whole bag)", async () => {
    await patch({ ...base, secretConfig: { apiKey: SECRET_BAG_KEPT, orgId: "org-new-6" } });
    expect(storedAi()).toEqual({ apiKey: "sk-ai-REAL-3", orgId: "org-new-6" });
    await patch({ ...base, secretConfig: { apiKey: "sk-new-7" } }); // what the AI screen sends
    expect(storedAi()).toEqual({ apiKey: "sk-new-7", orgId: "org-new-6" });
  });

  it("a masked key with nothing stored is refused", async () => {
    const response = await patch({ ...base, secretConfig: { webhookSecret: SECRET_BAG_KEPT } });
    expect(response.status).toBe(400);
    expect(storedAi()).toEqual({ apiKey: "sk-ai-REAL-3", orgId: "org-REAL-4" });
  });
});
