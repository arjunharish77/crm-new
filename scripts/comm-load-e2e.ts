// Communications P3 WP-3P: load, fairness, provider-policy, billing and crash/restart evidence on a DISPOSABLE
// PostgreSQL 16 cluster and a THROWAWAY Redis, with the REAL communications service (sender role) sending to a
// loopback SES stand-in reached by the real AWS SDK clients (COMM_SES_ENDPOINT). Nothing reaches AWS; never the
// dev database; never production.
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55820/postgres PSQL_PATH=/opt/homebrew/opt/postgresql@16/bin/psql \
//   COMM_TEST_REDIS_URL=redis://127.0.0.1:6402/0 P3P_SCRATCH=<scratchpad>/p3p-run P3P_SCALE=1 \
//   npx tsx scripts/comm-load-e2e.ts
//
// Processes (each a separate OS process, so a crash is a real SIGKILL):
//   - this orchestrator: database setup, seeding, the SES stand-in, the "web" side (Super Admin settings, campaign
//     approval/launch through the real campaign service, platform password-reset intents through the real
//     producer), samplers (pg_stat_activity / pg_locks / pg_stat_statements, queue depths, child stats);
//   - `--role=sender`: the real communications service (sender role: claim loops, BullMQ workers, the P1 limiter
//     on the throwaway Redis, the platform and tenant SES adapters) with the CRM's signed internal API served
//     in-process (claim / eligibility / payload / outcome / release), as the web container would;
//   - `--role=worker`: the CRM worker's campaign jobs with the registered options (occurrences, audience
//     snapshots, expansion, executeCampaignRuns, attempt reconciliation), at a faster cadence than production.
//
// Phases (results in $P3P_SCRATCH/p3p-results.json; the report is docs/communications-p3/reports/WP-3P-LOAD-REPORT.md):
//   0  auth baseline: password-reset intents every second, no campaign traffic (account rate 14/s);
//   1  large campaign: one workspace, 20,000 x SCALE leads, scheduled -> expansion -> dispatch -> sends -> events ->
//      rollups, at a raised stand-in rate (pipeline capacity), auth injected; worker AND sender SIGKILLed mid-run
//      and restarted (no duplicate send, full recovery);
//   2  multi-tenant fairness at the real 14/s (auth reserve 3/s): five workspaces (2k-10k x SCALE) at once with the
//      per-tenant queued bound at its minimum (500); auth injected every second; then drained at the raised rate;
//   3  provider policies at 14/s: stand-in throttling, a 5xx burst (UNKNOWN_ACCEPTANCE, never resent; half
//      secretly accepted and resolved by events), the daily-quota cap (campaign stops, auth continues), an account
//      pause (held, never failed or lost) and recovery; a warm-up workspace (stage-0 cap 500) alongside;
//   4  billing: captured credits = accepted recipients per workspace (stand-in truth), post-acceptance bounces stay
//      billable, holds resolved by events, daily credit reconciliation, platform auth metered not billed.
// Options: P3P_SCALE (0.01-1, lead counts; default 1), P3P_FAIR_WINDOW_MS (phase 2 window, default 240 s),
// P3P_MIGRATE_ONLY=1 (stop after the migration check). P3P_SCRATCH may be a p3p-* or lf-* folder; every file
// written starts with that prefix. The runtime login never gets the comm reader grant (runbook G-W1; WP-3P F1 is
// fixed by review I-1), asserted at the start and the end.
// WP-3P fixes (docs/communications-p3/reports/WP-3P-FIXES-REPORT.md): phase 1 projects events the way the
// registered job does (one call per 5 s tick, batches looped within its budget: F5); phase 3 recovers from the
// account pause WITHOUT a sender restart (F7); phase 4 requires a clean reconciliation (F3).
// Run it from a copy of the tree when other work is editing the sources: restarted children load the files again.
// Everything generated is removed at the end. No secret, address or content is printed.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { appendFileSync, copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { Client } from "pg";
import Redis from "ioredis";
import { seedSendableTenant, type SendableTenant } from "./lib/comm-tenant-send-fixture";

const ROOT = resolve(__dirname, "..");
const ROLE = (process.argv.find(arg => arg.startsWith("--role=")) ?? "--role=main").slice("--role=".length);
const PORT_MIN = 55820;
const PORT_MAX = 55829;
const REDIS_PORT = "6402";
const TEST_ACCOUNT = "111122223333";
const STAFF = "staff.tester@example.org";
const APP_URL = "https://crm.example.test";
const POSTAL = "Acme Ltd, 1 Main Road, Pune 411001";
const PLATFORM_ENV = {
  COMM_TENANT_DISPATCH_ENABLED: "true",
  COMM_PLATFORM_FROM_AUTH: "no-reply@auth.example.test",
  COMM_PLATFORM_FROM_SYSTEM: "notifications@notify.example.test",
  COMM_PLATFORM_CONFIGURATION_SET_AUTH: "test-platform-auth",
  COMM_PLATFORM_CONFIGURATION_SET_SYSTEM: "test-platform-system",
  COMM_PLATFORM_CONFIGURATION_SET_TEST: "test-platform-test",
};
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const now = () => Date.now();

function scratchDir() {
  const dir = resolve(process.env.P3P_SCRATCH ?? "");
  if (!process.env.P3P_SCRATCH || !dir.includes("/scratchpad/") || !/^(p3p|lf)-/.test(basename(dir))) throw new Error("Set P3P_SCRATCH to a p3p-* or lf-* folder inside the session scratchpad.");
  return dir;
}
/** Every file and folder this check writes starts with the scratch folder's own prefix (p3p- or lf-). */
function filePrefix() {
  return basename(scratchDir()).startsWith("lf-") ? "lf-" : "p3p-";
}
/** Every database URL any process of this check uses: loopback, the disposable ports, a generated p3p_ database. */
function assertLocalDb(value: string, database?: string) {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this check in production.");
  const url = new URL(value);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "loopback PostgreSQL only");
  const port = Number(url.port);
  assert.ok(port >= PORT_MIN && port <= PORT_MAX, `only the disposable WP-3P cluster ports ${PORT_MIN}-${PORT_MAX}`);
  const db = url.pathname.slice(1);
  if (database !== undefined) assert.equal(db, database, "the generated database");
  else assert.ok(db === "postgres" || db.startsWith("p3p_"), "a generated p3p_ database");
}
function assertRedis(value: string) {
  const url = new URL(value);
  assert.equal(url.hostname, "127.0.0.1", "loopback Redis");
  assert.equal(url.port, REDIS_PORT, `the throwaway Redis on ${REDIS_PORT}`);
}
function pct(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}
const round = (value: number | null | undefined, digits = 1) => (value === null || value === undefined ? null : Number(value.toFixed(digits)));

/** Shared by the child roles: process stats every 2 s on stdout as `P3P {json}`. */
function startStatsEmitter(role: string, extra: () => Record<string, unknown>) {
  const eld = monitorEventLoopDelay({ resolution: 20 });
  eld.enable();
  let lastCpu = process.cpuUsage();
  let lastAt = process.hrtime.bigint();
  const timer = setInterval(() => {
    const cpu = process.cpuUsage(lastCpu);
    const at = process.hrtime.bigint();
    const wallUs = Number(at - lastAt) / 1000;
    lastCpu = process.cpuUsage();
    lastAt = at;
    const mem = process.memoryUsage();
    const line = { role, t: now(), rssMb: round(mem.rss / 1048576), heapMb: round(mem.heapUsed / 1048576), cpuPct: round(((cpu.user + cpu.system) / wallUs) * 100), eldP99Ms: round(eld.percentile(99) / 1e6), eldMaxMs: round(eld.max / 1e6), ...extra() };
    eld.reset();
    process.stdout.write(`P3P ${JSON.stringify(line)}\n`);
  }, 2000);
  timer.unref();
}

async function setChildKeyring() {
  const keyrings = await import("../src/lib/server/secret-keyring");
  const hex = process.env.P3P_KEY_HEX ?? "";
  assert.match(hex, /^[a-f0-9]{64}$/);
  keyrings.setSecretKeyringForProcess(keyrings.explicitSecretKeyring({ current: "p3pa", keys: { p3pa: Buffer.from(hex, "hex") } }));
}
function guardChildEnv() {
  for (const name of ["DATABASE_URL", "DIRECT_DATABASE_URL", "TENANT_DATABASE_URL"]) assertLocalDb(process.env[name] ?? "");
  assertRedis(process.env.P3P_REDIS_URL ?? "");
}

// =============================================================================================
// Role: sender (the real communications service + the CRM's internal API in-process)
// =============================================================================================
async function senderRole() {
  guardChildEnv();
  await setChildKeyring();
  const pool = await import("../src/lib/db/pool");
  pool.getPool().on("error", () => undefined);
  pool.getRuntimePool().on("error", () => undefined);
  const contracts = await import("../packages/communication-contracts/src/index");
  const { loadConfig } = await import("../apps/communications/src/config");
  const { startService } = await import("../apps/communications/src/service");
  const fixtures = await import("../tests/communications-service/ses/fixtures");
  const claims = await import("../src/lib/server/comm-claims");
  const outcomes = await import("../src/lib/server/comm-outcomes");
  const support = await import("../src/lib/server/comm-operation-support");
  const settings = support.readCommOperationSettings(PLATFORM_ENV);
  const logFile = join(scratchDir(), `${filePrefix()}sender-${process.env.P3P_INSTANCE ?? "x"}.log`);
  const key = { id: "k1", secret: process.env.P3P_SIGNING_SECRET ?? "" };
  const timings = new Map<string, number[]>();
  const time = async <T>(op: string, work: () => Promise<T>) => {
    const started = process.hrtime.bigint();
    try { return await work(); } finally {
      const list = timings.get(op) ?? [];
      list.push(Number(process.hrtime.bigint() - started) / 1e6);
      timings.set(op, list);
    }
  };
  const crmFetch = (async (input: URL | string, init?: RequestInit) => {
    try {
      return await crmHandle(input, init);
    } catch (error) {
      appendFileSync(logFile, `${JSON.stringify({ t: new Date().toISOString(), level: "error", msg: "crm_internal_api_threw", code: (error as { code?: string })?.code ?? (error as Error)?.name ?? "?", detail: String((error as Error)?.message ?? "").slice(0, 160) })}\n`);
      throw error;
    }
  }) as unknown as typeof fetch;
  const crmHandle = async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const text = String(init?.body ?? "");
    const verified = await contracts.verifyCommRequest(new Headers(init?.headers).get("x-comm-signature"), { method: "POST", path: url.pathname, body: text }, { current: key }, async () => true, Math.floor(Date.now() / 1000));
    if (!verified.ok) return new Response("{}", { status: 404 });
    const op = url.pathname.replace("/api/internal/communications/", "");
    const body = JSON.parse(text);
    const reply = (result: { ok: true; value: unknown } | { ok: false; code: string; httpStatus: number }) =>
      result.ok ? new Response(JSON.stringify(result.value), { status: 200, headers: { "content-type": "application/json" } }) : new Response(JSON.stringify({ error: result.code }), { status: result.httpStatus });
    if (op === "ping") return new Response(JSON.stringify({ ok: true, version: "p3p", contractVersion: 1, serverTime: new Date().toISOString() }), { status: 200 });
    if (op === "claim") return reply(await time(`claim:${body.workload}`, () => claims.claimCommWork(contracts.ClaimRequest.parse(body), { settings })));
    if (op === "eligibility") return reply(await time("eligibility", () => claims.checkCommEligibility(contracts.EligibilityRequest.parse(body), { settings })));
    if (op === "payload") return reply(await time("payload", () => claims.fetchCommPayload(contracts.PayloadRequest.parse(body), { settings })));
    if (op === "outcome") return reply(await time("outcome", () => outcomes.reportCommOutcome(contracts.OutcomeReport.parse(body), { settings })));
    if (op === "release") return reply(await time("release", () => claims.releaseCommClaim(contracts.ReleaseRequest.parse(body), { settings })));
    return new Response("{}", { status: 404 });
  };
  const counts: Record<string, number> = {};
  const bump = (name: string) => { counts[name] = (counts[name] ?? 0) + 1; };
  const write = (level: string, msg: string, fields?: Record<string, unknown>) => {
    if (msg === "dispatch_skipped") bump(`skipped:${String(fields?.reason ?? "?").split(":").slice(0, 2).join(":")}`);
    else if (msg === "dispatch_attempted") bump(`outcome:${String(fields?.outcome ?? "?")}${fields?.errorCode ? `:${String(fields.errorCode)}` : ""}`);
    else if (level === "warn" || level === "error") bump(`${level}:${msg}`);
    if (level === "warn" || level === "error") appendFileSync(logFile, `${JSON.stringify({ t: new Date().toISOString(), level, msg, code: fields?.code ?? fields?.errorCode ?? fields?.reason ?? null })}\n`);
  };
  const log = { debug: () => undefined, info: (m: string, f?: Record<string, unknown>) => write("info", m, f), warn: (m: string, f?: Record<string, unknown>) => write("warn", m, f), error: (m: string, f?: Record<string, unknown>) => write("error", m, f) };
  const config = loadConfig({
    COMM_ROLE: "sender", COMM_ENV: "development", COMM_SECRETS_DIR: process.env.P3P_SECRETS_DIR, CRM_INTERNAL_BASE_URL: "http://web:3000",
    COMM_SERVICE_ENABLED: "true", COMM_DISPATCH_WORKLOADS: "auth,campaign,interactive,transactional", COMM_TENANT_SEND_ENABLED: "true",
    COMM_QUEUE_PREFIX: process.env.P3P_PREFIX, COMM_LIMITS_KEY_PREFIX: process.env.P3P_PREFIX,
    ...fixtures.sesEnv({ COMM_SES_ENDPOINT: process.env.P3P_STANDIN, COMM_SES_SEND_MODE: "allowlist", COMM_SES_TEST_RECIPIENTS: STAFF, COMM_SES_EXPECTED_ACCOUNT_ID: TEST_ACCOUNT }),
  } as Record<string, string>, { uid: 10010 });
  const running = await startService({ ...config, port: 0 }, { log, heartbeatFile: null, host: "127.0.0.1", crmFetch });
  assert.ok(running.dispatch, "dispatcher started");
  assert.ok(running.tenantSes, "tenant adapter built");
  startStatsEmitter("sender", () => {
    const ops: Record<string, unknown> = {};
    for (const [op, list] of timings) ops[op] = { n: list.length, p50: round(pct(list, 50)), p95: round(pct(list, 95)) };
    timings.clear();
    const status = running.dispatch!.limiter.status();
    return { counts: { ...counts }, ops, limiter: { mode: status.mode, lastTotal: status.lastTotal, sharedBlocked: status.sharedBlockedReason, rate: status.budget?.rate ?? null, daily: status.budget?.daily ?? null, nonAuthCap: status.budget?.nonAuthDailyCap ?? null } };
  });
  process.stdout.write(`P3P ${JSON.stringify({ role: "sender", ready: true, t: now() })}\n`);
  process.on("SIGTERM", () => {
    void running.shutdown.shutdown("test").finally(() => process.exit(0));
  });
}

// =============================================================================================
// Role: worker (the CRM worker's campaign jobs, registered options)
// =============================================================================================
async function workerRole() {
  guardChildEnv();
  await setChildKeyring();
  const pool = await import("../src/lib/db/pool");
  pool.getPool().on("error", () => undefined);
  pool.getRuntimePool().on("error", () => undefined);
  const schedule = await import("../src/lib/server/communication-campaign-schedule");
  const expansion = await import("../src/lib/server/communication-audience-expansion");
  const execution = await import("../src/lib/server/communication-campaign-execution");
  const intentJobs = await import("../src/lib/server/comm-intent-jobs");
  const queuedCap = process.env.P3P_QUEUED_CAP ? Number(process.env.P3P_QUEUED_CAP) : undefined;
  const cadenceMs = Number(process.env.P3P_WORKER_CADENCE_MS ?? 2000);
  let stopping = false;
  process.on("SIGTERM", () => { stopping = true; });
  const steps: Record<string, number[]> = {};
  let last: Record<string, unknown> = {};
  const timed = async <T>(name: string, work: () => Promise<T>) => {
    const started = process.hrtime.bigint();
    try { return await work(); } catch (error) {
      appendFileSync(join(scratchDir(), `${filePrefix()}worker-${process.env.P3P_INSTANCE ?? "x"}.log`), `${JSON.stringify({ t: new Date().toISOString(), step: name, error: (error as Error)?.message?.slice(0, 200) ?? String(error) })}\n`);
      return null;
    } finally {
      (steps[name] ??= []).push(Number(process.hrtime.bigint() - started) / 1e6);
    }
  };
  startStatsEmitter("worker", () => {
    const out: Record<string, unknown> = {};
    for (const [name, list] of Object.entries(steps)) out[name] = { n: list.length, p50: round(pct(list, 50)), max: round(Math.max(...list)), sum: round(list.reduce((a, b) => a + b, 0)) };
    for (const key of Object.keys(steps)) delete steps[key];
    return { steps: out, last };
  });
  process.stdout.write(`P3P ${JSON.stringify({ role: "worker", ready: true, t: now() })}\n`);
  let lastReconcile = 0;
  while (!stopping) {
    await timed("materialize", () => schedule.materializeDueCampaignOccurrences({ limit: 100 }));
    await timed("snapshots", () => expansion.processDueAudienceSnapshots({ limit: 5, timeBudgetMs: 45_000 }));
    await timed("expand", () => expansion.processDueAudienceExpansions({ limit: 5, timeBudgetMs: 45_000, chunkSize: 500 }));
    const exec = await timed("execute", () => execution.processCampaignExecution({ timeBudgetMs: 25_000, chunkSize: 100, maxChunks: 300, ...(queuedCap ? { tenantQueuedCap: queuedCap } : {}), intentDeps: { postalAddress: async () => POSTAL } }));
    if (exec) last = { started: exec.started, released: exec.released, dispatched: exec.dispatched };
    if (now() - lastReconcile > 20_000) {
      lastReconcile = now();
      await timed("reconcileAttempts", () => intentJobs.reconcileCommAttempts({ limit: 200 }));
    }
    for (let waited = 0; waited < cadenceMs && !stopping; waited += 100) await sleep(100);
  }
  await pool.closePool().catch(() => undefined);
  process.exit(0);
}

// =============================================================================================
// SES stand-in (STS GetCallerIdentity, SESv2 GetAccount and SendEmail), loopback only, with policies.
// =============================================================================================
type CallOutcome = "ACCEPTED" | "RATE_THROTTLED" | "POLICY_THROTTLED" | "ERROR_5XX_ACCEPTED" | "ERROR_5XX_DROPPED" | "PAUSED";
type Call = { t: number; scope: string; intent: string; attempt: string; set: string; outcome: CallOutcome; messageId: string | null; to: string };
type StandIn = {
  server: Server; endpoint: string; calls: Call[];
  state: {
    rate: number; tokens: number; refillAt: number; paused: boolean; maxRate: number; max24: number;
    throttle: { set: string; from: number; to: number; every: number } | null;
    fail5xx: { set: string; from: number; count: number; acceptFirst: number } | null;
  };
  perSet: Map<string, number>;
  acceptedTotal(): number;
};
function startStandIn(): Promise<StandIn> {
  const calls: Call[] = [];
  const perSet = new Map<string, number>();
  let counter = 0;
  let accepted = 0;
  const state: StandIn["state"] = { rate: 1000, tokens: 1000, refillAt: now(), paused: false, maxRate: 14, max24: 10_000_000, throttle: null, fail5xx: null };
  const error = (res: ServerResponse, status: number, name: string) => {
    res.writeHead(status, { "content-type": "application/json", "x-amzn-ErrorType": name });
    res.end(JSON.stringify({ message: "simulated by the WP-3P stand-in" }));
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/") {
        res.writeHead(200, { "content-type": "text/xml" });
        res.end(`<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::${TEST_ACCOUNT}:user/test</Arn><UserId>AIDATEST</UserId><Account>${TEST_ACCOUNT}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>r</RequestId></ResponseMetadata></GetCallerIdentityResponse>`);
        return;
      }
      if (req.method === "GET" && req.url === "/v2/email/account") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ProductionAccessEnabled: true, SendingEnabled: !state.paused, EnforcementStatus: "HEALTHY", SendQuota: { Max24HourSend: state.max24, MaxSendRate: state.maxRate, SentLast24Hours: accepted } }));
        return;
      }
      if (!(req.method === "POST" && req.url === "/v2/email/outbound-emails")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      const body = JSON.parse(text);
      const tag = (name: string) => (body.EmailTags ?? []).find((item: { Name: string; Value: string }) => item.Name === name)?.Value ?? "";
      const set = String(body.ConfigurationSetName ?? "");
      const index = (perSet.get(set) ?? 0) + 1;
      perSet.set(set, index);
      const record = (outcome: CallOutcome, messageId: string | null) => calls.push({ t: now(), scope: tag("crm_scope"), intent: tag("crm_intent"), attempt: tag("crm_attempt"), set, outcome, messageId, to: String(body.Destination?.ToAddresses?.[0] ?? "") });
      // The account's per-second rate (token bucket, one second of burst), like SES's MaxSendRate.
      const t = now();
      state.tokens = Math.min(state.rate, state.tokens + ((t - state.refillAt) / 1000) * state.rate);
      state.refillAt = t;
      if (state.paused) { record("PAUSED", null); return error(res, 400, "SendingPausedException"); }
      if (state.tokens < 1) { record("RATE_THROTTLED", null); return error(res, 429, "TooManyRequestsException"); }
      state.tokens -= 1;
      const th = state.throttle;
      if (th && th.set === set && index >= th.from && index < th.to && index % th.every === 0) { record("POLICY_THROTTLED", null); return error(res, 429, "TooManyRequestsException"); }
      const f = state.fail5xx;
      if (f && f.set === set && index >= f.from && index < f.from + f.count) {
        const secretlyAccepted = index - f.from < f.acceptFirst;
        counter += 1;
        if (secretlyAccepted) accepted += 1;
        record(secretlyAccepted ? "ERROR_5XX_ACCEPTED" : "ERROR_5XX_DROPPED", secretlyAccepted ? `0109019a-p3p-5xx-${counter}` : null);
        return error(res, 500, "InternalFailure");
      }
      counter += 1;
      accepted += 1;
      const messageId = `0109019a-p3p-${counter}`;
      record("ACCEPTED", messageId);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ MessageId: messageId }));
    });
  });
  return new Promise(done => server.listen(0, "127.0.0.1", () => done({ server, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, state, perSet, acceptedTotal: () => accepted })));
}

// =============================================================================================
// Orchestrator
// =============================================================================================
const hex = randomBytes(4).toString("hex");
const P = `p3p_${hex}`;
const PREFIX = `p3p${hex}`;
const names = { db: `${P}_db`, other: `${P}_other`, app: `${P}_app`, owner: `${P}_owner`, boot: `${P}_boot`, admin: `${P}_admin`, rt: `${P}_rt`, svc: `${P}_svc` };
const pw = { old: randomBytes(18).toString("hex"), app: randomBytes(18).toString("hex"), owner: randomBytes(18).toString("hex"), rt: randomBytes(18).toString("hex"), svc: randomBytes(18).toString("hex") };
const createdRoles: string[] = [];
const createdDatabases: string[] = [];
const trees: string[] = [];
let preexistingDatabases: string[] = [];
let step = 0;
const ok = (label: string) => console.log(`ok ${++step} ${label}`);
const results: Record<string, any> = { environment: {}, phases: {}, findings: [] as string[] };

function adminBaseUrl() {
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a loopback superuser of the disposable WP-3P cluster.");
  const url = new URL(source);
  url.pathname = "/postgres";
  assertLocalDb(url.toString(), "postgres");
  return url;
}
const urlFor = (user: string | null, password: string | null, database: string) => {
  const url = adminBaseUrl();
  if (user) url.username = user;
  if (password) url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
};
function latestMigration() {
  const files = readdirSync(join(ROOT, "migrations")).filter(file => /^\d{4}_.*\.sql$/.test(file)).sort();
  const last = files.at(-1)!;
  assert.ok(/^020\d_/.test(last), `the latest migration is 0203 or later in the 020x range (found ${last})`);
  // Applied by the non-superuser owner: 0204 (this package's, if present) and everything after it, else the latest.
  const ownerFrom = files.find(file => file.startsWith("0204_")) ?? last;
  return { last, ownerFrom, ownerApplied: files.filter(file => file >= ownerFrom) };
}
function buildTree(upto: "below" | "all", ownerFrom: string) {
  const dir = mkdtempSync(join(scratchDir(), `${filePrefix()}tree-${upto}-`));
  trees.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) if (file.endsWith(".sql") && (upto === "all" || file < ownerFrom)) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}
function migrate(cwd: string, databaseUrl: string, direct: string, upgrade: boolean) {
  assertLocalDb(databaseUrl, names.db);
  assertLocalDb(direct, names.db);
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: { ...process.env, DATABASE_URL: databaseUrl, DIRECT_DATABASE_URL: direct, BASE_SCHEMA_SQL_PATH: join(ROOT, "db-bootstrap/base-schema.sql"), TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
    encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
}
function psqlFile(file: string, vars: Record<string, string>, preamble = "") {
  const args = [urlFor(null, null, names.db), "-X", "-q", "-v", "ON_ERROR_STOP=1", ...Object.entries(vars).flatMap(([k, v]) => ["-v", `${k}=${v}`]), "-f", "-"];
  const result = spawnSync(process.env.PSQL_PATH || "psql", args, { input: preamble + readFileSync(join(ROOT, "deploy/vps/sql", file), "utf8"), encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}
function hardened() {
  const result = psqlFile("check-db-roles.sql", { app_role: names.app, owner_role: names.owner, admin_role: names.admin, ignore_dbs: preexistingDatabases.join(",") });
  assert.equal(result.status, 0, `check-db-roles.sql failed: ${result.stderr}`);
  const lines = result.stdout.split("\n").map(line => line.trim()).filter(Boolean);
  return { last: lines.at(-1), failures: lines.filter(line => line.startsWith("FAIL")) };
}

type ChildHandle = { role: string; instance: number; proc: ChildProcess; stats: any[]; latest: any; ready: Promise<void>; exited: Promise<number | null> };
let instanceCounter = 0;
function spawnRole(role: "sender" | "worker", env: Record<string, string>): ChildHandle {
  const instance = ++instanceCounter;
  const logFile = join(scratchDir(), `${filePrefix()}${role}-${instance}.out.log`);
  const proc = spawn(process.execPath, [...process.execArgv, __filename, `--role=${role}`], { env: { ...env, P3P_INSTANCE: String(instance), PGAPPNAME: `p3p-${role}` } as unknown as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
  const stats: any[] = [];
  let markReady: () => void = () => undefined;
  const ready = new Promise<void>(done => { markReady = done; });
  createInterface({ input: proc.stdout! }).on("line", line => {
    if (line.startsWith("P3P ")) {
      const parsed = JSON.parse(line.slice(4));
      if (parsed.ready) markReady();
      else { stats.push(parsed); handle.latest = parsed; }
    } else appendFileSync(logFile, `${line}\n`);
  });
  createInterface({ input: proc.stderr! }).on("line", line => appendFileSync(logFile, `${line}\n`));
  const exited = new Promise<number | null>(done => proc.on("exit", code => done(code)));
  const handle: ChildHandle = { role, instance, proc, stats, latest: null, ready, exited };
  return handle;
}
async function stopRole(child: ChildHandle | null, signal: NodeJS.Signals) {
  if (!child || child.proc.exitCode !== null || child.proc.signalCode !== null) return;
  child.proc.kill(signal);
  const timeout = sleep(signal === "SIGKILL" ? 5_000 : 60_000).then(() => "timeout");
  if ((await Promise.race([child.exited, timeout])) === "timeout") child.proc.kill("SIGKILL");
  await child.exited;
}

async function main() {
  const root = scratchDir();
  const scale = Math.max(0.01, Math.min(1, Number(process.env.P3P_SCALE ?? 1)));
  const rUrl = process.env.COMM_TEST_REDIS_URL ?? "";
  assertRedis(rUrl);
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  await admin.connect();
  let db: Client | null = null;
  let stand: StandIn | null = null;
  const children: { sender: ChildHandle | null; worker: ChildHandle | null } = { sender: null, worker: null };
  const intervals: NodeJS.Timeout[] = [];
  const secretDirs: string[] = [];
  const startedAt = now();
  try {
    assert.ok((await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper, "admin must be a superuser");
    const version = (await admin.query("show server_version")).rows[0].server_version as string;
    assert.match(version, /^16\./, "PostgreSQL 16");
    const settingsRows = (await admin.query(`select name, setting from pg_settings where name in ('max_connections', 'shared_buffers', 'work_mem', 'shared_preload_libraries', 'fsync', 'synchronous_commit')`)).rows;
    results.environment = { postgres: version, settings: Object.fromEntries(settingsRows.map(r => [r.name, r.setting])), node: process.version, scale, platform: `${process.platform}/${process.arch}`, cpus: (await import("node:os")).cpus().length, memGb: round((await import("node:os")).totalmem() / 2 ** 30) };
    preexistingDatabases = (await admin.query("select datname from pg_database where datallowconn order by 1")).rows.map(row => String(row.datname));
    await admin.query(`create role "${names.admin}" superuser`);
    createdRoles.push(names.admin);
    await admin.query(`create role "${names.app}" login superuser bypassrls password '${pw.old}'`);
    createdRoles.push(names.app, names.owner, names.boot);
    await admin.query(`create database "${names.other}"`);
    createdDatabases.push(names.other);
    await admin.query(`create database "${names.db}" owner "${names.app}"`);
    createdDatabases.push(names.db);
    await admin.query("create extension if not exists pg_stat_statements");

    // ---- Migrations: the chain below the latest bootstrapped by a superuser app login, hardened, then the
    //      latest applied by db-migrate-local.js --upgrade as the NON-superuser owner ----
    const { last, ownerFrom, ownerApplied } = latestMigration();
    const migStart = now();
    const boot = migrate(buildTree("below", ownerFrom), urlFor(names.app, pw.old, names.db), urlFor(names.app, pw.old, names.db), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-3000)}`);
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    assert.equal(hardened().last, "HARDENED");
    const allTree = buildTree("all", ownerFrom);
    const upgrade = migrate(allTree, urlFor(names.app, pw.app, names.db), urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(upgrade.status, 0, `${ownerApplied.join(", ")} as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    for (const file of ownerApplied) assert.match(upgrade.stdout, new RegExp(`^Applied ${file}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED");
    const again = migrate(allTree, urlFor(names.app, pw.app, names.db), urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    for (const file of ownerApplied) assert.match(again.stdout, new RegExp(`^Skipped ${file}$`, "m"));
    results.environment.migrations = { through: last, appliedByOwner: ownerApplied, seconds: round((now() - migStart) / 1000) };
    ok(`migrations through ${last}: chain bootstrapped, hardened, ${ownerApplied.join(" + ")} applied by the non-superuser owner (HARDENED kept, rerun skipped)`);
    if (process.env.P3P_MIGRATE_ONLY === "1") {
      console.log(`PASS: migrations only (P3P_MIGRATE_ONLY=1), ${step} check(s)`);
      return;
    }

    db = new Client({ connectionString: urlFor(null, null, names.db) });
    db.on("error", () => undefined);
    await db.connect();
    await db.query(`create role "${names.rt}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.rt}'`);
    createdRoles.push(names.rt);
    await db.query(`create role "${names.svc}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit noreplication password '${pw.svc}'`);
    createdRoles.push(names.svc);
    await db.query(`grant connect on database "${names.db}" to "${names.rt}"`);
    await db.query(`grant usage on schema public to "${names.rt}"`);
    await db.query(`grant select, insert, update, delete on all tables in schema public to "${names.rt}"`);
    await db.query(`grant usage, select, update on all sequences in schema public to "${names.rt}"`);
    // G-W1: the comm reader grant goes to the CRM app (owner-pool) login ONLY; the tenant runtime login has none.
    // WP-3P F1 is fixed by review I-1 (tenantEvidenceReader: tenant attempt evidence is read on the owner pool),
    // so the whole load runs in the deployment shape. Asserted here, and again at the end.
    await db.query(`select public.comm_admin_grant_crm_reader($1)`, [names.app]);
    const runtimeCommUsage = async () => (await db!.query(`select has_schema_privilege($1, 'comm', 'USAGE') as ok`, [names.rt])).rows[0].ok as boolean;
    assert.equal(await runtimeCommUsage(), false, "G-W1: the runtime login has no USAGE on schema comm");
    await db.query(`grant connect on database "${names.db}" to "${names.svc}"`);
    await db.query(`select public.comm_admin_grant_service_role($1)`, [names.svc]);
    const appUrl = urlFor(names.app, pw.app, names.db);
    const rtUrl = urlFor(names.rt, pw.rt, names.db);
    const svcUrl = urlFor(names.svc, pw.svc, names.db);
    for (const value of [appUrl, rtUrl, svcUrl]) assertLocalDb(value, names.db);
    const keyHex = randomBytes(32).toString("hex");
    const helpers = await import("../tests/communications-service/helpers");
    const signingSecret = helpers.SIGNING_SECRET;
    const storage = join(root, `${filePrefix()}files-${hex}`);
    mkdirSync(storage, { recursive: true });
    const baseEnv: Record<string, string> = {
      DATABASE_URL: appUrl, DIRECT_DATABASE_URL: appUrl, TENANT_DATABASE_URL: rtUrl, DATABASE_POOL_MAX: "10", REDIS_URL: "", ENFORCE_TENANT_RLS: "true",
      FILE_STORAGE_DRIVER: "local", FILE_STORAGE_ROOT: storage, APP_URL, NEXT_PUBLIC_APP_URL: APP_URL, JWT_SECRET: randomBytes(32).toString("hex"),
      ...PLATFORM_ENV, PLATFORM_AUTH_EMAIL_ROUTE: "intent", SECRET_WRITE_FORMAT: "v2",
    };
    Object.assign(process.env, baseEnv);
    delete process.env.FILE_STORAGE_S3_BUCKET;
    const keyrings = await import("../src/lib/server/secret-keyring");
    keyrings.setSecretKeyringForProcess(keyrings.explicitSecretKeyring({ current: "p3pa", keys: { p3pa: Buffer.from(keyHex, "hex") } }));
    const pool = await import("../src/lib/db/pool");
    pool.getPool().on("error", () => undefined);
    pool.getRuntimePool().on("error", () => undefined);
    stand = await startStandIn();
    const s = stand;
    const childEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
      PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NODE_ENV: "development", ...baseEnv,
      P3P_SCRATCH: root, P3P_KEY_HEX: keyHex, P3P_REDIS_URL: rUrl, P3P_STANDIN: s.endpoint, P3P_PREFIX: PREFIX, P3P_SIGNING_SECRET: signingSecret, ...extra,
    });
    const secretsDir = () => {
      const dir = mkdtempSync(join(root, `${filePrefix()}secrets-`));
      secretDirs.push(dir);
      const files: Record<string, string> = { ...helpers.senderFiles(), comm_database_url: `${svcUrl}\n`, comm_redis_url: `${rUrl}\n`,
        comm_aws_sender_tenant: "[comm-send-tenant]\naws_access_key_id = AKIATESTTENANTSEND04\naws_secret_access_key = tenantSendSecretValue0123456789abcdefghi\n" };
      for (const [name, content] of Object.entries(files)) { writeFileSync(join(dir, name), content); chmodSync(join(dir, name), 0o400); }
      return dir;
    };
    const startSender = async () => {
      const child = spawnRole("sender", childEnv({ P3P_SECRETS_DIR: secretsDir() }));
      await Promise.race([child.ready, child.exited.then(code => { throw new Error(`sender exited early (${code}); see ${filePrefix()}sender-${child.instance}.out.log`); })]);
      return child;
    };
    const startWorker = async (extra: Record<string, string> = {}) => {
      const child = spawnRole("worker", childEnv(extra));
      await Promise.race([child.ready, child.exited.then(code => { throw new Error(`worker exited early (${code})`); })]);
      return child;
    };
    const setRate = (perSecond: number, reportedMaxRate: number) => {
      s.state.rate = perSecond;
      s.state.tokens = Math.min(s.state.tokens, perSecond);
      s.state.maxRate = reportedMaxRate;
    };

    // ---- Modules used by the orchestrator (the "web" side) ----
    const campaigns = await import("../src/lib/server/communication-campaigns");
    const projection = await import("../src/lib/server/comm-projection");
    const suppression = await import("../src/lib/server/comm-suppression");
    const templates = await import("../src/lib/communication-templates/content");
    const fields = await import("../src/lib/communication-templates/fields");
    const pipeline = await import("../src/lib/communication-html/template-pipeline");
    const rollups = await import("../src/lib/server/comm-analytics-rollups");
    const reconcile = await import("../src/lib/server/comm-credit-reconcile");
    const passwordPolicy = await import("../src/lib/server/password-policy");
    const { getCurrentUserById } = await import("../src/lib/repositories/auth-admin-postgres");
    const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
    const { Queue } = await import("bullmq");

    // ---- Seeding ----
    const seedStart = now();
    // Super Admin settings for the run: account daily quota 200,000 (the warm-up 30 % share then allows 60,000 per
    // workspace; with today's 50,000 the share caps any workspace at 15,000 a day, see the report); auth via SES.
    await db.query(`update "CommunicationReputationSettings" set "accountDailyQuota" = 200000 where id = 'singleton'`);
    await db.query(`update "PlatformCommunicationSettings" set "systemEmailRoute" = 'SES' where id = 'singleton'`);
    const platformUser = randomUUID();
    const platformRole = randomUUID();
    await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Platform', '{}', now())`, [platformRole]);
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, null, $2, 'P', 'x', $3, now())`, [platformUser, `${platformUser}@test.invalid`, platformRole]);
    const as = <T>(user: { id: string; tenantId: string; roleId?: string | null }, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null, requestId: null }, work);
    type World = SendableTenant & { key: string; manager: any; listId: string; leads: number; set: string; templateId: string };
    const worlds = new Map<string, World>();
    async function world(key: string, leads: number, options: { capOverride?: number } = {}): Promise<World> {
      const tenantId = `${P}_${key}`;
      const t = await seedSendableTenant(db!, { tenantId, domain: `${key}-${hex}.example`, account: TEST_ACCOUNT, includedQuota: leads + 1000 });
      await db!.query(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COMMUNICATIONS_EMAIL_CAMPAIGNS', 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenantId]);
      const mgrRole = randomUUID(), manager = randomUUID();
      await db!.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Campaign manager', '{"modules":{},"emailCampaignsManage":true}', now())`, [mgrRole, tenantId]);
      await db!.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Manager', 'x', $4, now())`, [manager, tenantId, `${manager}@test.invalid`, mgrRole]);
      await db!.query(
        `insert into "CommunicationConsentPurpose" (id, "tenantId", key, label, category, "consentMode", "lawfulBasis", "lawfulBasisStatement", "lawfulBasisSetBy", "lawfulBasisSetAt", "sortOrder")
         values ($1, $2, 'promo', 'Promotions', 'MARKETING', 'OPT_OUT', 'LEGITIMATE_INTEREST', 'Synthetic load-test fixture only.', $3, now(), 5)`, [randomUUID(), tenantId, platformUser]);
      if (options.capOverride) {
        await db!.query(`insert into "CommunicationSendingState" ("tenantId", scope, "scopeKey", "capOverride") values ($1, 'TENANT', 'TENANT', $2)`, [tenantId, options.capOverride]);
        await db!.query(`insert into "CommunicationSendingState" ("tenantId", scope, "scopeKey", "capOverride") values ($1, 'DOMAIN', $2, $3)`, [tenantId, t.domainId, options.capOverride]);
      }
      const objectId = randomUUID();
      await db!.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "updatedAt") values ($1, $2, 'lead', 'Lead', false, now())`, [objectId, tenantId]);
      for (let offset = 0; offset < leads; offset += 10_000) {
        const n = Math.min(10_000, leads - offset);
        const ids = Array.from({ length: n }, (_, i) => `${key}-${String(offset + i).padStart(6, "0")}`);
        await db!.query(
          `insert into "Lead" (id, "tenantId", "objectId", name, email, source, status, "ownerId", "createdAt", "updatedAt")
           select x.id, $1, $2, 'Lead ' || x.n, x.email, 'load', 'NEW', $3, now(), now() from unnest($4::text[], $5::text[], $6::int[]) as x(id, email, n)`,
          [tenantId, objectId, manager, ids, ids.map((_, i) => `success+${key}-${offset + i}@simulator.amazonses.com`), ids.map((_, i) => offset + i)]);
      }
      const listId = randomUUID();
      await db!.query(`insert into "LeadList" (id, "tenantId", name, type, filters) values ($1, $2, 'Load list', 'SMART', $3::jsonb)`,
        [listId, tenantId, JSON.stringify({ logic: "AND", conditions: [{ field: "source", operator: "equals", value: "load" }] })]);
      const validated = templates.validateTemplateContent({ editorType: "blocks", purpose: "MARKETING", subject: "Courses for {{name}}",
        variables: [{ key: "name", source: "lead", fieldId: "lead_name", required: false, default: "there" }],
        designJson: { schemaVersion: 1, type: "email", blocks: [
          { type: "text", id: "t1", content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hi " }, { type: "variable", attrs: { key: "name" } }] }] } },
          { type: "button", id: "b1", label: "See courses", href: "https://example.org/courses" },
          { type: "footer", id: "f1" }] } } as never, { channel: "EMAIL", catalogue: fields.STANDARD_TEMPLATE_FIELDS, access: { leads: {}, opportunities: {} } });
      assert.ok(validated.ok, "block template validates");
      const stored = pipeline.prepareTemplateContentForStorage(validated.ok ? validated.content : (null as never));
      assert.ok(stored.ok);
      const block = stored.ok ? stored.content : (null as never);
      const templateId = randomUUID();
      await db!.query(
        `insert into "CommunicationTemplate" (id, "tenantId", channel, name, subject, body, "approvalStatus", "editorType", "designJson", "designSchemaVersion", "htmlBody", "textBody", purpose, "variableSchema", "sanitizerVersion")
         values ($1, $2, 'EMAIL', $3, $4, $5, 'APPROVED', 'blocks', $6::jsonb, $7, $8, $5, 'MARKETING', $9::jsonb, $10)`,
        [templateId, tenantId, `Courses ${key}`, block.subject, block.textBody, JSON.stringify(block.designJson), block.designSchemaVersion, block.htmlBody, JSON.stringify(block.variables), block.sanitizerVersion]);
      const w: World = { ...t, key, manager: await getCurrentUserById(manager), listId, leads, set: `unnatify-prod-tenant-${t.opaqueId}-mkt`, templateId };
      worlds.set(key, w);
      return w;
    }
    const sizes = { L: Math.round(20_000 * scale), F: [2000, 3000, 4000, 6000, 10_000].map(n => Math.round(n * scale)), P: Math.max(1500, Math.round(1500 * scale)), W: 800 };
    const L = await world("l", sizes.L, { capOverride: 1_000_000 });
    const F = [] as World[];
    for (let i = 0; i < 5; i++) F.push(await world(`f${i + 1}`, sizes.F[i], { capOverride: 1_000_000 }));
    const PW = await world("p", sizes.P, { capOverride: 1_000_000 });
    const W = await world("w", sizes.W);
    // Users whose password resets are injected (a separate workspace; simulator recipients only).
    const authTenant = `${P}_auth`;
    const authRole = randomUUID();
    await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Auth users', now())`, [authTenant]);
    await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Member', '{}', now())`, [authRole, authTenant]);
    const AUTH_USERS = 3000;
    const authIds = Array.from({ length: AUTH_USERS }, () => randomUUID());
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") select x.id, $1, x.email, 'Reset user', 'x', $2, 'ACTIVE', now() from unnest($3::text[], $4::text[]) as x(id, email)`,
      [authTenant, authRole, authIds, authIds.map((_, i) => `success+auth-${i}@simulator.amazonses.com`)]);
    const setToTenant = new Map<string, string>([...worlds.values()].map(w => [w.set, w.key]));
    await db.query("analyze");
    results.environment.seed = { seconds: round((now() - seedStart) / 1000), leads: { L: sizes.L, F: sizes.F, P: sizes.P, W: sizes.W }, authUsers: AUTH_USERS };
    ok(`seeded: workspace L ${sizes.L} leads, F1-F5 ${sizes.F.join("/")}, P ${sizes.P}, W ${sizes.W} (warm-up, no override), ${AUTH_USERS} password-reset users (simulator addresses only)`);

    // ---- Campaign helpers (the real campaign service, as the campaign manager on the restricted login) ----
    async function approvedCampaign(w: World, name: string, scheduledAt?: string) {
      const created = (await as(w.manager, () => campaigns.createCampaign(w.manager, {
        name, subject: "Courses", templateId: w.templateId, senderIdentityId: w.senderId, audience: { type: "LEAD_LIST", leadListId: w.listId },
        audiencePolicy: "SNAPSHOT", maxRecipients: w.leads + 10, purposeKey: "promo", trackingMode: "ON", utmDefaults: { utm_source: "crm", utm_campaign: "load" },
        ...(scheduledAt ? { scheduledAt, scheduleTimezone: "Asia/Kolkata" } : {}),
      }))).campaign;
      await db!.query(`update "MarketingCampaign" set "quietHours" = '{"enabled": false}'::jsonb where id = $1 and status = 'DRAFT'`, [created.id]);
      const submitted = await as(w.manager, () => campaigns.requestCampaignTransition(w.manager, created.id, { action: "submit", expectedLockVersion: 1 }));
      assert.equal(submitted.campaign.status, "APPROVED");
      return submitted.campaign;
    }
    const transition = (w: World, id: string, action: string) => as(w.manager, async () => {
      const current = (await db!.query(`select "lockVersion" from "MarketingCampaign" where id = $1`, [id])).rows[0].lockVersion;
      return (await campaigns.requestCampaignTransition(w.manager, id, { action, expectedLockVersion: current })).campaign;
    });
    const runOf = async (campaignId: string) => (await db!.query(`select * from "MarketingCampaignRun" where "campaignId" = $1 order by "createdAt" desc limit 1`, [campaignId])).rows[0];
    const tenantCalls = (w: World, outcome?: CallOutcome) => s.calls.filter(c => c.set === w.set && (!outcome || c.outcome === outcome)).length;
    async function waitFor(label: string, timeoutMs: number, check: () => Promise<boolean>, everyMs = 1000) {
      const until = now() + timeoutMs;
      while (now() < until) {
        if (await check()) return true;
        await sleep(everyMs);
      }
      console.log(`timeout: ${label} after ${Math.round(timeoutMs / 1000)} s`);
      return false;
    }

    // ---- Samplers ----
    let phase = "setup";
    const samples: any[] = [];
    const lockWaitQueries = new Map<string, number>();
    const queues = { campaign: new Queue(`${PREFIX}-campaign`, { connection: { host: "127.0.0.1", port: Number(REDIS_PORT) } }), auth: new Queue(`${PREFIX}-auth`, { connection: { host: "127.0.0.1", port: Number(REDIS_PORT) } }) };
    const sampler = new Client({ connectionString: urlFor(null, null, names.db), application_name: "p3p-sampler" });
    sampler.on("error", () => undefined);
    await sampler.connect();
    let sampling = false;
    intervals.push(setInterval(() => {
      if (sampling) return;
      sampling = true;
      void (async () => {
        const t = now();
        const conns = (await sampler.query(`select coalesce(application_name, '') as app, usename, state, count(*)::int as n from pg_stat_activity where datname = $1 group by 1, 2, 3`, [names.db])).rows;
        const waits = (await sampler.query(`select a.pid, left(regexp_replace(a.query, '\\s+', ' ', 'g'), 90) as q, extract(epoch from now() - a.query_start) as secs from pg_stat_activity a where a.datname = $1 and a.wait_event_type = 'Lock'`, [names.db])).rows;
        for (const w of waits) lockWaitQueries.set(w.q, (lockWaitQueries.get(w.q) ?? 0) + 1);
        const ungranted = (await sampler.query(`select count(*)::int as n from pg_locks l join pg_stat_activity a on a.pid = l.pid where not l.granted and a.datname = $1`, [names.db])).rows[0].n;
        const queued = (await sampler.query(`select "tenantId", count(*) filter (where status = 'QUEUED' and "nextAttemptAt" < now() + interval '50 years')::int as q, count(*) filter (where status = 'SENDING')::int as s,
            count(*) filter (where status = 'UNKNOWN_ACCEPTANCE')::int as u from "CommunicationOutbox" where dispatcher = 'COMM_SERVICE' and status in ('QUEUED', 'SENDING', 'UNKNOWN_ACCEPTANCE') group by 1`)).rows;
        const platform = (await sampler.query(`select count(*) filter (where status = 'QUEUED')::int as q, count(*) filter (where status = 'SENDING')::int as s from "PlatformMessageIntent" where status in ('QUEUED', 'SENDING')`)).rows[0];
        const bull = { campaign: await queues.campaign.getJobCounts("wait", "prioritized", "active", "delayed"), auth: await queues.auth.getJobCounts("wait", "prioritized", "active", "delayed") };
        const perSet: Record<string, number> = {};
        for (const c of s.calls) if (c.outcome === "ACCEPTED" || c.outcome === "ERROR_5XX_ACCEPTED") perSet[setToTenant.get(c.set) ?? (c.scope === "P" ? "auth" : "?")] = (perSet[setToTenant.get(c.set) ?? (c.scope === "P" ? "auth" : "?")] ?? 0) + 1;
        const mem = process.memoryUsage();
        samples.push({
          t, phase, connections: conns.reduce((sum, r) => sum + r.n, 0), connectionsByApp: conns, lockWaiting: waits.length, ungranted, queued: Object.fromEntries(queued.map(r => [r.tenantId.replace(`${P}_`, ""), { q: r.q, s: r.s, u: r.u }])),
          platform, bull, accepted: perSet, calls: s.calls.length,
          sender: children.sender?.latest ?? null, worker: children.worker?.latest ?? null, orchestratorRssMb: round(mem.rss / 1048576),
        });
      })().catch(() => undefined).finally(() => { sampling = false; });
    }, 2000));

    // Auth injection: one platform password-reset intent per second through the real producer.
    const injections: Array<{ userId: string; t: number; phase: string; ok: boolean }> = [];
    let injecting = false;
    let nextUser = 0;
    intervals.push(setInterval(() => {
      if (!injecting) return;
      const userId = authIds[nextUser % AUTH_USERS];
      const email = `success+auth-${nextUser % AUTH_USERS}@simulator.amazonses.com`;
      nextUser += 1;
      const entry = { userId, t: now(), phase, ok: true };
      injections.push(entry);
      void passwordPolicy.requestPasswordResetByEmail(email).catch(() => { entry.ok = false; });
    }, 1000));

    // pg_stat_statements per phase
    const resetStatements = () => admin.query("select pg_stat_statements_reset()");
    const topStatements = async () => (await admin.query(
      `select left(regexp_replace(s.query, '\\s+', ' ', 'g'), 160) as query, s.calls::int, round(s.total_exec_time::numeric, 1) as total_ms, round(s.mean_exec_time::numeric, 2) as mean_ms, s.rows::bigint as rows
         from pg_stat_statements s join pg_database d on d.oid = s.dbid where d.datname = $1 order by s.total_exec_time desc limit 25`, [names.db])).rows;
    const totalStatementMs = async () => Number((await admin.query(`select coalesce(sum(s.total_exec_time), 0) as ms, coalesce(sum(s.calls), 0) as calls from pg_stat_statements s join pg_database d on d.oid = s.dbid where d.datname = $1`, [names.db])).rows[0].ms);
    const seqScans = async () => (await db!.query(`select relname, seq_scan::int, seq_tup_read::bigint, idx_scan::bigint, n_live_tup::bigint from pg_stat_user_tables where seq_scan > 0 order by seq_tup_read desc limit 15`)).rows;
    const resetTableStats = () => db!.query("select pg_stat_reset()");

    function summarisePhase(name: string, from: number, to: number) {
      const inPhase = samples.filter(x => x.t >= from && x.t <= to);
      const senderStats = allSenderStats.filter(x => x.t >= from && x.t <= to);
      const workerStats = allWorkerStats.filter(x => x.t >= from && x.t <= to);
      const max = (xs: number[]) => (xs.length ? Math.max(...xs) : null);
      return {
        seconds: round((to - from) / 1000),
        connections: { max: max(inPhase.map(x => x.connections)), p50: pct(inPhase.map(x => x.connections), 50) },
        lockWaiting: { maxConcurrent: max(inPhase.map(x => x.lockWaiting)), samplesWithWaits: inPhase.filter(x => x.lockWaiting > 0).length, samples: inPhase.length, maxUngranted: max(inPhase.map(x => x.ungranted)) },
        bullCampaignWaitingMax: max(inPhase.map(x => (x.bull.campaign.wait ?? 0) + (x.bull.campaign.prioritized ?? 0))),
        bullAuthWaitingMax: max(inPhase.map(x => (x.bull.auth.wait ?? 0) + (x.bull.auth.prioritized ?? 0))),
        sender: { rssMbMax: max(senderStats.map(x => x.rssMb)), heapMbMax: max(senderStats.map(x => x.heapMb)), cpuPctP50: pct(senderStats.map(x => x.cpuPct), 50), cpuPctMax: max(senderStats.map(x => x.cpuPct)), eldP99MsMax: max(senderStats.map(x => x.eldP99Ms)) },
        worker: { rssMbMax: max(workerStats.map(x => x.rssMb)), heapMbMax: max(workerStats.map(x => x.heapMb)), cpuPctP50: pct(workerStats.map(x => x.cpuPct), 50), cpuPctMax: max(workerStats.map(x => x.cpuPct)), eldP99MsMax: max(workerStats.map(x => x.eldP99Ms)) },
        orchestratorRssMbMax: max(inPhase.map(x => x.orchestratorRssMb)),
      };
    }
    const allSenderStats: any[] = [];
    const allWorkerStats: any[] = [];
    const absorb = () => {
      for (const c of [children.sender, children.worker]) {
        if (!c) continue;
        const target = c.role === "sender" ? allSenderStats : allWorkerStats;
        target.push(...c.stats.splice(0).map(x => ({ ...x, instance: c.instance })));
      }
    };
    intervals.push(setInterval(absorb, 2000));
    const senderCounts = () => {
      const out: Record<string, number> = {};
      const lastByInstance = new Map<number, any>();
      for (const x of allSenderStats) if (x.counts) lastByInstance.set(x.instance, x.counts);
      for (const counts of lastByInstance.values()) for (const [k, v] of Object.entries(counts)) out[k] = (out[k] ?? 0) + Number(v);
      return out;
    };
    const opsSummary = (from: number, to: number) => {
      const merged: Record<string, { n: number; p50s: number[]; p95s: number[] }> = {};
      for (const x of allSenderStats.filter(y => y.t >= from && y.t <= to && y.ops)) for (const [op, v] of Object.entries(x.ops as Record<string, any>)) {
        const m = (merged[op] ??= { n: 0, p50s: [], p95s: [] });
        m.n += v.n; if (v.p50 !== null) m.p50s.push(v.p50); if (v.p95 !== null) m.p95s.push(v.p95);
      }
      return Object.fromEntries(Object.entries(merged).map(([op, m]) => [op, { calls: m.n, medianOfP50Ms: round(pct(m.p50s, 50)), maxP95Ms: round(m.p95s.length ? Math.max(...m.p95s) : null) }]));
    };
    const workerSteps = (from: number, to: number) => {
      const merged: Record<string, { n: number; sum: number; max: number }> = {};
      for (const x of allWorkerStats.filter(y => y.t >= from && y.t <= to && y.steps)) for (const [name, v] of Object.entries(x.steps as Record<string, any>)) {
        const m = (merged[name] ??= { n: 0, sum: 0, max: 0 });
        m.n += v.n; m.sum += v.sum ?? 0; m.max = Math.max(m.max, v.max ?? 0);
      }
      return Object.fromEntries(Object.entries(merged).map(([name, m]) => [name, { runs: m.n, meanMs: round(m.n ? m.sum / m.n : null), maxMs: round(m.max) }]));
    };
    function authLatency(fromPhase: string[]) {
      return async () => {
        const picked = injections.filter(x => fromPhase.includes(x.phase));
        if (!picked.length) return { injected: 0 };
        const rows = (await db!.query(`select id, "subjectUserId", "createdAt", status from "PlatformMessageIntent" where purpose = 'AUTH_PASSWORD_RESET' and "subjectUserId" = any($1::text[])`, [[...new Set(picked.map(x => x.userId))]])).rows;
        const acceptedAt = new Map<string, number>();
        for (const c of s.calls) if (c.scope === "P" && c.outcome === "ACCEPTED") acceptedAt.set(c.intent, c.t);
        const intentMs: number[] = [];
        const requestMs: number[] = [];
        let unsent = 0;
        const statusCounts: Record<string, number> = {};
        for (const inj of picked) {
          // the intent created for this injection: the user's intent created closest after the request
          const candidates = rows.filter(r => r.subjectUserId === inj.userId && new Date(r.createdAt).getTime() >= inj.t - 50).sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
          const row = candidates[0];
          if (!row) { unsent += 1; statusCounts.NO_INTENT = (statusCounts.NO_INTENT ?? 0) + 1; continue; }
          statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1;
          const at = acceptedAt.get(row.id);
          if (at === undefined) { unsent += 1; continue; }
          intentMs.push(at - new Date(row.createdAt).getTime());
          requestMs.push(at - inj.t);
        }
        return {
          injected: picked.length, accepted: intentMs.length, notAcceptedYet: unsent, statuses: statusCounts,
          intentToAcceptedMs: { p50: pct(intentMs, 50), p95: pct(intentMs, 95), p99: pct(intentMs, 99), max: intentMs.length ? Math.max(...intentMs) : null },
          requestToAcceptedMs: { p50: pct(requestMs, 50), p95: pct(requestMs, 95), p99: pct(requestMs, 99) },
        };
      };
    }
    const chunkTimings = async (tenantIds: string[]) => {
      const rows = (await db!.query(`select extract(epoch from ("updatedAt" - "createdAt")) * 1000 as ms, "recipientCount" from "MarketingCampaignDispatchChunk" where "tenantId" = any($1) and status = 'DONE'`, [tenantIds])).rows;
      const ms = rows.map(r => Number(r.ms));
      return { chunks: rows.length, p50Ms: round(pct(ms, 50)), p95Ms: round(pct(ms, 95)), maxMs: round(ms.length ? Math.max(...ms) : null), recipients: rows.reduce((sum, r) => sum + Number(r.recipientCount), 0) };
    };
    const perSecond = (filter: (c: Call) => boolean, from: number, to: number) => {
      const buckets = new Map<number, number>();
      for (const c of s.calls) if (c.t >= from && c.t <= to && filter(c)) buckets.set(Math.floor(c.t / 1000), (buckets.get(Math.floor(c.t / 1000)) ?? 0) + 1);
      const values = [...buckets.values()];
      return { maxPerSecond: values.length ? Math.max(...values) : 0, secondsWithSends: values.length };
    };

    // =========================================================================================
    // Phase 0: auth baseline (normal load), the real account rate 14/s
    // =========================================================================================
    setRate(14, 14);
    children.sender = await startSender();
    children.worker = await startWorker();
    phase = "p0-auth-normal";
    let phaseStart = now();
    injecting = true;
    await sleep(45_000);
    injecting = false;
    await sleep(8_000);
    results.phases.p0 = { ...summarisePhase("p0", phaseStart, now()), auth: await authLatency(["p0-auth-normal"])() };
    ok(`phase 0 (auth, no campaign load): ${JSON.stringify(results.phases.p0.auth.intentToAcceptedMs)}`);

    // =========================================================================================
    // Phase 1: one large campaign at a raised stand-in rate; worker and sender killed mid-run
    // =========================================================================================
    await stopRole(children.sender, "SIGTERM");
    setRate(1000, 200);
    children.sender = await startSender();
    await resetStatements();
    await resetTableStats();
    phase = "p1-large";
    phaseStart = now();
    injecting = true;
    const dueAt = new Date(now() + 8_000).toISOString();
    const big = await approvedCampaign(L, "Large intake", dueAt);
    await transition(L, big.id, "schedule");
    const p1: Record<string, any> = { leads: sizes.L };
    results.phases.p1 = p1;
    const mark = (label: string) => { p1.marks = { ...(p1.marks ?? {}), [label]: round((now() - phaseStart) / 1000) }; };
    await waitFor("L run started", 120_000, async () => !!(await runOf(big.id)));
    mark("runCreated");
    await waitFor("L expanded", 600_000, async () => (await runOf(big.id))?.cursor?.phase === "EXPANDED" || ["DISPATCHING", "COMPLETED", "PARTIAL", "FAILED", "HELD"].includes((await runOf(big.id))?.status));
    mark("expanded");
    const expandedRun = await runOf(big.id);
    p1.expansion = { status: expandedRun.status, eligible: Number(expandedRun.counts?.eligible ?? expandedRun.cursor?.eligible ?? 0), cursor: expandedRun.cursor?.phase };
    // Kill both processes once 40 % of the campaign has been accepted.
    await waitFor("40% of L accepted", 1_500_000, async () => tenantCalls(L, "ACCEPTED") >= Math.floor(sizes.L * 0.4));
    mark("killAt40pct");
    const killAt = now();
    const beforeKill = { accepted: tenantCalls(L, "ACCEPTED"), outbox: Number((await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1`, [L.tenantId])).rows[0].n) };
    await Promise.all([stopRole(children.worker, "SIGKILL"), stopRole(children.sender, "SIGKILL")]);
    const inFlightAtKill = (await db.query(`select count(*) filter (where status = 'SENDING')::int as sending, count(*) filter (where status = 'QUEUED')::int as queued from "CommunicationOutbox" where "tenantId" = $1`, [L.tenantId])).rows[0];
    const openChunks = Number((await db.query(`select count(*)::int as n from "MarketingCampaignDispatchChunk" where "tenantId" = $1 and status = 'SENDING'`, [L.tenantId])).rows[0].n);
    await sleep(3_000);
    children.sender = await startSender();
    children.worker = await startWorker();
    mark("restarted");
    p1.crash = { beforeKill, inFlightAtKill, openChunksAtKill: openChunks };
    await waitFor("L dispatched and nothing in flight", 2_700_000, async () => {
      const r = await runOf(big.id);
      return ["COMPLETED", "PARTIAL", "FAILED"].includes(r?.status);
    }, 2000);
    mark("runFinished");
    injecting = false;
    const finalRun = await runOf(big.id);
    const lOutbox = (await db.query(`select status, count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 group by 1`, [L.tenantId])).rows;
    const lSendsPerIntent = new Map<string, number>();
    for (const c of s.calls) if (c.set === L.set) lSendsPerIntent.set(c.intent, (lSendsPerIntent.get(c.intent) ?? 0) + 1);
    const lAccepted = s.calls.filter(c => c.set === L.set && (c.outcome === "ACCEPTED" || c.outcome === "ERROR_5XX_ACCEPTED"));
    const lFirst = s.calls.find(c => c.set === L.set)?.t ?? phaseStart;
    const lLast = lAccepted.at(-1)?.t ?? now();
    p1.run = { status: finalRun.status, statusReason: finalRun.statusReason, counts: finalRun.counts };
    p1.outboxByStatus = Object.fromEntries(lOutbox.map(r => [r.status, r.n]));
    p1.sends = {
      standInCalls: [...lSendsPerIntent.values()].reduce((a, b) => a + b, 0), distinctIntents: lSendsPerIntent.size, intentsCalledTwice: [...lSendsPerIntent.values()].filter(n => n > 1).length,
      distinctRecipients: new Set(lAccepted.map(c => c.to)).size, accepted: lAccepted.length,
      firstToLastAcceptedSeconds: round((lLast - lFirst) / 1000), throughputPerSecond: round(lAccepted.length / Math.max(1, (lLast - lFirst) / 1000)),
      // Steady state: the time to 95 % of the accepted sends (the tail waits for the 300 s claim lease of messages in flight at the SIGKILL).
      secondsTo95pct: round(((lAccepted[Math.floor(lAccepted.length * 0.95) - 1]?.t ?? lLast) - lFirst) / 1000),
      throughputTo95pctPerSecond: round(Math.floor(lAccepted.length * 0.95) / Math.max(1, ((lAccepted[Math.floor(lAccepted.length * 0.95) - 1]?.t ?? lLast) - lFirst) / 1000)),
      throughputBeforeKillPerSecond: round(beforeKill.accepted / Math.max(1, (killAt - lFirst) / 1000)),
      unknownAcceptance: Number((await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and status = 'UNKNOWN_ACCEPTANCE'`, [L.tenantId])).rows[0].n),
      unknownWithStandInCall: (await db.query(`select id from "CommunicationOutbox" where "tenantId" = $1 and status = 'UNKNOWN_ACCEPTANCE'`, [L.tenantId])).rows.filter(r => lSendsPerIntent.has(r.id)).length,
      ...perSecond(c => c.set === L.set && c.outcome === "ACCEPTED", lFirst, lLast),
    };
    p1.chunks = await chunkTimings([L.tenantId]);
    p1.dbStatementMsTotal = round(await totalStatementMs());
    p1.dbStatementMsPerChunk = round(p1.dbStatementMsTotal / Math.max(1, p1.chunks.chunks));
    p1.topStatements = await topStatements();
    p1.seqScans = await seqScans();
    p1.senderOps = opsSummary(phaseStart, now());
    p1.workerSteps = workerSteps(phaseStart, now());
    p1.senderCounts = senderCounts();
    p1.auth = await authLatency(["p1-large"])();
    p1.summary = summarisePhase("p1", phaseStart, now());
    assert.equal(p1.sends.intentsCalledTwice, 0, "no message reached the stand-in twice across the SIGKILLs");
    assert.equal(p1.sends.distinctRecipients, p1.sends.accepted, "one accepted send per recipient");
    ok(`phase 1: ${sizes.L} leads -> run ${finalRun.status}; ${p1.sends.accepted} accepted, 0 intents sent twice after SIGKILL of worker + sender at ${beforeKill.accepted} accepted (${inFlightAtKill.sending} SENDING, ${openChunks} open chunks at the kill); ${p1.sends.throughputPerSecond}/s`);

    // Events (DELIVERY for every message the stand-in accepted) -> projection -> rollups
    const evStart = now();
    const attemptRows = (await db.query(`select o.id, o.recipient, a.id as "attemptId" from "CommunicationOutbox" o join comm.attempt a on a."outboxId" = o.id and a."tenantId" = o."tenantId" where o."tenantId" = $1`, [L.tenantId])).rows;
    const acceptedByAttempt = new Map(s.calls.filter(c => c.set === L.set && c.messageId).map(c => [c.attempt, c.messageId!]));
    const evRows = attemptRows.filter(r => acceptedByAttempt.has(r.attemptId));
    for (let i = 0; i < evRows.length; i += 2000) {
      const part = evRows.slice(i, i + 2000);
      const hashes = part.map(r => suppression.normalizeRecipientForHash(r.recipient)!);
      await db.query(
        `insert into comm.provider_event_inbox (id, source, "transportKey", "eventFingerprint", "providerAccount", "providerRegion", "configurationSet", "providerMessageId",
           "eventType", "bounceType", "occurredAt", "receivedAt", "recipientHash", "recipientDomain", "isSimulator", tags, "redactedPayload")
         select x.id, 'SES_SQS', 'sns-' || x.id || ':0', encode(sha256(convert_to(x.id, 'UTF8')), 'hex'), $1, 'ap-south-1', $2, x.pmid, 'DELIVERY', null, now(), now(), x.hash, x.domain, true,
                jsonb_build_object('crm_scope', 'T', 'crm_intent', x.intent, 'crm_attempt', x.attempt), '{}'::jsonb
           from unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[]) as x(id, pmid, hash, domain, intent, attempt)`,
        [TEST_ACCOUNT, L.set, part.map(() => randomBytes(18).toString("base64url")), part.map(r => acceptedByAttempt.get(r.attemptId)), hashes.map(h => h.hash), hashes.map(h => h.domain), part.map(r => r.id), part.map(r => r.attemptId)]);
    }
    const inboxMs = now() - evStart;
    // WP-3P F5: as the registered job runs it (scripts/worker.ts / job-registry.ts): one call per 5 s tick, each
    // looping batches of COMM_PROJECTION_JOB_LIMIT within COMM_PROJECTION_JOB_TIME_BUDGET_MS. The rate counts the
    // idle part of every tick. (Before the fix the job was one batch of 100 per tick: at most 20 events/s.)
    const JOB_REPEAT_MS = 5_000;
    const projStart = now();
    let projected = 0;
    let projTicks = 0;
    let projBatches = 0;
    const projDeadline = now() + 8 * 60_000;
    let lastProjectedAt = projStart;
    while (now() < projDeadline) {
      const tickAt = now();
      const result = await projection.projectProviderEvents({ limit: projection.COMM_PROJECTION_JOB_LIMIT, timeBudgetMs: projection.COMM_PROJECTION_JOB_TIME_BUDGET_MS });
      if (!result.examined || result.examined === result.skipped) break;
      projTicks += 1;
      projBatches += result.batches ?? 1;
      projected += result.examined;
      lastProjectedAt = now();
      const wait = tickAt + JOB_REPEAT_MS - now();
      if (wait > 0) await sleep(wait);
    }
    // From the first tick to the end of the last tick that projected something (idle gaps between ticks included).
    const projMs = lastProjectedAt - projStart;
    const delivered = Number((await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and "deliveryState" = 'DELIVERED'`, [L.tenantId])).rows[0].n);
    p1.eventResolvedUnknown = (await db.query(`select o.id from "CommunicationOutbox" o where o."tenantId" = $1 and o.status = 'SENT'
        and not exists (select 1 from comm.attempt a join comm.attempt_result ar on ar."attemptId" = a.id where a."outboxId" = o.id and a."tenantId" = o."tenantId" and ar.outcome = 'ACCEPTED')`, [L.tenantId])).rows.map(r => r.id);
    const afterEvents = (await db.query(`select status, count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 group by 1`, [L.tenantId])).rows;
    const rollStart = now();
    let rollRuns = 0;
    for (let i = 0; i < 20; i++) {
      const r = await rollups.processCommunicationAnalytics({ limit: 5000, maxBuckets: 500, timeBudgetMs: 50_000 });
      rollRuns += 1;
      if (!r.marked && !r.recomputed && i > 0) break;
    }
    const rollMs = now() - rollStart;
    const rolled = (await db.query(`select coalesce(sum(messages), 0)::int as messages, coalesce(sum(accepted), 0)::int as accepted, coalesce(sum(delivered), 0)::int as delivered, coalesce(sum("creditsCaptured"), 0)::int as "creditsCaptured"
        from "CommunicationRollupHourly" where "tenantId" = $1 and "rowKind" = 'MESSAGE'`, [L.tenantId])).rows[0];
    p1.events = { inserted: evRows.length, inboxInsertSeconds: round(inboxMs / 1000), projectedExamined: projected, projectionSeconds: round(projMs / 1000), projectionPerSecond: round(projected / Math.max(0.001, projMs / 1000)), delivered,
      registeredJob: { repeatMs: JOB_REPEAT_MS, limit: projection.COMM_PROJECTION_JOB_LIMIT, timeBudgetMs: projection.COMM_PROJECTION_JOB_TIME_BUDGET_MS, ticks: projTicks, batches: projBatches, previousCeilingPerSecond: 20 },
      outboxAfterEvents: Object.fromEntries(afterEvents.map(r => [r.status, r.n])), rollupSeconds: round(rollMs / 1000), rollupRuns: rollRuns, rollupDaily: rolled };
    results.phases.p1 = p1;
    assert.equal(delivered, evRows.length, "every DELIVERY event projected");
    ok(`phase 1 events: ${evRows.length} DELIVERY events projected by the registered job shape in ${p1.events.projectionSeconds} s (${p1.events.projectionPerSecond}/s over ${projTicks} ticks of 5 s, ${projBatches} batches; was at most 20/s); ${delivered} delivered; rollups ${p1.events.rollupSeconds} s (${JSON.stringify(rolled)})`);

    // =========================================================================================
    // Phase 2: five workspaces at once at the real 14/s, per-tenant queued bound 500, auth every second
    // =========================================================================================
    await stopRole(children.sender, "SIGTERM");
    await stopRole(children.worker, "SIGTERM");
    setRate(14, 14);
    children.sender = await startSender();
    children.worker = await startWorker({ P3P_QUEUED_CAP: "500" });
    await resetStatements();
    phase = "p2-fair";
    phaseStart = now();
    injecting = true;
    const fairCampaigns = [] as Array<{ w: World; id: string }>;
    for (const w of F) {
      const c = await approvedCampaign(w, `Fair ${w.key}`);
      await transition(w, c.id, "launch");
      fairCampaigns.push({ w, id: c.id });
    }
    await waitFor("every F workspace sending", 300_000, async () => F.every(w => tenantCalls(w, "ACCEPTED") > 0));
    const windowStart = now();
    await sleep(Number(process.env.P3P_FAIR_WINDOW_MS ?? 240_000));
    const windowEnd = now();
    injecting = false;
    // Fairness is measured while every workspace still has messages to send: the window ends early when the first
    // workspace's last accepted send happens inside it.
    const exhaustedAt = Math.min(...F.map(w => {
      const acc = s.calls.filter(c => c.set === w.set && c.outcome === "ACCEPTED");
      return acc.length >= w.leads ? acc[w.leads - 1].t : Number.MAX_SAFE_INTEGER;
    }));
    const fairEnd = exhaustedAt > windowStart + 10_000 ? Math.min(windowEnd, exhaustedAt) : windowEnd;
    const windowCalls = s.calls.filter(c => c.t >= windowStart && c.t <= fairEnd);
    const perTenantWindow = F.map(w => windowCalls.filter(c => c.set === w.set && c.outcome === "ACCEPTED").length);
    const jain = perTenantWindow.reduce((a, b) => a + b, 0) ** 2 / (perTenantWindow.length * perTenantWindow.reduce((a, b) => a + b * b, 0));
    const windowSeconds = (fairEnd - windowStart) / 1000;
    const campaignRate = windowCalls.filter(c => c.scope === "T" && c.outcome === "ACCEPTED").length / windowSeconds;
    const authRate = windowCalls.filter(c => c.scope === "P" && c.outcome === "ACCEPTED").length / windowSeconds;
    const fairSamples = samples.filter(x => x.t >= phaseStart && x.phase === "p2-fair");
    const maxQueuedPerTenant = Object.fromEntries(F.map(w => [w.key, Math.max(0, ...fairSamples.map(x => (x.queued[w.key]?.q ?? 0) + (x.queued[w.key]?.s ?? 0)))]));
    const backpressureWaits = Number((await db.query(`select count(*)::int as n from "MarketingCampaignRunEvent" where "tenantId" = any($1) and kind = 'WAITING' and reason = 'TENANT_BACKPRESSURE'`, [F.map(w => w.tenantId)])).rows[0].n);
    const p2: Record<string, any> = {
      sizes: sizes.F, windowSeconds: round(windowSeconds), acceptedPerTenantInWindow: Object.fromEntries(F.map((w, i) => [w.key, perTenantWindow[i]])), jainIndex: round(jain, 4),
      maxMinRatio: round(Math.max(...perTenantWindow) / Math.max(1, Math.min(...perTenantWindow)), 3), campaignAcceptedPerSecond: round(campaignRate, 2), authAcceptedPerSecond: round(authRate, 2),
      windowCutShortByExhaustion: exhaustedAt < windowEnd,
      standInRateThrottled: windowCalls.filter(c => c.outcome === "RATE_THROTTLED").length, ...perSecond(c => c.outcome === "ACCEPTED", windowStart, fairEnd),
      maxQueuedPerTenant, tenantQueuedCap: 500, backpressureWaitEvents: backpressureWaits,
      auth: await authLatency(["p2-fair"])(), summary: summarisePhase("p2", phaseStart, windowEnd), senderOps: opsSummary(phaseStart, windowEnd), workerSteps: workerSteps(phaseStart, windowEnd),
    };
    results.phases.p2 = p2;
    for (const [key, n] of Object.entries(maxQueuedPerTenant)) assert.ok(n <= 500, `workspace ${key}: queued campaign intents ${n} <= the per-tenant bound 500`);
    ok(`phase 2 window ${round(windowSeconds)} s at 14/s: accepted per workspace ${perTenantWindow.join("/")} (Jain ${round(jain, 4)}); campaign ${round(campaignRate, 2)}/s, auth ${round(authRate, 2)}/s; max queued per workspace ${Object.values(maxQueuedPerTenant).join("/")} <= 500; auth p95 ${p2.auth.intentToAcceptedMs?.p95} ms`);
    // Drain at the raised rate.
    await stopRole(children.sender, "SIGTERM");
    setRate(1000, 200);
    children.sender = await startSender();
    const drainStart = now();
    await waitFor("all F runs finished", 2_700_000, async () => {
      for (const c of fairCampaigns) if (!["COMPLETED", "PARTIAL", "FAILED"].includes((await runOf(c.id))?.status)) return false;
      return true;
    }, 3000);
    p2.drain = { seconds: round((now() - drainStart) / 1000), runs: Object.fromEntries(await Promise.all(fairCampaigns.map(async c => [c.w.key, (await runOf(c.id)).status]))) };
    p2.drainSummary = summarisePhase("p2drain", drainStart, now());
    p2.chunks = await chunkTimings(F.map(w => w.tenantId));
    p2.topStatements = (await topStatements()).slice(0, 12);
    for (const w of F) {
      const per = new Map<string, number>();
      for (const c of s.calls) if (c.set === w.set) per.set(c.intent, (per.get(c.intent) ?? 0) + 1);
      const twice = [...per.values()].filter(n => n > 1).length;
      const acc = s.calls.filter(c => c.set === w.set && c.outcome === "ACCEPTED").length;
      (p2.perTenantTotals ??= {})[w.key] = { leads: w.leads, accepted: acc, intentsCalledTwice: twice };
      assert.equal(twice, 0);
    }
    results.phases.p2 = p2;
    ok(`phase 2 drained in ${p2.drain.seconds} s: ${JSON.stringify(p2.drain.runs)}`);

    // =========================================================================================
    // Phase 3: provider policies at 14/s (throttle, 5xx, daily-quota cap, account pause) + warm-up
    // =========================================================================================
    await stopRole(children.sender, "SIGTERM");
    await stopRole(children.worker, "SIGTERM");
    setRate(14, 14);
    children.sender = await startSender();
    children.worker = await startWorker();
    phase = "p3-policy";
    phaseStart = now();
    injecting = true;
    const pBase = s.perSet.get(PW.set) ?? 0;
    s.state.throttle = { set: PW.set, from: pBase + 100, to: pBase + 400, every: 3 };
    s.state.fail5xx = { set: PW.set, from: pBase + 450, count: 20, acceptFirst: 10 };
    const pc = await approvedCampaign(PW, "Policies");
    await transition(PW, pc.id, "launch");
    const wc = await approvedCampaign(W, "Warm-up");
    await transition(W, wc.id, "launch");
    const p3: Record<string, any> = {};
    results.phases.p3 = p3;
    await waitFor("P past the 5xx burst", 600_000, async () => (s.perSet.get(PW.set) ?? 0) >= pBase + 600, 1000);
    // Daily-quota cap: Max24HourSend so that the non-auth cap is 150 sends above the current total.
    const totalNow = s.calls.length;
    let d = Math.ceil((totalNow + 150) / 0.9);
    while (d - Math.ceil(0.1 * d) < totalNow + 150) d += 1;
    while (d - 1 - Math.ceil(0.1 * (d - 1)) >= totalNow + 150) d -= 1;
    s.state.max24 = d;
    await stopRole(children.sender, "SIGTERM");
    children.sender = await startSender();
    const capAt = now();
    const pCallsAtCap = tenantCalls(PW);
    const authAtCap = s.calls.filter(c => c.scope === "P" && c.outcome === "ACCEPTED").length;
    await sleep(60_000);
    const pCallsDuringCap = tenantCalls(PW) - pCallsAtCap;
    const campaignCallsInLast30s = s.calls.filter(c => c.scope === "T" && c.t > now() - 30_000).length;
    const authDuringCap = s.calls.filter(c => c.scope === "P" && c.outcome === "ACCEPTED").length - authAtCap;
    const failedDuringCap = Number((await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and status in ('FAILED', 'EXPIRED')`, [PW.tenantId])).rows[0].n);
    p3.dailyCap = { max24HourSend: d, nonAuthCap: d - Math.ceil(0.1 * d), totalCallsWhenSet: totalNow, campaignCallsAfterCapSet: pCallsDuringCap, campaignCallsInLast30sOfCap: campaignCallsInLast30s,
      authAcceptedDuringCap: authDuringCap, campaignFailedOrExpired: failedDuringCap, senderLimiter: allSenderStats.at(-1)?.limiter ?? null, seconds: round((now() - capAt) / 1000) };
    assert.ok(pCallsDuringCap <= 150 + 10, `campaign sends stop at the non-auth daily cap (${pCallsDuringCap} after it was set)`);
    assert.equal(campaignCallsInLast30s, 0, "no campaign send while the daily cap is reached");
    assert.ok(authDuringCap > 0, "auth keeps sending from its daily reserve");
    s.state.max24 = 10_000_000;
    await stopRole(children.sender, "SIGTERM");
    children.sender = await startSender();
    ok(`daily cap: Max24HourSend ${d} -> campaign stopped after ${pCallsDuringCap} more sends (0 in the last 30 s), auth sent ${authDuringCap} meanwhile, nothing failed; quota raised -> resumed`);
    // Account pause.
    await waitFor("P sending again", 120_000, async () => tenantCalls(PW) > pCallsAtCap + pCallsDuringCap + 50, 1000);
    const pauseAt = now();
    s.state.paused = true;
    await sleep(20_000);
    const pausedCalls = s.calls.filter(c => c.outcome === "PAUSED");
    const heldRows = (await db.query(`select id, error from "CommunicationOutbox" where "tenantId" = any($1) and status = 'QUEUED' and error in ('SES_SENDING_PAUSED', 'SES_SENDER_PAUSED')`, [[PW.tenantId, W.tenantId]])).rows;
    const heldNow = heldRows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.error]: (acc[r.error] ?? 0) + 1 }), {});
    const authHeldRows = (await db.query(`select id, "errorCode" from "PlatformMessageIntent" where status = 'QUEUED' and "errorCode" in ('SES_SENDING_PAUSED', 'SES_SENDER_PAUSED')`)).rows;
    const authHeld = authHeldRows.length;
    const failedDuringPause = Number((await db.query(`select (select count(*) from "CommunicationOutbox" where "tenantId" = any($1) and status in ('FAILED', 'EXPIRED') and "updatedAt" >= $2)
        + (select count(*) from "PlatformMessageIntent" where status in ('FAILED', 'EXPIRED') and "updatedAt" >= $2) as n`, [[PW.tenantId, W.tenantId], new Date(pauseAt)])).rows[0].n);
    // WP-3P F7: no sender restart. The stand-in's GetAccount reports SendingEnabled again; the sender's account-pause
    // watch (GetAccount every 10 s while paused) resumes both adapters, and held messages come back after 20 s.
    const senderInstanceDuringPause = children.sender!.instance;
    s.state.paused = false;
    const resumeAt = now();
    p3.pause = { seconds: round((resumeAt - pauseAt) / 1000), pausedResponses: pausedCalls.length, pausedByScope: { T: pausedCalls.filter(c => c.scope === "T").length, P: pausedCalls.filter(c => c.scope === "P").length }, tenantHeld: heldNow, authHeld, failedDuringPause };
    injecting = true;
    await waitFor("P and W settled after the pause", 900_000, async () => {
      const left = Number((await db!.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = any($1) and status in ('QUEUED', 'SENDING') and "nextAttemptAt" < now() + interval '50 years'`, [[PW.tenantId, W.tenantId]])).rows[0].n);
      const runP = await runOf(pc.id);
      const authLeft = Number((await db!.query(`select count(*)::int as n from "PlatformMessageIntent" where id = any($1::text[]) and status in ('QUEUED', 'SENDING')`, [authHeldRows.map(r => r.id)])).rows[0].n);
      return left === 0 && authLeft === 0 && ["COMPLETED", "PARTIAL", "FAILED"].includes(runP?.status);
    }, 3000);
    injecting = false;
    const pausedIntents = new Set([...pausedCalls.map(c => c.intent), ...heldRows.map(r => r.id), ...authHeldRows.map(r => r.id)]);
    const acceptedAfterPause = s.calls.filter(c => c.t > resumeAt && c.outcome === "ACCEPTED" && pausedIntents.has(c.intent));
    const acceptedTwiceAfterPause = [...pausedIntents].filter(id => s.calls.filter(c => c.intent === id && c.outcome === "ACCEPTED").length > 1).length;
    const firstAfterResume = s.calls.find(c => c.t > resumeAt && c.outcome === "ACCEPTED");
    p3.pause.recovered = { heldOrPausedIntents: pausedIntents.size, acceptedAfterResume: acceptedAfterPause.length, acceptedTwice: acceptedTwiceAfterPause, firstAcceptedAfterResumeS: round(((acceptedAfterPause[0]?.t ?? now()) - resumeAt) / 1000), lastAcceptedAfterResumeS: round(((acceptedAfterPause.at(-1)?.t ?? now()) - resumeAt) / 1000),
      firstAnySendAfterResumeS: round(((firstAfterResume?.t ?? now()) - resumeAt) / 1000), senderRestarted: children.sender!.instance !== senderInstanceDuringPause,
      autoResumed: senderCounts()["warn:ses_sender_auto_resumed"] ?? 0 };
    // Per-intent truth for P: one acceptance at most, throttled ones retried, 5xx never retried.
    const pPer = new Map<string, Call[]>();
    for (const c of s.calls) if (c.set === PW.set) pPer.set(c.intent, [...(pPer.get(c.intent) ?? []), c]);
    const acceptedTwice = [...pPer.values()].filter(list => list.filter(c => c.outcome === "ACCEPTED" || c.outcome === "ERROR_5XX_ACCEPTED").length > 1).length;
    const fiveXx = [...pPer.entries()].filter(([, list]) => list.some(c => c.outcome.startsWith("ERROR_5XX")));
    const fiveXxRetried = fiveXx.filter(([, list]) => list.length > 1).length;
    const throttled = [...pPer.entries()].filter(([, list]) => list.some(c => c.outcome === "POLICY_THROTTLED"));
    const throttledThenAccepted = throttled.filter(([, list]) => list.some(c => c.outcome === "ACCEPTED")).length;
    const pOutbox = (await db.query(`select status, coalesce(error, '') as error, count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 group by 1, 2 order by 1, 2`, [PW.tenantId])).rows;
    p3.throttle = { throttledResponses: s.calls.filter(c => c.outcome === "POLICY_THROTTLED").length, throttledIntents: throttled.length, throttledThenAccepted, failedAttemptsExhausted: pOutbox.filter(r => r.error === "ATTEMPTS_EXHAUSTED").reduce((a, r) => a + r.n, 0) };
    p3.fiveXx = { intents: fiveXx.length, retried: fiveXxRetried, unknownInOutbox: pOutbox.filter(r => r.status === "UNKNOWN_ACCEPTANCE").reduce((a, r) => a + r.n, 0) };
    p3.acceptedTwice = acceptedTwice;
    p3.pOutbox = pOutbox;
    p3.rateThrottledTotal = s.calls.filter(c => c.outcome === "RATE_THROTTLED").length;

    // Warm-up workspace: stage-0 cap 500/day.
    const wRows = Number((await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1`, [W.tenantId])).rows[0].n);
    const wRun = await runOf(wc.id);
    p3.warmup = { leads: sizes.W, outboxRows: wRows, accepted: tenantCalls(W, "ACCEPTED"), runStatus: wRun.status, waitingReason: wRun.dispatchState?.waitingReason ?? null };
    assert.equal(wRows, 500, "the warm-up cap (stage 0: 500/day) bounds the workspace");
    p3.auth = await authLatency(["p3-policy"])();
    p3.summary = summarisePhase("p3", phaseStart, now());
    p3.senderCounts = senderCounts();
    const notRecovered = [...pausedIntents].filter(id => !acceptedAfterPause.some(c => c.intent === id));
    const nrTenant = (await db.query(`select status, coalesce(error, '') as code, count(*)::int as n from "CommunicationOutbox" where id = any($1::text[]) group by 1, 2`, [notRecovered])).rows;
    const nrPlatform = (await db.query(`select status, coalesce("errorCode", '') as code, count(*)::int as n from "PlatformMessageIntent" where id = any($1::text[]) group by 1, 2`, [notRecovered])).rows;
    const nrAcceptedBefore = notRecovered.filter(id => s.calls.some(c => c.intent === id && c.outcome === "ACCEPTED" && c.t <= resumeAt)).length;
    p3.pause.notRecovered = { count: notRecovered.length, tenant: nrTenant, platform: nrPlatform, acceptedBeforeResume: nrAcceptedBefore };
    results.phases.p3 = p3;
    assert.equal(acceptedTwice, 0, "no P message accepted twice");
    assert.equal(p3.pause.failedDuringPause, 0, "the account pause failed nothing (held)");
    assert.equal(fiveXxRetried, 0, "a 5xx (UNKNOWN_ACCEPTANCE) is never sent again");
    assert.equal(throttledThenAccepted, throttled.length, "every throttled message was retried and accepted");
    assert.equal(p3.pause.recovered.acceptedTwice, 0, "nothing held by the pause was accepted twice");
    assert.equal(p3.pause.recovered.senderRestarted, false, "F7: recovered from the account pause without a sender restart");
    assert.equal(notRecovered.length, 0, "F7: every held / paused message was sent after the resume");
    assert.ok(p3.pause.recovered.lastAcceptedAfterResumeS <= 90, `F7: held messages sent within 90 s of the resume (${p3.pause.recovered.lastAcceptedAfterResumeS} s)`);
    if (notRecovered.length) results.findings.push(`pause: ${notRecovered.length} held/paused intents not accepted after resume: ${JSON.stringify(p3.pause.notRecovered)}`);
    ok(`phase 3: throttled ${p3.throttle.throttledIntents} intents all retried and accepted; 5xx ${p3.fiveXx.intents} intents never retried (${p3.fiveXx.unknownInOutbox} UNKNOWN); pause held T ${JSON.stringify(heldNow)} / auth ${authHeld}, recovered ${p3.pause.recovered.acceptedAfterResume}/${p3.pause.recovered.heldOrPausedIntents}; warm-up ${wRows}/500`);

    // =========================================================================================
    // Phase 4: billing truth and reconciliation
    // =========================================================================================
    phase = "p4-billing";
    // Resolve the secretly accepted 5xx messages with DELIVERY events; hard-bounce 50 accepted P messages after acceptance.
    const secret = s.calls.filter(c => c.set === PW.set && c.outcome === "ERROR_5XX_ACCEPTED");
    const bounced = s.calls.filter(c => c.set === PW.set && c.outcome === "ACCEPTED").slice(0, 50);
    const evts = [...secret.map(c => ({ c, type: "DELIVERY", bounce: null as string | null })), ...bounced.map(c => ({ c, type: "BOUNCE", bounce: "PERMANENT" }))];
    for (const e of evts) {
      const hash = suppression.normalizeRecipientForHash(e.c.to)!;
      const id = randomBytes(18).toString("base64url");
      await db.query(
        `insert into comm.provider_event_inbox (id, source, "transportKey", "eventFingerprint", "providerAccount", "providerRegion", "configurationSet", "providerMessageId",
           "eventType", "bounceType", "occurredAt", "receivedAt", "recipientHash", "recipientDomain", "isSimulator", tags, "redactedPayload")
         values ($1, 'SES_SQS', 'sns-' || $1 || ':0', encode(sha256(convert_to($1, 'UTF8')), 'hex'), $2, 'ap-south-1', $3, $4, $5, $6, now(), now(), $7, $8, true,
                 jsonb_build_object('crm_scope', 'T', 'crm_intent', $9::text, 'crm_attempt', $10::text), '{}'::jsonb)`,
        [id, TEST_ACCOUNT, PW.set, e.c.messageId, e.type, e.bounce, hash.hash, hash.domain, e.c.intent, e.c.attempt]);
    }
    for (let i = 0; i < 20; i++) {
      const r = await projection.projectProviderEvents({ limit: projection.COMM_PROJECTION_JOB_LIMIT, timeBudgetMs: projection.COMM_PROJECTION_JOB_TIME_BUDGET_MS });
      if (!r.examined) break;
    }
    const billing: Record<string, any> = {};
    let allExact = true;
    for (const w of worlds.values()) {
      const truth = s.calls.filter(c => c.set === w.set && (c.outcome === "ACCEPTED" || c.outcome === "ERROR_5XX_ACCEPTED"));
      const truthIntents = new Set(truth.map(c => c.intent));
      const ledger = (await db.query(
        `select coalesce(sum(cr."capturedCredits"), 0)::int as captured, count(*) filter (where cr.state = 'HELD')::int as held, count(*) filter (where cr.state = 'RESERVED')::int as reserved,
                count(*) filter (where cr.state = 'RELEASED')::int as released, count(*) filter (where cr.state = 'CAPTURED')::int as "capturedRows"
           from "CommunicationCreditReservation" cr where cr."tenantId" = $1`, [w.tenantId])).rows[0];
      const sent = Number((await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and "acceptedAt" is not null`, [w.tenantId])).rows[0].n);
      const bucket = (await db.query(`select coalesce(sum("capturedCredits"), 0)::int as captured, coalesce(sum("reservedCredits"), 0)::int as reserved from "CommunicationCreditBucket" where "tenantId" = $1`, [w.tenantId])).rows[0];
      const capturedIntents = new Set((await db.query(`select "intentRef" from "CommunicationCreditReservation" where "tenantId" = $1 and state = 'CAPTURED'`, [w.tenantId])).rows.map(r => r.intentRef));
      const missing = [...truthIntents].filter(id => !capturedIntents.has(id)).length;
      const extra = [...capturedIntents].filter(id => !truthIntents.has(id)).length;
      billing[w.key] = { standInAccepted: truth.length, distinctAccepted: truthIntents.size, outboxAccepted: sent, creditsCaptured: ledger.captured, bucketCaptured: bucket.captured, bucketReserved: bucket.reserved, held: ledger.held, reserved: ledger.reserved, released: ledger.released, acceptedNotCaptured: missing, capturedNotAccepted: extra };
      if (!(ledger.captured === truthIntents.size && missing === 0 && extra === 0 && bucket.captured === ledger.captured)) allExact = false;
    }
    const bouncedIntents = bounced.map(c => c.intent);
    const bouncedState = (await db.query(`select o.status, o."deliveryState", cr.state as credit from "CommunicationOutbox" o join "CommunicationCreditReservation" cr on cr."tenantId" = o."tenantId" and cr."intentRef" = o.id where o."tenantId" = $1 and o.id = any($2::text[])`, [PW.tenantId, bouncedIntents])).rows;
    const secretState = (await db.query(`select o.status, cr.state as credit from "CommunicationOutbox" o join "CommunicationCreditReservation" cr on cr."tenantId" = o."tenantId" and cr."intentRef" = o.id where o."tenantId" = $1 and o.id = any($2::text[])`, [PW.tenantId, secret.map(c => c.intent)])).rows;
    const droppedState = (await db.query(`select o.status, cr.state as credit, o."needsManualDecision" from "CommunicationOutbox" o join "CommunicationCreditReservation" cr on cr."tenantId" = o."tenantId" and cr."intentRef" = o.id where o."tenantId" = $1 and o.id = any($2::text[])`,
      [PW.tenantId, s.calls.filter(c => c.set === PW.set && c.outcome === "ERROR_5XX_DROPPED").map(c => c.intent)])).rows;
    const countStates = (rows: any[], key: string) => rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [`${r.status}/${r[key]}`]: (acc[`${r.status}/${r[key]}`] ?? 0) + 1 }), {});
    const platformReservations = Number((await db.query(`select count(*)::int as n from "CommunicationCreditReservation" r join "PlatformMessageIntent" i on i.id = r."intentRef"`)).rows[0].n);
    const recon = await reconcile.runCreditReconciliation({ force: true, matchAfterSeconds: 0 });
    const reconAged = await reconcile.runCreditReconciliation({ force: true, matchAfterSeconds: 0, staleAfterSeconds: 0 });
    const kindsAged = (await db.query(`select kind, count(*)::int as n from "CommunicationCreditMismatch" where "runId" = $1 group by 1`, [(reconAged as any).runId])).rows;
    // Which messages the clean-window run flagged, compared with the UNKNOWN_ACCEPTANCE messages that a DELIVERY event resolved.
    const flagged = (await db.query(`select kind, "intentRef" from "CommunicationCreditMismatch" where "runId" = $1`, [(recon as any).runId])).rows;
    const eventResolved = new Set([...secret.map(c => c.intent), ...((results.phases.p1?.eventResolvedUnknown as string[] | undefined) ?? [])]);
    const flaggedOutsideEventResolved = flagged.filter(r => !(r.kind === "CAPTURE_WITHOUT_ACCEPTANCE" && eventResolved.has(r.intentRef))).length;
    results.phases.p4 = {
      perTenant: billing, allExact, bouncedAfterAcceptance: countStates(bouncedState.map(r => ({ ...r, status: `${r.status}:${r.deliveryState}` })), "credit"),
      secretly5xxAccepted: countStates(secretState, "credit"), dropped5xx: countStates(droppedState, "credit"), platformAuthReservations: platformReservations,
      reconciliation: { mismatchCount: (recon as any).mismatchCount, kinds: (recon as any).kinds, acceptedByOtherEvidence: (recon as any).acceptedByOtherEvidence, eventResolvedUnknown: eventResolved.size, flaggedEventResolvedUnknown: flagged.length - flaggedOutsideEventResolved, flaggedOther: flaggedOutsideEventResolved, attemptChecks: (recon as any).attemptChecks, checkedReservations: (recon as any).checkedReservations, checkedAttempts: (recon as any).checkedAttempts },
      reconciliationStaleZero: { mismatchCount: (reconAged as any).mismatchCount, kinds: kindsAged },
    };
    assert.ok(allExact, `captured credits = accepted recipients in every workspace: ${JSON.stringify(billing)}`);
    assert.ok(bouncedState.every(r => r.credit === "CAPTURED"), "a bounce after acceptance stays billable");
    assert.ok(secretState.every(r => r.status === "SENT" && r.credit === "CAPTURED"), "UNKNOWN holds resolved by DELIVERY events: SENT, captured");
    assert.equal(platformReservations, 0, "platform auth mail is never billed");
    // WP-3P F3 (fixed): a message whose send ended UNKNOWN_ACCEPTANCE and that a provider DELIVERY event later resolved
    // (SENT, captured) is recognised by its matched event, so the daily reconciliation is clean.
    assert.equal(flagged.length, 0, `daily reconciliation clean, event-resolved UNKNOWN captures not flagged (F3): ${JSON.stringify(flagged.map(r => r.kind))}`);
    assert.equal((recon as any).acceptedByOtherEvidence, eventResolved.size, "every event-resolved UNKNOWN capture was recognised by its provider event");
    assert.ok(kindsAged.every(r => r.kind === "AGED_HOLD"), `with stale=0 only the dropped 5xx holds are reported (AGED_HOLD): ${JSON.stringify(kindsAged)}`);
    ok(`phase 4 billing: captured = accepted exactly in all ${worlds.size} workspaces; bounces stay captured; 5xx holds resolved by events (${JSON.stringify(results.phases.p4.secretly5xxAccepted)}), dropped ones ${JSON.stringify(results.phases.p4.dropped5xx)}; reconciliation clean: 0 mismatches, ${(recon as any).acceptedByOtherEvidence} event-resolved UNKNOWN captures recognised (stale=0: ${JSON.stringify(kindsAged)})`);

    // ---- Wrap-up ----
    for (const t of intervals) clearInterval(t);
    await stopRole(children.sender, "SIGTERM");
    await stopRole(children.worker, "SIGTERM");
    absorb();
    results.lockWaitQueries = [...lockWaitQueries.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([q, n]) => ({ query: q, samples: n }));
    results.standIn = { calls: s.calls.length, byOutcome: s.calls.reduce<Record<string, number>>((acc, c) => ({ ...acc, [c.outcome]: (acc[c.outcome] ?? 0) + 1 }), {}) };
    results.totalSeconds = round((now() - startedAt) / 1000);
    results.samples = samples.length;
    writeFileSync(join(root, `${filePrefix()}results.json`), JSON.stringify(results, null, 2));
    writeFileSync(join(root, `${filePrefix()}samples.json`), JSON.stringify({ samples, sender: allSenderStats, worker: allWorkerStats }));
    await queues.campaign.close();
    await queues.auth.close();
    await sampler.end();
    await pool.closePool().catch(() => undefined);
    assert.equal(hardened().last, "HARDENED", "HARDENED at the end");
    assert.equal(await runtimeCommUsage(), false, "G-W1 at the end: the runtime login still has no USAGE on schema comm");
    console.log(`PASS: WP-3P load e2e, ${step} checks in ${results.totalSeconds} s (ENFORCE_TENANT_RLS=true, tenant work on the non-bypass runtime login; real communications service against the loopback SES stand-in). Results: ${join(root, `${filePrefix()}results.json`)}`);
  } catch (error) {
    console.error(`FAILED: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    try { writeFileSync(join(root, `${filePrefix()}results.partial.json`), JSON.stringify(results, null, 2)); } catch { /* best effort */ }
    process.exitCode = 1;
  } finally {
    for (const t of intervals) clearInterval(t);
    await stopRole(children.sender, "SIGKILL").catch(() => undefined);
    await stopRole(children.worker, "SIGKILL").catch(() => undefined);
    for (const tree of trees) rmSync(tree, { recursive: true, force: true });
    for (const dir of secretDirs) rmSync(dir, { recursive: true, force: true });
    rmSync(join(root, `${filePrefix()}files-${hex}`), { recursive: true, force: true });
    if (stand) {
      stand.server.closeAllConnections();
      await new Promise<void>(done => stand!.server.close(() => done()));
    }
    await db?.end().catch(() => undefined);
    for (const database of createdDatabases.reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop owned by "${role}"`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup ${role}: ${error.message}`));
    const left = await admin.query(`select (select count(*) from pg_database where datname like $1)::int as dbs, (select count(*) from pg_roles where rolname like $1)::int as roles`, [`${P}%`]).catch(() => null);
    if (left) console.log(`generated DB/role count after cleanup: ${left.rows[0].dbs}:${left.rows[0].roles}`);
    await admin.end();
    const redis = new Redis(rUrlSafe());
    const keys = await redis.keys(`*${PREFIX}*`);
    for (let i = 0; i < keys.length; i += 500) await redis.del(...keys.slice(i, i + 500));
    await redis.quit();
    if (existsSync(join(root, "tenants"))) rmSync(join(root, "tenants"), { recursive: true, force: true });
    process.exit(process.exitCode ?? 0);
  }
}
function rUrlSafe() {
  const value = process.env.COMM_TEST_REDIS_URL ?? "";
  assertRedis(value);
  return value;
}

// The cleanup drops the generated database WITH (FORCE): connections still open in pools end with 57P01.
process.on("uncaughtException", error => {
  if (/terminat/i.test(String((error as Error)?.message ?? error))) return;
  console.error(error);
  process.exitCode = 1;
});

const entry = ROLE === "sender" ? senderRole : ROLE === "worker" ? workerRole : main;
entry().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exit(1);
});
