// Communications P1 WP-5: native checks of the CRM operations (p1-2 P1-2.3 to P1-2.6) on a generated
// PostgreSQL database migrated through 0172. Real code (src/lib/server/comm-*.ts), real SQL, real
// row locks; the communications service is simulated by inserting comm.attempt / comm.attempt_result
// rows the way it will. No provider, no network, no Redis.
//
// Signature matches the P0 harness checks ({ target, runtimeRole, a, b }), so the coordinator can add
// it to scripts/communications-p0-isolation-check.ts; scripts/comm-operations-check.ts runs it on its
// own in both runtime modes (ENFORCE_TENANT_RLS false and true).
//
// Tenant COMM_SERVICE rows below are TEST FIXTURES inserted with raw SQL (P2 WP-J: with every 0188
// link and a real WP-I reservation, on a workspace seeded sendable by comm-tenant-send-fixture.ts);
// production writes them only through the guarded send intent. The tenant claim path runs only
// because these checks pass settings with tenantDispatchEnabled = true explicitly (the default is
// off, checked first) and ask for tenant rows (includeTenant).
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { seedSendableTenant, type SendableTenant } from "./comm-tenant-send-fixture";

type Subject = { id: string; tenantId: string };
type Input = { target: Client; runtimeRole: string; a: Subject; b: Subject; label?: string };

export async function checkCommOperations({ target, runtimeRole, a, b, label = "" }: Input) {
  const support = await import("../../src/lib/server/comm-operation-support");
  const intents = await import("../../src/lib/server/comm-intents");
  const claims = await import("../../src/lib/server/comm-claims");
  const outcomes = await import("../../src/lib/server/comm-outcomes");
  const jobs = await import("../../src/lib/server/comm-intent-jobs");
  const tag = `[comm-operations${label ? ` ${label}` : ""}]`;
  let passed = 0;
  const step = async (name: string, work: () => Promise<void>) => {
    await reset();
    try {
      await work();
      passed += 1;
    } catch (error) {
      throw new Error(`${tag} ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // Platform settings fixed per step; the default (and the tenant flag) are checked explicitly.
  const platformOnly = support.readCommOperationSettings({});
  const tenantOn = support.readCommOperationSettings({ COMM_TENANT_DISPATCH_ENABLED: "true", COMM_TENANT_CONFIGURATION_SET: "unnatify-prod-tenant-check" });
  const setRoute = (route: "SMTP" | "SES_CANARY" | "SES", canary: string[] = []) =>
    target.query(`update "PlatformCommunicationSettings" set "systemEmailRoute" = $1, "canaryUserIds" = $2 where id = 'singleton'`, [route, canary]);

  async function reset() {
    await target.query(`update "PlatformMessageIntent" set status = 'CANCELLED', "sealedPayload" = null, "leaseExpiresAt" = null
                        where status in ('QUEUED', 'SENDING', 'UNKNOWN_ACCEPTANCE')`);
    await target.query(`update "CommunicationOutbox" set status = 'CANCELLED', "leaseExpiresAt" = null where dispatcher = 'COMM_SERVICE' and status in ('QUEUED', 'SENDING', 'UNKNOWN_ACCEPTANCE')`);
    await target.query(`update "Tenant" set status = 'ACTIVE' where id = any($1)`, [[a.tenantId, b.tenantId]]);
    await setRoute("SES");
  }

  const hourFromNow = () => new Date(Date.now() + 3600_000);
  const key = () => `wp5-${randomBytes(8).toString("hex")}`;
  const simulator = (name: string) => `${name}-${randomBytes(3).toString("hex")}@simulator.amazonses.com`;
  const intent = async (over: Partial<Parameters<typeof intents.createPlatformMessageIntent>[0]> = {}) => {
    const expiresAt = over.expiresAt ?? hourFromNow();
    return support.withPlatformOwnerTransaction(tx => intents.createPlatformMessageIntent({
      purpose: "AUTH_PASSWORD_RESET", subjectUserId: a.id, subjectTenantId: a.tenantId, recipient: simulator("success"),
      rendered: { subject: "Reset your password", html: "<p>secret-link-ABC123</p>", text: "secret-link-ABC123" },
      templateId: "auth.password_reset", templateVersion: 1, expiresAt, tokenExpiresAt: new Date(expiresAt.getTime() + 60_000),
      idempotencyKey: key(), ...over,
    }, tx));
  };
  const row = async (id: string) => (await target.query(`select * from "PlatformMessageIntent" where id = $1`, [id])).rows[0];
  const claimOf = async (workload: "auth" | "transactional" | "interactive" | "campaign", batchSize = 25, settings = platformOnly) => {
    const result = await claims.claimCommWork({ contractVersion: 1, workload, batchSize, ...(settings.tenantDispatchEnabled ? { includeTenant: true } : {}) }, { settings });
    assert.ok(result.ok);
    return result.value.claims;
  };
  // `lateWithoutFence`: a stalled worker's attempt written AFTER the reclaim. Since review M-3
  // (migration 0183) the database claim fence refuses that insert, which is asserted first; the row is
  // then written with the fence disabled inside one transaction (as the table owner; it comes back
  // ENABLE ALWAYS before commit), to keep proving the CRM's own defence in depth for a database
  // without the fence or a lease-boundary race.
  const attempt = async (claim: { claimId: string; generation: number }, target_: { intentId?: string; tenantId?: string; outboxId?: string }, attemptNumber = 1, options: { lateWithoutFence?: boolean } = {}) => {
    const id = `att_${randomBytes(12).toString("hex")}`;
    const scope = target_.intentId ? "PLATFORM" : "TENANT";
    const insert = () => target.query(
      `insert into comm.attempt (id, scope, "tenantId", "outboxId", "platformIntentId", "claimId", "claimGeneration", "attemptNumber", "providerAccount", "providerRegion", "configurationSet", "correlationId", "startedAt")
       values ($1,$2,$3,$4,$5,$6,$7,$8,'433464105528','ap-south-1','unnatify-prod-platform-test',$9,now())`,
      [id, scope, target_.tenantId ?? null, target_.outboxId ?? null, target_.intentId ?? null, claim.claimId, claim.generation, attemptNumber, `corr-${id}`]);
    if (!options.lateWithoutFence) {
      await insert();
      return id;
    }
    await assert.rejects(insert(), (error: { code?: string; message?: string }) => error.code === "P0001" && /^COMM_ATTEMPT_FENCE/.test(error.message ?? ""), "the claim fence refuses a late attempt");
    await target.query("begin");
    try {
      await target.query("alter table comm.attempt disable trigger comm_claim_fence");
      await insert();
      await target.query("alter table comm.attempt enable always trigger comm_claim_fence");
      await target.query("commit");
    } catch (error) {
      await target.query("rollback").catch(() => undefined);
      throw error;
    }
    return id;
  };
  const result = async (attemptId: string, outcome: "ACCEPTED" | "REJECTED" | "TRANSIENT" | "UNKNOWN_ACCEPTANCE", extra: { providerMessageId?: string; errorCode?: string; retryAfterSeconds?: number } = {}) => {
    const providerMessageId = outcome === "ACCEPTED" ? extra.providerMessageId ?? `0109019b-${randomBytes(6).toString("hex")}` : null;
    const errorCode = outcome === "ACCEPTED" ? null : extra.errorCode ?? (outcome === "REJECTED" ? "SES_MESSAGE_REJECTED" : outcome === "TRANSIENT" ? "SES_THROTTLED" : "SES_TIMEOUT");
    await target.query(
      `insert into comm.attempt_result (id, "attemptId", outcome, "providerMessageId", "errorCode", "retryAfterSeconds", "finishedAt") values ($1,$2,$3,$4,$5,$6,now())`,
      [`res_${randomBytes(12).toString("hex")}`, attemptId, outcome, providerMessageId, errorCode, extra.retryAfterSeconds ?? null]);
    return { providerMessageId, errorCode };
  };
  // P2 WP-J: a tenant COMM_SERVICE row the claim accepts (all 0188 links + a real reservation).
  const credits = await import("../../src/lib/server/comm-credits");
  const sendable: Record<string, SendableTenant> = {};
  const ensureSendable = async (tenantId: string) => (sendable[tenantId] ??= await seedSendableTenant(target, { tenantId, domain: `wp5-${randomBytes(3).toString("hex")}.example` }));
  const tenantOutbox = async (tenantId: string, dispatcher = "COMM_SERVICE") => {
    const t = await ensureSendable(tenantId);
    const id = randomUUID();
    if (dispatcher !== "COMM_SERVICE") {
      await target.query(
        `insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, subject, body, dispatcher, category, "expiresAt", "nextAttemptAt")
         values ($1,$2,'EMAIL',$3,'Hello','Body text',$4,'TRANSACTIONAL', now() + interval '1 day', now() - interval '1 minute')`, [id, tenantId, simulator("success"), dispatcher]);
      return id;
    }
    await support.withPlatformOwnerTransaction(async tx => {
      const reservation = await credits.reserveCredits(tx, { tenantId, intentRef: id, recipients: 1, category: "TRANSACTIONAL" });
      assert.ok(reservation.ok, "fixture reservation");
      await tx.query(
        `insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, subject, body, dispatcher, category, "senderIdentityId", "expiresAt", "nextAttemptAt",
           "entryPoint", "actorKind", "createdBy", "snapshotId", "contentSha256", "sendingDomainId", "consentPurposeKey", "consentBasis", "creditReservationId")
         values ($1,$2,'EMAIL',$3,'','','COMM_SERVICE','TRANSACTIONAL',$4, now() + interval '1 day', now() - interval '1 minute',
           'INDIVIDUAL','USER',$5,$6,$7,$8,'transactional','OPT_OUT_BASIS',$9)`,
        [id, tenantId, simulator("success"), t.senderId, t.adminUserId, randomBytes(18).toString("base64url"), randomBytes(32).toString("hex"), t.domainId, reservation.ok ? reservation.reservationId : null]);
    });
    return id;
  };
  const expireLease = (id: string) => target.query(`update "PlatformMessageIntent" set "leaseExpiresAt" = now() - interval '1 second' where id = $1`, [id]);
  const report = (claim: { claimId: string; generation: number }, attemptId: string, outcome: "ACCEPTED" | "REJECTED" | "TRANSIENT" | "UNKNOWN_ACCEPTANCE", extra: Record<string, unknown> = {}) =>
    outcomes.reportCommOutcome({ contractVersion: 1, claimId: claim.claimId, generation: claim.generation, attemptId, outcome, ...extra }, { settings: platformOnly });

  // -------------------------------------------------------------------------------------------
  await step("tenant dispatch is off by default", async () => {
    assert.equal(support.readCommOperationSettings({}).tenantDispatchEnabled, false);
    assert.equal(support.readCommOperationSettings({ COMM_TENANT_DISPATCH_ENABLED: "" }).tenantDispatchEnabled, false);
  });

  await step("producer: route SMTP by default, idempotent, SMTP result recorded", async () => {
    await setRoute("SMTP");
    const idempotencyKey = key();
    const expiresAt = hourFromNow();
    const recipient = simulator("success");
    const first = await intent({ idempotencyKey, expiresAt, recipient });
    assert.equal(first.route, "SMTP");
    assert.ok(first.smtp && first.smtp.subject === "Reset your password");
    assert.equal((await row(first.id)).sealedPayload, null);
    const again = await intent({ idempotencyKey, expiresAt, recipient });
    assert.deepEqual([again.id, again.duplicate, again.smtp], [first.id, true, null]);
    await assert.rejects(intent({ idempotencyKey, expiresAt, recipient, rendered: { subject: "Other", html: "x", text: "x" } }), /IDEMPOTENCY_KEY_REUSED/);
    assert.equal(await intents.markPlatformIntentSmtpResult(first.id, true), true);
    assert.equal(await intents.markPlatformIntentSmtpResult(first.id, true), false);
    const saved = await row(first.id);
    assert.equal(saved.status, "SENT");
    assert.ok(saved.acceptedAt);
    // An SMTP intent is never claimable by the service.
    assert.equal((await claimOf("auth")).length, 0);
  });

  await step("producer: SES seals the payload; suppression; canary; rollback; concurrent keys", async () => {
    const ses = await intent();
    assert.equal(ses.route, "SES");
    assert.equal(ses.smtp, null);
    const sealed = (await row(ses.id)).sealedPayload as string;
    assert.match(sealed, /^v[12]:/);
    assert.ok(!sealed.includes("secret-link-ABC123") && !sealed.includes("Reset your password"));
    // Suppressed recipient: SUPPRESSED, nothing sealed, nothing to send.
    const blocked = simulator("bounce");
    await target.query(`insert into "PlatformEmailSuppression" (id, "addressHash", address, reason, "createdBy") values ($1,$2,$3,'MANUAL',$4)`,
      [randomUUID(), intents.platformAddressHash(blocked), blocked, a.id]);
    const suppressed = await intent({ recipient: blocked.toUpperCase() });
    assert.deepEqual([suppressed.status, suppressed.smtp, (await row(suppressed.id)).sealedPayload], ["SUPPRESSED", null, null]);
    // Canary: allowlisted user -> SES; anyone else -> SMTP.
    await setRoute("SES_CANARY", [b.id]);
    assert.equal((await intent({ subjectUserId: b.id })).route, "SES");
    assert.equal((await intent({ subjectUserId: a.id })).route, "SMTP");
    // Token row and intent commit together: an injected failure leaves neither.
    const rolledKey = key();
    await assert.rejects(support.withPlatformOwnerTransaction(async tx => {
      await intents.createPlatformMessageIntent({ purpose: "AUTH_PASSWORD_RESET", subjectUserId: a.id, subjectTenantId: null, recipient: simulator("success"),
        rendered: { subject: "S", html: "h", text: "t" }, templateId: "auth.password_reset", templateVersion: 1, expiresAt: hourFromNow(),
        tokenExpiresAt: new Date(Date.now() + 7200_000), idempotencyKey: rolledKey }, tx);
      throw new Error("injected");
    }), /injected/);
    assert.equal((await target.query(`select count(*)::int as n from "PlatformMessageIntent" where "idempotencyKey" = $1`, [rolledKey])).rows[0].n, 0);
    // Two transactions with the same key at once: one row, both callers get it.
    await setRoute("SES");
    const sharedKey = key();
    const expiresAt = hourFromNow();
    const sharedRecipient = simulator("success");
    const both = await Promise.all([intent({ idempotencyKey: sharedKey, expiresAt, recipient: sharedRecipient }), intent({ idempotencyKey: sharedKey, expiresAt, recipient: sharedRecipient })]);
    assert.equal(both[0].id, both[1].id);
    assert.equal(both.filter(item => item.duplicate).length, 1);
    // Expiry rules.
    await assert.rejects(intent({ expiresAt: new Date(Date.now() - 1000) }), /PLATFORM_INTENT_EXPIRY_INVALID/);
    await assert.rejects(intent({ expiresAt: hourFromNow(), tokenExpiresAt: new Date(Date.now() + 60_000) }), /PLATFORM_INTENT_EXPIRY_INVALID/);
  });

  await step("claim: two concurrent claimers, every row claimed exactly once; workloads separated; no content", async () => {
    const ids = await Promise.all(Array.from({ length: 12 }, () => intent()).map(async item => (await item).id));
    const system = await intent({ purpose: "SYSTEM_SECURITY_NOTICE", templateId: "system.mfa_change", expiresAt: hourFromNow(), tokenExpiresAt: null });
    const [first, second] = await Promise.all([claimOf("auth", 10), claimOf("auth", 10)]);
    const claimedIds = [...first, ...second].map(item => item.intentRef);
    assert.equal(new Set(claimedIds).size, claimedIds.length, "a row was claimed twice");
    assert.equal(claimedIds.length, 12);
    assert.deepEqual(new Set(claimedIds), new Set(ids.map(id => support.commIntentRef("PLATFORM", id))));
    for (const claim of [...first, ...second]) {
      assert.equal(claim.content, undefined);
      assert.equal(claim.hasSealedPayload, true);
      assert.equal(claim.generation, 1);
      assert.equal(claim.configurationSet, "unnatify-prod-platform-test");
      assert.ok(!JSON.stringify(claim).includes(a.tenantId));
    }
    assert.equal((await claimOf("auth")).length, 0);
    const notices = await claimOf("transactional");
    assert.deepEqual(notices.map(item => item.intentRef), [support.commIntentRef("PLATFORM", system.id)]);
    assert.equal((await claimOf("campaign")).length, 0);
  });

  await step("fence: superseded, expired, unknown; reclaim increments the generation", async () => {
    const created = await intent();
    const [claim] = await claimOf("auth");
    const elig = (claimId: string, generation: number) => claims.checkCommEligibility({ contractVersion: 1, claimId, generation }, { settings: platformOnly });
    assert.deepEqual(await elig(claim.claimId, claim.generation), { ok: true, value: { contractVersion: 1, ok: true } });
    assert.deepEqual(await elig(claim.claimId, claim.generation + 1), { ok: true, value: { contractVersion: 1, ok: false, errorCode: "CLAIM_SUPERSEDED" } });
    assert.deepEqual(await elig("pc_unknownunknownunknown00", 1), { ok: true, value: { contractVersion: 1, ok: false, errorCode: "CLAIM_NOT_FOUND" } });
    await expireLease(created.id);
    assert.deepEqual(await elig(claim.claimId, claim.generation), { ok: true, value: { contractVersion: 1, ok: false, errorCode: "CLAIM_EXPIRED" } });
    const payload = await claims.fetchCommPayload({ contractVersion: 1, claimId: claim.claimId, generation: claim.generation }, { settings: platformOnly });
    assert.deepEqual(payload, { ok: false, code: "CLAIM_EXPIRED", httpStatus: 409 });
    // No attempt was ever recorded, so the row is safely reclaimed with generation 2.
    const [again] = await claimOf("auth");
    assert.equal(again.generation, 2);
    assert.notEqual(again.claimId, claim.claimId);
    const stale = await claims.fetchCommPayload({ contractVersion: 1, claimId: claim.claimId, generation: claim.generation }, { settings: platformOnly });
    assert.equal(stale.ok, false);
  });

  await step("payload: once per valid claim, cleared on acceptance; outcome evidence checks; concurrent duplicate reports", async () => {
    const created = await intent();
    const [claim] = await claimOf("auth");
    const fetch = () => claims.fetchCommPayload({ contractVersion: 1, claimId: claim.claimId, generation: claim.generation }, { settings: platformOnly });
    const payload = await fetch();
    assert.ok(payload.ok);
    assert.deepEqual(payload.value, { contractVersion: 1, subject: "Reset your password", html: "<p>secret-link-ABC123</p>", text: "secret-link-ABC123" });
    assert.deepEqual(await fetch(), { ok: false, code: "PAYLOAD_CONSUMED", httpStatus: 409 });
    const attemptId = await attempt(claim, { intentId: created.id });
    // No result yet: the report is refused (the body alone is not evidence).
    assert.deepEqual(await report(claim, attemptId, "ACCEPTED", { providerMessageId: "x" }), { ok: false, code: "OUTCOME_EVIDENCE_MISSING", httpStatus: 422 });
    const recorded = await result(attemptId, "ACCEPTED");
    assert.deepEqual(await report(claim, attemptId, "REJECTED"), { ok: false, code: "OUTCOME_EVIDENCE_MISMATCH", httpStatus: 422 });
    assert.deepEqual(await report(claim, attemptId, "ACCEPTED", { providerMessageId: "different" }), { ok: false, code: "OUTCOME_EVIDENCE_MISMATCH", httpStatus: 422 });
    const [one, two] = await Promise.all([report(claim, attemptId, "ACCEPTED", { providerMessageId: recorded.providerMessageId }), report(claim, attemptId, "ACCEPTED")]);
    assert.ok(one.ok && two.ok);
    assert.deepEqual([one.value.applied, two.value.applied].sort(), [false, true]);
    assert.deepEqual([one.value.duplicate, two.value.duplicate].sort(), [false, true]);
    const saved = await row(created.id);
    assert.deepEqual([saved.status, saved.sealedPayload, saved.providerMessageId, saved.leaseExpiresAt], ["SENT", null, recorded.providerMessageId, null]);
    assert.ok(saved.acceptedAt && saved.payloadConsumedAt);
    const repeat = await report(claim, attemptId, "ACCEPTED");
    assert.ok(repeat.ok && repeat.value.duplicate && !repeat.value.applied && repeat.value.status === "SENT");
  });

  await step("crash between send and outcome -> UNKNOWN_ACCEPTANCE, never claimed again, then expiry keeps the history", async () => {
    const created = await intent();
    const [claim] = await claimOf("auth");
    assert.ok((await claims.fetchCommPayload({ contractVersion: 1, claimId: claim.claimId, generation: claim.generation }, { settings: platformOnly })).ok);
    await attempt(claim, { intentId: created.id });
    // The service dies here: attempt recorded, provider maybe called, no result, no report.
    await expireLease(created.id);
    assert.equal((await claimOf("auth")).length, 0);
    let saved = await row(created.id);
    assert.deepEqual([saved.status, saved.errorCode, saved.claimGeneration], ["UNKNOWN_ACCEPTANCE", "UNKNOWN_ACCEPTANCE_OPEN", 1]);
    assert.ok(saved.sealedPayload, "payload stays sealed until expiry");
    assert.equal((await claimOf("auth")).length, 0);
    const expired = await jobs.expireCommIntents({ now: new Date(Date.now() + 2 * 3600_000), settings: platformOnly });
    assert.ok(expired.expiredUnknown >= 1);
    saved = await row(created.id);
    assert.deepEqual([saved.status, saved.errorCode, saved.sealedPayload], ["EXPIRED", "UNKNOWN_ACCEPTANCE_EXPIRED", null]);
    // Review I-1: it may have been sent, so it never expires silently.
    assert.equal(saved.needsManualDecision, true, "an UNKNOWN_ACCEPTANCE row that expires is flagged for a manual decision");
  });

  await step("an earlier generation's open attempt blocks eligibility and payload of the new claim", async () => {
    const created = await intent();
    const [first] = await claimOf("auth");
    await expireLease(created.id);
    const [second] = await claimOf("auth");
    assert.equal(second.generation, 2);
    // A stalled first-generation worker records an attempt after the reclaim (refused by the fence first).
    await attempt(first, { intentId: created.id }, 1, { lateWithoutFence: true });
    const elig = await claims.checkCommEligibility({ contractVersion: 1, claimId: second.claimId, generation: second.generation }, { settings: platformOnly });
    assert.deepEqual(elig, { ok: true, value: { contractVersion: 1, ok: false, errorCode: "UNKNOWN_ACCEPTANCE_OPEN" } });
    assert.equal((await row(created.id)).status, "UNKNOWN_ACCEPTANCE");
  });

  // -------------------------------------------------------------------------------------------
  // Review RELEASE-1: an earlier generation's RECORDED UNKNOWN_ACCEPTANCE is treated like an open attempt.
  // -------------------------------------------------------------------------------------------
  const stalledUnknown = async () => {
    const created = await intent();
    const [first] = await claimOf("auth");
    await expireLease(created.id);
    const [second] = await claimOf("auth");
    assert.equal(second.generation, 2);
    // The stalled generation-1 worker writes its attempt AFTER the reclaim, calls SES, gets a 5xx and records
    // UNKNOWN_ACCEPTANCE. Its own outcome report is refused as superseded, so nothing else settles it.
    const stalled = await attempt(first, { intentId: created.id }, 1, { lateWithoutFence: true });
    await result(stalled, "UNKNOWN_ACCEPTANCE", { errorCode: "SES_SERVICE_ERROR" });
    assert.deepEqual(await report(first, stalled, "UNKNOWN_ACCEPTANCE"), { ok: false, code: "CLAIM_SUPERSEDED", httpStatus: 409 });
    return { created, first, second };
  };

  await step("RELEASE-1: an earlier generation's recorded UNKNOWN_ACCEPTANCE blocks eligibility; never claimed again", async () => {
    const { created, second } = await stalledUnknown();
    const elig = await claims.checkCommEligibility({ contractVersion: 1, claimId: second.claimId, generation: second.generation }, { settings: platformOnly });
    assert.deepEqual(elig, { ok: true, value: { contractVersion: 1, ok: false, errorCode: "UNKNOWN_ACCEPTANCE_OPEN" } });
    const saved = await row(created.id);
    assert.deepEqual([saved.status, saved.errorCode], ["UNKNOWN_ACCEPTANCE", "UNKNOWN_ACCEPTANCE_OPEN"]);
    await target.query(`update "PlatformMessageIntent" set "nextAttemptAt" = now() - interval '1 second' where id = $1`, [created.id]);
    assert.equal((await claimOf("auth")).length, 0, "never claimed again");
  });

  await step("RELEASE-1: payload and release of the newer claim are refused; the message is UNKNOWN_ACCEPTANCE, not re-queued", async () => {
    const one = await stalledUnknown();
    assert.deepEqual(await claims.fetchCommPayload({ contractVersion: 1, claimId: one.second.claimId, generation: one.second.generation }, { settings: platformOnly }),
      { ok: false, code: "UNKNOWN_ACCEPTANCE_OPEN", httpStatus: 409 });
    assert.equal((await row(one.created.id)).status, "UNKNOWN_ACCEPTANCE");
    assert.equal((await row(one.created.id)).payloadConsumedAt, null, "no second plaintext copy was handed out");
    const two = await stalledUnknown();
    assert.deepEqual(await claims.releaseCommClaim({ contractVersion: 1, claimId: two.second.claimId, generation: two.second.generation, reason: "RATE_LIMITED" }, { settings: platformOnly }),
      { ok: false, code: "UNKNOWN_ACCEPTANCE_OPEN", httpStatus: 409 });
    const saved = await row(two.created.id);
    assert.deepEqual([saved.status, saved.claimId === null], ["UNKNOWN_ACCEPTANCE", false]);
    assert.equal((await claimOf("auth")).length, 0);
  });

  await step("RELEASE-1: claim after the newer claim also died: the recorded UNKNOWN_ACCEPTANCE stops a third generation", async () => {
    const { created } = await stalledUnknown();
    // Generation 2's worker died before writing any attempt; its lease runs out.
    await expireLease(created.id);
    assert.equal((await claimOf("auth")).length, 0, "no generation 3");
    const saved = await row(created.id);
    assert.deepEqual([saved.status, saved.claimGeneration, saved.errorCode], ["UNKNOWN_ACCEPTANCE", 2, "UNKNOWN_ACCEPTANCE_OPEN"]);
  });

  await step("RELEASE-1: outcome of the newer claim (TRANSIENT) while the earlier one recorded UNKNOWN_ACCEPTANCE -> held, not re-queued", async () => {
    const { created, second } = await stalledUnknown();
    const own = await attempt(second, { intentId: created.id });
    await result(own, "TRANSIENT");
    const reported = await report(second, own, "TRANSIENT");
    assert.ok(reported.ok && reported.value.status === "UNKNOWN_ACCEPTANCE", JSON.stringify(reported));
    assert.equal((await claimOf("auth")).length, 0);
  });

  await step("transient: backoff, expiry cap, stale refusal; stale acceptance is still captured", async () => {
    const created = await intent();
    const [claim] = await claimOf("auth");
    const attemptId = await attempt(claim, { intentId: created.id });
    await result(attemptId, "TRANSIENT", { retryAfterSeconds: 20 });
    const retried = await report(claim, attemptId, "TRANSIENT");
    assert.ok(retried.ok && retried.value.status === "QUEUED" && retried.value.applied);
    const queued = await row(created.id);
    assert.ok(new Date(queued.nextAttemptAt).getTime() >= Date.now() + 15_000, "retry-after honoured");
    assert.ok(queued.sealedPayload, "payload kept for the retry");
    // Make it due again and claim generation 2; generation 1's repeated report is now stale.
    await target.query(`update "PlatformMessageIntent" set "nextAttemptAt" = now() - interval '1 second' where id = $1`, [created.id]);
    const [next] = await claimOf("auth");
    assert.equal(next.generation, 2);
    assert.deepEqual(await report(claim, attemptId, "TRANSIENT"), { ok: false, code: "CLAIM_SUPERSEDED", httpStatus: 409 });
    assert.equal((await row(created.id)).status, "SENDING");
    // Generation 2 transient with a retry that would pass expiresAt -> EXPIRED, never queued past it.
    await target.query(`update "PlatformMessageIntent" set "expiresAt" = now() + interval '5 seconds' where id = $1`, [created.id]);
    const second = await attempt(next, { intentId: created.id });
    await result(second, "TRANSIENT", { retryAfterSeconds: 600 });
    const capped = await report(next, second, "TRANSIENT");
    assert.ok(capped.ok && capped.value.status === "EXPIRED");
    assert.equal((await row(created.id)).sealedPayload, null);

    const other = await intent();
    const [old] = await claimOf("auth");
    await expireLease(other.id);
    const [fresh] = await claimOf("auth");
    const lateAttempt = await attempt(old, { intentId: other.id }, 1, { lateWithoutFence: true });
    await result(lateAttempt, "ACCEPTED");
    const late = await report(old, lateAttempt, "ACCEPTED");
    assert.ok(late.ok && late.value.status === "SENT" && late.value.applied);
    const freshPayload = await claims.fetchCommPayload({ contractVersion: 1, claimId: fresh.claimId, generation: fresh.generation }, { settings: platformOnly });
    assert.equal(freshPayload.ok, false, "the newer claim can no longer get the payload of a sent message");
  });

  await step("early provider event made it SENT: the ACCEPTED report is idempotent", async () => {
    const created = await intent();
    const [claim] = await claimOf("auth");
    const attemptId = await attempt(claim, { intentId: created.id });
    const recorded = await result(attemptId, "ACCEPTED");
    await target.query(`update "PlatformMessageIntent" set status = 'SENT', "acceptedAt" = now(), "sealedPayload" = null, "leaseExpiresAt" = null where id = $1`, [created.id]);
    const outcome = await report(claim, attemptId, "ACCEPTED");
    assert.ok(outcome.ok && outcome.value.duplicate && !outcome.value.applied && outcome.value.status === "SENT");
    assert.equal((await row(created.id)).providerMessageId, recorded.providerMessageId);
  });

  await step("SENT by a provider event first: same-id ACCEPTED is a no-op, anything else is refused with no change", async () => {
    const created = await intent();
    const [claim] = await claimOf("auth");
    const accepted = await attempt(claim, { intentId: created.id });
    const recorded = await result(accepted, "ACCEPTED");
    // WP-9 projection: SENT with the provider id, claim fields kept.
    await target.query(`update "PlatformMessageIntent" set status = 'SENT', "acceptedAt" = now(), "providerMessageId" = $2, "sealedPayload" = null, "leaseExpiresAt" = null where id = $1`,
      [created.id, recorded.providerMessageId]);
    const same = await report(claim, accepted, "ACCEPTED");
    assert.ok(same.ok && same.value.duplicate && same.value.status === "SENT");
    for (const outcome of ["UNKNOWN_ACCEPTANCE", "TRANSIENT", "REJECTED"] as const) {
      // Late evidence for a SENT row: refused by the claim fence (0183) first, then written without it.
      const later = await attempt(claim, { intentId: created.id }, outcome === "UNKNOWN_ACCEPTANCE" ? 2 : outcome === "TRANSIENT" ? 3 : 4, { lateWithoutFence: true });
      await result(later, outcome);
      assert.deepEqual(await report(claim, later, outcome), { ok: false, code: "OUTCOME_CONFLICT", httpStatus: 409 }, outcome);
    }
    const other = await attempt(claim, { intentId: created.id }, 5, { lateWithoutFence: true });
    await result(other, "ACCEPTED", { providerMessageId: "0109019b-another-message" });
    assert.deepEqual(await report(claim, other, "ACCEPTED"), { ok: false, code: "OUTCOME_CONFLICT", httpStatus: 409 });
    const saved = await row(created.id);
    assert.deepEqual([saved.status, saved.providerMessageId], ["SENT", recorded.providerMessageId]);
  });

  await step("configuration/pause TRANSIENT holds without spending attempts; SES 5xx as UNKNOWN_ACCEPTANCE is held", async () => {
    const created = await intent();
    for (let round = 1; round <= 7; round += 1) {
      await target.query(`update "PlatformMessageIntent" set "nextAttemptAt" = now() - interval '1 second' where id = $1`, [created.id]);
      const [claim] = await claimOf("auth");
      assert.ok(claim, `round ${round} claimed`);
      const attemptId = await attempt(claim, { intentId: created.id });
      await result(attemptId, "TRANSIENT", { errorCode: "SES_ACCESS_DENIED" });
      const held = await report(claim, attemptId, "TRANSIENT");
      assert.ok(held.ok && held.value.status === "QUEUED", `round ${round} held`);
    }
    const saved = await row(created.id);
    assert.deepEqual([saved.status, saved.attempts, saved.errorCode], ["QUEUED", 0, "SES_ACCESS_DENIED"]);
    assert.ok(saved.sealedPayload);
    const expired = await jobs.expireCommIntents({ now: new Date(Date.now() + 2 * 3600_000), settings: platformOnly });
    assert.ok(expired.expiredQueued >= 1);
    assert.equal((await row(created.id)).status, "EXPIRED");

    const fiveHundred = await intent();
    const [claim] = await claimOf("auth");
    const attemptId = await attempt(claim, { intentId: fiveHundred.id });
    await result(attemptId, "UNKNOWN_ACCEPTANCE", { errorCode: "SES_HTTP_5XX" });
    const held = await report(claim, attemptId, "UNKNOWN_ACCEPTANCE");
    assert.ok(held.ok && held.value.status === "UNKNOWN_ACCEPTANCE");
    assert.equal((await claimOf("auth")).length, 0);
  });

  await step("eligibility at claim: suppression, route rollback, deleted subject, expiry", async () => {
    const recipient = simulator("success");
    const suppressedIntent = await intent({ recipient });
    await target.query(`insert into "PlatformEmailSuppression" (id, "addressHash", address, reason, "createdBy") values ($1,$2,$3,'MANUAL',$4)`,
      [randomUUID(), intents.platformAddressHash(recipient), recipient, a.id]);
    assert.equal((await claimOf("auth")).length, 0);
    assert.deepEqual([(await row(suppressedIntent.id)).status, (await row(suppressedIntent.id)).sealedPayload], ["SUPPRESSED", null]);
    const rolled = await intent();
    await setRoute("SMTP");
    assert.equal((await claimOf("auth")).length, 0);
    assert.deepEqual([(await row(rolled.id)).status, (await row(rolled.id)).errorCode], ["CANCELLED", "FEATURE_DISABLED"]);
    await setRoute("SES");
    const late = await intent({ expiresAt: new Date(Date.now() + 1500), tokenExpiresAt: new Date(Date.now() + 60_000) });
    await new Promise(resolve => setTimeout(resolve, 1700));
    await target.query(`update "PlatformMessageIntent" set "nextAttemptAt" = now() - interval '1 second' where id = $1`, [late.id]);
    assert.equal((await claimOf("auth")).length, 0);
    assert.equal((await row(late.id)).status, "EXPIRED");
  });

  await step("expiry job: queued intents past expiry lose their payload; bounded", async () => {
    const items = await Promise.all([intent(), intent(), intent()]);
    const first = await jobs.expireCommIntents({ now: new Date(Date.now() + 2 * 3600_000), limit: 2, settings: platformOnly });
    assert.equal(first.expiredQueued, 2);
    const second = await jobs.expireCommIntents({ now: new Date(Date.now() + 2 * 3600_000), limit: 2, settings: platformOnly });
    assert.equal(second.expiredQueued, 1);
    for (const item of items) assert.deepEqual([(await row(item.id)).status, (await row(item.id)).sealedPayload], ["EXPIRED", null]);
  });

  await step("reconcile: a recorded but unreported acceptance is applied once; aged unknown is flagged, never re-queued", async () => {
    const created = await intent();
    const [claim] = await claimOf("auth");
    const attemptId = await attempt(claim, { intentId: created.id });
    await result(attemptId, "ACCEPTED");
    const soon = await jobs.reconcileCommAttempts({ settings: platformOnly });
    assert.equal(soon.applied, 0, "the service gets its grace period");
    const later = new Date(Date.now() + 120_000);
    const first = await jobs.reconcileCommAttempts({ now: later, settings: platformOnly });
    assert.equal(first.applied, 1);
    assert.equal((await row(created.id)).status, "SENT");
    const second = await jobs.reconcileCommAttempts({ now: later, settings: platformOnly });
    assert.equal(second.applied, 0);

    const unknown = await intent({ expiresAt: new Date(Date.now() + 3 * 86400_000), tokenExpiresAt: new Date(Date.now() + 4 * 86400_000) });
    const [held] = await claimOf("auth");
    await attempt(held, { intentId: unknown.id });
    await expireLease(unknown.id);
    await claimOf("auth");
    assert.equal((await row(unknown.id)).status, "UNKNOWN_ACCEPTANCE");
    const aged = await jobs.reconcileCommAttempts({ now: new Date(Date.now() + 25 * 3600_000), settings: platformOnly });
    assert.equal(aged.flaggedForManualDecision, 1);
    const flagged = await row(unknown.id);
    assert.deepEqual([flagged.status, flagged.needsManualDecision], ["UNKNOWN_ACCEPTANCE", true]);
    assert.equal((await claimOf("auth")).length, 0);
  });

  await step("review M-5: a second acceptance with another provider id is refused AND flags the intent for a manual decision", async () => {
    const created = await intent();
    const [claim] = await claimOf("auth");
    const accepted = await attempt(claim, { intentId: created.id });
    const recorded = await result(accepted, "ACCEPTED");
    assert.ok((await report(claim, accepted, "ACCEPTED")).ok);
    assert.equal((await row(created.id)).needsManualDecision, false);
    // Same id again: a duplicate, no flag.
    const same = await report(claim, accepted, "ACCEPTED");
    assert.ok(same.ok && same.value.duplicate);
    assert.equal((await row(created.id)).needsManualDecision, false);
    // A second copy went out (another attempt, another SES message id).
    const second = await attempt(claim, { intentId: created.id }, 2, { lateWithoutFence: true });
    await result(second, "ACCEPTED", { providerMessageId: "0109019b-second-copy" });
    assert.deepEqual(await report(claim, second, "ACCEPTED"), { ok: false, code: "OUTCOME_CONFLICT", httpStatus: 409 });
    const saved = await row(created.id);
    assert.deepEqual([saved.status, saved.providerMessageId, saved.needsManualDecision], ["SENT", recorded.providerMessageId, true]);
  });

  await step("review M-6: an SES acceptance for an SMTP-sent intent is a conflict (and flagged), never a silent no-op", async () => {
    await setRoute("SMTP");
    const smtp = await intent();
    assert.equal(smtp.route, "SMTP");
    assert.equal(await intents.markPlatformIntentSmtpResult(smtp.id, true), true);
    const forgedClaim = { claimId: `pc_${randomBytes(18).toString("base64url")}`, generation: 1 };
    const forged = await attempt(forgedClaim, { intentId: smtp.id }, 1, { lateWithoutFence: true });
    await result(forged, "ACCEPTED");
    assert.deepEqual(await report(forgedClaim, forged, "ACCEPTED"), { ok: false, code: "OUTCOME_CONFLICT", httpStatus: 409 });
    const saved = await row(smtp.id);
    assert.deepEqual([saved.status, saved.providerMessageId, saved.needsManualDecision], ["SENT", null, true]);
  });

  await step("review M-2: producer and claim check use the suppression writer's normalization (IDN domain, trailing dot)", async () => {
    const { normalizeRecipientForHash } = await import("../../src/lib/server/comm-suppression");
    const local = `idn${randomBytes(3).toString("hex")}`;
    const writer = normalizeRecipientForHash(`${local}@xn--bcher-kva.de`)!;
    // A QUEUED intent created before the suppression exists (Unicode domain + trailing dot, as typed).
    const queued = await intent({ recipient: `${local}@Bücher.de.` });
    assert.equal(queued.status, "QUEUED");
    // The writer path (projection / console) stores the punycode form's hash.
    await target.query(`insert into "PlatformEmailSuppression" (id, "addressHash", address, reason, "createdBy") values ($1,$2,$3,'MANUAL',$4)`,
      [randomUUID(), writer.hash, writer.normalized, a.id]);
    // Claim-time check matches it ...
    assert.equal((await claimOf("auth")).length, 0);
    assert.equal((await row(queued.id)).status, "SUPPRESSED");
    // ... and so does the producer's check at creation, for either spelling.
    for (const spelling of [`${local}@bücher.de`, `${local}@xn--bcher-kva.de.`]) {
      const created = await intent({ recipient: spelling });
      assert.equal(created.status, "SUPPRESSED", spelling);
    }
  });

  await step("review I-1 / M-8: an auth UNKNOWN_ACCEPTANCE is flagged before expiry; an unverified crm_intent tag does not count as evidence", async () => {
    const created = await intent({ expiresAt: new Date(Date.now() + 3600_000), tokenExpiresAt: new Date(Date.now() + 3600_000) });
    const [claim] = await claimOf("auth");
    const attemptId = await attempt(claim, { intentId: created.id });
    await result(attemptId, "UNKNOWN_ACCEPTANCE", { errorCode: "SES_SERVICE_ERROR" });
    assert.ok((await report(claim, attemptId, "UNKNOWN_ACCEPTANCE")).ok);
    // An event carrying this intent's crm_intent tag but never verified (no projection row, e.g. quarantined).
    const inboxId = `inb_${randomBytes(10).toString("hex")}`;
    await target.query(
      `insert into comm.provider_event_inbox (id, source, "transportKey", "eventFingerprint", "providerAccount", "providerRegion", "configurationSet", "providerMessageId",
         "eventType", "occurredAt", "receivedAt", "recipientHash", "recipientDomain", "isSimulator", tags, "redactedPayload")
       values ($1, 'SES_SQS', $2, $3, '433464105528', 'ap-south-1', 'unnatify-prod-platform-test', $4, 'DELIVERY', now(), now(), $5, 'example.com', false, $6::jsonb, '{}'::jsonb)`,
      [inboxId, `sns-${inboxId}:0`, randomBytes(32).toString("hex"), `0109019b-${randomBytes(6).toString("hex")}`, randomBytes(32).toString("hex"), JSON.stringify({ crm_scope: "P", crm_intent: created.id })]);
    // 10 minutes later: neither aged (24 h) nor near expiry -> not flagged.
    const early = await jobs.reconcileCommAttempts({ now: new Date(Date.now() + 10 * 60_000), settings: platformOnly });
    assert.equal(early.flaggedForManualDecision, 0);
    // 50 minutes later the 1 h token expires within the 15-minute margin -> flagged, despite the unverified tag.
    const near = await jobs.reconcileCommAttempts({ now: new Date(Date.now() + 50 * 60_000), settings: platformOnly });
    assert.equal(near.flaggedForManualDecision, 1);
    const saved = await row(created.id);
    assert.deepEqual([saved.status, saved.needsManualDecision], ["UNKNOWN_ACCEPTANCE", true]);
    assert.equal((await claimOf("auth")).length, 0, "never re-queued");
  });

  await step("tenant rows: dark by default; fair when enabled; suspension holds tenant rows but never platform intents; LEGACY never read", async () => {
    // TEST FIXTURES ONLY: raw COMM_SERVICE rows with every P2 WP-J link (see tenantOutbox).
    const outbox = tenantOutbox;
    for (let index = 0; index < 30; index += 1) await outbox(a.tenantId);
    const bRow = await outbox(b.tenantId);
    const legacy = await outbox(b.tenantId, "LEGACY");
    // Default settings: no tenant row is ever claimed.
    assert.equal((await claimOf("transactional", 25, platformOnly)).length, 0);
    const tenantClaim = await claimOf("transactional", 5, tenantOn);
    assert.equal(tenantClaim.length, 5);
    assert.ok(tenantClaim.some(item => item.intentRef === support.commIntentRef("TENANT", bRow)), "tenant B's single row is served alongside tenant A's backlog");
    assert.ok(!tenantClaim.some(item => item.intentRef === support.commIntentRef("TENANT", legacy)));
    for (const item of tenantClaim) {
      assert.equal(item.scope, "TENANT");
      // P2 WP-J: no content on the claim (the payload is the sealed snapshot); the claim names its own
      // workspace (CRM tenant id for comm.attempt, SES tenant, verified From domain) and nobody else's.
      assert.equal(item.content, undefined);
      assert.equal(item.hasSealedPayload, true);
      const owner = (await target.query(`select "tenantId" from "CommunicationOutbox" where id = $1`, [item.intentRef])).rows[0].tenantId as string;
      assert.equal(item.tenant?.tenantId, owner);
      assert.equal(item.tenant?.sesTenantRef, sendable[owner].opaqueId);
      assert.equal(item.configurationSet, `unnatify-prod-tenant-${sendable[owner].opaqueId}-tx`);
      assert.equal(item.sender.from, sendable[owner].senderAddress);
      const other = owner === a.tenantId ? b.tenantId : a.tenantId;
      assert.ok(!JSON.stringify(item).includes(other));
    }
    // A tenant claim's outcome and fence work under the exact-tenant transaction.
    const own = tenantClaim[0];
    const outboxId = own.intentRef;
    const ownerTenant = (await target.query(`select "tenantId" from "CommunicationOutbox" where id = $1`, [outboxId])).rows[0].tenantId as string;
    const tenantAttempt = await attempt(own, { tenantId: ownerTenant, outboxId });
    await result(tenantAttempt, "ACCEPTED");
    const tenantOutcome = await outcomes.reportCommOutcome({ contractVersion: 1, claimId: own.claimId, generation: own.generation, attemptId: tenantAttempt, outcome: "ACCEPTED" }, { settings: tenantOn });
    assert.ok(tenantOutcome.ok && tenantOutcome.value.status === "SENT");
    assert.deepEqual(await outcomes.reportCommOutcome({ contractVersion: 1, claimId: own.claimId, generation: own.generation, attemptId: tenantAttempt, outcome: "ACCEPTED" }, { settings: platformOnly }),
      { ok: false, code: "TENANT_DISPATCH_DISABLED", httpStatus: 409 });
    assert.equal((await target.query(`select dispatcher, status from "CommunicationOutbox" where id = $1`, [legacy])).rows[0].status, "QUEUED");
    // Suspension: tenant A's rows are held; a platform intent for tenant A's user is still claimed (D23).
    await target.query(`update "Tenant" set status = 'SUSPENDED' where id = $1`, [a.tenantId]);
    const platformIntent = await intent({ purpose: "SYSTEM_SECURITY_NOTICE", templateId: "system.mfa_change", tokenExpiresAt: null, subjectUserId: a.id, subjectTenantId: a.tenantId });
    const afterSuspend = await claimOf("transactional", 25, tenantOn);
    assert.ok(afterSuspend.some(item => item.intentRef === support.commIntentRef("PLATFORM", platformIntent.id)));
    for (const item of afterSuspend.filter(entry => entry.scope === "TENANT")) {
      const tenantId = (await target.query(`select "tenantId" from "CommunicationOutbox" where id = $1`, [item.intentRef])).rows[0].tenantId;
      assert.notEqual(tenantId, a.tenantId);
    }
  });

  // -------------------------------------------------------------------------------------------
  // WP-5 release: hand back a claim stopped before any attempt row (re-queued, budget unspent).
  // -------------------------------------------------------------------------------------------
  const release = (claim: { claimId: string; generation: number }, reason: "RATE_LIMITED" | "QUOTA_PAUSED" | "SENDER_PAUSED" | "NOT_READY" | "DRAINING" = "RATE_LIMITED", settings = platformOnly) =>
    claims.releaseCommClaim({ contractVersion: 1, claimId: claim.claimId, generation: claim.generation, reason }, { settings });
  const snapshot = async (id: string) => (await target.query(
    `select status, "claimId", "claimGeneration", "leaseExpiresAt", attempts, "nextAttemptAt", "errorCode", ("sealedPayload" is not null) as sealed, "payloadConsumedAt"
     from "PlatformMessageIntent" where id = $1`, [id])).rows[0];

  await step("release: re-queued at database now + delay, claim cleared, budget unchanged; second release and stale fences refused", async () => {
    const created = await intent();
    const [claim] = await claimOf("auth");
    assert.equal((await row(created.id)).attempts, 1, "the claim counted an attempt");
    assert.deepEqual(await release(claim, "RATE_LIMITED"), { ok: true, value: { contractVersion: 1, released: true, status: "QUEUED" } });
    const saved = await row(created.id);
    assert.deepEqual([saved.status, saved.claimId, saved.leaseExpiresAt, saved.attempts, saved.claimGeneration, saved.errorCode], ["QUEUED", null, null, 0, 1, "RELEASED_RATE_LIMITED"]);
    assert.ok(saved.sealedPayload, "the sealed payload is kept for the next claim");
    // Database clock: nextAttemptAt = clock_timestamp() under the lock + 1 s (auth, RATE_LIMITED), just before updatedAt.
    const gap = new Date(saved.nextAttemptAt).getTime() - new Date(saved.updatedAt).getTime();
    assert.ok(gap > 500 && gap <= 1000, `nextAttemptAt - updatedAt = ${gap} ms`);
    // A second release of the same claim: the row no longer names it.
    const before = await snapshot(created.id);
    assert.deepEqual(await release(claim), { ok: false, code: "CLAIM_NOT_FOUND", httpStatus: 409 });
    assert.deepEqual(await snapshot(created.id), before);
    // Not due before the delay; claimable after it with the next generation and the budget intact.
    assert.equal((await claimOf("auth")).length, 0, "not due inside the release delay");
    await new Promise(resolve => setTimeout(resolve, 1100));
    const [next] = await claimOf("auth");
    assert.deepEqual([next.generation, (await row(created.id)).attempts], [2, 1]);
    assert.ok((await claims.fetchCommPayload({ contractVersion: 1, claimId: next.claimId, generation: next.generation }, { settings: platformOnly })).ok, "the new claim gets the payload");
    // Stale fences: the old claim id is gone; the right id with the wrong generation is superseded; an expired lease is expired.
    const held = await snapshot(created.id);
    assert.deepEqual(await release(claim), { ok: false, code: "CLAIM_NOT_FOUND", httpStatus: 409 });
    assert.deepEqual(await release({ claimId: next.claimId, generation: 1 }), { ok: false, code: "CLAIM_SUPERSEDED", httpStatus: 409 });
    await expireLease(created.id);
    assert.deepEqual(await release(next), { ok: false, code: "CLAIM_EXPIRED", httpStatus: 409 });
    const after = await snapshot(created.id);
    assert.deepEqual({ ...after, leaseExpiresAt: null }, { ...held, leaseExpiresAt: null }, "refusals change nothing");
  });

  await step("release: refused once an attempt exists for the claim generation (open or recorded); the row is unchanged", async () => {
    const created = await intent();
    const [claim] = await claimOf("auth");
    assert.ok((await claims.fetchCommPayload({ contractVersion: 1, claimId: claim.claimId, generation: claim.generation }, { settings: platformOnly })).ok);
    const attemptId = await attempt(claim, { intentId: created.id });
    const before = await snapshot(created.id);
    assert.deepEqual(await release(claim, "DRAINING"), { ok: false, code: "UNKNOWN_ACCEPTANCE_OPEN", httpStatus: 409 });
    assert.deepEqual(await snapshot(created.id), before);
    await result(attemptId, "TRANSIENT");
    assert.deepEqual(await release(claim, "DRAINING"), { ok: false, code: "ATTEMPT_RECORDED", httpStatus: 409 });
    assert.deepEqual(await snapshot(created.id), before);
    assert.equal(before.status, "SENDING");
    // The recorded result still goes through the outcome operation (budget spent as for any transient).
    const reported = await report(claim, attemptId, "TRANSIENT");
    assert.ok(reported.ok && reported.value.status === "QUEUED");
  });

  await step("release: refused once the claim fetched its sealed payload (PAYLOAD_CONSUMED); lease and row kept (review M-10)", async () => {
    const created = await intent();
    const [claim] = await claimOf("auth");
    assert.ok((await claims.fetchCommPayload({ contractVersion: 1, claimId: claim.claimId, generation: claim.generation }, { settings: platformOnly })).ok);
    const before = await snapshot(created.id);
    assert.ok(before.payloadConsumedAt && before.leaseExpiresAt);
    for (const reason of ["RATE_LIMITED", "DRAINING"] as const) {
      assert.deepEqual(await release(claim, reason), { ok: false, code: "PAYLOAD_CONSUMED", httpStatus: 409 }, reason);
    }
    assert.deepEqual(await snapshot(created.id), before);
    // No second copy: the payload stays consumed for this claim and nothing else can claim the row.
    assert.deepEqual(await claims.fetchCommPayload({ contractVersion: 1, claimId: claim.claimId, generation: claim.generation }, { settings: platformOnly }),
      { ok: false, code: "PAYLOAD_CONSUMED", httpStatus: 409 });
    assert.equal((await claimOf("auth")).length, 0);
  });

  await step("release: repeated releases never exhaust the attempt budget; two concurrent releases release once", async () => {
    const created = await intent();
    for (let round = 1; round <= support.COMM_MAX_ATTEMPTS + 2; round += 1) {
      const [claim] = await claimOf("auth");
      assert.ok(claim, `round ${round} claimed`);
      assert.equal(claim.generation, round);
      const released = await release(claim, "DRAINING");
      assert.ok(released.ok && released.value.released, `round ${round} released`);
    }
    const saved = await row(created.id);
    assert.deepEqual([saved.status, saved.attempts, saved.claimGeneration], ["QUEUED", 0, support.COMM_MAX_ATTEMPTS + 2]);
    const [claim] = await claimOf("auth");
    const both = await Promise.all([release(claim, "DRAINING"), release(claim, "DRAINING")]);
    assert.equal(both.filter(item => item.ok && item.value.released).length, 1);
    assert.deepEqual(both.find(item => !item.ok), { ok: false, code: "CLAIM_NOT_FOUND", httpStatus: 409 });
    assert.equal((await row(created.id)).attempts, 0);
  });

  await step("release: an expired message is closed instead (released: false, EXPIRED, payload cleared)", async () => {
    const created = await intent({ expiresAt: new Date(Date.now() + 1500), tokenExpiresAt: new Date(Date.now() + 60_000) });
    const [claim] = await claimOf("auth");
    await new Promise(resolve => setTimeout(resolve, 1700));
    assert.deepEqual(await release(claim, "QUOTA_PAUSED"), { ok: true, value: { contractVersion: 1, released: false, status: "EXPIRED" } });
    const saved = await row(created.id);
    assert.deepEqual([saved.status, saved.sealedPayload, saved.leaseExpiresAt, saved.errorCode], ["EXPIRED", null, null, "EXPIRED"]);
  });

  await step("release: tenant claims refused while tenant dispatch is off; released under the exact-tenant transaction when on", async () => {
    // TEST FIXTURE ONLY: a raw COMM_SERVICE row with every P2 WP-J link.
    const outboxId = await tenantOutbox(b.tenantId);
    const tenantRow = async () => (await target.query(`select status, "claimId", "claimGeneration", "leaseExpiresAt", attempts, error from "CommunicationOutbox" where id = $1`, [outboxId])).rows[0];
    const claimed = (await claimOf("transactional", 25, tenantOn)).find(item => item.intentRef === outboxId);
    assert.ok(claimed, "the tenant row was claimed");
    const before = await tenantRow();
    assert.deepEqual(await release(claimed, "SENDER_PAUSED", platformOnly), { ok: false, code: "TENANT_DISPATCH_DISABLED", httpStatus: 409 });
    assert.deepEqual(await tenantRow(), before);
    assert.deepEqual(await release(claimed, "SENDER_PAUSED", tenantOn), { ok: true, value: { contractVersion: 1, released: true, status: "QUEUED" } });
    const saved = await tenantRow();
    assert.deepEqual([saved.status, saved.claimId, saved.leaseExpiresAt, saved.attempts, saved.claimGeneration, saved.error], ["QUEUED", null, null, 0, 1, "RELEASED_SENDER_PAUSED"]);
  });

  assert.match(runtimeRole, /_runtime_/);
  console.log(`PASS ${tag}: ${passed} scenarios (producer, claim concurrency, fence, payload, crash -> UNKNOWN_ACCEPTANCE, outcome evidence/idempotency, transient/expiry, early event/SENT conflicts, configuration hold, eligibility, jobs, tenant flag/fairness/suspension, claim release, review fixes RELEASE-1/I-1/M-2/M-5/M-6/M-8). No provider called.`);
  return passed;
}
