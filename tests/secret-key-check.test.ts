import { describe, expect, it } from "vitest";

// Phase B B1-3: the weekly restore test proves the LIVE master key (never one from the backup) opens
// the sealed values in the restored database (spec §19, G5 contract).
async function sealWith(key: string, plaintext: string) {
  const previous = process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY;
  process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY = key;
  try {
    const { encryptSecretAtRest } = await import("../src/lib/server/secret-encryption");
    return encryptSecretAtRest(plaintext);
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
