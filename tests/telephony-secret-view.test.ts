import { beforeEach, describe, expect, it, vi } from "vitest";

// G5 Q4 (owner decision 2026-12-13): telephony header values are write-only, and the webhook
// signing secret is shown once at create/rotate, then only through the audited Reveal.
const db = vi.hoisted(() => ({ row: null as null | Record<string, any>, sql: [] as string[], afterSelect: null as null | (() => void) }));
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn() }));
const audit = vi.hoisted(() => ({ createAuditLog: vi.fn() }));
const gate = vi.hoisted(() => ({ assertTenantModule: vi.fn(), assertModuleEnabled: vi.fn() }));
const rate = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));
const access = vi.hoisted(() => ({ recordSecretReveal: vi.fn(async () => undefined) }));

vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/repositories/leads-postgres", () => audit);
vi.mock("@/lib/server/secret-access", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/secret-access")>()), ...access }));
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()), ...gate }));
vi.mock("@/lib/server/rate-limit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/rate-limit")>()), ...rate }));
vi.mock("@/lib/server/phone", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/phone")>()), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/server/outbound-request-guard", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/outbound-request-guard")>()), assertSafeOutboundUrl: vi.fn(async () => undefined) }));
// One TELEPHONY IntegrationSetting row, read and written through the SQL the code really sends.
vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async () => []),
  execute: vi.fn(async () => ({ rowCount: 1 })),
  queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
    if (!sql.includes('"IntegrationSetting"')) return null;
    const text = sql.trim().toLowerCase();
    if (text.startsWith("select")) {
      const row = db.row ? { ...db.row, config: structuredClone(db.row.config) } : null;
      const hook = db.afterSelect;
      db.afterSelect = null;
      hook?.(); // e.g. a rotation that lands after this read
      return row;
    }
    if (text.startsWith("update") && db.row) {
      db.sql.push(sql);
      if (sql.includes('"webhookToken" = coalesce')) { db.row.webhookToken ??= params[0]; return { webhookToken: db.row.webhookToken }; }
      if (sql.includes('"webhookToken" = $1')) { db.row.webhookToken = params[0]; return { id: db.row.id }; }
      const current = db.row.config ?? {};
      let next: Record<string, any>;
      if (sql.includes("|| $1::jsonb")) next = { ...current, ...structuredClone(params[0] as object) }; // partial merge (rotation)
      else {
        next = structuredClone(params[0] as Record<string, any>);
        // The save overlays the signing-secret fields from the row as it is at write time.
        if (sql.includes("jsonb_strip_nulls")) for (const key of ["webhookSecret", "previousWebhookSecret", "previousWebhookSecretExpiresAt", "webhookSecretChangedAt"]) if (current[key] != null) next[key] = current[key];
      }
      db.row = { ...db.row, config: structuredClone(next) };
      return { ...db.row, config: structuredClone(db.row.config) };
    }
    return null;
  }),
}));

import { GET as settingsGet, POST as settingsPost } from "@/app/api/integrations/telephony/route";
import { POST as rotateRoute } from "@/app/api/integrations/telephony/webhook-secret/rotate/route";
import { POST as revealRoute } from "@/app/api/integrations/telephony/webhook-secret/reveal/route";
import { openClickToCallHeaders, openStoredSecretOrNull, sealTelephonySecrets, telephonyHeaderContext, telephonySecretContext, type TelephonyHeaderField } from "@/lib/server/telephony-secrets";
import { carryStoredSecret, keptSecretGuard, maskedHeaderRows, requestDestination, resolveKeptHeaders, telephonyConfigForBrowser } from "@/lib/server/telephony-secret-view";
import { POST as urlRotateRoute } from "@/app/api/integrations/telephony/call-update-token/rotate/route";
import { POST as urlRevealRoute } from "@/app/api/integrations/telephony/call-update-token/reveal/route";
import { GET as samplesRoute } from "@/app/api/integrations/telephony/samples/route";
import { isEncryptedSecret, isSealedForCurrentWrite, sealSecret } from "@/lib/server/secret-encryption";
import { openCallUpdateToken } from "@/lib/server/telephony-call-update-token";
import { TELEPHONY_SECRET_KEPT } from "@/lib/telephony-config";

const CLICK_SECRET = "Bearer sk-live-click-111";
const ACCOUNT_SECRET = "acct-secret-222";
const PUSH_SECRET = "push-secret-333";
const SIGNING_SECRET = "whsec0123456789abcdef0123456789ab";
const OLD_SIGNING_SECRET = "oldsec0123456789abcdef0123456789";
const API_KEY = "connector-api-key-444";
const PLAIN = [CLICK_SECRET, ACCOUNT_SECRET, PUSH_SECRET, SIGNING_SECRET, OLD_SIGNING_SECRET, API_KEY];

const admin = { id: "admin-1", tenantId: "tenant-a", isTenantAdmin: true } as any;
const fullRole = { id: "int-1", tenantId: "tenant-a", role: { permissions: { modules: { integrations: "full" } } } } as any;
const rep = { id: "rep-1", tenantId: "tenant-a", role: { permissions: { modules: { integrations: "read" } } } } as any;

// Sealing and opening go through telephony-secrets.ts (the owner of this row's crypto), so these
// tests follow its signature.
const TENANT = "tenant-a";
const SETTING = "setting-1";
const sealHeaders = (rows: Array<{ key: string; value: string }>) => sealTelephonySecrets({ clickToCallHeaders: rows }, TENANT, SETTING).clickToCallHeaders as Array<{ key: string; value: string }>;
const openValue = (value: unknown) => openStoredSecretOrNull(value, telephonySecretContext("telephony.webhook_secret", TENANT, SETTING));
const openHeaders = (rows: unknown, field: TelephonyHeaderField = "clickToCallHeaders") => openClickToCallHeaders(rows, telephonyHeaderContext(field, TENANT, SETTING)).map((row) => [row.key, row.value]);

function savedConfig(): Record<string, any> {
  return sealTelephonySecrets({
    provider: "custom", customProviderName: "MCube", clickToCallUrl: "https://dialer.example.com/call", clickToCallMethod: "POST", clickToCallRequestType: "JSON",
    clickToCallHeaders: [{ key: "Authorization", value: CLICK_SECRET }, { key: "X-Account", value: ACCOUNT_SECRET }, { key: "X-Empty", value: "" }],
    callDispositionEnabled: true, callDispositionUrl: "https://dialer.example.com/outcome", callDispositionMethod: "POST", callDispositionRequestType: "JSON",
    callDispositionHeaders: [{ key: "X-Push-Key", value: PUSH_SECRET }],
    connectorApiKeyEncrypted: API_KEY,
    webhookSecret: SIGNING_SECRET,
    webhookSecretChangedAt: "2026-12-01T10:00:00.000Z",
    previousWebhookSecret: OLD_SIGNING_SECRET,
    previousWebhookSecretExpiresAt: "2026-12-02T10:00:00.000Z",
  }, TENANT, SETTING);
}

const ciphertexts = () => {
  const config = db.row?.config ?? {};
  return [config.webhookSecret, config.previousWebhookSecret, config.connectorApiKeyEncrypted, ...[...(config.clickToCallHeaders ?? []), ...(config.callDispositionHeaders ?? [])].map((row: any) => row.value)]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
};

function expectNoSecrets(text: string, extra: string[] = []) {
  for (const secret of [...PLAIN, ...extra]) expect(text).not.toContain(secret);
  expect(text).not.toMatch(/"v[12]:/);
}

const req = (url: string, init?: RequestInit) => new Request(`http://localhost${url}`, init);
const postJson = (url: string, body: unknown) => req(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  db.row = { id: "setting-1", type: "TELEPHONY", isActive: true, updatedAt: "2026-12-01T10:00:00.000Z", webhookToken: "t".repeat(64), config: savedConfig() };
  auth.requireCurrentUser.mockReset().mockResolvedValue(admin);
  audit.createAuditLog.mockReset().mockResolvedValue(undefined);
  gate.assertTenantModule.mockReset().mockResolvedValue(undefined);
  gate.assertModuleEnabled.mockReset().mockResolvedValue(undefined);
  rate.checkRateLimit.mockReset().mockResolvedValue({ allowed: true, remaining: 4, resetSeconds: 60 });
  access.recordSecretReveal.mockReset().mockResolvedValue(undefined);
  db.sql = [];
  db.afterSelect = null;
});

describe("telephonyConfigForBrowser", () => {
  it("keeps names and flags, never a value, secret or ciphertext", () => {
    const view = telephonyConfigForBrowser(savedConfig());
    expectNoSecrets(JSON.stringify(view));
    expect(view.clickToCallHeaders).toEqual([
      { key: "Authorization", value: TELEPHONY_SECRET_KEPT, configured: true },
      { key: "X-Account", value: TELEPHONY_SECRET_KEPT, configured: true },
      { key: "X-Empty", value: "", configured: false },
    ]);
    expect(view.callDispositionHeaders).toEqual([{ key: "X-Push-Key", value: TELEPHONY_SECRET_KEPT, configured: true }]);
    expect(view.webhookSecret).toEqual({ configured: true, lastChangedAt: "2026-12-01T10:00:00.000Z" });
    expect(view.previousWebhookSecret).toEqual({ configured: true, expiresAt: "2026-12-02T10:00:00.000Z" });
    expect(view.hasConnectorApiKey).toBe(true);
    for (const key of ["connectorApiKeyEncrypted", "webhookSecretChangedAt", "plivoAuthTokenEncrypted"]) expect(view).not.toHaveProperty(key);
    expect(view).toMatchObject({ provider: "custom", customProviderName: "MCube", clickToCallUrl: "https://dialer.example.com/call" });
  });

  it("says not configured when nothing is saved, and masks legacy plain-text values too", () => {
    expect(telephonyConfigForBrowser({})).toMatchObject({ webhookSecret: { configured: false, lastChangedAt: null }, previousWebhookSecret: { configured: false, expiresAt: null }, clickToCallHeaders: [], hasConnectorApiKey: false });
    expect(maskedHeaderRows([{ key: "X-Legacy", value: "plain-legacy" }])).toEqual([{ key: "X-Legacy", value: TELEPHONY_SECRET_KEPT, configured: true }]);
    expect(JSON.stringify(telephonyConfigForBrowser({ webhookSecret: "plain-legacy-secret" }))).not.toContain("plain-legacy-secret");
  });
});

describe("resolveKeptHeaders (the kept-value protocol)", () => {
  const stored = () => savedConfig().clickToCallHeaders;
  const click = { field: "clickToCallHeaders", tenantId: "tenant-a" } as const;

  it("swaps the marker for the stored value, by saved name, and passes typed values through", () => {
    expect(resolveKeptHeaders([
      { key: "Authorization", value: TELEPHONY_SECRET_KEPT, savedKey: "Authorization" },
      { key: "X-Renamed", value: TELEPHONY_SECRET_KEPT, savedKey: "X-Account" },
      { key: "X-New", value: "typed" },
      { key: "X-Empty", value: "" },
    ], stored(), click)).toEqual([
      { key: "Authorization", value: CLICK_SECRET },
      { key: "X-Renamed", value: ACCOUNT_SECRET },
      { key: "X-New", value: "typed" },
      { key: "X-Empty", value: "" },
    ]);
  });

  it("matches by name ignoring case as a fallback, and gives same-named headers their own values in order", () => {
    expect(resolveKeptHeaders([{ key: "authorization", value: TELEPHONY_SECRET_KEPT }], stored(), click)).toEqual([{ key: "authorization", value: CLICK_SECRET }]);
    const twins = sealHeaders([{ key: "X-Dup", value: "first" }, { key: "X-Dup", value: "second" }]);
    expect(resolveKeptHeaders([{ key: "X-Dup", value: TELEPHONY_SECRET_KEPT }, { key: "X-Dup", value: TELEPHONY_SECRET_KEPT }], twins, click).map((row) => row.value)).toEqual(["first", "second"]);
  });

  it("refuses on save rather than lose a value it can't find or read", () => {
    expect(() => resolveKeptHeaders([{ key: "X-Gone", value: TELEPHONY_SECRET_KEPT, savedKey: "X-Gone" }], stored(), click)).toThrow("TELEPHONY_HEADER_KEPT_MISSING");
    expect(() => resolveKeptHeaders([{ key: "X-Empty", value: TELEPHONY_SECRET_KEPT }], stored(), click)).toThrow("TELEPHONY_HEADER_KEPT_MISSING");
    expect(() => resolveKeptHeaders([{ key: "X-Bad", value: TELEPHONY_SECRET_KEPT }], [{ key: "X-Bad", value: "v1:AAAA:AAAA:AAAA" }], click)).toThrow("TELEPHONY_HEADER_KEPT_UNREADABLE");
  });

  it("in preview treats blank as keep and never throws", () => {
    expect(resolveKeptHeaders([{ key: "Authorization", value: "" }, { key: "X-Gone", value: TELEPHONY_SECRET_KEPT }], stored(), { ...click, mode: "preview" })).toEqual([{ key: "Authorization", value: CLICK_SECRET }, { key: "X-Gone", value: "" }]);
  });
});

describe("GET /api/integrations/telephony", () => {
  it("never contains a saved header value, the signing secret, the API key or any ciphertext", async () => {
    const response = await settingsGet(req("/api/integrations/telephony"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const text = await response.text();
    expectNoSecrets(text, ciphertexts());
    const body = JSON.parse(text);
    expect(body.config.clickToCallHeaders.map((row: any) => row.key)).toEqual(["Authorization", "X-Account", "X-Empty"]);
    expect(body.config.webhookSecret).toEqual({ configured: true, lastChangedAt: "2026-12-01T10:00:00.000Z" });
  });

  it("is refused to a rep without Integrations = Full", async () => {
    auth.requireCurrentUser.mockResolvedValue(rep);
    expect((await settingsGet(req("/api/integrations/telephony"))).status).toBe(403);
  });
});

describe("saving keeps write-only values", () => {
  it("a GET -> POST round trip keeps every value and the signing secret, and the answer leaks nothing", async () => {
    const loaded = await (await settingsGet(req("/api/integrations/telephony"))).json();
    const before = structuredClone(db.row!.config);
    const response = await settingsPost(postJson("/api/integrations/telephony", { ...loaded.config, isActive: true }));
    expect(response.status).toBe(200);
    expectNoSecrets(await response.text(), ciphertexts());
    const after = db.row!.config;
    expect(openHeaders(after.clickToCallHeaders)).toEqual([["Authorization", CLICK_SECRET], ["X-Account", ACCOUNT_SECRET], ["X-Empty", ""]]);
    expect(openHeaders(after.callDispositionHeaders, "callDispositionHeaders")).toEqual([["X-Push-Key", PUSH_SECRET]]);
    // Header values are stored sealed again; the secret fields are the very same stored values.
    expect(JSON.stringify(after.clickToCallHeaders)).not.toContain(CLICK_SECRET);
    for (const field of ["webhookSecret", "previousWebhookSecret", "previousWebhookSecretExpiresAt", "webhookSecretChangedAt", "connectorApiKeyEncrypted"]) expect(after[field]).toBe(before[field]);
    expect(after.clickToCallHeaders.some((row: any) => row.value === TELEPHONY_SECRET_KEPT)).toBe(false);
  });

  it("the settings screen's own payload (draft round trip, with a rename and a replaced value) keeps and changes the right values", async () => {
    const { draftFromServer, draftToPayload } = await import("@/app/dashboard/settings/integrations/phone-system/telephony-draft");
    const loaded = await (await settingsGet(req("/api/integrations/telephony"))).json();
    const draft = draftFromServer(loaded);
    expectNoSecrets(JSON.stringify(draft));
    draft.clickToCallHeaders = [
      { ...draft.clickToCallHeaders[0], value: "Bearer replaced" },
      { ...draft.clickToCallHeaders[1], key: "X-Account-Id" },
    ];
    const response = await settingsPost(postJson("/api/integrations/telephony", draftToPayload(draft)));
    expect(response.status).toBe(200);
    expect(openHeaders(db.row!.config.clickToCallHeaders)).toEqual([["Authorization", "Bearer replaced"], ["X-Account-Id", ACCOUNT_SECRET]]);
    expect(openHeaders(db.row!.config.callDispositionHeaders, "callDispositionHeaders")).toEqual([["X-Push-Key", PUSH_SECRET]]);
  });

  it("a kept marker with nothing saved behind it is refused with a clear message, and nothing is written", async () => {
    const before = structuredClone(db.row!.config);
    const response = await settingsPost(postJson("/api/integrations/telephony", { ...telephonyConfigForBrowser(before), clickToCallHeaders: [{ key: "X-Unknown", value: TELEPHONY_SECRET_KEPT, savedKey: "X-Unknown" }], isActive: true }));
    expect(response.status).toBe(400);
    expect((await response.json()).message).toContain("Reload the page");
    expect(db.row!.config).toEqual(before);
  });
});

describe("POST /api/integrations/telephony/webhook-secret/rotate", () => {
  it("returns the new secret once, audits a REVEAL without the value, and later reads never contain it", async () => {
    const response = await rotateRoute(req("/api/integrations/telephony/webhook-secret/rotate", { method: "POST" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body.webhookSecret).toMatch(/^[0-9a-f]{32}$/);
    expect(body).not.toHaveProperty("settingId");
    expect(body.hasPreviousSecret).toBe(true);
    expect(typeof body.webhookSecretChangedAt).toBe("string");
    expect(openValue(db.row!.config.webhookSecret)).toBe(body.webhookSecret);
    expect(audit.createAuditLog).toHaveBeenCalledWith(admin, "REVEAL", "TELEPHONY_WEBHOOK_SECRET", "setting-1", null, null, { type: "TELEPHONY", field: "webhookSecret", reason: "rotate" });
    expect(access.recordSecretReveal).toHaveBeenCalledWith(expect.objectContaining({ purpose: "telephony.webhook_secret", rowId: "setting-1", field: "webhookSecret", reason: "rotate", auditLog: false }));
    for (const [input] of access.recordSecretReveal.mock.calls as unknown as Array<[Record<string, unknown>]>) {
      expect(Object.keys(input).sort()).toEqual(["actor", "auditLog", "field", "purpose", "reason", "rowId", "tenantId"]);
    }
    expect(JSON.stringify(audit.createAuditLog.mock.calls)).not.toContain(body.webhookSecret);

    const again = await (await settingsGet(req("/api/integrations/telephony"))).text();
    expect(again).not.toContain(body.webhookSecret);
    expect(JSON.parse(again).config.webhookSecret).toEqual({ configured: true, lastChangedAt: body.webhookSecretChangedAt });
  });

  it("does not show the secret when the REVEAL audit row can't be written", async () => {
    audit.createAuditLog.mockImplementation(async (_user: unknown, action: string) => { if (action === "REVEAL") throw new Error("audit down"); });
    const response = await rotateRoute(req("/api/integrations/telephony/webhook-secret/rotate", { method: "POST" }));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(openValue(db.row!.config.webhookSecret)!);
  });

  it("is refused to a rep", async () => {
    auth.requireCurrentUser.mockResolvedValue(rep);
    expect((await rotateRoute(req("/api/integrations/telephony/webhook-secret/rotate", { method: "POST" }))).status).toBe(403);
    expect(openValue(db.row!.config.webhookSecret)).toBe(SIGNING_SECRET);
  });
});

describe("POST /api/integrations/telephony/webhook-secret/reveal", () => {
  const reveal = () => revealRoute(req("/api/integrations/telephony/webhook-secret/reveal", { method: "POST" }));

  it.each([["a workspace admin", admin], ["Integrations = Full", fullRole]])("shows the current secret to %s and writes one REVEAL audit row (field names only)", async (_label, user) => {
    auth.requireCurrentUser.mockResolvedValue(user);
    const response = await reveal();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ webhookSecret: SIGNING_SECRET, lastChangedAt: "2026-12-01T10:00:00.000Z" });
    expect(audit.createAuditLog).toHaveBeenCalledTimes(1);
    expect(audit.createAuditLog).toHaveBeenCalledWith(user, "REVEAL", "TELEPHONY_WEBHOOK_SECRET", "setting-1", null, null, { type: "TELEPHONY", field: "webhookSecret", reason: "reveal" });
    expect(access.recordSecretReveal).toHaveBeenCalledWith(expect.objectContaining({ purpose: "telephony.webhook_secret", rowId: "setting-1", reason: "reveal", auditLog: false }));
    expect(JSON.stringify(audit.createAuditLog.mock.calls)).not.toContain(SIGNING_SECRET);
    expect(rate.checkRateLimit).toHaveBeenCalledWith({ key: `telephony-secret-reveal:${user.id}`, limit: 5, windowSeconds: 60 });
  });

  it("is refused to a rep, without auditing or reading the secret", async () => {
    auth.requireCurrentUser.mockResolvedValue(rep);
    const response = await reveal();
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain(SIGNING_SECRET);
    expect(audit.createAuditLog).not.toHaveBeenCalled();
  });

  it("needs the Telephony module", async () => {
    gate.assertTenantModule.mockRejectedValue(new Error("MODULE_DISABLED:TELEPHONY"));
    const response = await reveal();
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain(SIGNING_SECRET);
    expect(audit.createAuditLog).not.toHaveBeenCalled();
  });

  it("is rate limited per user", async () => {
    rate.checkRateLimit.mockResolvedValue({ allowed: false, remaining: 0, resetSeconds: 42 });
    const response = await reveal();
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("42");
    expect(await response.text()).not.toContain(SIGNING_SECRET);
    expect(audit.createAuditLog).not.toHaveBeenCalled();
  });

  it("never returns the secret unaudited", async () => {
    audit.createAuditLog.mockRejectedValue(new Error("audit down"));
    const response = await reveal();
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(SIGNING_SECRET);
  });

  it("says so when there is no secret yet, or it can't be read", async () => {
    db.row!.config.webhookSecret = null;
    expect((await reveal()).status).toBe(404);
    db.row!.config.webhookSecret = "v1:AAAA:AAAA:AAAA";
    expect((await reveal()).status).toBe(409);
    expect(audit.createAuditLog).not.toHaveBeenCalled();
  });
});


// ---- G5 review fix round ----

describe("review fix 4: kept secrets never follow a changed destination", () => {
  it("compares scheme, host and port only", () => {
    expect(requestDestination("https://Dialer.Example.com/call?x=1")).toBe("https://dialer.example.com");
    expect(requestDestination("https://dialer.example.com:443/a")).toBe("https://dialer.example.com");
    expect(requestDestination("https://dialer.example.com:8443/a")).toBe("https://dialer.example.com:8443");
    expect(requestDestination("https://good.example.com@evil.example.net/a")).toBe("https://good.example.com@evil.example.net");
    expect(requestDestination("https://{{lead.custom}}.example.com/a")).toBe("https://{{lead.custom}}.example.com");
    expect(requestDestination("")).toBeNull();
    const stored = { clickToCallUrl: "https://dialer.example.com/call", callDispositionUrl: "https://dialer.example.com/outcome" };
    expect(keptSecretGuard(stored, { ...stored, clickToCallUrl: "https://dialer.example.com/v2/call?k=1" })).toEqual({ clickToCallHeaders: false, callDispositionHeaders: false, connectorApiKey: false });
    expect(keptSecretGuard(stored, { ...stored, clickToCallUrl: "https://evil.example.net/call" })).toMatchObject({ clickToCallHeaders: true, callDispositionHeaders: false, connectorApiKey: false });
    expect(keptSecretGuard(stored, { ...stored, clickToCallUrl: "https://evil.example.net/call", clickToCallTemplate: '{"k":"{{ connector.apiKey }}"}' }).connectorApiKey).toBe(true);
    expect(keptSecretGuard(stored, { ...stored, callDispositionUrl: "https://evil.example.net/o", callDispositionHeaders: [{ key: "X", value: "{{connector.apiKey|none}}" }] })).toMatchObject({ callDispositionHeaders: true, connectorApiKey: true });
  });

  const loadedPayload = async () => (await (await settingsGet(req("/api/integrations/telephony"))).json()).config;

  it("refuses kept header values when the click-to-call URL moves to another server, and writes nothing", async () => {
    const before = structuredClone(db.row!.config);
    const response = await settingsPost(postJson("/api/integrations/telephony", { ...(await loadedPayload()), clickToCallUrl: "https://attacker.example.net/collect", isActive: true }));
    expect(response.status).toBe(400);
    expect((await response.json()).message).toContain("type its value again");
    expect(db.row!.config).toEqual(before);
  });

  it("refuses kept outcome header values when the outcome URL moves to another server", async () => {
    const response = await settingsPost(postJson("/api/integrations/telephony", { ...(await loadedPayload()), callDispositionUrl: "https://attacker.example.net/o", isActive: true }));
    expect(response.status).toBe(400);
  });

  it("refuses a kept connector key when a moved request uses {{connector.apiKey}}, and accepts a retyped one", async () => {
    const loaded = await loadedPayload();
    const moved = { ...loaded, clickToCallHeaders: [{ key: "Authorization", value: "Bearer retyped" }], clickToCallUrl: "https://attacker.example.net/c?k={{connector.apiKey}}", isActive: true };
    const refused = await settingsPost(postJson("/api/integrations/telephony", moved));
    expect(refused.status).toBe(400);
    expect((await refused.json()).message).toContain("Type the API key again");
    const typed = await settingsPost(postJson("/api/integrations/telephony", { ...moved, connectorApiKey: "new-key-for-new-server" }));
    expect(typed.status).toBe(200);
    expect(openStoredSecretOrNull(db.row!.config.connectorApiKeyEncrypted, telephonySecretContext("telephony.connector_api_key", TENANT, SETTING))).toBe("new-key-for-new-server");
  });

  it("keeps everything when only the path changes, or when the moved request does not use the key", async () => {
    const loaded = await loadedPayload();
    expect((await settingsPost(postJson("/api/integrations/telephony", { ...loaded, clickToCallUrl: "https://dialer.example.com/v2/call", isActive: true }))).status).toBe(200);
    expect(openHeaders(db.row!.config.clickToCallHeaders)[0]).toEqual(["Authorization", CLICK_SECRET]);
    const again = await loadedPayload();
    const moved = await settingsPost(postJson("/api/integrations/telephony", { ...again, clickToCallUrl: "https://new-dialer.example.org/call", clickToCallHeaders: [{ key: "Authorization", value: "Bearer typed" }], isActive: true }));
    expect(moved.status).toBe(200);
    expect(openStoredSecretOrNull(db.row!.config.connectorApiKeyEncrypted, telephonySecretContext("telephony.connector_api_key", TENANT, SETTING))).toBe(API_KEY);
  });

  it("preview mode never opens stored values for a moved request", () => {
    const rows = resolveKeptHeaders([{ key: "Authorization", value: TELEPHONY_SECRET_KEPT, savedKey: "Authorization" }, { key: "X-Account", value: "" }], savedConfig().clickToCallHeaders, { field: "clickToCallHeaders", tenantId: TENANT, mode: "preview", destinationChanged: true });
    expect(rows).toEqual([{ key: "Authorization", value: "" }, { key: "X-Account", value: "" }]);
    expect(() => resolveKeptHeaders([{ key: "Authorization", value: TELEPHONY_SECRET_KEPT }], savedConfig().clickToCallHeaders, { field: "clickToCallHeaders", tenantId: TENANT, destinationChanged: true })).toThrow("TELEPHONY_HEADER_KEPT_DESTINATION_CHANGED");
  });
});

describe("review fix 7: the call-update token is sealed, masked and revealed only with an audit", () => {
  const REAL = "t".repeat(64);

  it("GET and save return masked URLs and configured, never the token", async () => {
    const get = await settingsGet(req("/api/integrations/telephony"));
    const text = await get.text();
    expect(text).not.toContain(REAL);
    const body = JSON.parse(text);
    expect(body).not.toHaveProperty("webhookToken");
    expect(body.callUpdateUrl).toMatch(/\/api\/integrations\/telephony\/webhook\/u\/setting-1\/\*{8}$/);
    expect(body.routingLookupUrl).toMatch(/\/api\/integrations\/telephony\/routing\/u\/setting-1\/\*{8}$/);
    expect(body.callUpdateToken).toEqual({ configured: true });
    const saved = await settingsPost(postJson("/api/integrations/telephony", { ...body.config, isActive: true }));
    expect(await saved.text()).not.toContain(REAL);
  });

  it("samples show YOUR_TOKEN, never the token", async () => {
    const text = await (await samplesRoute(req("/api/integrations/telephony/samples"))).text();
    expect(text).not.toContain(REAL);
    expect(JSON.parse(text).samples[0].url).toContain("/webhook/u/setting-1/YOUR_TOKEN");
  });

  it("Get a new URL stores a sealed token, shows the URLs once with a REVEAL (rotate) row, and is rate limited", async () => {
    const response = await urlRotateRoute(req("/api/integrations/telephony/call-update-token/rotate", { method: "POST" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body).not.toHaveProperty("settingId");
    const token = body.callUpdateUrl.split("/").pop();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(body.routingLookupUrl.endsWith(`/routing/u/setting-1/${token}`)).toBe(true);
    expect(db.row!.webhookToken).not.toBe(token);
    expect(isEncryptedSecret(db.row!.webhookToken)).toBe(true);
    expect(openCallUpdateToken(db.row!.webhookToken, TENANT, SETTING)).toBe(token);
    expect(access.recordSecretReveal).toHaveBeenCalledWith(expect.objectContaining({ purpose: "telephony.call_update_token", tenantId: TENANT, rowId: SETTING, field: "webhookToken", reason: "rotate" }));
    expect(JSON.stringify(access.recordSecretReveal.mock.calls)).not.toContain(token);
    expect(await (await settingsGet(req("/api/integrations/telephony"))).text()).not.toContain(token);

    rate.checkRateLimit.mockResolvedValue({ allowed: false, remaining: 0, resetSeconds: 30 });
    const limited = await urlRotateRoute(req("/api/integrations/telephony/call-update-token/rotate", { method: "POST" }));
    expect(limited.status).toBe(429);
    expect(rate.checkRateLimit).toHaveBeenLastCalledWith({ key: "telephony-url-rotate:admin-1", limit: 5, windowSeconds: 60 });
  });

  it("Get a new URL never shows the URLs unaudited, and is refused to a rep", async () => {
    access.recordSecretReveal.mockRejectedValueOnce(new Error("audit down"));
    const response = await urlRotateRoute(req("/api/integrations/telephony/call-update-token/rotate", { method: "POST" }));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(openCallUpdateToken(db.row!.webhookToken, TENANT, SETTING)!);
    auth.requireCurrentUser.mockResolvedValue(rep);
    expect((await urlRotateRoute(req("/api/integrations/telephony/call-update-token/rotate", { method: "POST" }))).status).toBe(403);
  });

  const revealUrls = () => urlRevealRoute(req("/api/integrations/telephony/call-update-token/reveal", { method: "POST" }));

  it("Reveal shows both URLs (legacy plain token and sealed token alike) with a REVEAL (reveal) row", async () => {
    let response = await revealUrls();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ callUpdateUrl: expect.stringMatching(new RegExp(`/webhook/u/setting-1/${REAL}$`)), routingLookupUrl: expect.stringMatching(new RegExp(`/routing/u/setting-1/${REAL}$`)) });
    expect(access.recordSecretReveal).toHaveBeenCalledWith(expect.objectContaining({ purpose: "telephony.call_update_token", rowId: SETTING, reason: "reveal" }));
    db.row!.webhookToken = sealSecret("e".repeat(64), { purpose: "telephony.call_update_token", tenantId: TENANT });
    response = await revealUrls();
    expect((await response.json()).callUpdateUrl.endsWith("e".repeat(64))).toBe(true);
    expect(rate.checkRateLimit).toHaveBeenCalledWith({ key: "telephony-url-reveal:admin-1", limit: 5, windowSeconds: 60 });
  });

  it("Reveal: rep 403, module off 403, rate limit 429, audit failure 500, none 404, unreadable 409 -- none carries the token", async () => {
    auth.requireCurrentUser.mockResolvedValue(rep);
    let response = await revealUrls();
    expect(response.status).toBe(403);
    auth.requireCurrentUser.mockResolvedValue(admin);
    gate.assertTenantModule.mockRejectedValueOnce(new Error("MODULE_DISABLED:TELEPHONY"));
    expect((await revealUrls()).status).toBe(403);
    rate.checkRateLimit.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 60 });
    expect((await revealUrls()).status).toBe(429);
    access.recordSecretReveal.mockRejectedValueOnce(new Error("audit down"));
    response = await revealUrls();
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(REAL);
    db.row!.webhookToken = "v1:AAAA:AAAA:AAAA";
    expect((await revealUrls()).status).toBe(409);
    db.row!.webhookToken = null;
    expect((await revealUrls()).status).toBe(404);
  });
});

describe("review fix M4: a save or rotation never writes a stale ciphertext back", () => {
  const ctx = { purpose: "telephony.webhook_secret", tenantId: TENANT } as const;

  it("carryStoredSecret keeps a current value, seals plain text, and keeps an unreadable value as it is", () => {
    const current = sealSecret("abc-secret", ctx);
    expect(isSealedForCurrentWrite(current)).toBe(true);
    expect(carryStoredSecret(current, ctx)).toBe(current);
    const sealed = carryStoredSecret("legacy-plain", ctx) as string;
    expect(isEncryptedSecret(sealed)).toBe(true);
    expect(openStoredSecretOrNull(sealed, ctx)).toBe("legacy-plain");
    expect(carryStoredSecret("v1:AAAA:AAAA:AAAA", ctx)).toBe("v1:AAAA:AAAA:AAAA");
    expect(carryStoredSecret(null, ctx)).toBeNull();
  });

  it("the save takes the signing-secret fields from the row at write time, so a rotation during a save is kept", async () => {
    const loaded = (await (await settingsGet(req("/api/integrations/telephony"))).json()).config;
    // A rotation (or a rewrap) lands after the save read the row and before it writes.
    const rotated = sealSecret("rotated-meanwhile", ctx);
    db.afterSelect = () => { db.row!.config.webhookSecret = rotated; };
    expect((await settingsPost(postJson("/api/integrations/telephony", { ...loaded, isActive: true }))).status).toBe(200);
    expect(db.sql.some((sql) => sql.includes("jsonb_strip_nulls") && sql.includes("'webhookSecret', config->'webhookSecret'"))).toBe(true);
    expect(db.row!.config.webhookSecret).toBe(rotated);
  });

  it("a signing-secret rotation writes only its own fields (jsonb merge), never the other ciphertexts", async () => {
    await rotateRoute(req("/api/integrations/telephony/webhook-secret/rotate", { method: "POST" }));
    const update = db.sql.find((sql) => sql.includes("set config"));
    expect(update).toContain("|| $1::jsonb");
    const { queryOne } = await import("@/lib/db/query");
    const params = (queryOne as unknown as { mock: { calls: Array<[string, unknown[]]> } }).mock.calls.find(([sql]) => sql.includes("|| $1::jsonb"))![1][0] as Record<string, unknown>;
    expect(Object.keys(params).sort()).toEqual(["previousWebhookSecret", "previousWebhookSecretExpiresAt", "webhookSecret", "webhookSecretChangedAt"]);
    expect(openHeaders(db.row!.config.clickToCallHeaders)[0]).toEqual(["Authorization", CLICK_SECRET]);
  });

  it("the signing-secret rotation is rate limited (5 a minute per user)", async () => {
    rate.checkRateLimit.mockResolvedValue({ allowed: false, remaining: 0, resetSeconds: 60 });
    const response = await rotateRoute(req("/api/integrations/telephony/webhook-secret/rotate", { method: "POST" }));
    expect(response.status).toBe(429);
    expect(rate.checkRateLimit).toHaveBeenCalledWith({ key: "telephony-secret-rotate:admin-1", limit: 5, windowSeconds: 60 });
    expect(openStoredSecretOrNull(db.row!.config.webhookSecret, ctx)).toBe(SIGNING_SECRET);
  });
});
