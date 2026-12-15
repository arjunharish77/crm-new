// Group 2 (owner-approved design, G2_SERVICE_PRINCIPAL_DESIGN.md §3/§4.1/§7), promoted in P1 WP-2 /
// P1-1.5 from the P0-34 fixture schema to the REAL migrated `comm` schema (migration 0172) and the
// REAL ops SQL that creates the role (deploy/vps/sql/comm-service-role.sql; owner decision: no role
// in migrations). The harness migrates as a superuser, which is the world before the restricted-login
// release; scripts/comm-p1-migration-roles-smoke.ts proves the same matrix after it (migrations as a
// non-superuser owner). The checks connect AS a generated comm_service-shaped role with a password.
// PostgreSQL's PUBLIC defaults (TEMP, CONNECT to other databases) can't be removed for one role; they
// are measured and reported, and every CRM table, sequence, routine, role switch, row-security and
// trigger bypass and DDL path must still be denied.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Client } from "pg";
import { probeCommServiceDatabase } from "./comm-service-db-probe";

type Subject = { id: string; tenantId: string };
type Input = { target: Client; runtimeRole: string; a: Subject; b: Subject; adminUrl: string };

export async function checkCommServiceRole({ target, runtimeRole, adminUrl }: Input) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  const database = (await target.query("select current_database() db")).rows[0].db as string;
  assert.match(database, /^comm_p0_check_[a-f0-9]+$/);
  assert.equal(new URL(adminUrl).pathname, `/${database}`, "the admin URL must point at the generated database");
  assert.ok((await target.query("select to_regnamespace('comm') is not null as present")).rows[0].present, "migration 0172 must have created schema comm");
  const suffix = randomBytes(6).toString("hex");
  const serviceRole = `comm_p0_svc_${suffix}`;
  const readerRole = `comm_p0_reader_${suffix}`;
  let readerCreated = false;
  try {
    // Stands in for crm_app: a CRM login that must read comm (no BYPASSRLS, so the SELECT policy is exercised).
    await target.query(`create role "${readerRole}" nologin nosuperuser nocreatedb nocreaterole nobypassrls`);
    readerCreated = true;
    const { observed } = await probeCommServiceDatabase({ admin: target, adminUrl, serviceRole, readerRole, label: "harness, migrations as a superuser" });
    console.log(`PASS: Group 2 comm_service role from the real ops SQL against the real migrated comm schema (0172): READY by the check SQL; drift (CREATEDB/INHERIT/membership/extra grant) detected and repaired; denied every probed CRM table incl. secrets/platform/P1 platform tables/nonce store, DDL, schema creation, role changes and switching, row-security and append-only bypass, sequences, routines and server files; append-only intake with owner-checked FKs (incl. the tenant-composite key), dedupe, simulator labelling and heartbeat upsert work under FORCE RLS; the CRM login reads every comm table. PUBLIC defaults still present: ${observed.join("; ") || "none"}.`);
    return { observedPublicDefaults: observed };
  } finally {
    for (const role of [serviceRole, readerRole]) {
      if (role === readerRole && !readerCreated) continue;
      const exists = (await target.query("select 1 from pg_roles where rolname=$1", [role])).rowCount;
      if (!exists) continue;
      await target.query(`drop owned by "${role}"`);
      await target.query(`drop role "${role}"`);
    }
  }
}
