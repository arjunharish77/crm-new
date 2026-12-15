/**
 * Communications P1 WP-3 (p1-1 Task P1-1.6): the durable nonce store on real PostgreSQL 16.
 *   1. 16 concurrent inserts of the same (keyId, nonce), each on its own connection: exactly one wins.
 *   2. 20 concurrent copies of ONE signed request through the real ping route: exactly one 200,
 *      19 x 404 (the replay refusal comes from the CommServiceNonce primary key, not from memory).
 *   3. The bounded purge removes only expired rows, at most `limit` per run; the expiry is stamped
 *      with the database clock (review M-9).
 *   4. No signing secret, signature or nonce appears in any log line written meanwhile.
 * Needs a local database migrated to 0172 or later (CI: the smoke loop after db:migrate:local).
 * Run: npx tsx scripts/comm-internal-nonce-smoke.ts
 */
import { createRequire } from "module";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { signCommRequest } from "../packages/communication-contracts/src/signature";
import { getPool } from "../src/lib/db/pool";
import { purgeExpiredCommNonces, rememberCommNonce } from "../src/lib/server/comm-internal-nonce";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

const captured: string[] = [];
for (const level of ["log", "warn", "error", "info"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    captured.push(args.map(String).join(" "));
    original(...args);
  };
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const table = await pool.query(`select to_regclass('public."CommServiceNonce"') as t`);
  assert.ok(table.rows[0].t, "CommServiceNonce is missing: migrate to 0172 or later first");

  const run = randomBytes(4).toString("hex");
  const keyA = `smka${run}`;
  const keyB = `smkb${run}`;
  const keyP = `smkp${run}`;
  const secret = `NonceSmokeSecret-${randomBytes(16).toString("hex")}`;
  const dir = mkdtempSync(join(tmpdir(), "comm-nonce-smoke-"));
  try {
    // 1. Direct inserts on separate connections.
    const clients = await Promise.all(
      Array.from({ length: 16 }, async () => {
        const client = new Client({ connectionString: d.appDatabaseUrl() });
        await client.connect();
        return client;
      }),
    );
    const nonce = `n${randomBytes(12).toString("hex")}`;
    const expiresAt = new Date(Date.now() + 5 * 60_000);
    const results = await Promise.all(clients.map(client => rememberCommNonce(keyA, nonce, expiresAt, client)));
    await Promise.all(clients.map(client => client.end()));
    assert.equal(results.filter(Boolean).length, 1, `exactly one concurrent insert may win, got ${results.filter(Boolean).length}`);
    const stored = await pool.query(`select count(*)::int as n from "CommServiceNonce" where "keyId" = $1`, [keyA]);
    assert.equal(stored.rows[0].n, 1);

    // 2. One signed request, 20 concurrent deliveries through the real route.
    const keyFile = join(dir, "crm_comm_signing_keys");
    writeFileSync(keyFile, JSON.stringify({ current: { id: keyB, secret } }));
    chmodSync(keyFile, 0o400);
    process.env.COMM_INTERNAL_API_ENABLED = "true";
    process.env.COMM_SIGNING_KEYS_FILE = keyFile;
    const { POST } = await import("../src/app/api/internal/communications/ping/route");
    const path = "/api/internal/communications/ping";
    const body = JSON.stringify({ contractVersion: 1 });
    const header = signCommRequest({ id: keyB, secret }, { method: "POST", path, body });
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => POST(new Request(`http://web:3000${path}`, { method: "POST", body, headers: { "content-type": "application/json", "x-comm-signature": header } }))),
    );
    const statuses = responses.map(response => response.status).sort();
    assert.deepEqual(statuses, [200, ...Array(19).fill(404)], `expected one 200 and 19 x 404, got ${statuses.join(",")}`);
    const ok = await responses.find(response => response.status === 200)!.json();
    assert.equal(ok.ok, true);
    assert.equal(ok.contractVersion, 1);

    // 3. Bounded purge of expired rows only.
    while ((await purgeExpiredCommNonces(10_000)) > 0) {
      // drain rows that other runs left expired, so the counts below are exact
    }
    for (let i = 0; i < 5; i += 1) await pool.query(`insert into "CommServiceNonce" ("keyId", nonce, "expiresAt") values ($1, $2, now() - interval '1 minute')`, [keyP, `expired${run}${i}xxxxxxxx`]);
    for (let i = 0; i < 3; i += 1) await pool.query(`insert into "CommServiceNonce" ("keyId", nonce, "expiresAt") values ($1, $2, now() + interval '5 minutes')`, [keyP, `fresh${run}${i}xxxxxxxxxx`]);
    assert.equal(await purgeExpiredCommNonces(2), 2, "the purge must stop at its limit");
    assert.equal(await purgeExpiredCommNonces(1_000), 3);
    const left = await pool.query(`select count(*)::int as n from "CommServiceNonce" where "keyId" = $1 and "expiresAt" > now()`, [keyP]);
    assert.equal(left.rows[0].n, 3, "fresh nonces must survive the purge");

    // 3b. Review M-9: the database clock stamps the expiry. A caller (web) clock 10 minutes behind, or
    //     one far ahead, still gives db now + TTL .. db now + 2 x TTL.
    const behind = `behind${run}xxxxxxxxxx`;
    const ahead = `ahead${run}xxxxxxxxxxx`;
    assert.equal(await rememberCommNonce(keyP, behind, new Date(Date.now() - 10 * 60_000)), true);
    assert.equal(await rememberCommNonce(keyP, ahead, new Date(Date.now() + 365 * 86_400_000)), true);
    const stamped = await pool.query<{ nonce: string; ttl: number }>(
      `select nonce, extract(epoch from "expiresAt" - now())::int as ttl from "CommServiceNonce" where "keyId" = $1 and nonce in ($2, $3)`, [keyP, behind, ahead]);
    const ttl = Object.fromEntries(stamped.rows.map(r => [r.nonce, r.ttl]));
    assert.ok(ttl[behind] >= 295 && ttl[behind] <= 300, `a slow web clock must not shorten the nonce (ttl ${ttl[behind]})`);
    assert.ok(ttl[ahead] >= 595 && ttl[ahead] <= 600, `a fast web clock is capped at 2 x TTL (ttl ${ttl[ahead]})`);
    assert.equal(await purgeExpiredCommNonces(1_000), 0, "neither is purged now");

    // 4. Logs.
    const logs = captured.join("\n");
    assert.ok(logs.includes("comm_internal.refused"), "the 19 replays should have been logged as refusals");
    for (const forbidden of [secret, header.split("v1=")[1], header.split(",n=")[1].split(",")[0], nonce]) assert.ok(!logs.includes(forbidden), "a secret, signature or nonce reached a log line");

    console.log("comm internal nonce smoke: 5 checks passed (1/16 concurrent inserts won; 1x200 + 19x404 through the route; purge bounded; expiry stamped by the database clock; logs clean)");
  } finally {
    await pool.query(`delete from "CommServiceNonce" where "keyId" in ($1, $2, $3)`, [keyA, keyB, keyP]).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    await pool.end();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
