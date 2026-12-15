import { describe, expect, it } from "vitest";
import { isEncryptedSecret, readStoredSecret, sealSecret } from "@/lib/server/secret-encryption";
import {
  hasPlaintextTelephonySecrets,
  openClickToCallHeaders,
  openStoredSecretOrNull,
  sealClickToCallHeaders,
  sealTelephonySecrets,
  telephonyHeaderContext,
  telephonySecretContext,
} from "@/lib/server/telephony-secrets";

const T = "tenant-1";
const headers = telephonyHeaderContext("clickToCallHeaders", T);
const webhook = telephonySecretContext("telephony.webhook_secret", T);

// The telephony webhook secrets and click-to-call header values are stored encrypted; plain
// text written earlier is still read.
describe("click-to-call header values", () => {
  it("are sealed one by one; key names and empty values stay as they are", () => {
    const sealed = sealClickToCallHeaders([{ key: "X-Api-Key", value: "dialer-key" }, { key: "X-Empty", value: "" }], headers);
    expect(sealed[0].key).toBe("X-Api-Key");
    expect(isEncryptedSecret(sealed[0].value)).toBe(true);
    expect(sealed[1]).toEqual({ key: "X-Empty", value: "" });
    expect(JSON.stringify(sealed)).not.toContain("dialer-key");
  });

  it("open both sealed and legacy plain values", () => {
    expect(openClickToCallHeaders([{ key: "A", value: sealSecret("one", headers) }, { key: "B", value: "legacy" }], headers)).toEqual([{ key: "A", value: "one" }, { key: "B", value: "legacy" }]);
    expect(openClickToCallHeaders(undefined, headers)).toEqual([]);
  });

  it("seal a typed value that is itself a ciphertext as literal text (G5 review item 1)", () => {
    const once = sealClickToCallHeaders([{ key: "A", value: "v" }], headers);
    const typed = sealClickToCallHeaders(once, headers);
    expect(typed[0].value).not.toBe(once[0].value);
    expect(openClickToCallHeaders(typed, headers)).toEqual([{ key: "A", value: once[0].value }]);
  });

  it("a stored config is sealed once: sealed header values are kept as stored", () => {
    const sealed = sealTelephonySecrets({ clickToCallHeaders: [{ key: "A", value: "v" }] }, T);
    expect(sealTelephonySecrets(sealed, T)).toEqual(sealed);
  });
});

describe("telephony config", () => {
  const legacy = { provider: "custom", webhookSecret: "current", previousWebhookSecret: "old", previousWebhookSecretExpiresAt: null, clickToCallHeaders: [{ key: "X-Api-Key", value: "k" }] };

  it("finds plain text and seals all of it, once", () => {
    expect(hasPlaintextTelephonySecrets(legacy)).toBe(true);
    const sealed = sealTelephonySecrets(legacy, T);
    expect(hasPlaintextTelephonySecrets(sealed)).toBe(false);
    expect(readStoredSecret(sealed.webhookSecret as string, webhook)).toBe("current");
    expect(readStoredSecret(sealed.previousWebhookSecret as string, webhook)).toBe("old");
    expect(sealed.provider).toBe("custom");
    expect(sealTelephonySecrets(sealed, T)).toEqual(sealed);
    expect(hasPlaintextTelephonySecrets({ provider: "plivo", webhookSecret: null })).toBe(false);
    expect(hasPlaintextTelephonySecrets(null)).toBe(false);
  });

  // The admin screen's view (no secrets at all since G5 Q4) is tested in tests/telephony-secret-view.test.ts.

  it("an unreadable value opens as null instead of throwing", () => {
    expect(openStoredSecretOrNull("v1:bad:bad:bad", webhook)).toBeNull();
  });

  it("seals the disposition headers and the connector API key, and reports plain ones", () => {
    const plain = { provider: "custom", callDispositionHeaders: [{ key: "X-Key", value: "disp-secret" }], connectorApiKeyEncrypted: "api-key-1" };
    expect(hasPlaintextTelephonySecrets(plain)).toBe(true);
    const sealed = sealTelephonySecrets(plain, T);
    expect(hasPlaintextTelephonySecrets(sealed)).toBe(false);
    expect(isEncryptedSecret((sealed.callDispositionHeaders as any[])[0].value)).toBe(true);
    expect(readStoredSecret(sealed.connectorApiKeyEncrypted as string, telephonySecretContext("telephony.connector_api_key", T))).toBe("api-key-1");
    expect(sealTelephonySecrets(sealed, T)).toEqual(sealed);
  });
});
