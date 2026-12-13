import { describe, expect, it } from "vitest";
import { isEncryptedSecret, readStoredSecret, sealSecret } from "@/lib/server/secret-encryption";
import {
  hasPlaintextTelephonySecrets,
  openClickToCallHeaders,
  openStoredSecretOrNull,
  sealClickToCallHeaders,
  sealTelephonySecrets,
  telephonyConfigForAdmin,
} from "@/lib/server/telephony-secrets";

// The telephony webhook secrets and click-to-call header values are stored encrypted; plain
// text written earlier is still read.
describe("click-to-call header values", () => {
  it("are sealed one by one; key names and empty values stay as they are", () => {
    const sealed = sealClickToCallHeaders([{ key: "X-Api-Key", value: "dialer-key" }, { key: "X-Empty", value: "" }]);
    expect(sealed[0].key).toBe("X-Api-Key");
    expect(isEncryptedSecret(sealed[0].value)).toBe(true);
    expect(sealed[1]).toEqual({ key: "X-Empty", value: "" });
    expect(JSON.stringify(sealed)).not.toContain("dialer-key");
  });

  it("open both sealed and legacy plain values", () => {
    expect(openClickToCallHeaders([{ key: "A", value: sealSecret("one") }, { key: "B", value: "legacy" }])).toEqual([{ key: "A", value: "one" }, { key: "B", value: "legacy" }]);
    expect(openClickToCallHeaders(undefined)).toEqual([]);
  });

  it("are never sealed twice", () => {
    const once = sealClickToCallHeaders([{ key: "A", value: "v" }]);
    expect(sealClickToCallHeaders(once)).toEqual(once);
  });
});

describe("telephony config", () => {
  const legacy = { provider: "custom", webhookSecret: "current", previousWebhookSecret: "old", previousWebhookSecretExpiresAt: null, clickToCallHeaders: [{ key: "X-Api-Key", value: "k" }] };

  it("finds plain text and seals all of it, once", () => {
    expect(hasPlaintextTelephonySecrets(legacy)).toBe(true);
    const sealed = sealTelephonySecrets(legacy);
    expect(hasPlaintextTelephonySecrets(sealed)).toBe(false);
    expect(readStoredSecret(sealed.webhookSecret as string)).toBe("current");
    expect(readStoredSecret(sealed.previousWebhookSecret as string)).toBe("old");
    expect(sealed.provider).toBe("custom");
    expect(sealTelephonySecrets(sealed)).toEqual(sealed);
    expect(hasPlaintextTelephonySecrets({ provider: "plivo", webhookSecret: null })).toBe(false);
    expect(hasPlaintextTelephonySecrets(null)).toBe(false);
  });

  it("the admin's settings screen gets the current secret and headers in clear, and only whether a previous secret exists", () => {
    expect(telephonyConfigForAdmin(sealTelephonySecrets(legacy))).toMatchObject({
      provider: "custom", webhookSecret: "current", previousWebhookSecret: "set", clickToCallHeaders: [{ key: "X-Api-Key", value: "k" }],
    });
    expect(telephonyConfigForAdmin({ provider: "" })).toMatchObject({ webhookSecret: null, previousWebhookSecret: null, clickToCallHeaders: [] });
  });

  it("an unreadable value shows as empty instead of breaking the screen", () => {
    expect(openStoredSecretOrNull("v1:bad:bad:bad")).toBeNull();
    expect(telephonyConfigForAdmin({ webhookSecret: "v1:bad:bad:bad" }).webhookSecret).toBeNull();
  });

  it("seals the disposition headers and the connector API key, and reports plain ones", () => {
    const plain = { provider: "custom", callDispositionHeaders: [{ key: "X-Key", value: "disp-secret" }], connectorApiKeyEncrypted: "api-key-1" };
    expect(hasPlaintextTelephonySecrets(plain)).toBe(true);
    const sealed = sealTelephonySecrets(plain);
    expect(hasPlaintextTelephonySecrets(sealed)).toBe(false);
    expect(isEncryptedSecret((sealed.callDispositionHeaders as any[])[0].value)).toBe(true);
    expect(readStoredSecret(sealed.connectorApiKeyEncrypted as string)).toBe("api-key-1");
    expect(sealTelephonySecrets(sealed)).toEqual(sealed);
  });

  it("the admin gets disposition headers in clear but never the API key", () => {
    const admin = telephonyConfigForAdmin(sealTelephonySecrets({ callDispositionHeaders: [{ key: "X-Key", value: "disp-secret" }], connectorApiKeyEncrypted: "api-key-1" }));
    expect(admin.callDispositionHeaders).toEqual([{ key: "X-Key", value: "disp-secret" }]);
    expect(admin).not.toHaveProperty("connectorApiKeyEncrypted");
    expect(admin.hasConnectorApiKey).toBe(true);
    expect(telephonyConfigForAdmin({}).hasConnectorApiKey).toBe(false);
  });
});
