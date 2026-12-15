import { beforeEach, describe, expect, it, vi } from "vitest";

// G5 §3.6 rule 1: a voice key hint is an allowed exception only within limits: at most the last 4
// characters, only for keys of at least 16 characters, and each hint shown is audited as REVEAL
// (reason "hint"). Readers without a named viewer (dashboards) get no hint and open no key.
const db = vi.hoisted(() => ({ config: {} as Record<string, any> }));
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn() }));
const voiceAccess = vi.hoisted(() => ({ requireVoiceBotAccess: vi.fn() }));
const access = vi.hoisted(() => ({ recordSecretReveal: vi.fn(async () => undefined), recordCredentialChange: vi.fn(async () => undefined) }));

vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/voice-bot-access", () => voiceAccess);
vi.mock("@/lib/server/secret-access", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/secret-access")>()), ...access }));
vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async () => []),
  queryAsSystem: vi.fn(async () => []),
  queryOne: vi.fn(async (sql: string) => (sql.includes('"VoiceProviderSettings"') ? { config: structuredClone(db.config), updatedAt: "2026-12-01T10:00:00.000Z" } : null)),
  queryOneAsSystem: vi.fn(async () => ({ cost: 0 })),
  execute: vi.fn(async (sql: string, params: any[] = []) => { if (sql.includes('"VoiceProviderSettings"')) db.config = structuredClone(params[1]); return 1; }),
  executeAsSystem: vi.fn(async () => 1),
}));

import { GET as providersGet, PUT as providersPut } from "@/app/api/voice-bots/providers/route";
import { encryptSecretAtRest, type SecretContext } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";
import { getVoiceProviderSettings, KEY_HINT_MIN_LENGTH } from "@/lib/server/voice-providers";
import { savedKeyHelp } from "@/components/voice-bots/providers-panel";

const TENANT = "tenant-a";
const ctx: SecretContext = { purpose: "voice_provider.key", tenantId: TENANT, ref: credentialRef("voice_provider.key", TENANT) };
const LONG = "gsk_live_abcdefghWXYZ"; // 21 characters
const EXACT = "sk-ant-0123456ABCD"; // 18 characters
const SIXTEEN = "AIzaSyAB1234WXYZ"; // exactly 16
const SHORT = "azure-key-12345"; // 15 characters
const viewer = { id: "admin-1", tenantId: TENANT, isTenantAdmin: true };

beforeEach(() => {
  db.config = { groqKey: encryptSecretAtRest(LONG, ctx), claudeKey: encryptSecretAtRest(EXACT, ctx), googleKey: encryptSecretAtRest(SIXTEEN, ctx), azureKey: encryptSecretAtRest(SHORT, ctx), azureRegion: "centralindia" };
  auth.requireCurrentUser.mockReset().mockResolvedValue(viewer);
  voiceAccess.requireVoiceBotAccess.mockReset().mockResolvedValue(undefined);
  access.recordSecretReveal.mockReset().mockResolvedValue(undefined);
  access.recordCredentialChange.mockReset().mockResolvedValue(undefined);
});

describe("voice key hints", () => {
  it("the threshold is 16 characters", () => expect(KEY_HINT_MIN_LENGTH).toBe(16));

  it("gives a named viewer the last 4 characters of keys of at least 16 characters, each audited as REVEAL (hint)", async () => {
    const settings = await getVoiceProviderSettings(TENANT, viewer);
    expect([settings.groq.keyHint, settings.claude.keyHint, settings.google.keyHint, settings.azure.keyHint]).toEqual(["…WXYZ", "…ABCD", "…WXYZ", null]);
    expect(settings.azure.configured).toBe(true);
    expect(access.recordSecretReveal).toHaveBeenCalledTimes(3);
    for (const field of ["groqKey", "claudeKey", "googleKey"]) {
      expect(access.recordSecretReveal).toHaveBeenCalledWith({ actor: viewer, purpose: "voice_provider.key", tenantId: TENANT, rowId: TENANT, field, reason: "hint" });
    }
    const text = JSON.stringify([settings, access.recordSecretReveal.mock.calls]);
    for (const key of [LONG, EXACT, SIXTEEN, SHORT]) expect(text).not.toContain(key.slice(0, -4));
    expect(text).not.toMatch(/"v[12]:/);
  });

  it("gives no hint and writes no REVEAL without a named viewer (dashboards, smokes)", async () => {
    const settings = await getVoiceProviderSettings(TENANT);
    expect([settings.groq.keyHint, settings.claude.keyHint, settings.google.keyHint, settings.azure.keyHint]).toEqual([null, null, null, null]);
    expect(settings.groq.configured).toBe(true);
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });

  it("shows no hint when its REVEAL row can't be written", async () => {
    access.recordSecretReveal.mockRejectedValue(new Error("audit down"));
    const settings = await getVoiceProviderSettings(TENANT, viewer);
    expect([settings.groq.keyHint, settings.claude.keyHint, settings.google.keyHint]).toEqual([null, null, null]);
  });

  it("shows no hint for an unreadable key", async () => {
    db.config = { groqKey: "v1:AAAA:AAAA:AAAA" };
    const settings = await getVoiceProviderSettings(TENANT, viewer);
    expect(settings.groq).toEqual({ configured: true, keyHint: null });
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });
});

describe("/api/voice-bots/providers", () => {
  it("GET carries hints for the signed-in user, never a key or ciphertext, and is not cached", async () => {
    const response = await providersGet(new Request("http://localhost/api/voice-bots/providers"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const text = await response.text();
    for (const key of [LONG, EXACT, SIXTEEN, SHORT]) expect(text).not.toContain(key);
    expect(text).not.toMatch(/"v[12]:/);
    expect(JSON.parse(text).groq.keyHint).toBe("…WXYZ");
    expect(access.recordSecretReveal).toHaveBeenCalledWith(expect.objectContaining({ actor: viewer, reason: "hint" }));
    expect(voiceAccess.requireVoiceBotAccess).toHaveBeenCalledWith(viewer, "manage");
  });

  it("PUT answers with the same audited hints, never the key just typed", async () => {
    const typed = "gsk_new_key_0123456789QRST";
    const response = await providersPut(new Request("http://localhost/api/voice-bots/providers", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ groqKey: typed }) }));
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(typed);
    expect(JSON.parse(text).groq.keyHint).toBe("…QRST");
    expect(access.recordCredentialChange).toHaveBeenCalledWith(expect.objectContaining({ fields: ["groqKey"] }));
  });

  it("is refused below the Manage level, with no key opened or audited", async () => {
    voiceAccess.requireVoiceBotAccess.mockRejectedValue(new Error("FORBIDDEN"));
    expect((await providersGet(new Request("http://localhost/api/voice-bots/providers"))).status).toBe(403);
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
  });
});

describe("Providers screen help text", () => {
  it("shows the hint when there is one, and a plain 'saved' otherwise", () => {
    expect(savedKeyHelp("…WXYZ")).toBe("Saved key ends …WXYZ. Leave empty to keep it.");
    expect(savedKeyHelp(null)).toBe("A key is saved. Leave empty to keep it.");
  });
});
