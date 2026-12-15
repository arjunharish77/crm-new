// Communications P1 WP-4 (P1-2.1/P1-2.2): native checks of migration 0171 (and the 0172 foreign keys
// into `comm`) on the generated harness database. Raw SQL only; no provider, no CRM worker change.
// The B10 discovery filter (`dispatcher = 'LEGACY'`) is a pending follow-up in communications.ts, so
// this file proves only what the schema guarantees today: legacy writers keep producing LEGACY rows
// with unchanged behaviour, and the new columns, statuses, keys and platform tables behave as designed.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";

type Subject = { id: string; tenantId: string };
type Input = { target: Client; adminUrl: string; runtimeUrl: URL; runtimeRole: string; a: Subject; b: Subject };

export async function checkCommP1Schema({ target, adminUrl, runtimeUrl, runtimeRole, a, b }: Input) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const issues: string[] = [];
  const code = async (client: Client, sql: string, args: unknown[] = []) => {
    try {
      await client.query("savepoint p1");
      await client.query(sql, args);
      await client.query("release savepoint p1");
      return null;
    } catch (error) {
      await client.query("rollback to savepoint p1");
      return (error as { code?: string }).code ?? "ERROR";
    }
  };
  const expect = async (label: string, expected: string | null, sql: string, args: unknown[] = []) => {
    const got = await code(target, sql, args);
    if (got !== expected) issues.push(`${label}: expected ${expected ?? "success"}, got ${got ?? "success"}.`);
  };
  const hash = () => randomBytes(32).toString("hex");
  const outbox = (status = "QUEUED") => ({ id: randomUUID(), status });
  const insertLegacy = 'insert into "CommunicationOutbox" (id,"tenantId",channel,recipient,body,status) values ($1,$2,\'EMAIL\',\'p1@schema.invalid\',\'P1 schema check\',$3)';
  const intentId = randomUUID();

  await target.query("begin");
  try {
    // M-C. A legacy-shaped insert (exactly what the deployed image writes) gets the safe defaults.
    const legacy = outbox();
    await target.query(insertLegacy, [legacy.id, a.tenantId, legacy.status]);
    const row = (await target.query('select dispatcher, "claimGeneration", "claimId", "idempotencyKey", category, "deliveryState", "acceptedAt" from "CommunicationOutbox" where id=$1', [legacy.id])).rows[0];
    assert.deepEqual(row, { dispatcher: "LEGACY", claimGeneration: 0, claimId: null, idempotencyKey: null, category: null, deliveryState: null, acceptedAt: null });
    // Every legacy status still fits, plus the two new ones; anything else is refused.
    for (const status of ["QUEUED", "SENDING", "SENT", "FAILED", "SUPPRESSED", "CANCELLED", "UNKNOWN_ACCEPTANCE", "EXPIRED"]) {
      const item = outbox(status);
      await expect(`status ${status}`, null, insertLegacy, [item.id, a.tenantId, status]);
    }
    await expect("status BOGUS", "23514", insertLegacy, [randomUUID(), a.tenantId, "BOGUS"]);
    await expect("dispatcher BOGUS", "23514", `update "CommunicationOutbox" set dispatcher='BOGUS' where id=$1`, [legacy.id]);
    await expect("idempotency key without request hash", "23514", `update "CommunicationOutbox" set "idempotencyKey"='key-00000001' where id=$1`, [legacy.id]);
    await expect("category outside spec §9", "23514", `update "CommunicationOutbox" set category='PROMO' where id=$1`, [legacy.id]);
    await expect("delivery state outside the model", "23514", `update "CommunicationOutbox" set "deliveryState"='READ' where id=$1`, [legacy.id]);
    await expect("latest event type without time", "23514", `update "CommunicationOutbox" set "latestEventType"='DELIVERY' where id=$1`, [legacy.id]);
    // Tenant-scoped idempotency: the same key in another tenant is a different operation.
    const keyed = (tenantId: string, key: string) => code(target,
      'insert into "CommunicationOutbox" (id,"tenantId",channel,recipient,body,"idempotencyKey","requestHash",dispatcher) values ($1,$2,\'EMAIL\',\'p1@schema.invalid\',\'P1\',$3,$4,\'COMM_SERVICE\') ',
      [randomUUID(), tenantId, key, hash()]);
    const key = `p1-schema-${randomBytes(4).toString("hex")}`;
    if (await keyed(a.tenantId, key)) issues.push("first keyed insert failed");
    if ((await keyed(a.tenantId, key)) !== "23505") issues.push("same tenant + key must be a unique violation");
    if (await keyed(b.tenantId, key)) issues.push("same key in another tenant must be allowed");
    // M-D. Platform intent constraints.
    const user = (await target.query('select id from "User" where id=$1', [a.id])).rows[0].id as string;
    const intent = (over: Record<string, unknown> = {}) => {
      const v = { id: randomUUID(), purpose: "AUTH_PASSWORD_RESET", category: "AUTHENTICATION", route: "SES", status: "QUEUED", sealed: null as string | null, acceptedAt: null as string | null, key: `pi-${randomBytes(6).toString("hex")}`, ...over };
      return code(target, `insert into "PlatformMessageIntent" (id,purpose,category,"subjectUserId",recipient,route,status,"expiresAt","sealedPayload","acceptedAt","templateId","templateVersion","idempotencyKey","requestHash")
        values ($1,$2,$3,$4,'p1@schema.invalid',$5,$6,now()+interval '1 hour',$7,$8,'auth.password_reset',1,$9,$10)`,
        [v.id, v.purpose, v.category, user, v.route, v.status, v.sealed, v.acceptedAt, v.key, hash()]);
    };
    const cases: Array<[string, Record<string, unknown>, string | null]> = [
      ["valid queued SES intent with a sealed payload", { id: intentId, sealed: "v2:k1:edk:iv:tag:ct" }, null],
      ["plaintext payload", { sealed: "<p>Reset your password</p>" }, "23514"],
      ["sealed payload on an SMTP-routed intent", { route: "SMTP", sealed: "v2:k1:x" }, "23514"],
      ["sealed payload kept on a terminal (SENT) intent", { status: "SENT", acceptedAt: new Date().toISOString(), sealed: "v2:k1:x" }, "23514"],
      ["SENT without acceptedAt", { status: "SENT" }, "23514"],
      ["SENDING without a claim", { status: "SENDING" }, "23514"],
      ["purpose/category mismatch", { purpose: "SYSTEM_SECURITY_NOTICE" }, "23514"],
      ["unknown purpose", { purpose: "MARKETING_BLAST", category: "SYSTEM" }, "23514"],
      ["UNKNOWN_ACCEPTANCE may keep its sealed payload until expiry", { status: "UNKNOWN_ACCEPTANCE", sealed: "v2:k1:x" }, null],
    ];
    for (const [label, over, expected] of cases) {
      const got = await intent(over);
      if (got !== expected) issues.push(`PlatformMessageIntent ${label}: expected ${expected ?? "success"}, got ${got ?? "success"}.`);
    }
    const dupKey = `pi-dup-${randomBytes(4).toString("hex")}`;
    await intent({ key: dupKey });
    if ((await intent({ key: dupKey })) !== "23505") issues.push("PlatformMessageIntent duplicate idempotency key must be a unique violation");
    await expect("intent for an unknown user", "23503", `insert into "PlatformMessageIntent" (id,purpose,category,"subjectUserId",recipient,route,"expiresAt","templateId","templateVersion","idempotencyKey","requestHash")
      values ($1,'AUTH_INVITE','AUTHENTICATION','no-such-user','p1@schema.invalid','SES',now(),'auth.invite',1,$2,$3)`, [randomUUID(), `pi-${randomBytes(6).toString("hex")}`, hash()]);
    // Settings singleton, suppression, projection and nonce rules.
    assert.equal((await target.query('select "systemEmailRoute" from "PlatformCommunicationSettings" where id=\'singleton\'')).rows[0].systemEmailRoute, "SMTP");
    await expect("second settings row", "23514", `insert into "PlatformCommunicationSettings" (id) values ('other')`);
    await expect("unknown route", "23514", `update "PlatformCommunicationSettings" set "systemEmailRoute"='SENDGRID'`);
    const addressHash = hash();
    await expect("suppression", null, `insert into "PlatformEmailSuppression" (id,"addressHash",address,reason) values ($1,$2,'p1@schema.invalid','HARD_BOUNCE')`, [randomUUID(), addressHash]);
    await expect("second active suppression for the same address and reason", "23505", `insert into "PlatformEmailSuppression" (id,"addressHash",address,reason) values ($1,$2,'p1@schema.invalid','HARD_BOUNCE')`, [randomUUID(), addressHash]);
    await expect("manual suppression without an actor", "23514", `insert into "PlatformEmailSuppression" (id,"addressHash",address,reason) values ($1,$2,'p1@schema.invalid','MANUAL')`, [randomUUID(), hash()]);
    await expect("suppression citing an unknown inbox row", "23503", `insert into "PlatformEmailSuppression" (id,"addressHash",address,reason,"sourceInboxId") values ($1,$2,'p1@schema.invalid','COMPLAINT','no-such-inbox')`, [randomUUID(), hash()]);
    await expect("projection for an unknown inbox row", "23503", `insert into "CommunicationEventProjection" ("inboxId") values ('no-such-inbox')`);
    const nonce = randomBytes(18).toString("base64url");
    await expect("nonce", null, `insert into "CommServiceNonce" ("keyId",nonce,"expiresAt") values ('k1',$1,now()+interval '5 minutes')`, [nonce]);
    await expect("replayed nonce", "23505", `insert into "CommServiceNonce" ("keyId",nonce,"expiresAt") values ('k1',$1,now()+interval '5 minutes')`, [nonce]);
    await expect("malformed nonce", "23514", `insert into "CommServiceNonce" ("keyId",nonce,"expiresAt") values ('k1','short',now())`);
    await target.query("commit");
  } catch (error) {
    await target.query("rollback").catch(() => undefined);
    throw error;
  }

  // Concurrent duplicate idempotency keys in two transactions: exactly one row.
  const concurrentKey = `p1-race-${randomBytes(4).toString("hex")}`;
  const clients = [new Client({ connectionString: adminUrl }), new Client({ connectionString: adminUrl })];
  await Promise.all(clients.map((client) => client.connect()));
  try {
    const results = await Promise.allSettled(clients.map(async (client) => {
      await client.query("begin");
      try {
        await client.query('insert into "CommunicationOutbox" (id,"tenantId",channel,recipient,body,"idempotencyKey","requestHash",dispatcher) values ($1,$2,\'EMAIL\',\'p1@race.invalid\',\'P1 race\',$3,$4,\'COMM_SERVICE\')', [randomUUID(), a.tenantId, concurrentKey, hash()]);
        await new Promise((resolve) => setTimeout(resolve, 50));
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      }
    }));
    const failures = results.filter((result) => result.status === "rejected") as PromiseRejectedResult[];
    if (failures.length !== 1 || (failures[0].reason as { code?: string }).code !== "23505") issues.push(`concurrent duplicate keys: expected one 23505, got ${failures.map((f) => (f.reason as { code?: string }).code).join(",") || "none"}.`);
    const n = Number((await target.query('select count(*) as n from "CommunicationOutbox" where "tenantId"=$1 and "idempotencyKey"=$2', [a.tenantId, concurrentKey])).rows[0].n);
    if (n !== 1) issues.push(`concurrent duplicate keys left ${n} rows.`);
  } finally {
    await Promise.all(clients.map((client) => client.end().catch(() => undefined)));
  }

  // The restricted tenant runtime role sees no platform rows even with a table grant (RLS, no policy).
  await target.query(`grant select on "PlatformMessageIntent", "PlatformCommunicationSettings", "CommServiceNonce" to "${runtimeRole}"`);
  const runtime = new Client({ connectionString: runtimeUrl.toString() });
  await runtime.connect();
  try {
    for (const table of ["PlatformMessageIntent", "PlatformCommunicationSettings", "CommServiceNonce"]) {
      const n = Number((await runtime.query(`select count(*) as n from "${table}"`)).rows[0].n);
      if (n !== 0) issues.push(`restricted tenant runtime role sees ${n} rows in ${table}.`);
    }
    await runtime.query("select set_config('app.tenant_id', $1, false)", [a.tenantId]);
    if (Number((await runtime.query('select count(*) as n from "PlatformMessageIntent"')).rows[0].n) !== 0) issues.push("tenant context opens PlatformMessageIntent to the runtime role.");
  } finally {
    await runtime.end();
    await target.query(`revoke select on "PlatformMessageIntent", "PlatformCommunicationSettings", "CommServiceNonce" from "${runtimeRole}"`);
  }

  // The claim query uses the partial index even with 20 000 unrelated LEGACY rows (same method as 0166).
  const bulkTenant = randomUUID();
  await target.query('insert into "Tenant" (id,name,"updatedAt") values ($1,\'P1 claim index\',now())', [bulkTenant]);
  try {
    await target.query(`insert into "CommunicationOutbox" (id,"tenantId",channel,recipient,body,status,"nextAttemptAt")
      select gen_random_uuid()::text, $1, 'EMAIL', 'bulk@index.invalid', 'bulk', 'QUEUED', now() - (g || ' seconds')::interval from generate_series(1, 20000) g`, [bulkTenant]);
    await target.query(`insert into "CommunicationOutbox" (id,"tenantId",channel,recipient,body,status,dispatcher)
      select gen_random_uuid()::text, $1, 'EMAIL', 'svc@index.invalid', 'svc', 'QUEUED', 'COMM_SERVICE' from generate_series(1, 25)`, [bulkTenant]);
    await target.query('analyze "CommunicationOutbox"');
    const plan = (await target.query(`explain (format json) select id from "CommunicationOutbox"
      where dispatcher = 'COMM_SERVICE' and status = 'QUEUED' and "nextAttemptAt" <= now() order by "nextAttemptAt" limit 25`)).rows[0]["QUERY PLAN"];
    if (!JSON.stringify(plan).includes("CommunicationOutbox_comm_claim_idx")) issues.push(`claim query does not use CommunicationOutbox_comm_claim_idx: ${JSON.stringify(plan)}`);
  } finally {
    await target.query('delete from "CommunicationOutbox" where "tenantId"=$1', [bulkTenant]);
    await target.query('delete from "Tenant" where id=$1', [bulkTenant]);
  }

  // Cleanup of the rows this check committed (no attempt references them).
  await target.query('delete from "CommunicationOutbox" where recipient in (\'p1@schema.invalid\', \'p1@race.invalid\')');
  await target.query('delete from "PlatformMessageIntent" where recipient = \'p1@schema.invalid\'');
  await target.query('delete from "PlatformEmailSuppression" where address = \'p1@schema.invalid\'');
  await target.query('delete from "CommServiceNonce" where "keyId" = \'k1\'');
  assert.deepEqual(issues, [], `P1 WP-4 schema (0171):\n- ${issues.join("\n- ")}`);
  console.log("PASS: P1 WP-4 schema (0171/0172): legacy-shaped outbox inserts default to dispatcher LEGACY with no lifecycle values; legacy and new statuses fit, unknown values refused; tenant-scoped idempotency key (also under two concurrent transactions); platform intent payload/terminal/route/acceptance/claim rules and unique key; settings singleton; active suppression uniqueness; projection/suppression FKs into comm; nonce replay key; the restricted tenant runtime role sees no platform rows; the claim query uses the partial index with 20 000 LEGACY rows.");
}
