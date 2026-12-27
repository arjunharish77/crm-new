import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "module";
import { closePool } from "../../src/lib/db/pool";

const require = createRequire(import.meta.url);
const d = require("../db-utils.js");

/**
 * With ENFORCE_TENANT_RLS=true a smoke needs a login that row security holds for. When TENANT_DATABASE_URL names the
 * app login (which row security lets through, so every query is refused), this makes a restricted login for the run
 * and points TENANT_DATABASE_URL at it; the login is dropped at the end. Local databases only.
 */
export async function withTemporaryTenantRole(run: () => Promise<void>): Promise<void> {
  const appUrl = new URL(d.appDatabaseUrl());
  const given = process.env.TENANT_DATABASE_URL;
  if (process.env.ENFORCE_TENANT_RLS !== "true" || (given && new URL(given).username !== appUrl.username)) return run();
  for (const url of [d.directDatabaseUrl(), appUrl.toString()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const role = `smoke_rt_${randomBytes(5).toString("hex")}`;
  const password = randomBytes(18).toString("hex");
  const quoted = d.quoteIdentifier(role);
  await d.withClient(d.directDatabaseUrl(), async (client: any) => {
    await client.query(`create role ${quoted} login password ${d.quoteLiteral(password)} nosuperuser nobypassrls nocreatedb nocreaterole`);
    await client.query(`grant usage on schema public to ${quoted}`);
    await client.query(`grant select, insert, update, delete on all tables in schema public to ${quoted}`);
    await client.query(`grant usage, select, update on all sequences in schema public to ${quoted}`);
  });
  appUrl.username = role;
  appUrl.password = password;
  process.env.TENANT_DATABASE_URL = appUrl.toString();
  try {
    await run();
  } finally {
    await closePool();
    await d.withClient(d.directDatabaseUrl(), async (client: any) => {
      await client.query(`drop owned by ${quoted}`);
      await client.query(`drop role ${quoted}`);
    });
  }
}
