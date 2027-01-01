/**
 * Local-only real-database check of `once` of route() (src/lib/server/route-once.ts): a request sent again with the same
 * Idempotency-Key gets the first answer, two at the same moment do the work once, a failure frees the key, and a key belongs to one person.
 * Run: tsx scripts/route-once-smoke.ts
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { createRequire } from "module";
import { getPool } from "../src/lib/db/pool";
import { route } from "../src/lib/server/route";
import { UserError } from "../src/lib/user-error";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const ids = [randomUUID(), randomUUID()], people = ids.map((tenantId) => ({ id: randomUUID(), tenantId }));
let checks = 0;
const same = (got: unknown, want: unknown, what: string) => { assert.deepEqual(got, want, what); checks += 1; };

async function main() {
  await d.withClient(d.directDatabaseUrl(), check);
  await getPool().end();
  console.log(`route-once-smoke: ${checks} checks passed`);
}

async function check(client: { query: (sql: string, values?: unknown[]) => Promise<unknown> }) {
  try {
    for (const id of ids) await client.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Once check', now())`, [id]);
    let done = 0, fails = false;
    const post = route(
      { guard: async (request) => people[Number(request.headers.get("x-person"))], workspace: true, body: "json", once: "ONCE_CHECK", failed: "It didn't work" },
      async ({ body }) => { await new Promise((next) => setTimeout(next, 150)); if (fails) throw new UserError("NO", "Not now."); done += 1; return { nr: done, body }; });
    const send = async (key: string, body: unknown, person = 0) => {
      const answer = await post(new Request("http://localhost/api/once", { method: "POST", headers: { "x-person": String(person), "idempotency-key": key }, body: JSON.stringify(body) }));
      return [answer.status, await answer.json()] as const;
    };

    same(await send("a", { x: 1 }), [200, { nr: 1, body: { x: 1 } }], "the first time the work is done");
    same(await send("a", { x: 1 }), [200, { nr: 1, body: { x: 1 } }], "the second time the first answer comes back");
    same((await send("a", { x: 2 }))[0], 409, "the same key for something else is refused");
    same((await send("a", { x: 1 }, 1))[1].nr, 2, "the same key of somebody else is another one");

    const both = await Promise.all([send("b", {}), send("b", {})]);
    same([both.map(([status]) => status).sort(), done], [[200, 409], 3], "two at the same moment: one does the work, one is told to wait");
    same((await send("b", {}))[1].nr, 3, "and gets the answer afterwards");

    fails = true;
    same((await send("c", {}))[0], 400, "a refusal is answered as one");
    fails = false;
    same((await send("c", {}))[1].nr, 4, "and doesn't use up the key");

    const claim = (age: string) => client.query(`update "RequestIdempotencyKey" set "responseSnapshot" = '{"state":"WORKING"}', "createdAt" = now() - $2::interval where "tenantId" = $1 and "idempotencyKey" = 'c'`, [ids[0], age]);
    await claim("1 minute");
    same((await send("c", {}))[0], 409, "work that began a minute ago is waited for");
    await claim("6 minutes");
    same((await send("c", {}))[1].nr, 5, "work that was cut off is taken over after five minutes");
  } finally {
    await client.query(`delete from "RequestIdempotencyKey" where "tenantId" = any($1)`, [ids]);
    await client.query(`delete from "Tenant" where id = any($1)`, [ids]);
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
