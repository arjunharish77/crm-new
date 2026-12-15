import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client, Pool } from "pg";

// Disposable-database fixture for the WP-6 SQL tests. COMM_TEST_PG_ADMIN_URL must be a loopback
// superuser of a throwaway cluster (never the dev database, never production). The fixture creates
// a fresh database, the minimal public stubs 0172/0183 reference (CommunicationOutbox key and claim
// columns, PlatformMessageIntent with its claim columns, CommunicationEventProjection,
// PlatformEmailSuppression; row security enabled like the real tables), applies
// migrations/0172_comm_service_schema.sql and 0183_comm_attempt_claim_fence.sql verbatim, creates a
// comm_service-shaped login (NOINHERIT, no attributes) and grants it through 0172's own grant
// function. Everything is dropped afterwards.
//
// Review M-3: with 0183 an attempt row is accepted only while its intent is SENDING under that claim,
// so a test claims the intent first with `lease(intentId, claimId)` (the CRM's claim, in SQL).

export const PG_ADMIN_URL = process.env.COMM_TEST_PG_ADMIN_URL;

export type PgFixture = Readonly<{
  admin: Client;
  service: Pool;
  databaseUrl: string;
  intentIds: string[];
  /** Puts the intent in SENDING under this claim with a lease of `seconds` on the database clock. */
  lease: (intentId: string, claimId: string, generation?: number, seconds?: number) => Promise<void>;
  cleanup: () => Promise<void>;
}>;

export async function createPgFixture(): Promise<PgFixture> {
  if (!PG_ADMIN_URL) throw new Error("COMM_TEST_PG_ADMIN_URL not set");
  const base = new URL(PG_ADMIN_URL);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) throw new Error("loopback PostgreSQL only");
  const hex = randomBytes(4).toString("hex");
  const db = `wp6_${hex}`;
  const role = `wp6svc_${hex}`;
  const password = randomBytes(18).toString("hex");

  const root = new Client({ connectionString: PG_ADMIN_URL });
  await root.connect();
  await root.query(`create database ${db}`);
  await root.query(`create role ${role} login password '${password}' nosuperuser nocreatedb nocreaterole nobypassrls noreplication noinherit`);

  const adminUrl = new URL(PG_ADMIN_URL);
  adminUrl.pathname = `/${db}`;
  const admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query(`
    create table public."CommunicationOutbox" ("tenantId" text not null, id text primary key, dispatcher text not null default 'LEGACY',
      status text not null default 'QUEUED', "claimId" text, "claimGeneration" integer not null default 0, "leaseExpiresAt" timestamptz, unique ("tenantId", id));
    create table public."PlatformMessageIntent" (id text primary key, status text not null default 'QUEUED', "claimId" text,
      "claimGeneration" integer not null default 0, "leaseExpiresAt" timestamptz);
    alter table public."CommunicationOutbox" enable row level security;
    alter table public."PlatformMessageIntent" enable row level security;
    create table public."CommunicationEventProjection" ("inboxId" text primary key);
    create table public."PlatformEmailSuppression" (id text primary key, "sourceInboxId" text);
  `);
  for (const file of ["0172_comm_service_schema.sql", "0183_comm_attempt_claim_fence.sql"]) {
    const migration = readFileSync(join(__dirname, "..", "..", "..", "migrations", file), "utf8");
    await admin.query("begin");
    await admin.query(migration);
    await admin.query("commit");
  }
  await admin.query("select public.comm_admin_grant_service_role($1)", [role]);
  const intentIds = Array.from({ length: 50 }, (_, i) => `intent_${i + 1}`);
  await admin.query(`insert into public."PlatformMessageIntent" (id) select unnest($1::text[])`, [intentIds]);

  const serviceUrl = new URL(PG_ADMIN_URL);
  serviceUrl.username = role;
  serviceUrl.password = password;
  serviceUrl.pathname = `/${db}`;
  const service = new Pool({ connectionString: serviceUrl.toString(), max: 3 });

  return Object.freeze({
    admin,
    service,
    databaseUrl: serviceUrl.toString(),
    intentIds,
    async lease(intentId, claimId, generation = 1, seconds = 300) {
      await admin.query(
        `update public."PlatformMessageIntent" set status = 'SENDING', "claimId" = $2, "claimGeneration" = $3,
           "leaseExpiresAt" = clock_timestamp() + make_interval(secs => $4) where id = $1`,
        [intentId, claimId, generation, seconds],
      );
    },
    async cleanup() {
      await service.end().catch(() => {});
      await admin.end().catch(() => {});
      await root.query(`drop database if exists ${db} with (force)`);
      await root.query(`drop role if exists ${role}`);
      await root.end();
    },
  });
}
