import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import Redis from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClaimRequest, EligibilityRequest, OutcomeReport, PayloadRequest, verifyCommRequest } from "../../packages/communication-contracts/src/index";
import { loadConfig } from "../../apps/communications/src/config";
import { startService, type RunningService } from "../../apps/communications/src/service";
import { claimFor } from "./dispatch/fakes";
import { makeSecretsDir, senderFiles, SIGNING_SECRET, silentLog } from "./helpers";
import { createPgFixture, PG_ADMIN_URL, type PgFixture } from "./limits/pg-fixture";
import { sesEnv, TEST_ACCOUNT_ID } from "./ses/fixtures";

// Wiring WP-6 + WP-7 + WP-3 at the SERVICE level (startService, sender role, as in production):
// with the CRM's signed operations faked behind the real signed client, one auth claim goes
//   claim → eligibility → limiter → payload → comm.attempt → simulated SES send → comm.attempt_result → outcome
// on a real, disposable Redis (BullMQ queues + Lua limiter; COMM_TEST_REDIS_URL) and a disposable
// PG16 database with 0172 and a comm_service-shaped login (COMM_TEST_PG_ADMIN_URL, WP-6 fixture).
// The "SES" is a loopback stand-in for SendEmail / GetAccount / STS GetCallerIdentity reached by
// the REAL SDK clients (COMM_SES_ENDPOINT, refused in production). No AWS, no CRM, no network.

const REDIS_URL = process.env.COMM_TEST_REDIS_URL;
const SIGNING_KEY = { id: "k1", secret: SIGNING_SECRET };

type Recorded = { method: string; url: string; body: string };

describe.skipIf(!REDIS_URL || !PG_ADMIN_URL)("sender dispatch end to end (startService, real Redis + PG16, faked CRM, SES stand-in)", () => {
  let fx: PgFixture;
  let ses: Server;
  let endpoint: string;
  const sesRequests: Recorded[] = [];
  const hex = randomBytes(4).toString("hex");

  beforeAll(async () => {
    fx = await createPgFixture();
    ses = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", chunk => chunks.push(chunk));
      req.on("end", () => {
        sesRequests.push({ method: req.method ?? "", url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
        if (req.method === "POST" && req.url === "/") {
          res.writeHead(200, { "content-type": "text/xml" });
          res.end(
            `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::${TEST_ACCOUNT_ID}:user/test</Arn><UserId>AIDATEST</UserId><Account>${TEST_ACCOUNT_ID}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>r</RequestId></ResponseMetadata></GetCallerIdentityResponse>`,
          );
        } else if (req.method === "GET" && req.url === "/v2/email/account") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ProductionAccessEnabled: false, SendingEnabled: true, EnforcementStatus: "HEALTHY", SendQuota: { Max24HourSend: 200, MaxSendRate: 1, SentLast24Hours: 0 } }));
        } else if (req.method === "POST" && req.url === "/v2/email/outbound-emails") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ MessageId: "0109019a-e2e-message-id" }));
        } else {
          res.writeHead(404, { "content-type": "application/json" });
          res.end("{}");
        }
      });
    });
    await new Promise<void>(resolve => ses.listen(0, "127.0.0.1", resolve));
    endpoint = `http://127.0.0.1:${(ses.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    ses?.closeAllConnections();
    await new Promise<void>(resolve => (ses ? ses.close(() => resolve()) : resolve()));
    const redis = new Redis(REDIS_URL!);
    for (const pattern of [`*e2e${hex}*`, `e2e:${hex}:*`]) {
      const keys = await redis.keys(pattern);
      if (keys.length) await redis.del(...keys);
    }
    await redis.quit();
    await fx?.cleanup();
  });

  it("one auth claim: eligibility → limiter → payload → attempt → simulated send → result → outcome", async () => {
    const intentRef = fx.intentIds[0];
    const claim = claimFor({
      intentRef,
      correlation: { intentRef, attemptHint: 0 },
      recipient: "success@simulator.amazonses.com",
      sender: { from: "Unnatify <no-reply@auth.example.test>" },
      configurationSet: "test-platform-auth",
    });
    // The CRM's claim, in SQL: 0183's fence accepts the attempt only while the intent is SENDING under it.
    await fx.lease(intentRef, claim.claimId, claim.generation);

    // The fake CRM behind the real signed client: verifies every signature, serves one claim once.
    const operations: string[] = [];
    const outcomes: any[] = [];
    let served = false;
    const crmFetch = (async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      const text = String(init?.body ?? "");
      const verified = await verifyCommRequest(new Headers(init?.headers).get("x-comm-signature"), { method: "POST", path: url.pathname, body: text }, { current: SIGNING_KEY }, async () => true, Math.floor(Date.now() / 1000));
      if (!verified.ok) return new Response("{}", { status: 404 });
      const op = url.pathname.replace("/api/internal/communications/", "");
      const body = JSON.parse(text);
      const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
      if (op === "ping") return json({ ok: true, version: "e2e", contractVersion: 1, serverTime: new Date().toISOString() });
      // The CRM's strict request schemas (WP-5 routes validate with the same contracts).
      const schema = { claim: ClaimRequest, eligibility: EligibilityRequest, payload: PayloadRequest, outcome: OutcomeReport }[op as "claim"];
      if (!schema || !schema.safeParse(body).success) return new Response(JSON.stringify({ error: "INVALID_REQUEST" }), { status: 400 });
      operations.push(op);
      if (op === "claim") {
        const claims = !served && body.workload === "auth" ? [claim] : [];
        if (claims.length) served = true;
        return json({ contractVersion: 1, claims });
      }
      if (op === "eligibility") return json({ contractVersion: 1, ok: true });
      if (op === "payload") return json({ contractVersion: 1, subject: "Reset your password", html: "<p>Reset</p>", text: "Reset" });
      if (op === "outcome") {
        outcomes.push(body);
        return json({ contractVersion: 1, status: "SENT", applied: true, duplicate: false });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const secrets = makeSecretsDir({ ...senderFiles(), comm_database_url: fx.databaseUrl, comm_redis_url: REDIS_URL! }, 0o400);
    let service: RunningService | null = null;
    try {
      const config = loadConfig(
        {
          COMM_ROLE: "sender",
          COMM_ENV: "development",
          COMM_SECRETS_DIR: secrets.dir,
          CRM_INTERNAL_BASE_URL: "http://web:3000",
          COMM_SERVICE_ENABLED: "true",
          COMM_DISPATCH_WORKLOADS: "auth",
          COMM_QUEUE_PREFIX: `e2e${hex}`,
          COMM_LIMITS_KEY_PREFIX: `e2e:${hex}`,
          ...sesEnv({ COMM_SES_ENDPOINT: endpoint, COMM_SES_TEST_RECIPIENTS: undefined }),
        } as Record<string, string>,
        { uid: 10010 },
      );
      const { log, lines } = silentLog();
      service = await startService({ ...config, port: 0 }, { log, heartbeatFile: null, host: "127.0.0.1", crmFetch, dispatch: { runtimeOptions: { idleMs: { auth: 50 } }, heartbeatIntervalMs: 200 } });
      expect(service.dispatch).not.toBeNull();

      for (let i = 0; i < 300 && outcomes.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 50));
      expect(outcomes, lines.filter(line => /error|warn/.test(line)).join("\n")).toHaveLength(1);

      // CRM operations in pipeline order (claims keep polling; ignore the empty ones).
      const sequence = operations.filter((op, i) => op !== "claim" || operations.indexOf("claim") === i);
      expect(sequence).toEqual(["claim", "eligibility", "payload", "outcome"]);

      // Limiter: GetAccount read at start, one recipient counted against the quota.
      expect(sesRequests.some(r => r.url === "/v2/email/account")).toBe(true);
      expect(service.dispatch!.limiter.status()).toMatchObject({ mode: "redis", quotaAgeMs: expect.any(Number) });
      const redis = new Redis(REDIS_URL!);
      try {
        const usage = await redis.hgetall(`e2e:${hex}:${TEST_ACCOUNT_ID}:ap-south-1:usage`);
        expect(Number(usage.total)).toBe(1);
      } finally {
        await redis.quit();
      }

      // Simulated send through the real SDK: STS identity first, then exactly one SendEmail.
      const sends = sesRequests.filter(r => r.url === "/v2/email/outbound-emails");
      expect(sends).toHaveLength(1);
      expect(sesRequests.findIndex(r => r.method === "POST" && r.url === "/")).toBeLessThan(sesRequests.indexOf(sends[0]));
      const sent = JSON.parse(sends[0].body);
      expect(sent).toMatchObject({ ConfigurationSetName: "test-platform-auth", TenantName: "test-platform-tenant", Destination: { ToAddresses: ["success@simulator.amazonses.com"] } });
      expect(sent.EmailTags).toEqual(expect.arrayContaining([{ Name: "crm_intent", Value: intentRef }, { Name: "crm_workload", Value: "auth" }]));

      // Attempt and result rows, committed as the comm_service-shaped login, then the outcome report.
      const attempt = await fx.admin.query(`select id, "platformIntentId", "claimId", "providerAccount", "configurationSet", "dbRole" from comm.attempt where "claimId" = $1`, [claim.claimId]);
      expect(attempt.rows).toHaveLength(1);
      expect(attempt.rows[0]).toMatchObject({ platformIntentId: intentRef, providerAccount: TEST_ACCOUNT_ID, configurationSet: "test-platform-auth" });
      expect(attempt.rows[0].dbRole).toMatch(/^wp6svc_/);
      const result = await fx.admin.query(`select outcome, "providerMessageId" from comm.attempt_result where "attemptId" = $1`, [attempt.rows[0].id]);
      expect(result.rows).toEqual([{ outcome: "ACCEPTED", providerMessageId: "0109019a-e2e-message-id" }]);
      expect(outcomes[0]).toMatchObject({ contractVersion: 1, claimId: claim.claimId, generation: 1, attemptId: attempt.rows[0].id, outcome: "ACCEPTED", providerMessageId: "0109019a-e2e-message-id" });

      // Readiness and the durable heartbeat with queue ages.
      const ready = await service.readiness.evaluate();
      expect(ready.checks).toMatchObject({ quota: true, limiter: true, dispatch: true, ses: true, crm_ping: true, db: true, attempt_fence: true });
      for (let i = 0; i < 40; i++) {
        const beat = await fx.admin.query(`select "queueAgesMs" from comm.service_heartbeat where worker = 'comm-sender'`);
        if (beat.rows[0]?.queueAgesMs && "auth" in beat.rows[0].queueAgesMs) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const beat = await fx.admin.query(`select "queueAgesMs", "dbRole" from comm.service_heartbeat where worker = 'comm-sender'`);
      expect(beat.rows[0].queueAgesMs).toMatchObject({ auth: expect.any(Number) });

      // Drain: claim loops stop, workers close, nothing abandoned.
      const drained = await service.shutdown.shutdown("SIGTERM");
      service = null;
      expect(drained).toEqual({ drained: true, abandoned: 0 });
      expect(sesRequests.filter(r => r.url === "/v2/email/outbound-emails")).toHaveLength(1);
    } finally {
      if (service) await service.shutdown.shutdown("test");
      secrets.cleanup();
    }
  }, 60_000);
  it("review M-3: without the comm.attempt claim fence the sender never starts dispatch (fail closed, loud log): no claim, no send", async () => {
    const broken = await createPgFixture();
    await broken.admin.query("drop trigger comm_claim_fence on comm.attempt");
    const operations: string[] = [];
    const crmFetch = (async (input: URL | string) => {
      const op = new URL(String(input)).pathname.replace("/api/internal/communications/", "");
      operations.push(op);
      if (op === "ping") return new Response(JSON.stringify({ ok: true, version: "e2e", contractVersion: 1, serverTime: new Date().toISOString() }), { status: 200, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ contractVersion: 1, claims: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const secrets = makeSecretsDir({ ...senderFiles(), comm_database_url: broken.databaseUrl, comm_redis_url: REDIS_URL! }, 0o400);
    const sendsBefore = sesRequests.filter(r => r.url === "/v2/email/outbound-emails").length;
    let service: RunningService | null = null;
    try {
      const config = loadConfig(
        {
          COMM_ROLE: "sender",
          COMM_ENV: "development",
          COMM_SECRETS_DIR: secrets.dir,
          CRM_INTERNAL_BASE_URL: "http://web:3000",
          COMM_SERVICE_ENABLED: "true",
          COMM_DISPATCH_WORKLOADS: "auth",
          COMM_QUEUE_PREFIX: `e2e${hex}b`,
          COMM_LIMITS_KEY_PREFIX: `e2e:${hex}:b`,
          ...sesEnv({ COMM_SES_ENDPOINT: endpoint, COMM_SES_TEST_RECIPIENTS: undefined }),
        } as Record<string, string>,
        { uid: 10010 },
      );
      const { log, lines } = silentLog();
      service = await startService({ ...config, port: 0 }, { log, heartbeatFile: null, host: "127.0.0.1", crmFetch, dispatch: { runtimeOptions: { idleMs: { auth: 50 } }, heartbeatIntervalMs: 200 } });
      for (let i = 0; i < 100 && !lines.some(line => line.includes("dispatch_start_failed")); i++) await new Promise(resolve => setTimeout(resolve, 50));
      expect(lines.some(line => line.includes("attempt_fence_unavailable") && line.includes("ATTEMPT_FENCE_MISSING"))).toBe(true);
      expect(lines.some(line => line.includes("dispatch_start_failed"))).toBe(true);
      expect(service.dispatch!.started()).toBe(false);
      const ready = await service.readiness.evaluate();
      expect(ready.ready).toBe(false);
      expect(ready.codes).toMatchObject({ attempt_fence: "ATTEMPT_FENCE_MISSING", dispatch: "DISPATCH_START_FAILED" });
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(operations.filter(op => op !== "ping")).toEqual([]);
      expect(sesRequests.filter(r => r.url === "/v2/email/outbound-emails")).toHaveLength(sendsBefore);
      expect((await broken.admin.query("select count(*)::int as n from comm.attempt")).rows[0].n).toBe(0);
    } finally {
      if (service) await service.shutdown.shutdown("test");
      secrets.cleanup();
      await broken.cleanup();
    }
  }, 60_000);
});
