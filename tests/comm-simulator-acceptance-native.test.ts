import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { claimCommWork } from "@/lib/server/comm-claims";
import { readCommOperationSettings } from "@/lib/server/comm-operation-support";
import { reportCommOutcome } from "@/lib/server/comm-outcomes";
import { projectProviderEvents } from "@/lib/server/comm-projection";
import { normalizeRecipientForHash, recordPlatformSuppression } from "@/lib/server/comm-suppression";

// Communications P1-3.6 (runbook Phase H, gap G-1): the simulator acceptance script end to end on a
// real, migrated, DISPOSABLE PostgreSQL 16. The script runs as a child process exactly as an
// operator runs it (its own process, its own pool, from a directory without env files), while this
// test plays the communications service: it claims through the real WP-5 claim operation, writes
// comm.attempt / comm.attempt_result as the sender would, reports the outcome through the real
// outcome operation, inserts the SES events into comm.provider_event_inbox as the event intake
// would, and runs the real WP-9 projection job.
// Skipped unless COMM_SIM_ACCEPTANCE_TEST_DATABASE_URL is set. Refuses any database whose name does
// not start with "sim_", any host but loopback and any port outside 55510-55519 (never the dev DB).

const DATABASE_URL = process.env.COMM_SIM_ACCEPTANCE_TEST_DATABASE_URL ?? "";
const ACCOUNT = "433464105528";
const REGION = "ap-south-1";
const SIM_DOMAIN = "simulator.amazonses.com";
const EVENTS: Record<string, Array<"SEND" | "DELIVERY" | "BOUNCE" | "COMPLAINT">> = {
  success: ["SEND", "DELIVERY"],
  bounce: ["SEND", "BOUNCE"],
  complaint: ["SEND", "DELIVERY", "COMPLAINT"],
  suppressionlist: ["SEND", "BOUNCE"],
  ooto: ["SEND", "DELIVERY"],
};

const rid = (prefix: string) => `${prefix}_${randomBytes(10).toString("hex")}`;
const hex64 = () => randomBytes(32).toString("hex");

describe.skipIf(!DATABASE_URL)("simulator acceptance script (native PostgreSQL 16)", () => {
  let pool: Pool;
  let workdir: string;
  /** Database time when this suite started: counts are scoped to it, so the check can be rerun. */
  let suiteStart: Date;
  const adminId = rid("user");
  const settings = readCommOperationSettings({});

  type CliResult = { code: number | null; out: string };
  /** Runs the script like the operator does; `service` plays the comm service while it runs. */
  async function cli(args: string[], service?: () => Promise<void>): Promise<CliResult> {
    const child = spawn(resolve("node_modules/.bin/tsx"), ["--tsconfig", resolve("tsconfig.json"), resolve("scripts/comm-simulator-acceptance.ts"), ...args], {
      cwd: workdir,
      env: {
        PATH: process.env.PATH ?? "", HOME: workdir, NODE_ENV: "test",
        DATABASE_URL, DIRECT_DATABASE_URL: DATABASE_URL, DATABASE_POOL_MAX: "4",
        JWT_SECRET: "sim-native-check-secret-not-for-production", SECRET_WRITE_FORMAT: "v1", APP_URL: "https://app.example.test",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { out += chunk; });
    let exited = false;
    const done = new Promise<number | null>(res => child.on("close", code => { exited = true; res(code); }));
    while (service && !exited) {
      await service();
      await new Promise(res => setTimeout(res, 250));
    }
    return { code: await done, out };
  }

  const one = async <T extends Record<string, unknown>>(sql: string, args: unknown[] = []) => (await pool.query<T>(sql, args)).rows[0];
  const setRoute = (route: "SMTP" | "SES_CANARY" | "SES") => pool.query(`update "PlatformCommunicationSettings" set "systemEmailRoute" = $1, "canaryUserIds" = '{}' where id = 'singleton'`, [route]);
  const intentCount = async () => Number((await one<{ n: string }>(`select count(*)::text as n from "PlatformMessageIntent"`)).n);

  type Hook = (ctx: { intentId: string; scenario: string; recipient: string; inboxIds: string[] }) => Promise<void>;
  /** One tick of the fake communications service: claim, send (fake), report, publish events, project. */
  function fakeService(options: { beforeProjection?: Hook } = {}) {
    const published: Array<{ intentId: string; scenario: string; recipient: string; inboxIds: string[] }> = [];
    return async () => {
      const claimed = await claimCommWork({ contractVersion: 1, workload: "transactional", batchSize: 25 }, { settings });
      if (!claimed.ok) throw new Error(`claim failed: ${claimed.code}`);
      for (const claim of claimed.value.claims) {
        expect(claim.recipient.endsWith(`@${SIM_DOMAIN}`)).toBe(true);
        const attemptId = rid("att");
        const providerMessageId = `0109019b-${randomBytes(8).toString("hex")}`;
        await pool.query(
          `insert into comm.attempt (id,scope,"platformIntentId","claimId","claimGeneration","attemptNumber","providerAccount","providerRegion","configurationSet","correlationId","startedAt")
           values ($1,'PLATFORM',$2,$3,$4,1,$5,$6,$7,$8,clock_timestamp())`,
          [attemptId, claim.intentRef, claim.claimId, claim.generation, ACCOUNT, REGION, claim.configurationSet, `corr-${attemptId}`]);
        await pool.query(`insert into comm.attempt_result (id,"attemptId",outcome,"providerMessageId","finishedAt") values ($1,$2,'ACCEPTED',$3,clock_timestamp())`,
          [rid("res"), attemptId, providerMessageId]);
        const reported = await reportCommOutcome({ contractVersion: 1, claimId: claim.claimId, generation: claim.generation, attemptId, outcome: "ACCEPTED", providerMessageId }, { settings });
        if (!reported.ok) throw new Error(`outcome failed: ${reported.code}`);
        const scenario = claim.recipient.split("@")[0];
        const recipient = normalizeRecipientForHash(claim.recipient)!;
        const tags = { crm_scope: "P", crm_intent: claim.intentRef, crm_attempt: attemptId, crm_env: "test" };
        const sentAt = new Date();
        const inboxIds: string[] = [];
        for (const [i, type] of EVENTS[scenario].entries()) {
          const id = rid("inb");
          inboxIds.push(id);
          await pool.query(
            `insert into comm.provider_event_inbox (id,source,"transportKey","eventFingerprint","providerAccount","providerRegion","configurationSet","providerMessageId",
               "eventType","bounceType","occurredAt","receivedAt","recipientHash","recipientDomain","isSimulator",tags,"redactedPayload")
             values ($1,'SES_SQS',$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp(),$11,$12,$13,$14::jsonb,$15::jsonb)`,
            [id, `${rid("sns")}:0`, hex64(), ACCOUNT, REGION, claim.configurationSet, providerMessageId, type, type === "BOUNCE" ? "PERMANENT" : null,
              new Date(sentAt.getTime() + i * 100), recipient.hash, recipient.domain, recipient.domain === SIM_DOMAIN, JSON.stringify(tags),
              JSON.stringify({ schema: "ses-event/v1", sentAt: sentAt.toISOString() })]);
        }
        published.push({ intentId: claim.intentRef, scenario, recipient: claim.recipient, inboxIds });
      }
      // Same tick as the projection, so the script can never observe one without the other.
      if (options.beforeProjection) for (const item of published.splice(0)) await options.beforeProjection(item);
      await projectProviderEvents({ connect: () => pool.connect() });
    };
  }

  beforeAll(async () => {
    const url = new URL(DATABASE_URL);
    if (url.hostname !== "127.0.0.1") throw new Error("loopback only");
    pool = new Pool({ connectionString: DATABASE_URL, max: 6 });
    const target = await one<{ db: string; port: number; version: string }>("select current_database() as db, inet_server_port() as port, current_setting('server_version_num') as version");
    if (!/^sim_/.test(target.db)) throw new Error(`refusing to run against database ${target.db}`);
    if (target.port < 55510 || target.port > 55519) throw new Error(`refusing port ${target.port}`);
    expect(Number(target.version)).toBeGreaterThanOrEqual(160000);
    // The CRM operations (claim, outcome) and the projection use the default pool: same disposable DB.
    process.env.DATABASE_URL = DATABASE_URL;
    process.env.DIRECT_DATABASE_URL = DATABASE_URL;
    process.env.SECRET_WRITE_FORMAT = "v1";
    workdir = mkdtempSync(join(tmpdir(), "sim-acceptance-"));
    suiteStart = (await one<{ now: Date }>("select clock_timestamp() as now")).now;
    const roleId = rid("role");
    await pool.query(`insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,null,'Sim platform role','{}',now())`, [roleId]);
    await pool.query(`insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,null,$2,'Sim operator','not-a-login',$3,now())`,
      [adminId, `${adminId}@test.invalid`, roleId]);
    await pool.query(`insert into "PlatformAdmin" (id,"userId",permissions,"updatedAt") values ($1,$2,'{}'::jsonb,now())`, [rid("pa"), adminId]);
  }, 60_000);

  afterAll(async () => {
    const { closePool } = await import("@/lib/db/pool");
    await closePool().catch(() => undefined);
    await pool?.end();
    if (workdir) rmSync(workdir, { recursive: true, force: true });
  });

  it("refuses without the SES route or the confirmation, and a dry run writes nothing", async () => {
    const before = await intentCount();
    await setRoute("SMTP");
    let result = await cli(["--subject-user-id", adminId, "--confirm", "simulator-only"]);
    expect(result.code).toBe(2);
    expect(result.out).toContain("REFUSED ROUTE_NOT_SES");
    await setRoute("SES_CANARY");
    result = await cli(["--subject-user-id", adminId]);
    expect(result.code).toBe(2);
    expect(result.out).toContain("REFUSED CONFIRM_REQUIRED");
    result = await cli(["--subject-user-id", rid("nobody"), "--confirm", "simulator-only"]);
    expect(result.code).toBe(2);
    expect(result.out).toContain("REFUSED SUBJECT_NOT_FOUND");
    result = await cli(["--subject-user-id", adminId, "--dry-run"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("DRY RUN: all checks passed; nothing was written.");
    expect(result.out).toContain("unnatify-prod-platform-test");
    // The route setting is read, never changed.
    expect((await one<{ r: string }>(`select "systemEmailRoute" as r from "PlatformCommunicationSettings"`)).r).toBe("SES_CANARY");
    expect(await intentCount()).toBe(before);
  }, 120_000);

  it("PASS: all five simulator scenarios reach their end state, IGNORED_SIMULATOR, no suppression", async () => {
    await setRoute("SES_CANARY");
    const result = await cli(["--subject-user-id", adminId, "--confirm", "simulator-only", "--timeout", "90s"], fakeService());
    expect(result.out).toContain("RESULT: PASS (5/5 scenarios");
    expect(result.code).toBe(0);
    const runId = /run (\d{8}T\d{6}Z-[a-f0-9]{6})/.exec(result.out)![1];
    const rows = (await pool.query<{ key: string; recipient: string; status: string; deliveryState: string; route: string; purpose: string; templateId: string; sealedPayload: string | null }>(
      `select "idempotencyKey" as key, recipient, status, "deliveryState", route, purpose, "templateId", "sealedPayload" from "PlatformMessageIntent" where "idempotencyKey" like $1 order by "idempotencyKey"`,
      [`sim:${runId}:%`])).rows;
    expect(Object.fromEntries(rows.map(r => [r.key.split(":")[2], `${r.status}/${r.deliveryState}`]))).toEqual({
      bounce: "SENT/BOUNCED", complaint: "SENT/COMPLAINED", ooto: "SENT/DELIVERED", success: "SENT/DELIVERED", suppressionlist: "SENT/BOUNCED",
    });
    expect(rows.every(r => r.recipient.endsWith(`@${SIM_DOMAIN}`) && r.route === "SES" && r.purpose === "SYSTEM_SECURITY_NOTICE" && r.templateId === "system.mfa_change" && r.sealedPayload === null)).toBe(true);
    const projections = (await pool.query<{ status: string; n: string }>(
      `select p.status, count(*)::text as n from "CommunicationEventProjection" p join comm.provider_event_inbox i on i.id = p."inboxId"
        join "PlatformMessageIntent" m on m.id = i.tags ->> 'crm_intent' where m."idempotencyKey" like $1 group by 1`, [`sim:${runId}:%`])).rows;
    expect(projections).toEqual([{ status: "IGNORED_SIMULATOR", n: "11" }]);
    expect(Number((await one<{ n: string }>(`select count(*)::text as n from "PlatformEmailSuppression" where "createdAt" >= $1`, [suiteStart])).n)).toBe(0);
    expect(Number((await one<{ n: string }>(`select count(*)::text as n from "PlatformAuditLog" where action = 'PLATFORM_EMAIL_SUPPRESSION_ADDED' and "occurredAt" >= $1`, [suiteStart])).n)).toBe(0);
    // Output: the table and timings, simulator addresses only, no payload or subject.
    expect(result.out).toMatch(/complaint\s+SENT\s+COMPLAINED\s+SEND,DELIVERY,COMPLAINT\s+IGN_SIMx3\s+PASS/);
    for (const match of result.out.matchAll(/[^\s,;()<>]+@[^\s,;()<>]+/g)) expect(match[0]).toMatch(/^[a-z]+@simulator\.amazonses\.com$/);
    expect(result.out).not.toMatch(/two-factor|backup codes|<p>/i);
  }, 150_000);

  it("FAIL: a simulator bounce that got suppressed fails the run, and then blocks the next run", async () => {
    await setRoute("SES_CANARY");
    let suppressionId: string | null = null;
    // A regression stand-in: the simulator bounce address gets suppressed (with its audit row), as a
    // broken projection would do.
    const regression: Hook = async ({ scenario, recipient, intentId, inboxIds }) => {
      if (scenario !== "bounce") return;
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query("select set_config('app.tenant_id', '', true), set_config('app.user_id', '', true), set_config('app.role_id', '', true)");
        suppressionId = await recordPlatformSuppression(client, {
          recipient: normalizeRecipientForHash(recipient)!, reason: "HARD_BOUNCE", sourceInboxId: inboxIds[1], platformIntentId: intentId, eventType: "BOUNCE", bounceType: "PERMANENT",
        });
        await client.query("commit");
      } finally {
        client.release();
      }
    };
    try {
      const result = await cli(["--subject-user-id", adminId, "--confirm", "simulator-only", "--scenarios", "success,bounce", "--timeout", "60s"], fakeService({ beforeProjection: regression }));
      expect(suppressionId).not.toBeNull();
      expect(result.code).toBe(1);
      expect(result.out).toMatch(/success\s+SENT\s+DELIVERED\s+SEND,DELIVERY\s+IGN_SIMx2\s+PASS/);
      expect(result.out).toContain("  bounce: SUPPRESSION_CREATED, SUPPRESSION_AUDITED");
      expect(result.out).toContain("Simulator suppression check: 1 PlatformEmailSuppression row(s) and 1 suppression audit row(s)");
      expect(result.out).toContain("RESULT: FAIL (1/2 scenarios");
      const blocked = await cli(["--subject-user-id", adminId, "--dry-run"]);
      expect(blocked.code).toBe(2);
      expect(blocked.out).toContain("REFUSED SIMULATOR_RECIPIENT_SUPPRESSED");
    } finally {
      // Always revoke, so a failed assertion can't block later runs on the same database.
      await pool.query(`update "PlatformEmailSuppression" set "revokedAt" = now(), "revokedBy" = $1, "revokeReason" = 'native check cleanup' where "revokedAt" is null and "addressHash" = $2`,
        [adminId, normalizeRecipientForHash("bounce@simulator.amazonses.com")!.hash]);
    }
  }, 150_000);

  it("FAIL on timeout leaves QUEUED intents; --cleanup cancels only this script's own", async () => {
    await setRoute("SES_CANARY");
    // An unrelated QUEUED platform intent (another producer's key) must not be touched.
    const otherId = rid("pmi");
    await pool.query(
      `insert into "PlatformMessageIntent" (id,purpose,category,"subjectUserId",recipient,route,status,"expiresAt","templateId","templateVersion","idempotencyKey","requestHash")
       values ($1,'SYSTEM_SECURITY_NOTICE','SYSTEM',$2,'success@simulator.amazonses.com','SES','QUEUED',now()+interval '1 hour','system.mfa_change',1,$3,$4)`,
      [otherId, adminId, `mfa-notice:${rid("k")}`, hex64()]);
    const result = await cli(["--subject-user-id", adminId, "--confirm", "simulator-only", "--scenarios", "success", "--timeout", "5s"]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("  success: TIMEOUT, AWAITING_ACCEPTANCE:QUEUED");
    expect(result.out).toContain("Some intents are still QUEUED");
    const runId = /run (\d{8}T\d{6}Z-[a-f0-9]{6})/.exec(result.out)![1];
    expect((await cli(["--cleanup"])).code).toBe(2);
    const cleanup = await cli(["--cleanup", "--confirm", "simulator-only"]);
    expect(cleanup.code).toBe(0);
    expect(cleanup.out).toContain(`Cleanup: cancelled 1 still-QUEUED simulator intent(s) (error code SIM_ACCEPTANCE_CLEANUP): ${runId} x1.`);
    expect(await one(`select status, "errorCode", "sealedPayload" from "PlatformMessageIntent" where "idempotencyKey" = $1`, [`sim:${runId}:success`]))
      .toEqual({ status: "CANCELLED", errorCode: "SIM_ACCEPTANCE_CLEANUP", sealedPayload: null });
    expect((await one<{ status: string }>(`select status from "PlatformMessageIntent" where id = $1`, [otherId])).status).toBe("QUEUED");
    // Earlier runs' SENT intents are untouched; a second cleanup finds nothing.
    expect(Number((await one<{ n: string }>(`select count(*)::text as n from "PlatformMessageIntent" where left("idempotencyKey", 4) = 'sim:' and status = 'SENT' and "createdAt" >= $1`, [suiteStart])).n)).toBe(7);
    expect((await cli(["--cleanup", "--confirm", "simulator-only"])).out).toContain("Cleanup: cancelled 0");
    await pool.query(`update "PlatformMessageIntent" set status = 'CANCELLED', "errorCode" = 'SUPERSEDED' where id = $1`, [otherId]);
  }, 120_000);
});
