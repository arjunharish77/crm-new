import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCommSigningKeys } from "@comm/contracts/internal-api";
import { getCommInternalKeys, loadCommInternalKeysFile, resetCommInternalKeysCache } from "@/lib/server/comm-internal-keys";
import { parseSigningKeys } from "../apps/communications/src/secrets";

// Communications P1 WP-3: the CRM's copy of the service signing keys (G5 contract §3.3): a file,
// checked like the CRM keyring, in the same JSON shape as the sender's comm_signing_keys.
const SECRET = "CrmCopyOfSigningSecret-".padEnd(48, "z");
const dirs: string[] = [];
afterEach(() => {
  resetCommInternalKeysCache();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function keyFile(content: string, mode = 0o400) {
  const dir = mkdtempSync(join(tmpdir(), "crm-comm-keys-"));
  dirs.push(dir);
  const path = join(dir, "crm_comm_signing_keys");
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

const good = JSON.stringify({ current: { id: "k2", secret: SECRET }, previous: { id: "k1", secret: "p".repeat(40) } });

describe("loadCommInternalKeysFile", () => {
  it("loads current and previous from a 0400 file", () => {
    const result = loadCommInternalKeysFile(keyFile(good), { production: true });
    expect(result.ok && result.keys.current.id).toBe("k2");
    expect(result.ok && result.keys.previous?.id).toBe("k1");
  });

  it("refuses a missing file, the /dev/null placeholder and a directory as unreadable", () => {
    expect(loadCommInternalKeysFile("/nonexistent/crm_comm_signing_keys", { production: true })).toEqual({ ok: false, code: "KEYS_FILE_UNREADABLE" });
    expect(loadCommInternalKeysFile("/dev/null", { production: false })).toEqual({ ok: false, code: "KEYS_FILE_UNREADABLE" });
    expect(loadCommInternalKeysFile(tmpdir(), { production: false })).toEqual({ ok: false, code: "KEYS_FILE_UNREADABLE" });
  });

  it("production refuses a group/world-readable file; development accepts it", () => {
    const path = keyFile(good, 0o644);
    expect(loadCommInternalKeysFile(path, { production: true })).toEqual({ ok: false, code: "KEYS_FILE_MODE_UNSAFE" });
    expect(loadCommInternalKeysFile(path, { production: false }).ok).toBe(true);
  });

  it("refuses invalid shapes without echoing the content", () => {
    for (const bad of [
      "",
      "not json",
      JSON.stringify({ current: { id: "k2", secret: "short" } }),
      JSON.stringify({ current: { id: "k2", secret: SECRET }, previous: { id: "k2", secret: SECRET } }),
      JSON.stringify({ current: { id: "k2", secret: SECRET }, extra: true }),
      JSON.stringify({ current: { id: "bad id!", secret: SECRET } }),
      JSON.stringify({ current: { id: "k2", secret: SECRET, more: 1 } }),
    ]) {
      const result = loadCommInternalKeysFile(keyFile(bad), { production: true });
      expect(result).toEqual({ ok: false, code: "KEYS_FILE_INVALID" });
      expect(JSON.stringify(result)).not.toContain(SECRET);
    }
  });

  it("is the same rule as the sender's own parser (one file shape on both sides)", () => {
    const samples = [
      good,
      JSON.stringify({ current: { id: "k2", secret: SECRET } }),
      JSON.stringify({ current: { id: "k2", secret: SECRET }, previous: null }),
      JSON.stringify({ current: { id: "k2", secret: "x".repeat(31) } }),
      JSON.stringify({ current: { id: "k2", secret: SECRET }, previous: { id: "k2", secret: SECRET } }),
      "[]",
      "{}",
    ];
    for (const text of samples) expect(parseCommSigningKeys(text), text).toEqual(parseSigningKeys(text));
  });
});

describe("getCommInternalKeys", () => {
  it("is NOT_CONFIGURED without a path (the Compose switch unset gives an empty COMM_SIGNING_KEYS_FILE)", () => {
    expect(getCommInternalKeys({ path: "" })).toEqual({ ok: false, code: "NOT_CONFIGURED" });
  });

  it("caches a good file; retries a failure after 30 s so a fixed file is picked up", () => {
    const path = keyFile("not json", 0o600);
    expect(getCommInternalKeys({ path, production: true, now: 1_000 })).toEqual({ ok: false, code: "KEYS_FILE_INVALID" });
    writeFileSync(path, good);
    expect(getCommInternalKeys({ path, production: true, now: 2_000 }).ok).toBe(false); // still cached
    expect(getCommInternalKeys({ path, production: true, now: 40_000 }).ok).toBe(true);
    writeFileSync(path, "not json");
    expect(getCommInternalKeys({ path, production: true, now: 999_999 }).ok).toBe(true); // a good file is read once (rotation = recreate web)
  });
});
