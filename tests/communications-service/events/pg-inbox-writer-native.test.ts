import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { InboxRow } from "../../../apps/communications/src/events/inbox-writer";
import { normalizeSesEvent } from "../../../apps/communications/src/events/normalize";
import { createPgInboxWriter } from "../../../apps/communications/src/events/pg-inbox-writer";
import { createSqsIntake } from "../../../apps/communications/src/events/sqs-intake";
import { silentLog } from "../helpers";
import { ACCOUNT, REGION, SETTINGS, FakeSqs, certificatesFor, makeTestCertificate, notification, sesEvent, type TestSigner } from "./helpers";

// Coordinator wiring of WP-8: the pg InboxWriter against a real, DISPOSABLE PostgreSQL 16 database
// migrated through 0172 with the ops SQL deploy/vps/sql/comm-service-role.sql applied, connected as
// the comm_service role with a password (SCRAM over loopback TCP). Skipped unless
// COMM_INBOX_TEST_DATABASE_URL is set. The database name must start with "wire78_" or "comm_inbox_"
// and the login must be comm_service, so this can never run against the dev database (P0-31).
// The inbox is append-only, so every test uses fresh random SES/SNS message ids.

const DATABASE_URL = process.env.COMM_INBOX_TEST_DATABASE_URL ?? "";

const snsId = () => randomUUID();
const sesMessageId = () => `0109018c${randomBytes(8).toString("hex")}-${randomUUID()}-000000`;

function rowsFor(type: string, destination: string[], snsMessageId = snsId(), messageId = sesMessageId()): InboxRow[] {
  const result = normalizeSesEvent(sesEvent(type, { messageId, destination }), { snsMessageId, account: ACCOUNT, region: REGION, receivedAt: new Date() });
  if (!result.ok) throw new Error(result.code);
  return [...result.rows];
}

describe.skipIf(!DATABASE_URL)("pg InboxWriter on comm.provider_event_inbox (native PostgreSQL 16, comm_service)", () => {
  let pool: Pool;
  let signer: TestSigner;
  const count = async (ids: string[]) =>
    Number((await pool.query<{ n: string }>(`select count(*)::text as n from comm.provider_event_inbox where id = any($1::text[])`, [ids])).rows[0].n);

  beforeAll(async () => {
    const url = new URL(DATABASE_URL);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("loopback PostgreSQL only");
    pool = new Pool({ connectionString: DATABASE_URL, max: 3 });
    const who = (
      await pool.query<{ db: string; usr: string; version: string; superuser: boolean; bypass: boolean }>(
        `select current_database() as db, current_user as usr, current_setting('server_version_num') as version,
                r.rolsuper as superuser, r.rolbypassrls as bypass
           from pg_roles r where r.rolname = current_user`,
      )
    ).rows[0];
    if (!/^(wire78_|comm_inbox_)/.test(who.db)) throw new Error(`refusing to run against database ${who.db}`);
    expect(who.usr).toBe("comm_service");
    expect(who.superuser).toBe(false);
    expect(who.bypass).toBe(false);
    expect(Number(who.version)).toBeGreaterThanOrEqual(160000);
    signer = makeTestCertificate();
  });
  afterAll(async () => {
    await pool?.end();
  });

  it("logs in with a password over TCP (scram-sha-256), not as a trusted local user", async () => {
    expect(new URL(DATABASE_URL).password.length).toBeGreaterThan(0);
    // PG16 `system_user` = "<auth method>:<authenticated identity>"; inet_client_addr() is set for TCP.
    const auth = await pool.query<{ method: string | null; tcp: boolean }>("select system_user as method, inet_client_addr() is not null as tcp");
    expect(auth.rows[0]).toEqual({ method: "scram-sha-256:comm_service", tcp: true });
  });

  it("inserts all rows of one SNS message in one call and the trigger stamps recordedAt and dbRole", async () => {
    const writer = createPgInboxWriter(pool);
    const rows = rowsFor("Bounce", ["first.person@example.com", "second.person@example.org"]);
    const before = Date.now();
    expect(await writer.insert(rows)).toEqual({ inserted: 2, duplicates: 0 });
    // Resolved => committed: a different session sees the rows.
    const other = new Pool({ connectionString: DATABASE_URL, max: 1 });
    try {
      const seen = await other.query<{ id: string; dbRole: string; recordedAt: Date; eventType: string; bounceType: string; isSimulator: boolean; tags: Record<string, string>; recipientHash: string }>(
        `select id, "dbRole", "recordedAt", "eventType", "bounceType", "isSimulator", tags, "recipientHash"
           from comm.provider_event_inbox where id = any($1::text[]) order by "transportKey"`,
        [rows.map(row => row.id)],
      );
      expect(seen.rows).toHaveLength(2);
      for (const [index, row] of seen.rows.entries()) {
        expect(row).toMatchObject({ dbRole: "comm_service", eventType: "BOUNCE", bounceType: "PERMANENT", isSimulator: false, recipientHash: rows[index].recipientHash });
        expect(row.recordedAt.getTime()).toBeGreaterThanOrEqual(before - 5_000);
        expect(row.tags).toMatchObject({ crm_scope: "P" });
      }
    } finally {
      await other.end();
    }
  });

  it("a redelivery (same SNS MessageId) is a duplicate by transport key", async () => {
    const writer = createPgInboxWriter(pool);
    const sns = snsId();
    const rows = rowsFor("Delivery", ["person@example.com"], sns);
    expect(await writer.insert(rows)).toEqual({ inserted: 1, duplicates: 0 });
    // Same transport key, different fingerprint and id: only the transport key can collide.
    const copy = rows.map(row => ({ ...row, id: randomBytes(24).toString("base64url"), eventFingerprint: randomBytes(32).toString("hex") }));
    expect(copy[0].transportKey).toBe(rows[0].transportKey);
    expect(await writer.insert(copy)).toEqual({ inserted: 0, duplicates: 1 });
    expect(await count(copy.map(row => row.id))).toBe(0);
  });

  it("the same SES event re-published under a new SNS MessageId is a duplicate by fingerprint", async () => {
    const writer = createPgInboxWriter(pool);
    const messageId = sesMessageId();
    const first = rowsFor("Complaint", ["person@example.com"], snsId(), messageId);
    const again = rowsFor("Complaint", ["person@example.com"], snsId(), messageId);
    expect(again[0].transportKey).not.toBe(first[0].transportKey);
    expect(again[0].eventFingerprint).toBe(first[0].eventFingerprint);
    expect(await writer.insert(first)).toEqual({ inserted: 1, duplicates: 0 });
    expect(await writer.insert(again)).toEqual({ inserted: 0, duplicates: 1 });
  });

  it("a mixed batch counts inserted and duplicate rows", async () => {
    const writer = createPgInboxWriter(pool);
    const known = rowsFor("Send", ["person@example.com"]);
    await writer.insert(known);
    const fresh = rowsFor("Send", ["other@example.com"]);
    const duplicate = { ...known[0], id: randomBytes(24).toString("base64url") };
    expect(await writer.insert([fresh[0], duplicate])).toEqual({ inserted: 1, duplicates: 1 });
  });

  it("simulator rule: a simulator row is stored as simulator; a row that lies about it fails the whole call", async () => {
    const writer = createPgInboxWriter(pool);
    const simulator = rowsFor("Delivery", ["success@simulator.amazonses.com"]);
    expect(simulator[0].isSimulator).toBe(true);
    expect(await writer.insert(simulator)).toEqual({ inserted: 1, duplicates: 0 });

    const valid = rowsFor("Delivery", ["person@example.com"])[0];
    const lying = { ...rowsFor("Delivery", ["bounce@simulator.amazonses.com"])[0], isSimulator: false };
    await expect(writer.insert([valid, lying])).rejects.toMatchObject({ code: "23514", constraint: "provider_event_simulator_check" });
    // One transaction: the valid row of the same call was rolled back too.
    expect(await count([valid.id, lying.id])).toBe(0);
    // The pool stays usable after the failed call.
    expect(await writer.insert([valid])).toEqual({ inserted: 1, duplicates: 0 });
  });

  it("comm_service cannot UPDATE, DELETE or TRUNCATE inbox rows", async () => {
    const writer = createPgInboxWriter(pool);
    const [row] = rowsFor("Delivery", ["person@example.com"]);
    await writer.insert([row]);
    await expect(pool.query(`update comm.provider_event_inbox set "eventType" = 'SEND' where id = $1`, [row.id])).rejects.toMatchObject({ code: "42501" });
    await expect(pool.query(`delete from comm.provider_event_inbox where id = $1`, [row.id])).rejects.toMatchObject({ code: "42501" });
    await expect(pool.query(`truncate comm.provider_event_inbox`)).rejects.toMatchObject({ code: "42501" });
    const kept = await pool.query<{ eventType: string }>(`select "eventType" from comm.provider_event_inbox where id = $1`, [row.id]);
    expect(kept.rows).toEqual([{ eventType: "DELIVERY" }]);
  });

  it("end to end: the SQS intake deletes only after the row is committed, and a redelivery is deduped", async () => {
    const sqs = new FakeSqs();
    const { cache } = certificatesFor(signer);
    const intake = createSqsIntake({ sqs, inbox: createPgInboxWriter(pool), certificates: cache, settings: SETTINGS, log: silentLog().log });
    const body = notification(JSON.stringify(sesEvent("Delivery", { messageId: sesMessageId(), destination: ["person@example.com"] })), signer, { MessageId: snsId() });
    sqs.enqueue(body);
    sqs.enqueue(body); // SQS at-least-once: the same message twice
    const first = await intake.processMessage((await sqs.receive({ maxMessages: 1, waitTimeSeconds: 0 }))[0]);
    expect(first).toMatchObject({ action: "deleted", reason: "inserted", inserted: 1, duplicates: 0 });
    const second = await intake.processMessage((await sqs.receive({ maxMessages: 1, waitTimeSeconds: 0 }))[0]);
    expect(second).toMatchObject({ action: "deleted", reason: "inserted", inserted: 0, duplicates: 1 });
    expect(sqs.pending()).toHaveLength(0);

    // A database that refuses the insert keeps the message (retried, then the DLQ).
    const broken = new Pool({ connectionString: DATABASE_URL.replace(/\/[^/]+$/, "/wire78_no_such_database"), max: 1, connectionTimeoutMillis: 2_000 });
    try {
      const failing = createSqsIntake({ sqs, inbox: createPgInboxWriter(broken), certificates: cache, settings: SETTINGS, log: silentLog().log });
      sqs.enqueue(notification(JSON.stringify(sesEvent("Delivery", { messageId: sesMessageId() })), signer, { MessageId: snsId() }));
      const kept = await failing.processMessage((await sqs.receive({ maxMessages: 1, waitTimeSeconds: 0 }))[0]);
      expect(kept).toMatchObject({ action: "retained", stage: "insert", code: "INBOX_INSERT_FAILED" });
      expect(sqs.pending()).toHaveLength(1);
    } finally {
      await broken.end();
    }
  });
});
