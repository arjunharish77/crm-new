import { randomBytes, randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listQuarantinedProviderEvents, projectProviderEvents, type ProjectProviderEventsResult } from "@/lib/server/comm-projection";
import { listPlatformEmailSuppressions, normalizeRecipientForHash } from "@/lib/server/comm-suppression";

// Communications P1 WP-9: the projection job against a real, migrated, DISPOSABLE PostgreSQL 16
// database (migrations up to 0172). Skipped unless COMM_PROJECTION_TEST_DATABASE_URL is set; the
// database name must start with "wp9_" or "comm_projection_" so this can never run against the dev
// database (P0-31). The inbox is append-only, so every test uses its own random ids and asserts on
// its own rows; the projection itself is global, exactly like the job.

const DATABASE_URL = process.env.COMM_PROJECTION_TEST_DATABASE_URL ?? "";
const ACCOUNT = "111122223333";
const REGION = "ap-south-1";
const SYSTEM_SET = "unnatify-prod-platform-system";
const SIM = "simulator.amazonses.com";

const rid = (prefix: string) => `${prefix}_${randomBytes(10).toString("hex")}`;
const hex64 = () => randomBytes(32).toString("hex");
const at = (base: Date, seconds: number) => new Date(base.getTime() + seconds * 1000);

describe.skipIf(!DATABASE_URL)("communications projection job (native PostgreSQL 16)", () => {
  let pool: Pool;
  let userId: string;
  let now = new Date();
  const connect = () => pool.connect();
  const run = (extra: Parameters<typeof projectProviderEvents>[0] = {}) => projectProviderEvents({ connect, clock: () => now, ...extra });
  const drain = async () => {
    const total: Partial<ProjectProviderEventsResult> = {};
    for (let i = 0; i < 30; i++) {
      const result = await run();
      for (const [key, value] of Object.entries(result)) total[key as keyof ProjectProviderEventsResult] = (total[key as keyof ProjectProviderEventsResult] ?? 0) + value;
      if (result.examined === 0 || result.examined === result.skipped) break;
    }
    return total;
  };
  const one = async <T extends Record<string, unknown>>(sql: string, args: unknown[] = []) => (await pool.query<T>(sql, args)).rows[0];

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 8 });
    const target = await one<{ db: string; version: string }>("select current_database() as db, current_setting('server_version_num') as version");
    if (!/^(wp9_|comm_projection_)/.test(target.db)) throw new Error(`refusing to run against database ${target.db}`);
    expect(Number(target.version)).toBeGreaterThanOrEqual(160000);
    const roleId = rid("role");
    userId = rid("user");
    await pool.query(`insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,null,'WP-9 platform role','{}',now())`, [roleId]);
    await pool.query(`insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,null,$2,'WP-9 subject','not-a-login',$3,now())`, [userId, `${userId}@test.invalid`, roleId]);
    // Rows left over from an earlier run in the same database must not affect counts here.
    await drain();
  });
  afterAll(async () => {
    await pool?.end();
  });

  type IntentOptions = { recipient: string; status?: string; sealed?: boolean; manual?: boolean; providerMessageId?: string; errorCode?: string };
  async function intent(options: IntentOptions) {
    const id = rid("pmi");
    const status = options.status ?? "SENT";
    const sending = status === "SENDING";
    const sent = status === "SENT";
    await pool.query(
      `insert into "PlatformMessageIntent" (id,purpose,category,"subjectUserId",recipient,route,status,attempts,"claimId","claimGeneration","leaseExpiresAt",
         "expiresAt","sealedPayload","templateId","templateVersion","providerMessageId","acceptedAt","idempotencyKey","requestHash","needsManualDecision")
       values ($1,'AUTH_PASSWORD_RESET','AUTHENTICATION',$2,$3,'SES',$4,1,$5,1,$6,now()+interval '1 hour',$7,'auth.password_reset',1,$8,$9,$10,$11,$12)`,
      [id, userId, options.recipient, status, sending || status === "UNKNOWN_ACCEPTANCE" ? rid("claim") : null, sending ? at(new Date(), 300) : null,
        options.sealed ? "v2:k1:edk:iv:tag:ct" : null, sent ? options.providerMessageId ?? null : null, sent ? new Date() : null, rid("idem"), hex64(), options.manual ?? false],
    );
    if (options.errorCode) await pool.query(`update "PlatformMessageIntent" set "errorCode" = $2 where id = $1`, [id, options.errorCode]);
    return id;
  }
  type AttemptOptions = { configurationSet?: string; result?: { outcome: string; providerMessageId?: string } };
  /**
   * The service's attempt row. Review M-3 (0183): comm.attempt accepts a row only while its intent is
   * SENDING under that claim, so the row is written the way it happens in production: inside one
   * transaction the intent is put into SENDING under a fresh claim, the attempt is inserted, and the
   * intent's own status/claim/lease are restored (callers then seed any later state they need).
   */
  async function attempt(intentId: string, options: AttemptOptions = {}) {
    const id = rid("att");
    const claimId = rid("claim");
    const client = await pool.connect();
    try {
      await client.query("begin");
      const prior = (await client.query(`select status, "claimId", "claimGeneration", "leaseExpiresAt" from "PlatformMessageIntent" where id = $1 for no key update`, [intentId])).rows[0];
      await client.query(`update "PlatformMessageIntent" set status = 'SENDING', "claimId" = $2, "claimGeneration" = 1, "leaseExpiresAt" = clock_timestamp() + interval '5 minutes' where id = $1`, [intentId, claimId]);
      await client.query(
        `insert into comm.attempt (id,scope,"platformIntentId","claimId","claimGeneration","attemptNumber","providerAccount","providerRegion","configurationSet","correlationId","startedAt")
         values ($1,'PLATFORM',$2,$3,1,1,$4,$5,$6,$7,now())`,
        [id, intentId, claimId, ACCOUNT, REGION, options.configurationSet ?? SYSTEM_SET, rid("corr")],
      );
      await client.query(`update "PlatformMessageIntent" set status = $2, "claimId" = $3, "claimGeneration" = $4, "leaseExpiresAt" = $5 where id = $1`,
        [intentId, prior.status, prior.claimId, prior.claimGeneration, prior.leaseExpiresAt]);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    if (options.result) {
      const accepted = options.result.outcome === "ACCEPTED";
      await pool.query(`insert into comm.attempt_result (id,"attemptId",outcome,"providerMessageId","errorCode","finishedAt") values ($1,$2,$3,$4,$5,now())`,
        [rid("res"), id, options.result.outcome, accepted ? options.result.providerMessageId : null, accepted ? null : "SES_TIMEOUT"]);
    }
    return id;
  }
  /** A platform intent already accepted (outcome applied), with its attempt + ACCEPTED result. */
  async function acceptedIntent(recipient: string, status = "SENT") {
    const providerMessageId = rid("ses");
    const intentId = await intent({ recipient, status, providerMessageId });
    const attemptId = await attempt(intentId, { result: { outcome: "ACCEPTED", providerMessageId } });
    return { intentId, attemptId, providerMessageId };
  }
  type InboxOptions = {
    providerMessageId: string; type: string; recipient: string; occurredAt?: Date; receivedAt?: Date; bounceType?: string | null;
    tags?: Record<string, string>; configurationSet?: string | null; sentAt?: Date; fingerprint?: string; account?: string;
  };
  async function inbox(options: InboxOptions) {
    const id = rid("inb");
    const recipient = normalizeRecipientForHash(options.recipient)!;
    const occurredAt = options.occurredAt ?? now;
    await pool.query(
      `insert into comm.provider_event_inbox (id,source,"transportKey","eventFingerprint","providerAccount","providerRegion","configurationSet","providerMessageId",
         "eventType","bounceType","occurredAt","receivedAt","recipientHash","recipientDomain","isSimulator",tags,"redactedPayload")
       values ($1,'SES_SQS',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb)`,
      [id, `${rid("sns")}:0`, options.fingerprint ?? hex64(), options.account ?? ACCOUNT, REGION, options.configurationSet === undefined ? SYSTEM_SET : options.configurationSet,
        options.providerMessageId, options.type, options.type === "BOUNCE" ? options.bounceType ?? "PERMANENT" : null, occurredAt, options.receivedAt ?? now,
        recipient.hash, recipient.domain, recipient.domain === SIM, JSON.stringify(options.tags ?? {}),
        JSON.stringify({ schema: "ses-event/v1", sentAt: (options.sentAt ?? at(occurredAt, -2)).toISOString(), perRecipient: { diagnosticCode: "smtp; 550 5.1.1 user unknown" } })],
    );
    return id;
  }
  const projection = (inboxId: string) => one<{ status: string; attempts: number; leaseExpiresAt: Date | null; matchedScope: string | null; matchedId: string | null; lastErrorCode: string | null; projectedAt: Date | null }>(
    `select status, attempts, "leaseExpiresAt", "matchedScope", "matchedId", "lastErrorCode", "projectedAt" from "CommunicationEventProjection" where "inboxId"=$1`, [inboxId]);
  const intentRow = (id: string) => one<{ status: string; deliveryState: string; acceptedAt: Date | null; latestEventAt: Date | null; latestEventType: string | null; providerMessageId: string | null; sealedPayload: string | null; needsManualDecision: boolean; payloadConsumedAt: Date | null; updatedAt: Date }>(
    `select status, "deliveryState", "acceptedAt", "latestEventAt", "latestEventType", "providerMessageId", "sealedPayload", "needsManualDecision", "payloadConsumedAt", "updatedAt" from "PlatformMessageIntent" where id=$1`, [id]);
  const suppressions = async (recipient: string) => (await pool.query<{ id: string; reason: string; address: string; sourceInboxId: string | null; revokedAt: Date | null }>(
    `select id, reason, address, "sourceInboxId", "revokedAt" from "PlatformEmailSuppression" where "addressHash"=$1 order by "createdAt"`, [normalizeRecipientForHash(recipient)!.hash])).rows;
  const audits = async (suppressionIds: string[]) => (await pool.query<{ actorType: string; actorLabel: string; channel: string; targetType: string; targetTenantId: string | null; metadata: Record<string, unknown> }>(
    `select "actorType", "actorLabel", channel, "targetType", "targetTenantId", metadata from "PlatformAuditLog" where action='PLATFORM_EMAIL_SUPPRESSION_ADDED' and "targetId" = any($1)`, [suppressionIds])).rows;
  const email = (label: string) => `${label}.${randomBytes(4).toString("hex")}@example.com`;

  it("projects SEND then DELIVERY onto an accepted platform intent, once", async () => {
    const recipient = email("happy");
    const { intentId, attemptId, providerMessageId } = await acceptedIntent(recipient);
    const before = await intentRow(intentId);
    const tags = { crm_scope: "P", crm_attempt: attemptId, crm_intent: intentId, crm_env: "test" };
    const send = await inbox({ providerMessageId, type: "SEND", recipient, occurredAt: at(now, 1), tags });
    const delivery = await inbox({ providerMessageId, type: "DELIVERY", recipient, occurredAt: at(now, 3), tags });
    await drain();
    for (const id of [send, delivery]) {
      expect(await projection(id)).toMatchObject({ status: "PROJECTED", attempts: 1, matchedScope: "PLATFORM", matchedId: intentId, lastErrorCode: null, leaseExpiresAt: null });
    }
    const after = await intentRow(intentId);
    expect(after).toMatchObject({ status: "SENT", deliveryState: "DELIVERED", latestEventType: "DELIVERY", providerMessageId });
    expect(after.latestEventAt).toEqual(at(now, 3));
    // acceptedAt (set by the outcome) is never moved by events.
    expect(after.acceptedAt).toEqual(before.acceptedAt);
  });

  it("is duplicate-safe: the inbox refuses a second copy, and a projected row is never reprocessed", async () => {
    const recipient = email("dup");
    const { intentId, providerMessageId } = await acceptedIntent(recipient);
    const fingerprint = hex64();
    const first = await inbox({ providerMessageId, type: "DELIVERY", recipient, fingerprint });
    await expect(inbox({ providerMessageId, type: "DELIVERY", recipient, fingerprint })).rejects.toMatchObject({ code: "23505" });
    await drain();
    const projected = await projection(first);
    const state = await intentRow(intentId);
    // Even if the row were offered again (e.g. a second job run), it is final: nothing changes.
    await pool.query(`update "CommunicationEventProjection" set "leaseExpiresAt" = now() - interval '1 hour' where "inboxId" = $1`, [first]);
    await drain();
    expect(await projection(first)).toMatchObject({ status: "PROJECTED", attempts: projected.attempts });
    expect((await intentRow(intentId)).updatedAt).toEqual(state.updatedAt);
  });

  it("is order-independent: DELIVERY before SEND and DELAY, and a later BOUNCE never erases DELIVERED", async () => {
    const recipient = email("order");
    const { intentId, attemptId, providerMessageId } = await acceptedIntent(recipient);
    const tags = { crm_scope: "P", crm_attempt: attemptId };
    const delivery = await inbox({ providerMessageId, type: "DELIVERY", recipient, occurredAt: at(now, 10), tags });
    await drain();
    const send = await inbox({ providerMessageId, type: "SEND", recipient, occurredAt: at(now, 1), tags });
    const delay = await inbox({ providerMessageId, type: "DELIVERY_DELAY", recipient, occurredAt: at(now, 5), tags });
    await drain();
    let row = await intentRow(intentId);
    expect(row).toMatchObject({ deliveryState: "DELIVERED", latestEventType: "DELIVERY" });
    expect(row.latestEventAt).toEqual(at(now, 10));
    const bounce = await inbox({ providerMessageId, type: "BOUNCE", bounceType: "PERMANENT", recipient, occurredAt: at(now, 20), tags });
    await drain();
    row = await intentRow(intentId);
    expect(row).toMatchObject({ status: "SENT", deliveryState: "DELIVERED", latestEventType: "BOUNCE" });
    expect(row.latestEventAt).toEqual(at(now, 20));
    for (const id of [delivery, send, delay, bounce]) expect((await projection(id)).status).toBe("PROJECTED");
    // The bounce is still recorded and still suppresses (a real hard bounce).
    expect(await suppressions(recipient)).toHaveLength(1);
  });

  it("handles a multi-recipient event: only the message's own recipient projects, the rest are quarantined", async () => {
    const recipient = email("multi");
    const { intentId, attemptId, providerMessageId } = await acceptedIntent(recipient);
    const tags = { crm_scope: "P", crm_attempt: attemptId };
    const others = [email("cc1"), email("cc2")];
    const mine = await inbox({ providerMessageId, type: "BOUNCE", bounceType: "PERMANENT", recipient, tags });
    const foreign = await Promise.all(others.map(r => inbox({ providerMessageId, type: "BOUNCE", bounceType: "PERMANENT", recipient: r, tags })));
    await drain();
    expect(await projection(mine)).toMatchObject({ status: "PROJECTED", matchedId: intentId });
    for (const id of foreign) expect(await projection(id)).toMatchObject({ status: "QUARANTINED", lastErrorCode: "RECIPIENT_MISMATCH", leaseExpiresAt: null });
    expect(await suppressions(recipient)).toHaveLength(1);
    for (const r of others) expect(await suppressions(r)).toHaveLength(0);
    expect((await intentRow(intentId)).deliveryState).toBe("BOUNCED");
  });

  it("keeps simulator events out of suppression and audit while the test message's own state moves", async () => {
    const bounceAddr = `bounce+${randomBytes(4).toString("hex")}@${SIM}`;
    const complaintAddr = `complaint+${randomBytes(4).toString("hex")}@${SIM}`;
    const bounced = await acceptedIntent(bounceAddr);
    const complained = await acceptedIntent(complaintAddr);
    const b = await inbox({ providerMessageId: bounced.providerMessageId, type: "BOUNCE", bounceType: "PERMANENT", recipient: bounceAddr, tags: { crm_attempt: bounced.attemptId } });
    const c = await inbox({ providerMessageId: complained.providerMessageId, type: "COMPLAINT", recipient: complaintAddr, tags: { crm_attempt: complained.attemptId } });
    const auditBefore = await one<{ n: string }>(`select count(*) as n from "PlatformAuditLog" where action='PLATFORM_EMAIL_SUPPRESSION_ADDED'`);
    await drain();
    expect(await projection(b)).toMatchObject({ status: "IGNORED_SIMULATOR", matchedId: bounced.intentId });
    expect((await projection(b)).projectedAt).not.toBeNull();
    expect(await projection(c)).toMatchObject({ status: "IGNORED_SIMULATOR", matchedId: complained.intentId });
    expect((await intentRow(bounced.intentId)).deliveryState).toBe("BOUNCED");
    expect((await intentRow(complained.intentId)).deliveryState).toBe("COMPLAINED");
    expect(await suppressions(bounceAddr)).toHaveLength(0);
    expect(await suppressions(complaintAddr)).toHaveLength(0);
    expect(await one(`select count(*) as n from "PlatformAuditLog" where action='PLATFORM_EMAIL_SUPPRESSION_ADDED'`)).toEqual(auditBefore);
  });

  it("resolves UNKNOWN_ACCEPTANCE from a later SEND carrying the attempt tag, and never re-queues it", async () => {
    const recipient = email("unknown");
    const intentId = await intent({ recipient, status: "UNKNOWN_ACCEPTANCE", sealed: true, manual: true });
    // The service timed out after writing the request: the result says UNKNOWN_ACCEPTANCE, no provider id.
    const attemptId = await attempt(intentId, { result: { outcome: "UNKNOWN_ACCEPTANCE" } });
    // A second intent whose attempt never got a result (process crash between call and write).
    const crashedIntent = await intent({ recipient: email("crashed"), status: "UNKNOWN_ACCEPTANCE", sealed: true });
    const crashedAttempt = await attempt(crashedIntent);
    const crashedRecipient = (await one<{ recipient: string }>(`select recipient from "PlatformMessageIntent" where id=$1`, [crashedIntent])).recipient;
    const providerMessageId = rid("ses");
    const sentAt = at(now, -30);
    const send = await inbox({ providerMessageId, type: "SEND", recipient, occurredAt: at(now, -29), sentAt, tags: { crm_scope: "P", crm_attempt: attemptId, crm_intent: intentId } });
    const crashedId = rid("ses");
    const delivery = await inbox({ providerMessageId: crashedId, type: "DELIVERY", recipient: crashedRecipient, tags: { crm_attempt: crashedAttempt } });
    await drain();
    expect(await projection(send)).toMatchObject({ status: "PROJECTED", matchedId: intentId });
    const row = await intentRow(intentId);
    expect(row).toMatchObject({ status: "SENT", providerMessageId, sealedPayload: null, needsManualDecision: false, deliveryState: "NONE", latestEventType: "SEND" });
    expect(row.acceptedAt).toEqual(sentAt);
    expect(row.payloadConsumedAt).not.toBeNull();
    expect(await intentRow(crashedIntent)).toMatchObject({ status: "SENT", providerMessageId: crashedId, deliveryState: "DELIVERED", sealedPayload: null });
    expect((await projection(delivery)).status).toBe("PROJECTED");
    // Later events keep it SENT; nothing ever moves it back to QUEUED/SENDING.
    await inbox({ providerMessageId, type: "DELIVERY", recipient, occurredAt: at(now, 5), tags: { crm_attempt: attemptId } });
    await drain();
    expect(await intentRow(intentId)).toMatchObject({ status: "SENT", deliveryState: "DELIVERED" });
  });

  it("quarantines an event that arrives before its attempt is visible, then projects it on retry", async () => {
    const recipient = email("early");
    const intentId = await intent({ recipient, status: "SENDING", sealed: true });
    const attemptId = rid("att");
    const providerMessageId = rid("ses");
    const early = await inbox({ providerMessageId, type: "DELIVERY", recipient, tags: { crm_scope: "P", crm_attempt: attemptId } });
    await drain();
    const held = await projection(early);
    expect(held).toMatchObject({ status: "QUARANTINED", lastErrorCode: "UNMATCHED_RETRYING", matchedId: null });
    expect(held.leaseExpiresAt).toEqual(at(now, 15));
    expect((await intentRow(intentId)).status).toBe("SENDING");
    // The service's attempt row commits (before its provider call in reality; late here), under the
    // intent's current claim (0183 claim fence).
    const { claimId } = await one<{ claimId: string }>(`select "claimId" from "PlatformMessageIntent" where id = $1`, [intentId]);
    await pool.query(
      `insert into comm.attempt (id,scope,"platformIntentId","claimId","claimGeneration","attemptNumber","providerAccount","providerRegion","configurationSet","correlationId","startedAt")
       values ($1,'PLATFORM',$2,$3,1,1,$4,$5,$6,$7,now())`, [attemptId, intentId, claimId, ACCOUNT, REGION, SYSTEM_SET, rid("corr")]);
    await drain();
    expect((await projection(early)).status).toBe("QUARANTINED"); // not due yet
    now = at(now, 16);
    await drain();
    expect(await projection(early)).toMatchObject({ status: "PROJECTED", attempts: 2, lastErrorCode: null, matchedId: intentId, leaseExpiresAt: null });
    // The event is evidence of acceptance (state model): SENDING -> SENT, payload cleared.
    expect(await intentRow(intentId)).toMatchObject({ status: "SENT", deliveryState: "DELIVERED", providerMessageId, sealedPayload: null });
  });

  it("leaves an unmatched event quarantined for manual review after the window, never touching an intent", async () => {
    const recipient = email("orphan");
    const bystander = await acceptedIntent(recipient);
    const bystanderBefore = await intentRow(bystander.intentId);
    const orphan = await inbox({ providerMessageId: rid("ses"), type: "BOUNCE", bounceType: "PERMANENT", recipient, receivedAt: now });
    await drain();
    expect(await projection(orphan)).toMatchObject({ status: "QUARANTINED", lastErrorCode: "UNMATCHED_RETRYING" });
    now = at(now, 24 * 3600 + 1);
    await drain();
    expect(await projection(orphan)).toMatchObject({ status: "QUARANTINED", lastErrorCode: "UNMATCHED", leaseExpiresAt: null, matchedId: null });
    now = at(now, 7 * 24 * 3600);
    await drain();
    expect((await projection(orphan)).lastErrorCode).toBe("UNMATCHED");
    expect(await intentRow(bystander.intentId)).toEqual(bystanderBefore);
    expect(await suppressions(recipient)).toHaveLength(0);
    const review = await listQuarantinedProviderEvents({ limit: 100 }, pool);
    expect(review.find(r => r.inboxId === orphan)).toMatchObject({ status: "QUARANTINED", reason: "UNMATCHED", retrying: false, eventType: "BOUNCE", recipientDomain: "example.com" });
  });

  it("quarantines context and tag mismatches and status conflicts without changing the intent", async () => {
    const recipient = email("mismatch");
    const { intentId, attemptId, providerMessageId } = await acceptedIntent(recipient);
    const before = await intentRow(intentId);
    const wrongSet = await inbox({ providerMessageId, type: "DELIVERY", recipient, configurationSet: "unnatify-prod-platform-test", tags: { crm_attempt: attemptId } });
    const wrongScope = await inbox({ providerMessageId, type: "DELIVERY", recipient, tags: { crm_scope: "T", crm_attempt: attemptId } });
    const wrongAttempt = await inbox({ providerMessageId, type: "DELIVERY", recipient, tags: { crm_attempt: rid("att") } });
    const queuedRecipient = email("queued");
    const queued = await intent({ recipient: queuedRecipient, status: "QUEUED" });
    const queuedAttempt = await attempt(queued, { result: { outcome: "TRANSIENT" } });
    const conflict = await inbox({ providerMessageId: rid("ses"), type: "DELIVERY", recipient: queuedRecipient, tags: { crm_attempt: queuedAttempt } });
    await drain();
    expect(await projection(wrongSet)).toMatchObject({ status: "QUARANTINED", lastErrorCode: "PROVIDER_CONTEXT_MISMATCH" });
    expect(await projection(wrongScope)).toMatchObject({ status: "QUARANTINED", lastErrorCode: "TAG_MISMATCH" });
    expect(await projection(wrongAttempt)).toMatchObject({ status: "QUARANTINED", lastErrorCode: "TAG_MISMATCH" });
    expect(await projection(conflict)).toMatchObject({ status: "QUARANTINED", lastErrorCode: "STATUS_CONFLICT", matchedId: queued, leaseExpiresAt: null });
    expect(await intentRow(intentId)).toEqual(before);
    expect(await intentRow(queued)).toMatchObject({ status: "QUEUED", deliveryState: "NONE", latestEventAt: null });
  });

  it("suppresses hard bounces and complaints once each, with a platform audit row, and lists them for admins", async () => {
    const recipient = email("hard");
    const first = await acceptedIntent(recipient);
    const second = await acceptedIntent(recipient);
    const bounce1 = await inbox({ providerMessageId: first.providerMessageId, type: "BOUNCE", bounceType: "PERMANENT", recipient, tags: { crm_attempt: first.attemptId } });
    const bounce2 = await inbox({ providerMessageId: second.providerMessageId, type: "BOUNCE", bounceType: "PERMANENT", recipient, tags: { crm_attempt: second.attemptId } });
    const complaint = await inbox({ providerMessageId: first.providerMessageId, type: "COMPLAINT", recipient, occurredAt: at(now, 60), tags: { crm_attempt: first.attemptId } });
    await drain();
    for (const id of [bounce1, bounce2, complaint]) expect((await projection(id)).status).toBe("PROJECTED");
    const rows = await suppressions(recipient);
    expect(rows.map(r => r.reason).sort()).toEqual(["COMPLAINT", "HARD_BOUNCE"]);
    const normalized = normalizeRecipientForHash(recipient)!.normalized;
    expect(rows.every(r => r.address === normalized && r.revokedAt === null)).toBe(true);
    expect([bounce1, bounce2]).toContain(rows.find(r => r.reason === "HARD_BOUNCE")!.sourceInboxId);
    expect(rows.find(r => r.reason === "COMPLAINT")!.sourceInboxId).toBe(complaint);
    const auditRows = await audits(rows.map(r => r.id));
    expect(auditRows).toHaveLength(2);
    for (const audit of auditRows) {
      expect(audit).toMatchObject({ actorType: "SYSTEM", actorLabel: "communications-projection", channel: "JOB", targetType: "PLATFORM_EMAIL_SUPPRESSION", targetTenantId: null });
      expect(audit.metadata).toMatchObject({ recipientDomain: "example.com" });
      expect(JSON.stringify(audit.metadata)).not.toContain("@");
    }
    const listed = await listPlatformEmailSuppressions({ state: "ACTIVE", address: recipient.toUpperCase(), limit: 10 }, pool);
    expect(listed.rows.map(r => r.reason).sort()).toEqual(["COMPLAINT", "HARD_BOUNCE"]);
    expect(listed.rows[0]).toMatchObject({ address: normalized, revokedAt: null });
    expect(listed.rows.find(r => r.reason === "COMPLAINT")!.source).toMatchObject({ inboxId: complaint, eventType: "COMPLAINT", configurationSet: SYSTEM_SET });
    const page = await listPlatformEmailSuppressions({ state: "ACTIVE", address: recipient, limit: 1 }, pool);
    expect(page.rows).toHaveLength(1);
    const rest = await listPlatformEmailSuppressions({ state: "ACTIVE", address: recipient, limit: 1, cursor: JSON.parse(Buffer.from(page.nextCursor!, "base64url").toString()).reduce((createdAt: string, id: string) => ({ createdAt, id })) }, pool);
    expect(rest.rows).toHaveLength(1);
    expect(rest.rows[0].id).not.toBe(page.rows[0].id);
    expect(rest.nextCursor).toBeNull();
  });

  it("never suppresses transient or undetermined bounces or delivery delays", async () => {
    const recipient = email("soft");
    const { intentId, attemptId, providerMessageId } = await acceptedIntent(recipient);
    const tags = { crm_attempt: attemptId };
    const ids = [
      await inbox({ providerMessageId, type: "DELIVERY_DELAY", recipient, occurredAt: at(now, 1), tags }),
      await inbox({ providerMessageId, type: "BOUNCE", bounceType: "TRANSIENT", recipient, occurredAt: at(now, 2), tags }),
      await inbox({ providerMessageId, type: "BOUNCE", bounceType: "UNDETERMINED", recipient, occurredAt: at(now, 3), tags }),
    ];
    await drain();
    for (const id of ids) expect((await projection(id)).status).toBe("PROJECTED");
    expect(await suppressions(recipient)).toHaveLength(0);
    expect((await intentRow(intentId)).deliveryState).toBe("BOUNCED");
  });

  // ---------------------------------------------------------------------------------------------
  // Review I-1: a late hard bounce / complaint on a CLOSED (or QUEUED) intent suppresses the address.
  // ---------------------------------------------------------------------------------------------
  const sameTransaction = async (suppressionId: string) => one<{ same: boolean; audits: number }>(
    `select (select xmin::text from "PlatformEmailSuppression" where id = $1) = (select xmin::text from "PlatformAuditLog" where action = 'PLATFORM_EMAIL_SUPPRESSION_ADDED' and "targetId" = $1) as same,
            (select count(*)::int from "PlatformAuditLog" where action = 'PLATFORM_EMAIL_SUPPRESSION_ADDED' and "targetId" = $1) as audits`, [suppressionId]);

  it("review I-1 reproduction: a late complaint on an EXPIRED (UNKNOWN_ACCEPTANCE_EXPIRED) reset suppresses once, with its audit row in the same transaction", async () => {
    const recipient = email("late-complaint");
    // The review's seed: EXPIRED intent whose attempt recorded UNKNOWN_ACCEPTANCE (SES 5xx, actually accepted).
    const intentId = await intent({ recipient, status: "EXPIRED", errorCode: "UNKNOWN_ACCEPTANCE_EXPIRED", manual: true });
    const attemptId = await attempt(intentId, { result: { outcome: "UNKNOWN_ACCEPTANCE" } });
    const providerMessageId = rid("ses");
    const tags = { crm_scope: "P", crm_attempt: attemptId, crm_intent: intentId, crm_env: "test" };
    const complaint = await inbox({ providerMessageId, type: "COMPLAINT", recipient, occurredAt: at(now, 7200), tags, sentAt: at(now, -10) });
    expect(await suppressions(recipient)).toHaveLength(0);
    await drain();
    // The state part stays a manual-review quarantine; nothing reopens the message.
    expect(await projection(complaint)).toMatchObject({ status: "QUARANTINED", lastErrorCode: "STATUS_CONFLICT", matchedScope: "PLATFORM", matchedId: intentId, leaseExpiresAt: null });
    const rows = await suppressions(recipient);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reason: "COMPLAINT", sourceInboxId: complaint, revokedAt: null });
    expect(await sameTransaction(rows[0].id)).toEqual({ same: true, audits: 1 });
    const [audit] = await audits([rows[0].id]);
    expect(audit).toMatchObject({ actorType: "SYSTEM", channel: "JOB", targetType: "PLATFORM_EMAIL_SUPPRESSION", targetTenantId: null });
    expect(audit.metadata).toMatchObject({ reason: "COMPLAINT", platformIntentId: intentId, sourceInboxId: complaint, eventType: "COMPLAINT" });
    expect(JSON.stringify(audit)).not.toContain(recipient);
    // Late evidence recorded on the closed message, which stays EXPIRED; the manual question is answered.
    const after = await intentRow(intentId);
    expect(after).toMatchObject({ status: "EXPIRED", deliveryState: "COMPLAINED", latestEventType: "COMPLAINT", providerMessageId, needsManualDecision: false, sealedPayload: null });
    expect(after.acceptedAt).toEqual(at(now, -10));
    // A replayed complaint (another inbox row) for the same address adds no second suppression or audit.
    const again = await inbox({ providerMessageId, type: "COMPLAINT", recipient, occurredAt: at(now, 7300), tags });
    await drain();
    expect(await projection(again)).toMatchObject({ status: "QUARANTINED", lastErrorCode: "STATUS_CONFLICT" });
    expect(await suppressions(recipient)).toHaveLength(1);
    // The next intent to that address is refused at creation (suppressed), so nothing is sent again.
    const blocked = (await pool.query(`select 1 from "PlatformEmailSuppression" where "addressHash" = $1 and "revokedAt" is null`, [normalizeRecipientForHash(recipient)!.hash])).rowCount;
    expect(blocked).toBe(1);
  });

  it("review I-1: FAILED (REJECTED recorded, SES accepted), CANCELLED and QUEUED intents: matched hard bounce / complaint suppress; statuses never change", async () => {
    const cases = [
      { status: "FAILED", result: "REJECTED", type: "BOUNCE", reason: "HARD_BOUNCE", closed: true },
      { status: "CANCELLED", result: "TRANSIENT", type: "COMPLAINT", reason: "COMPLAINT", closed: true },
      { status: "SUPPRESSED", result: "TRANSIENT", type: "BOUNCE", reason: "HARD_BOUNCE", closed: true },
      { status: "QUEUED", result: "TRANSIENT", type: "COMPLAINT", reason: "COMPLAINT", closed: false },
    ];
    for (const item of cases) {
      const recipient = email(`late-${item.status.toLowerCase()}`);
      const intentId = await intent({ recipient, status: item.status });
      const attemptId = await attempt(intentId, { result: { outcome: item.result } });
      const event = await inbox({ providerMessageId: rid("ses"), type: item.type, recipient, tags: { crm_attempt: attemptId } });
      await drain();
      expect(await projection(event), item.status).toMatchObject({ status: "QUARANTINED", lastErrorCode: "STATUS_CONFLICT", matchedId: intentId });
      const rows = await suppressions(recipient);
      expect(rows.map(r => r.reason), item.status).toEqual([item.reason]);
      expect(await sameTransaction(rows[0].id)).toEqual({ same: true, audits: 1 });
      const after = await intentRow(intentId);
      expect(after.status, item.status).toBe(item.status);
      if (item.closed) {
        expect(after.deliveryState).toBe(item.type === "BOUNCE" ? "BOUNCED" : "COMPLAINED");
        expect(after.acceptedAt).not.toBeNull();
      } else {
        // QUEUED is not closed: nothing on the message changes (the claim will find the suppression).
        expect(after).toMatchObject({ deliveryState: "NONE", latestEventAt: null, acceptedAt: null, providerMessageId: null });
      }
    }
  });

  it("review I-1: no suppression for a closed intent when the recipient differs, the event is a simulator, or the bounce is soft", async () => {
    const recipient = email("closed-other");
    const intentId = await intent({ recipient, status: "EXPIRED", errorCode: "UNKNOWN_ACCEPTANCE_EXPIRED" });
    const attemptId = await attempt(intentId, { result: { outcome: "UNKNOWN_ACCEPTANCE" } });
    const other = email("someone-else");
    const mismatch = await inbox({ providerMessageId: rid("ses"), type: "COMPLAINT", recipient: other, tags: { crm_attempt: attemptId } });
    const soft = await inbox({ providerMessageId: rid("ses"), type: "BOUNCE", bounceType: "TRANSIENT", recipient, tags: { crm_attempt: attemptId } });
    const simRecipient = `complaint+${randomBytes(3).toString("hex")}@${SIM}`;
    const simIntent = await intent({ recipient: simRecipient, status: "CANCELLED" });
    const simAttempt = await attempt(simIntent, { result: { outcome: "TRANSIENT" } });
    const sim = await inbox({ providerMessageId: rid("ses"), type: "COMPLAINT", recipient: simRecipient, tags: { crm_attempt: simAttempt } });
    await drain();
    expect(await projection(mismatch)).toMatchObject({ status: "QUARANTINED", lastErrorCode: "RECIPIENT_MISMATCH" });
    expect(await projection(soft)).toMatchObject({ status: "QUARANTINED", lastErrorCode: "STATUS_CONFLICT" });
    expect(await projection(sim)).toMatchObject({ status: "QUARANTINED", lastErrorCode: "STATUS_CONFLICT" });
    expect(await suppressions(recipient)).toHaveLength(0);
    expect(await suppressions(other)).toHaveLength(0);
    expect(await suppressions(simRecipient)).toHaveLength(0);
    expect((await intentRow(simIntent)).status).toBe("CANCELLED");
  });

  // ---------------------------------------------------------------------------------------------
  // Review M-1: bounded discovery (high-water mark) and the backstop sweep.
  // ---------------------------------------------------------------------------------------------
  it("review M-1: new rows are found from the high-water mark; a row committed later than the lag is missed by a zero-lag bounded query and found with the default lag", async () => {
    const recipient = email("late-commit");
    const { attemptId, providerMessageId } = await acceptedIntent(recipient);
    const tags = { crm_attempt: attemptId };
    // An inbox insert whose transaction commits only after newer rows were projected.
    const slow: PoolClient = await pool.connect();
    let straggler = "";
    try {
      await slow.query("begin");
      straggler = rid("inb");
      const hash = normalizeRecipientForHash(recipient)!;
      await slow.query(
        `insert into comm.provider_event_inbox (id,source,"transportKey","eventFingerprint","providerAccount","providerRegion","configurationSet","providerMessageId",
           "eventType","bounceType","occurredAt","receivedAt","recipientHash","recipientDomain","isSimulator",tags,"redactedPayload")
         values ($1,'SES_SQS',$2,$3,$4,$5,$6,$7,'DELIVERY',null,$8,$8,$9,$10,false,$11::jsonb,'{}'::jsonb)`,
        [straggler, `${rid("sns")}:0`, hex64(), ACCOUNT, REGION, SYSTEM_SET, providerMessageId, now, hash.hash, hash.domain, JSON.stringify(tags)]);
      await new Promise(resolve => setTimeout(resolve, 50));
      const newer = await inbox({ providerMessageId, type: "SEND", recipient, occurredAt: at(now, -1), tags });
      await run({ fullSweep: false, discoveryLagSeconds: 0 });
      expect(await projection(newer)).toMatchObject({ status: "PROJECTED" });
      await slow.query("commit");
    } finally {
      await slow.query("rollback").catch(() => undefined);
      slow.release();
    }
    // With no lag the bounded query starts above the straggler: not found.
    await run({ fullSweep: false, discoveryLagSeconds: 0 });
    expect(await projection(straggler)).toBeUndefined();
    // The default lag (15 min) covers it; and the backstop sweep would too.
    await run({ fullSweep: false });
    expect(await projection(straggler)).toMatchObject({ status: "PROJECTED" });
  });

  it("review M-1: the backstop sweep finds a row below the high-water mark", async () => {
    const recipient = email("sweep");
    const { attemptId, providerMessageId } = await acceptedIntent(recipient);
    const slow: PoolClient = await pool.connect();
    let straggler = "";
    try {
      await slow.query("begin");
      straggler = rid("inb");
      const hash = normalizeRecipientForHash(recipient)!;
      await slow.query(
        `insert into comm.provider_event_inbox (id,source,"transportKey","eventFingerprint","providerAccount","providerRegion","configurationSet","providerMessageId",
           "eventType","bounceType","occurredAt","receivedAt","recipientHash","recipientDomain","isSimulator",tags,"redactedPayload")
         values ($1,'SES_SQS',$2,$3,$4,$5,$6,$7,'DELIVERY',null,$8,$8,$9,$10,false,$11::jsonb,'{}'::jsonb)`,
        [straggler, `${rid("sns")}:0`, hex64(), ACCOUNT, REGION, SYSTEM_SET, providerMessageId, now, hash.hash, hash.domain, JSON.stringify({ crm_attempt: attemptId })]);
      await new Promise(resolve => setTimeout(resolve, 50));
      const newer = await inbox({ providerMessageId, type: "SEND", recipient, occurredAt: at(now, -1), tags: { crm_attempt: attemptId } });
      await run({ fullSweep: false, discoveryLagSeconds: 0 });
      expect(await projection(newer)).toMatchObject({ status: "PROJECTED" });
      await slow.query("commit");
    } finally {
      await slow.query("rollback").catch(() => undefined);
      slow.release();
    }
    await run({ fullSweep: false, discoveryLagSeconds: 0 });
    expect(await projection(straggler)).toBeUndefined();
    await run({ fullSweep: true, discoveryLagSeconds: 0 });
    expect(await projection(straggler)).toMatchObject({ status: "PROJECTED" });
  });

  it("review M-1: retrying QUARANTINED rows are discovered through the new partial index range", async () => {
    const recipient = email("retry-range");
    const providerMessageId = rid("ses");
    const early = await inbox({ providerMessageId, type: "DELIVERY", recipient, receivedAt: now });
    await run({ fullSweep: false });
    expect(await projection(early)).toMatchObject({ status: "QUARANTINED", lastErrorCode: "UNMATCHED_RETRYING" });
    const intentId = await intent({ recipient, status: "SENT", providerMessageId });
    await attempt(intentId, { result: { outcome: "ACCEPTED", providerMessageId } });
    now = at(now, 20);
    await run({ fullSweep: false });
    expect(await projection(early)).toMatchObject({ status: "PROJECTED", matchedId: intentId });
  });

  it("projects every row exactly once with two concurrent runners", async () => {
    const created: Array<{ inboxId: string; bounce: boolean; recipient: string; intentId: string }> = [];
    for (let i = 0; i < 20; i++) {
      const recipient = email(`conc${i}`);
      const { intentId, attemptId, providerMessageId } = await acceptedIntent(recipient);
      const tags = { crm_attempt: attemptId };
      created.push({ inboxId: await inbox({ providerMessageId, type: "DELIVERY", recipient, occurredAt: at(now, 2), tags }), bounce: false, recipient, intentId });
      created.push({ inboxId: await inbox({ providerMessageId, type: "SEND", recipient, occurredAt: at(now, 1), tags }), bounce: false, recipient, intentId });
      if (i % 2 === 0) created.push({ inboxId: await inbox({ providerMessageId, type: "BOUNCE", bounceType: "PERMANENT", recipient, occurredAt: at(now, 3), tags }), bounce: true, recipient, intentId });
    }
    const results = await Promise.all([run({ limit: 500 }), run({ limit: 500 }), run({ limit: 500 })]);
    await drain();
    const handled = results.reduce((sum, r) => sum + r.projected, 0);
    expect(handled).toBeLessThanOrEqual(created.length);
    for (const row of created) expect(await projection(row.inboxId)).toMatchObject({ status: "PROJECTED", attempts: 1 });
    for (const row of created.filter(r => r.bounce)) {
      const rows = await suppressions(row.recipient);
      expect(rows).toHaveLength(1);
      expect(await audits(rows.map(r => r.id))).toHaveLength(1);
      expect(await intentRow(row.intentId)).toMatchObject({ deliveryState: "DELIVERED", latestEventType: "BOUNCE" });
    }
  });

  it("skips a row another runner holds, and retries after a lock timeout without losing the event", async () => {
    const recipient = email("locked");
    const { intentId, attemptId, providerMessageId } = await acceptedIntent(recipient);
    const held = await inbox({ providerMessageId, type: "DELIVERY", recipient, tags: { crm_attempt: attemptId } });
    const blocker: PoolClient = await pool.connect();
    try {
      // 1. Another runner holds this inbox row's advisory lock: skipped, not waited on, not projected.
      await blocker.query("begin");
      await blocker.query("select pg_advisory_xact_lock($1::int, hashtext($2))", [0x434d5052, held]);
      const skipped = await run();
      expect(skipped.skipped).toBeGreaterThanOrEqual(1);
      expect(await projection(held)).toBeUndefined();
      await blocker.query("rollback");
      // 2. The message row is locked elsewhere past lock_timeout (5 s): FAILED with a retry time.
      await blocker.query("begin");
      await blocker.query(`select id from "PlatformMessageIntent" where id=$1 for update`, [intentId]);
      await run();
      const failed = await projection(held);
      expect(failed).toMatchObject({ status: "FAILED", attempts: 1, lastErrorCode: "LOCK_TIMEOUT" });
      expect(failed.leaseExpiresAt).toEqual(at(now, 5));
      await blocker.query("rollback");
    } finally {
      await blocker.query("rollback").catch(() => undefined);
      blocker.release();
    }
    now = at(now, 6);
    await drain();
    expect(await projection(held)).toMatchObject({ status: "PROJECTED", attempts: 2, lastErrorCode: null });
    expect((await intentRow(intentId)).deliveryState).toBe("DELIVERED");
  }, 20_000);
});
