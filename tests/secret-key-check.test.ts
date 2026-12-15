import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canaryCiphertext, newKey, sealedValue, writeKeyringFile, keyringOf, type KeyringFixture } from "./helpers/keyring-fixtures";

// Phase B B1-3: the weekly restore test proves the LIVE master key (never one from the backup) opens
// the sealed values in the restored database (spec §19, G5 contract).
async function sealWith(key: string, plaintext: string) {
  const previous = process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY;
  process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY = key;
  try {
    const { encryptSecretAtRest } = await import("../src/lib/server/secret-encryption");
    return encryptSecretAtRest(plaintext, { purpose: "key_check", tenantId: "tenant-1" });
  } finally {
    if (previous === undefined) delete process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY;
    else process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY = previous;
  }
}

describe("secret-key-check (B1-3, spec §19)", () => {
  const KEY = "live-master-key-0123456789abcdef0123456789";

  it("passes when every sealed value opens with the live key, and never prints plaintext", async () => {
    const { checkSealedValues, main } = await import("../scripts/ops/secret-key-check");
    const a = await sealWith(KEY, "plivo-token-PLAINTEXT");
    const b = await sealWith(KEY, "smtp-password-PLAINTEXT");
    expect(checkSealedValues(KEY, [a, b])).toEqual({ checked: 2, opened: 2, failed: 0 });
    const lines: string[] = [];
    const code = await main(`${KEY}\n${a}\n${b}\n`, (line) => lines.push(line));
    expect(code).toBe(0);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({ ok: true, checked: 2, opened: 2, failed: 0 });
    expect(lines.join("")).not.toContain("PLAINTEXT");
    expect(lines.join("")).not.toContain(KEY);
  });

  it("fails when a value was sealed with a different key", async () => {
    const { main } = await import("../scripts/ops/secret-key-check");
    const other = await sealWith("some-other-key-0123456789abcdef0123456789", "x");
    const good = await sealWith(KEY, "y");
    const lines: string[] = [];
    expect(await main(`${KEY}\n${good}\n${other}\n`, (line) => lines.push(line))).toBe(1);
    expect(JSON.parse(lines[0])).toEqual({ ok: false, checked: 2, opened: 1, failed: 1 });
  });

  it("treats no sealed values as a pass with checked 0, and a missing key as a usage error", async () => {
    const { main } = await import("../scripts/ops/secret-key-check");
    const lines: string[] = [];
    expect(await main(`${KEY}\n`, (line) => lines.push(line))).toBe(0);
    expect(JSON.parse(lines[0])).toMatchObject({ ok: true, checked: 0 });
    expect(await main("\n", (line) => lines.push(line))).toBe(2);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ok: false, error: "SECRET_KEY_MISSING" });
  });

  it("counts garbage that only looks sealed as a failure", async () => {
    const { checkSealedValues } = await import("../scripts/ops/secret-key-check");
    expect(checkSealedValues(KEY, ["v1:AAAA:BBBB:CCCC"])).toEqual({ checked: 1, opened: 0, failed: 1 });
  });
});

// G5 §3.3 / §4.1 step 5: the restore test's keyring mode. Canary rows and sealed values are made by
// the app's own seal function (src/lib/server/secret-encryption.ts); the checker opens them with the
// app's verifyKeyCheckRows and, for v2 samples, its own data-key unwrap (parity proven below).
describe("secret-key-check --canary (G5 restore-test switch)", () => {
  const LEGACY = "legacy-master-key-0123456789abcdef0123456789";
  const RING: KeyringFixture = { current: "k202612", keys: { k202611: newKey(), k202612: newKey() }, legacyV1: LEGACY };
  const dir = mkdtempSync(join(tmpdir(), "g5-canary-check-"));
  let n = 0;
  const ringFile = (fixture: KeyringFixture) => writeKeyringFile(join(dir, `ring-${n++}`), fixture);
  const rows = (fixture: KeyringFixture, ids: string[]) => ids.map(id => `canary ${id} ${canaryCiphertext(fixture, id)}`);
  const material = [LEGACY, ...Object.values(RING.keys)];

  async function run(fixture: KeyringFixture, lines: string[], file = ringFile(fixture)) {
    const { canaryMain } = await import("../scripts/ops/secret-key-check");
    const out: string[] = [];
    const code = await canaryMain(`${lines.join("\n")}\n`, file, line => out.push(line));
    expect(out).toHaveLength(1);
    for (const secret of [...material, "PLAINTEXT", "crm-secret-key-check"]) expect(out[0]).not.toContain(secret);
    return { code, result: JSON.parse(out[0]) };
  }

  it("passes when every key with a canary opens it, the current key has one, and samples open", async () => {
    const { code, result } = await run(RING, [
      ...rows(RING, ["k202611", "k202612", "legacyv1"]),
      sealedValue(RING, "v1"), sealedValue(RING, "k202612"), sealedValue(RING, "k202611", "tenant-2"),
    ]);
    expect(code).toBe(0);
    expect(result).toEqual({
      ok: true, mode: "canary", current: "k202612", keyIds: ["k202611", "k202612"], canaryKeyIds: ["k202611", "k202612", "legacyv1"],
      missing: [], currentMissing: false, failed: [], canaryWithoutKey: [], unexpectedCanary: [], checked: 3, opened: 3, failedSealed: 0, unknownKeyIds: [],
    });
  });

  it("fails when a key does not open its canary (wrong or regenerated key)", async () => {
    const regenerated: KeyringFixture = { ...RING, keys: { ...RING.keys, k202611: newKey() } };
    const { code, result } = await run(RING, [...rows(regenerated, ["k202611"]), ...rows(RING, ["k202612"])]);
    expect(code).toBe(1);
    expect(result).toMatchObject({ ok: false, canaryKeyIds: ["k202612"], failed: [{ keyId: "k202611", code: "SECRET_DECRYPT_FAILED" }] });
  });

  it("fails when a canary row is relabelled with another key id", async () => {
    const swapped = canaryCiphertext(RING, "k202611");
    const { code, result } = await run(RING, [`canary k202612 ${swapped}`]);
    expect(code).toBe(1);
    expect(result.failed).toEqual([{ keyId: "k202612", code: "SECRET_KEY_CHECK_MISMATCH" }]);
  });

  it("fails when the current key has no canary row; a missing non-current key is only reported", async () => {
    const noCurrent = await run(RING, rows(RING, ["k202611", "legacyv1"]));
    expect(noCurrent.code).toBe(1);
    expect(noCurrent.result).toMatchObject({ ok: false, currentMissing: true, missing: ["k202612"] });
    const noOld = await run(RING, rows(RING, ["k202612"]));
    expect(noOld.code).toBe(0);
    expect(noOld.result).toMatchObject({ ok: true, missing: ["k202611", "legacyv1"], canaryKeyIds: ["k202612"] });
  });

  it("fails on a canary row for a key not in the keyring unless that key id is passed as retired (review M9)", async () => {
    const retiredRing: KeyringFixture = { current: "k202610", keys: { k202610: newKey() } };
    const lines = [...rows(RING, ["k202612"]), ...rows(retiredRing, ["k202610"])];
    const unexpected = await run(RING, lines);
    expect(unexpected.code).toBe(1);
    expect(unexpected.result).toMatchObject({ ok: false, canaryWithoutKey: ["k202610"], unexpectedCanary: ["k202610"] });
    const { canaryMain, parseRetiredIds } = await import("../scripts/ops/secret-key-check");
    const out: string[] = [];
    expect(await canaryMain(`${lines.join("\n")}\n`, ringFile(RING), line => out.push(line), ["k202610"])).toBe(0);
    expect(JSON.parse(out[0])).toMatchObject({ ok: true, canaryWithoutKey: ["k202610"], unexpectedCanary: [] });
    expect(parseRetiredIds(["--retired=k202610,legacyv1"])).toEqual(["k202610", "legacyv1"]);
    expect(parseRetiredIds([])).toEqual([]);
    expect(parseRetiredIds(["--retired=K-1"])).toBeNull();
  });

  it("fails a sampled v2 value under a key id the keyring lacks, and a v1 value once legacyV1 is gone", async () => {
    const retired: KeyringFixture = { current: "k202610", keys: { k202610: newKey() } };
    const v2 = await run(RING, [...rows(RING, ["k202612"]), sealedValue(retired, "k202610")]);
    expect(v2.code).toBe(1);
    expect(v2.result).toMatchObject({ ok: false, checked: 1, opened: 0, failedSealed: 1, unknownKeyIds: ["k202610"] });
    const noLegacy: KeyringFixture = { current: RING.current, keys: RING.keys };
    const v1 = await run(noLegacy, [...rows(noLegacy, ["k202612"]), sealedValue(RING, "v1")]);
    expect(v1.code).toBe(1);
    expect(v1.result.unknownKeyIds).toEqual(["legacyv1"]);
  });

  it("fails a sampled v2 value whose data key the same-named live key cannot unwrap", async () => {
    const other: KeyringFixture = { current: "k202612", keys: { k202612: newKey() } };
    const { code, result } = await run(RING, [...rows(RING, ["k202612"]), sealedValue(other, "k202612")]);
    expect(code).toBe(1);
    expect(result).toMatchObject({ failedSealed: 1, unknownKeyIds: [] });
  });

  it("exits 2 for an unreadable or group-readable keyring, or a line it doesn't understand", async () => {
    const { canaryMain } = await import("../scripts/ops/secret-key-check");
    const out: string[] = [];
    expect(await canaryMain("", join(dir, "missing"), line => out.push(line))).toBe(2);
    expect(JSON.parse(out.at(-1)!)).toEqual({ ok: false, mode: "canary", error: "SECRET_KEYRING_UNREADABLE" });
    const open = join(dir, "open-ring");
    writeFileSync(open, "{}", { mode: 0o644 });
    expect(await canaryMain("", open, line => out.push(line))).toBe(2);
    expect(JSON.parse(out.at(-1)!).error).toBe("SECRET_KEYRING_MODE_UNSAFE");
    expect(await canaryMain(`${LEGACY}\n`, ringFile(RING), line => out.push(line))).toBe(2);
    expect(JSON.parse(out.at(-1)!)).toEqual({ ok: false, mode: "canary", error: "SECRET_KEY_CHECK_INPUT_INVALID" });
    expect(out.join("")).not.toContain(LEGACY);
  });

  it("unwrapsDataKey matches secret-encryption.ts: true exactly when the app can open the value", async () => {
    const { unwrapsDataKey } = await import("../scripts/ops/secret-key-check");
    const { openSecretWithoutRecord } = await import("../src/lib/server/secret-encryption");
    const keyring = keyringOf(RING);
    const value = sealedValue(RING, "k202612");
    expect(openSecretWithoutRecord(value, { purpose: "key_check", tenantId: "tenant-1" }, keyring)).toBe("tenant-secret-PLAINTEXT");
    expect(unwrapsDataKey(value, keyring)).toBe(true);
    const wrong = keyringOf({ current: "k202612", keys: { k202612: newKey() } });
    expect(() => openSecretWithoutRecord(value, { purpose: "key_check", tenantId: "tenant-1" }, wrong)).toThrow();
    expect(unwrapsDataKey(value, wrong)).toBe(false);
    // Relabelled key id (the wrap AAD binds it), non-canonical base64, wrong shapes: both refuse.
    const parts = value.split(":");
    const relabelled = ["v2", "k202611", ...parts.slice(2)].join(":");
    expect(() => openSecretWithoutRecord(relabelled, { purpose: "key_check", tenantId: "tenant-1" }, keyring)).toThrow();
    expect(unwrapsDataKey(relabelled, keyring)).toBe(false);
    const flipped = parts[2][20] === "A" ? "B" : "A"; // one wrapped-key byte changed, still canonical base64
    const tampered = [...parts.slice(0, 2), parts[2].slice(0, 20) + flipped + parts[2].slice(21), ...parts.slice(3)].join(":");
    expect(() => openSecretWithoutRecord(tampered, { purpose: "key_check", tenantId: "tenant-1" }, keyring)).toThrow();
    expect(unwrapsDataKey(tampered, keyring)).toBe(false);
    expect(unwrapsDataKey(sealedValue(RING, "v1"), keyring)).toBe(false);
    expect(unwrapsDataKey("v2:k202612:AAAA:BBBB:CCCC:DDDD", keyring)).toBe(false);
  });
});
