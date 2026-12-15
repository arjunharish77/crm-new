import { renameSync, writeFileSync } from "fs";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../apps/communications/src/config";
import type { SesProvisioningApi } from "../../apps/communications/src/provisioning/ses-client";
import { startService, type EventsDeps, type ProvisionerDeps, type RunningService } from "../../apps/communications/src/service";
import { COMM_CONTRACT_VERSION } from "../../packages/communication-contracts/src/index";
import { FakeInbox, FakeSqs, makeTestCertificate, notification, sesEvent, TOPIC_ARN } from "./events/helpers";
import { ALL_SECRET_VALUES, eventsFiles, makeSecretsDir, provisionerFiles, senderAwsFile, senderFiles, silentLog } from "./helpers";
import { request as sesRequest } from "./ses/fixtures";

// Communications P1 Tasks P1-1.2/P1-1.7 + owner decisions 2026-12-13: each role boots dark with its
// own files, readiness fails closed with codes, rotation shows as stale_credentials.
const running: RunningService[] = [];
const cleanups: Array<() => void> = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map(service => service.shutdown.shutdown("test")));
  cleanups.splice(0).forEach(fn => fn());
});

// WP-8 wiring: the events role's intake settings (the queue/topic are fakes injected via EventsDeps;
// no request ever leaves the process).
const intakeEnv = (over: Record<string, string> = {}) => ({
  COMM_SERVICE_ENABLED: "true",
  COMM_EVENTS_ENABLED: "true",
  COMM_SES_EVENTS_TOPIC_ARN: TOPIC_ARN,
  COMM_SES_EVENTS_QUEUE_URL: "https://sqs.ap-south-1.amazonaws.com/433464105528/unnatify-ses-events-queue",
  ...over,
});

// WP-3: the sender's crm_ping check never leaves the process in these tests (no DNS for "web").
const unreachableCrm = (async () => {
  throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
}) as unknown as typeof fetch;

async function boot(
  role: "sender" | "events" | "provisioner",
  files: Record<string, string>,
  env: Record<string, string> = {},
  mode = 0o400,
  crmFetch: typeof fetch = unreachableCrm,
  events?: EventsDeps,
  provisioner?: ProvisionerDeps,
) {
  const secrets = makeSecretsDir(files, mode);
  cleanups.push(secrets.cleanup);
  const base = loadConfig(
    { COMM_ROLE: role, COMM_ENV: "development", COMM_SECRETS_DIR: secrets.dir, CRM_INTERNAL_BASE_URL: "http://web:3000", ...env },
    { uid: 10010 },
  );
  const { log, lines } = silentLog();
  const service = await startService({ ...base, port: 0 }, { log, heartbeatFile: null, host: "127.0.0.1", crmFetch, events, provisioner });
  running.push(service);
  const get = async (path: string) => {
    const response = await fetch(`http://127.0.0.1:${service.port}${path}`);
    return { status: response.status, body: await response.json() };
  };
  return { service, get, lines, dir: secrets.dir };
}

describe("communications service runtime", () => {
  it("events without any secret file: live, not ready, codes for its own files only", async () => {
    const { get, lines } = await boot("events", {});
    expect((await get("/livez")).status).toBe(200);
    const ready = await get("/readyz");
    expect(ready.status).toBe(503);
    expect(ready.body.role).toBe("events");
    expect(ready.body.heartbeat).toBe("comm-events");
    expect(ready.body.serviceEnabled).toBe(false);
    expect(ready.body.codes).toMatchObject({
      "file.comm_aws_sqs_events": "SECRET_FILE_MISSING",
      "file.comm_database_url": "SECRET_FILE_MISSING",
      "file.comm_redis_url": "SECRET_FILE_MISSING",
      db: "SECRET_UNAVAILABLE",
      redis: "SECRET_UNAVAILABLE",
    });
    const text = JSON.stringify(ready.body) + lines.join("\n");
    expect(text).not.toContain("comm_aws_ses_sender");
    expect(text).not.toContain("comm_signing_keys");
    expect(lines.some(line => line.includes("dark_mode"))).toBe(true);
  });

  it("sender with valid files: file checks pass, unreachable DB/Redis fail closed, no secret anywhere", async () => {
    const { get, lines, service } = await boot("sender", senderFiles());
    const ready = await get("/readyz");
    expect(ready.status).toBe(503);
    expect(ready.body.checks).toMatchObject({
      "file.comm_aws_ses_sender": true,
      "file.comm_database_url": true,
      "file.comm_redis_url": true,
      "file.comm_signing_keys": true,
      heartbeat: true,
      shutdown: true,
      db: false,
      redis: false,
      crm_ping: false,
    });
    expect(ready.body.codes).toEqual({ db: "DB_UNREACHABLE", redis: "REDIS_UNREACHABLE", crm_ping: "CRM_UNREACHABLE" });
    expect(service.signingKeys?.current.id).toBe("k1");
    const text = JSON.stringify(ready.body) + lines.join("\n");
    for (const value of ALL_SECRET_VALUES) expect(text).not.toContain(value);
  });

  it("events never receives or needs the signing keys", async () => {
    const { service, get } = await boot("events", { ...eventsFiles(), comm_signing_keys: senderFiles().comm_signing_keys });
    expect(service.signingKeys).toBeNull();
    const checks = Object.keys((await get("/readyz")).body.checks);
    expect(checks).not.toContain("file.comm_signing_keys");
    expect(checks).not.toContain("crm_ping"); // WP-3: events never calls the CRM
  });

  it("the wrong role's AWS file is refused with a code", async () => {
    const { get } = await boot("events", { ...eventsFiles(), comm_aws_sqs_events: senderAwsFile });
    expect((await get("/readyz")).body.codes["file.comm_aws_sqs_events"]).toBe("AWS_PROFILE_MISSING");
  });

  it("replacing the AWS file after start reports stale_credentials (rotation needs a recreate)", async () => {
    const { get, dir } = await boot("sender", senderFiles(), {}, 0o600);
    expect((await get("/readyz")).body.checks["file.comm_aws_ses_sender"]).toBe(true);
    const path = join(dir, "comm_aws_ses_sender");
    writeFileSync(`${path}.new`, senderAwsFile.replace("TESTSENDER000001", "TESTSENDER000009"), { mode: 0o400 });
    renameSync(`${path}.new`, path);
    const ready = await get("/readyz");
    expect(ready.body.checks["file.comm_aws_ses_sender"]).toBe(false);
    expect(ready.body.codes["file.comm_aws_ses_sender"]).toBe("stale_credentials");
  });

  it("production refuses group/world-readable secret files", async () => {
    const { get } = await boot("events", eventsFiles(), { COMM_ENV: "production" }, 0o644);
    const codes = (await get("/readyz")).body.codes;
    expect(codes["file.comm_aws_sqs_events"]).toBe("SECRET_FILE_PERMISSIONS");
    expect(codes["file.comm_database_url"]).toBe("SECRET_FILE_PERMISSIONS");
  });

  it("sender builds the SES adapter dark: mode off by default, `ses` ready, nothing sent and no network call", async () => {
    const { service, get, lines } = await boot("sender", senderFiles());
    expect(service.ses?.settings.mode).toBe("off");
    expect((await get("/readyz")).body.checks.ses).toBe(true);
    const result = await service.ses!.adapter.send(sesRequest());
    expect(result).toMatchObject({ outcome: "TRANSIENT", errorCode: "SES_SEND_MODE_OFF", networkCallMade: false, pauseSending: true });
    expect(lines.some(line => line.includes("ses_configured") && line.includes('"mode":"off"'))).toBe(true);
    expect(service.eventIntake).toBeNull();
  });

  it("sender with SES configured: the `ses` check fails closed without its credential file", async () => {
    const env = {
      COMM_SES_SEND_MODE: "simulator",
      COMM_SES_TENANT_NAME: "test-platform-tenant",
      COMM_SES_CONFIGURATION_SET_AUTH: "test-platform-auth",
      COMM_SES_CONFIGURATION_SET_SYSTEM: "test-platform-system",
      COMM_SES_CONFIGURATION_SET_TEST: "test-platform-test",
      COMM_SES_FROM_AUTH: "no-reply@auth.example.test",
      COMM_SES_FROM_SYSTEM: "notifications@notify.example.test",
      COMM_SES_EXPECTED_ACCOUNT_ID: "111122223333",
    };
    const ok = await boot("sender", senderFiles(), env);
    expect((await ok.get("/readyz")).body.checks.ses).toBe(true);
    const { comm_aws_ses_sender: _omit, ...withoutAws } = senderFiles();
    void _omit;
    const missing = await boot("sender", withoutAws, env);
    expect((await missing.get("/readyz")).body.codes.ses).toBe("SES_CREDENTIALS_MISSING");
  });

  it("events: COMM_EVENTS_ENABLED without COMM_SERVICE_ENABLED starts no SQS polling", async () => {
    const sqs = new FakeSqs();
    const { service, lines } = await boot("events", eventsFiles(), intakeEnv({ COMM_SERVICE_ENABLED: "false" }), 0o400, unreachableCrm, { sqs, inbox: new FakeInbox() });
    expect(service.eventIntake).toBeNull();
    expect(sqs.receiveCalls).toBe(0);
    expect(lines.some(line => line.includes("events_intake_not_started") && line.includes("COMM_SERVICE_DISABLED"))).toBe(true);
  });

  it("events: enabled without a usable database file does not start and readiness says so", async () => {
    const sqs = new FakeSqs();
    const { comm_database_url: _omit, ...withoutDb } = eventsFiles();
    void _omit;
    const { service, get } = await boot("events", withoutDb, intakeEnv(), 0o400, unreachableCrm, { sqs });
    expect(service.eventIntake).toBeNull();
    expect(sqs.receiveCalls).toBe(0);
    expect((await get("/readyz")).body.codes.events_intake).toBe("EVENTS_INTAKE_NOT_STARTED");
  });

  it("events: enabled, the intake polls, records an SES event, reports readiness and stops on drain", async () => {
    const signer = makeTestCertificate();
    const sqs = new FakeSqs();
    const inbox = new FakeInbox();
    sqs.enqueue(notification(JSON.stringify(sesEvent("Delivery")), signer));
    const { service, get } = await boot("events", eventsFiles(), intakeEnv(), 0o400, unreachableCrm, { sqs, inbox, fetchCertificate: async () => signer.pem });
    expect(service.eventIntake?.isRunning()).toBe(true);
    for (let i = 0; i < 100 && sqs.pending().length > 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(sqs.pending()).toHaveLength(0);
    expect(inbox.rows).toHaveLength(1);
    expect((await get("/readyz")).body.checks.events_intake).toBe(true);
    const result = await service.shutdown.shutdown("SIGTERM");
    expect(result.drained).toBe(true);
    for (let i = 0; i < 50 && service.eventIntake?.isRunning(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(service.eventIntake?.isRunning()).toBe(false);
  });

  it("COMM_SERVICE_ENABLED=true with the default send mode `off` starts no dispatcher and says so", async () => {
    const { lines, get, service } = await boot("sender", senderFiles(), { COMM_SERVICE_ENABLED: "true", COMM_DISPATCH_WORKLOADS: "auth" });
    expect(service.dispatch).toBeNull();
    expect(lines.some(line => line.includes("dispatch_not_started") && line.includes("SES_SEND_MODE_OFF"))).toBe(true);
    const ready = await get("/readyz");
    expect(ready.body.serviceEnabled).toBe(true);
    expect(Object.keys(ready.body.checks)).not.toContain("quota");
  });

  it("the events container never builds a dispatcher, whatever the sender settings say", async () => {
    const { service, get } = await boot("events", eventsFiles(), { COMM_SERVICE_ENABLED: "true", COMM_DISPATCH_WORKLOADS: "auth", COMM_SES_SEND_MODE: "simulator" });
    expect(service.dispatch).toBeNull();
    expect(service.ses).toBeNull();
    const checks = Object.keys((await get("/readyz")).body.checks);
    for (const name of ["quota", "limiter", "dispatch", "ses", "crm_ping"]) expect(checks).not.toContain(name);
  });

  it("while draining, readiness reports DRAINING", async () => {
    const { service } = await boot("events", eventsFiles());
    const drain = service.shutdown.shutdown("SIGTERM");
    const report = await service.readiness.evaluate();
    expect(report.codes.shutdown).toBe("DRAINING");
    expect(await drain).toEqual({ drained: true, abandoned: 0 });
  });
});

// P2 wiring: the provisioner role. The CRM is a stand-in fetch (signed calls never leave the
// process) and the SES API is a stand-in that fails the test if any SES call is made: an empty
// claim means the loop never needs SES.
type FakeCrm = { fetch: typeof fetch; paths: string[]; holdClaim: () => () => void };
function fakeCrm(): FakeCrm {
  const paths: string[] = [];
  let gate: Promise<void> | null = null;
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: URL | string) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path.endsWith("/ping")) return json({ ok: true, version: "test", contractVersion: COMM_CONTRACT_VERSION, serverTime: new Date().toISOString() });
    if (path.endsWith("/provisioning/claim")) {
      if (gate) await gate;
      return json({ contractVersion: COMM_CONTRACT_VERSION, jobs: [] });
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  return {
    fetch: fetchImpl,
    paths,
    holdClaim: () => {
      let release!: () => void;
      gate = new Promise<void>(resolve => (release = resolve));
      return () => {
        gate = null;
        release();
      };
    },
  };
}

function noSesApi(calls: string[]): SesProvisioningApi {
  return new Proxy({} as SesProvisioningApi, {
    get: (_target, name) => async () => {
      calls.push(String(name));
      throw new Error("unexpected SES call");
    },
  });
}

const provisioningOn = { COMM_SERVICE_ENABLED: "true", COMM_TENANT_PROVISIONING_ENABLED: "true", COMM_SES_EXPECTED_ACCOUNT_ID: "433464105528" };
const waitFor = async (predicate: () => boolean) => {
  for (let i = 0; i < 200 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 10));
};
const claimPath = "/api/internal/communications/provisioning/claim";

describe("communications service runtime: provisioner role (P2 wiring)", () => {
  it("dark by default: live, readiness is its two files + crm_ping (no db/redis), no loop and no claim", async () => {
    const crm = fakeCrm();
    const ses: string[] = [];
    const { service, get, lines } = await boot("provisioner", provisionerFiles(), {}, 0o400, crm.fetch, undefined, { api: noSesApi(ses) });
    expect((await get("/livez")).status).toBe(200);
    const ready = await get("/readyz");
    expect(ready.body.role).toBe("provisioner");
    expect(ready.body.heartbeat).toBe("comm-provisioner");
    expect(Object.keys(ready.body.checks).sort()).toEqual(["crm_ping", "file.comm_aws_provisioner", "file.comm_signing_keys", "heartbeat", "shutdown"]);
    expect(ready.status).toBe(200);
    expect(service.provisioner).toBeNull();
    expect(service.dispatch).toBeNull();
    expect(service.eventIntake).toBeNull();
    expect(service.ses).toBeNull();
    expect(crm.paths).not.toContain(claimPath);
    expect(ses).toEqual([]);
    expect(lines.some(line => line.includes("dark_mode"))).toBe(true);
  });

  it("without its files: codes for its own two files only, never another role's file, db or redis", async () => {
    const { get, lines } = await boot("provisioner", {});
    const ready = await get("/readyz");
    expect(ready.status).toBe(503);
    expect(ready.body.codes).toEqual({
      "file.comm_aws_provisioner": "SECRET_FILE_MISSING",
      "file.comm_signing_keys": "SECRET_FILE_MISSING",
      crm_ping: "CRM_KEYS_UNAVAILABLE",
    });
    const text = JSON.stringify(ready.body) + lines.join("\n");
    for (const name of ["comm_aws_ses_sender", "comm_aws_sqs_events", "comm_database_url", "comm_redis_url"]) expect(text).not.toContain(name);
  });

  it("COMM_TENANT_PROVISIONING_ENABLED without COMM_SERVICE_ENABLED starts nothing", async () => {
    const crm = fakeCrm();
    const ses: string[] = [];
    const { service, lines } = await boot("provisioner", provisionerFiles(), { ...provisioningOn, COMM_SERVICE_ENABLED: "false" }, 0o400, crm.fetch, undefined, { api: noSesApi(ses) });
    expect(service.provisioner).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(crm.paths).not.toContain(claimPath);
    expect(lines.some(line => line.includes("provisioner_not_started") && line.includes("COMM_SERVICE_DISABLED"))).toBe(true);
  });

  it("COMM_SERVICE_ENABLED without COMM_TENANT_PROVISIONING_ENABLED starts nothing (health only)", async () => {
    const crm = fakeCrm();
    const { service, get, lines } = await boot("provisioner", provisionerFiles(), { COMM_SERVICE_ENABLED: "true" }, 0o400, crm.fetch, undefined, { api: noSesApi([]) });
    expect(service.provisioner).toBeNull();
    expect(Object.keys((await get("/readyz")).body.checks)).not.toContain("provisioner");
    expect(crm.paths).not.toContain(claimPath);
    expect(lines.some(line => line.includes("provisioner_disabled"))).toBe(true);
  });

  it("enabled without usable signing keys: not started, readiness says so", async () => {
    const crm = fakeCrm();
    const { service, get } = await boot("provisioner", { comm_aws_provisioner: provisionerFiles().comm_aws_provisioner }, provisioningOn, 0o400, crm.fetch, undefined, { api: noSesApi([]) });
    expect(service.provisioner).toBeNull();
    expect((await get("/readyz")).body.codes.provisioner).toBe("PROVISIONER_NOT_STARTED");
    expect(crm.paths).not.toContain(claimPath);
  });

  it("enabled without a usable AWS file: not started", async () => {
    const crm = fakeCrm();
    const { service, lines } = await boot("provisioner", { ...provisionerFiles(), comm_aws_provisioner: senderAwsFile }, provisioningOn, 0o400, crm.fetch, undefined, { api: noSesApi([]) });
    expect(service.provisioner).toBeNull();
    expect(lines.some(line => line.includes("provisioner_not_started") && line.includes("AWS_CREDENTIALS_UNAVAILABLE"))).toBe(true);
  });

  it("enabled: the loop claims through the signed CRM client, readiness passes, and the drain stops it", async () => {
    const crm = fakeCrm();
    const ses: string[] = [];
    const { service, get, lines } = await boot("provisioner", provisionerFiles(), provisioningOn, 0o400, crm.fetch, undefined, { api: noSesApi(ses) });
    expect(service.provisioner?.running).toBe(true);
    await waitFor(() => crm.paths.includes(claimPath));
    expect(crm.paths).toContain(claimPath);
    const ready = await get("/readyz");
    expect(ready.status).toBe(200);
    expect(ready.body.checks).toMatchObject({ provisioner: true, crm_ping: true, "file.comm_aws_provisioner": true, "file.comm_signing_keys": true });
    expect(Object.keys(ready.body.checks)).not.toContain("db");
    expect(Object.keys(ready.body.checks)).not.toContain("redis");
    expect(ses).toEqual([]);
    expect(lines.some(line => line.includes("provisioner_running"))).toBe(true);
    const text = JSON.stringify(ready.body) + lines.join("\n");
    for (const value of ALL_SECRET_VALUES) expect(text).not.toContain(value);
    const result = await service.shutdown.shutdown("SIGTERM");
    expect(result.drained).toBe(true);
    expect(service.provisioner?.running).toBe(false);
  });

  it("shutdown waits for the cycle in flight (await loop.stop()) and then claims nothing more", async () => {
    const crm = fakeCrm();
    const release = crm.holdClaim();
    const { service } = await boot("provisioner", provisionerFiles(), provisioningOn, 0o400, crm.fetch, undefined, { api: noSesApi([]) });
    await waitFor(() => crm.paths.includes(claimPath));
    expect(service.shutdown.inFlight()).toBe(1);
    let finished = false;
    const drain = service.shutdown.shutdown("SIGTERM").then(result => {
      finished = true;
      return result;
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(finished).toBe(false);
    release();
    expect(await drain).toEqual({ drained: true, abandoned: 0 });
    const claims = crm.paths.filter(path => path === claimPath).length;
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(crm.paths.filter(path => path === claimPath).length).toBe(claims);
  });

  it("the provisioner never builds a dispatcher, an SES sender adapter or an SQS intake, whatever the settings say", async () => {
    const crm = fakeCrm();
    const sqs = new FakeSqs();
    const env = { ...intakeEnv(), ...provisioningOn, COMM_DISPATCH_WORKLOADS: "auth", COMM_SES_SEND_MODE: "simulator" };
    const { service, get } = await boot("provisioner", { ...provisionerFiles(), ...eventsFiles(), ...senderFiles() }, env, 0o400, crm.fetch, { sqs, inbox: new FakeInbox() }, { api: noSesApi([]) });
    expect(service.dispatch).toBeNull();
    expect(service.eventIntake).toBeNull();
    expect(service.ses).toBeNull();
    expect(service.provisioner?.running).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(sqs.receiveCalls).toBe(0);
    const checks = Object.keys((await get("/readyz")).body.checks);
    for (const name of ["quota", "limiter", "dispatch", "ses", "events_intake", "db", "redis", "file.comm_database_url", "file.comm_redis_url", "file.comm_aws_ses_sender", "file.comm_aws_sqs_events"]) {
      expect(checks).not.toContain(name);
    }
  });

  it("the sender and events containers never start the provisioner, whatever the settings say", async () => {
    for (const [role, files] of [["sender", senderFiles()], ["events", eventsFiles()]] as const) {
      const crm = fakeCrm();
      const ses: string[] = [];
      const { service, get } = await boot(role, { ...files, ...provisionerFiles() }, provisioningOn, 0o400, crm.fetch, undefined, { api: noSesApi(ses) });
      expect(service.provisioner, role).toBeNull();
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(crm.paths, role).not.toContain(claimPath);
      expect(ses, role).toEqual([]);
      const checks = Object.keys((await get("/readyz")).body.checks);
      expect(checks, role).not.toContain("provisioner");
      expect(checks, role).not.toContain("file.comm_aws_provisioner");
      // Unchanged P1 behaviour: both keep their db and redis checks.
      expect(checks, role).toContain("db");
      expect(checks, role).toContain("redis");
    }
  });
});
