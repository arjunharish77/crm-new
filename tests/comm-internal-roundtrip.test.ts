import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PingResponse } from "@comm/contracts/envelopes";
import { resetCommInternalKeysCache } from "@/lib/server/comm-internal-keys";
import { createCrmClient } from "../apps/communications/src/crm-client";
import { loadConfig } from "../apps/communications/src/config";
import { startService, type RunningService } from "../apps/communications/src/service";
import { makeSecretsDir, senderFiles, silentLog, SIGNING_SECRET } from "./communications-service/helpers";

// Communications P1 WP-3: the service's signed client calling the CRM's real ping route handler
// with a real signature, the CRM reading its keys from a real key file (the G5 secret-file path).
// Only the CommServiceNonce insert is replaced by an in-memory unique set (the PG16 proof is
// scripts/comm-internal-nonce-smoke.ts).
const seen = new Set<string>();
vi.mock("@/lib/server/comm-internal-nonce", () => ({
  rememberCommNonce: async (keyId: string, nonce: string) => {
    const key = `${keyId}:${nonce}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  },
}));

const crmKeysDir = mkdtempSync(join(tmpdir(), "crm-comm-keys-rt-"));
const crmKeysFile = join(crmKeysDir, "crm_comm_signing_keys");
const k1 = { id: "k1", secret: SIGNING_SECRET }; // the sender test fixture's key
const k2 = { id: "k2", secret: "RotatedCurrentSecret-".padEnd(48, "r") };

function writeCrmKeys(content: object) {
  if (existsSync(crmKeysFile)) rmSync(crmKeysFile); // replaced like the runbook does (new inode), not edited in place
  writeFileSync(crmKeysFile, JSON.stringify(content));
  chmodSync(crmKeysFile, 0o400);
  resetCommInternalKeysCache();
}

let logs: string[];
const running: RunningService[] = [];
const cleanups: Array<() => void> = [];
beforeEach(() => {
  seen.clear();
  logs = [];
  for (const level of ["log", "warn", "error", "info"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
  vi.stubEnv("COMM_INTERNAL_API_ENABLED", "true");
  vi.stubEnv("COMM_SIGNING_KEYS_FILE", crmKeysFile);
  vi.stubEnv("CRM_VERSION", "sha-test123");
  writeCrmKeys({ current: k1 });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(running.splice(0).map(service => service.shutdown.shutdown("test")));
  cleanups.splice(0).forEach(fn => fn());
});
process.on("exit", () => rmSync(crmKeysDir, { recursive: true, force: true }));

/** fetch that hands the request to the CRM's route handler in-process; replays keep a copy of each request. */
async function crmFetch(capture?: Request[]) {
  const { POST } = await import("@/app/api/internal/communications/ping/route");
  return (async (url: URL | string, init: RequestInit) => {
    const request = new Request(url, init);
    capture?.push(request.clone());
    return POST(request);
  }) as unknown as typeof fetch;
}

describe("service client -> CRM ping route (real signature)", () => {
  it("round trip: 200 with { ok, version, contractVersion }", async () => {
    const client = createCrmClient({ baseUrl: "http://web:3000", keys: () => ({ current: k1, previous: null }), fetch: await crmFetch() });
    const result = await client.call("ping", { contractVersion: 1 }, PingResponse);
    expect(result.ok).toBe(true);
    expect(result.ok && result.data).toMatchObject({ ok: true, version: "sha-test123", contractVersion: 1 });
  });

  it("the exact same signed request sent again is refused (durable nonce, replay)", async () => {
    const captured: Request[] = [];
    const client = createCrmClient({ baseUrl: "http://web:3000", keys: () => ({ current: k1, previous: null }), fetch: await crmFetch(captured) });
    expect((await client.call("ping", { contractVersion: 1 }, PingResponse)).ok).toBe(true);
    const { POST } = await import("@/app/api/internal/communications/ping/route");
    const replay = await POST(captured[0]);
    expect(replay.status).toBe(404);
  });

  it("rotation: the CRM holds current=k2 + previous=k1; a sender still on k1 passes, then fails once previous is removed", async () => {
    writeCrmKeys({ current: k2, previous: k1 });
    const oldSender = createCrmClient({ baseUrl: "http://web:3000", keys: () => ({ current: k1, previous: null }), fetch: await crmFetch() });
    const newSender = createCrmClient({ baseUrl: "http://web:3000", keys: () => ({ current: k2, previous: k1 }), fetch: await crmFetch() });
    expect((await oldSender.call("ping", { contractVersion: 1 }, PingResponse)).ok).toBe(true);
    expect((await newSender.call("ping", { contractVersion: 1 }, PingResponse)).ok).toBe(true);
    writeCrmKeys({ current: k2 });
    expect(await oldSender.call("ping", { contractVersion: 1 }, PingResponse)).toMatchObject({ ok: false, code: "CRM_NOT_FOUND" });
  });

  it("flag off or no key file -> CRM_NOT_FOUND for the sender", async () => {
    const client = createCrmClient({ baseUrl: "http://web:3000", keys: () => ({ current: k1, previous: null }), fetch: await crmFetch() });
    vi.stubEnv("COMM_INTERNAL_API_ENABLED", "false");
    expect(await client.call("ping", { contractVersion: 1 }, PingResponse)).toMatchObject({ ok: false, code: "CRM_NOT_FOUND" });
    vi.stubEnv("COMM_INTERNAL_API_ENABLED", "true");
    vi.stubEnv("COMM_SIGNING_KEYS_FILE", "");
    expect(await client.call("ping", { contractVersion: 1 }, PingResponse)).toMatchObject({ ok: false, code: "CRM_NOT_FOUND" });
  });

  it("the sender's /readyz reports crm_ping true through the real route, and the logs hold no secret", async () => {
    const secrets = makeSecretsDir(senderFiles());
    cleanups.push(secrets.cleanup);
    const config = loadConfig({ COMM_ROLE: "sender", COMM_ENV: "development", COMM_SECRETS_DIR: secrets.dir, CRM_INTERNAL_BASE_URL: "http://web:3000" }, { uid: 10010 });
    const { log, lines } = silentLog();
    const service = await startService({ ...config, port: 0 }, { log, heartbeatFile: null, host: "127.0.0.1", crmFetch: await crmFetch() });
    running.push(service);
    const report = await service.readiness.evaluate();
    expect(report.checks.crm_ping).toBe(true);
    const joined = lines.join("\n") + logs.join("\n");
    expect(joined).not.toContain(SIGNING_SECRET);
    expect(joined).not.toContain(k2.secret);
  });
});
