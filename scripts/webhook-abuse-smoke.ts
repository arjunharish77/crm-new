/**
 * Local-only real-database and Redis check of the signed addresses that other systems send to (audit of January 2027,
 * ATK-09 and ATK-10): inbound leads, inbound case messages and the signed call updates.
 *   - the exact repeat of a signed request makes nothing new, one after the other and two at the same moment; the answer
 *     is the one a sender with a lost answer needs: done, with the record that was made;
 *   - a request that failed can be sent again as it is, and so can one whose process died on the way;
 *   - one idempotency key makes one lead, also at the same moment; after a refusal or a failure the key can be used again;
 *   - a body over 256 KB is refused; a case message that carries files is still taken, a wrong one of that size isn't;
 *   - wrong requests use up the limit of their connection and never that of the real sender.
 * Every check is made, also after one that fails. Temporary workspaces, removed afterwards.
 * Run: tsx scripts/webhook-abuse-smoke.ts
 */
import { createHash, createHmac, randomInt, randomUUID } from "crypto";
import { rm } from "fs/promises";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import { retryInboundWebhookEvent } from "../src/lib/server/inbound-webhooks";
import { resolveLocalStoragePath } from "../src/lib/storage/file-storage";
import { POST as leadsRoute } from "../src/app/api/integrations/inbound/leads/[tenantId]/route";
import { POST as casesRoute } from "../src/app/api/integrations/inbound/case-messages/[tenantId]/route";
import { POST as callsRoute } from "../src/app/api/integrations/telephony/webhook/route";
import { localPool, mcpFixtures } from "./lib/mcp-smoke";
import { withTemporaryTenantRole } from "./lib/temporary-tenant-role";

const SECRET = "webhook-abuse-check";
type Sent = { body: string; timestamp?: string; key?: string; secret?: string; address?: string };

async function main() {
  const pool = localPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0, part = "";
  const failures: string[] = [];
  const check = (value: unknown, label: string, seen?: unknown) => { checks += 1; if (!value) failures.push(`${part}: ${label}${seen === undefined ? "" : ` (${JSON.stringify(seen)?.slice(0, 300)})`}`); };
  const same = (actual: unknown, expected: unknown, label: string) => check(JSON.stringify(actual) === JSON.stringify(expected), label, actual);
  const section = async (name: string, work: () => Promise<void>) => { part = name; try { await work(); } catch (error) { failures.push(`${name}: stopped with ${error instanceof Error ? `${error.message} ${error.stack?.split("\n")[1] ?? ""}` : String(error)}`); } };
  const make = mcpFixtures((sql, args) => pool.query(sql, args));
  const anAddress = () => `198.51.${randomInt(256)}.${randomInt(1, 255)}`;
  const now = (back = 0) => String(Math.floor(Date.now() / 1000) - back);

  const post = async (kind: "leads" | "case-messages" | "calls", tenantId: string, { body, timestamp = now(), key, secret = SECRET, address = anAddress() }: Sent) => {
    const url = kind === "calls" ? "http://localhost/api/integrations/telephony/webhook" : `http://localhost/api/integrations/inbound/${kind}/${tenantId}`;
    const request = new Request(url, { method: "POST", body, headers: {
      "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), "x-forwarded-for": address, "x-webhook-timestamp": timestamp,
      "x-webhook-signature": createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex"), ...(key ? { "x-idempotency-key": key } : {}),
    } });
    const params = { params: Promise.resolve({ tenantId }) };
    const answer = kind === "calls" ? await callsRoute(request) : await (kind === "leads" ? leadsRoute : casesRoute)(request, params);
    return { status: answer.status, body: await answer.json().catch(() => null), retryAfter: answer.headers.get("retry-after") };
  };

  try {
    const tenantId = await make.workspace("Webhook check"), admin = await make.admin(tenantId), empty = await make.workspace("Webhook check, nobody in it");
    for (const id of [tenantId, empty]) {
      for (const key of ["DATA_PLATFORM", "SERVICE_DESK", "TELEPHONY"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED')`, [randomUUID(), id, key]);
      await q(`insert into "IntegrationSetting" (id, "tenantId", type, config, "isActive", "updatedAt") values ($1, $2, 'INBOUND_WEBHOOK', $3, true, now())`, [randomUUID(), id, { currentSecret: SECRET }]);
    }
    await q(`insert into "IntegrationSetting" (id, "tenantId", type, config, "isActive", "updatedAt") values ($1, $2, 'TELEPHONY', $3, true, now())`, [randomUUID(), tenantId, { provider: "custom", webhookSecret: SECRET }]);
    const leads = async (name: string, id = tenantId) => Number((await q(`select count(*)::int as n from "Lead" where "tenantId" = $1 and name = $2`, [id, name]))[0].n);
    const cases = async (subject: string) => Number((await q(`select count(*)::int as n from "Case" where "tenantId" = $1 and subject = $2`, [tenantId, subject]))[0].n);
    const captures = async (leadId: string) => Number((await q(`select count(*)::int as n from "CaptureEvent" where "leadId" = $1`, [leadId]))[0].n);
    const event = async (key: string, id = tenantId) => (await q(`select * from "InboundWebhookEvent" where "tenantId" = $1 and "idempotencyKey" = $2`, [id, key]))[0];
    const switchModule = (key: string, status: string) => q(`update "TenantModuleEntitlement" set status = $3 where "tenantId" = $1 and "moduleKey" = $2`, [tenantId, key, status]);
    let phone = 9800020000;
    const person = (name: string) => JSON.stringify({ name, phone: String((phone += 1)) });

    await section("A lead sent twice", async () => {
      const sent = { body: person("Repeat"), timestamp: now() };
      const first = await post("leads", tenantId, sent), again = await post("leads", tenantId, sent);
      check(first.status === 200 && first.body?.id, "the first one is taken", first);
      same([again.status, again.body], [200, { duplicate: true, leadId: first.body?.id }], "the repeat is answered as done, with the lead");
      same([await leads("Repeat"), await captures(first.body.id)], [1, 1], "it made nothing new, on the lead's timeline either");
      const later = await post("leads", tenantId, { ...sent, timestamp: String(Number(sent.timestamp) - 1) });
      check(later.status === 200 && !later.body?.duplicate && (await captures(first.body.id)) === 2, "the same lead signed again is a new request", later);
      same((await post("leads", empty, { ...sent, body: person("Repeat") })).status, 400, "another workspace is apart");
    });

    await section("Two at the same moment", async () => {
      const sent = { body: person("Twin"), timestamp: now() };
      const answers = await Promise.all([1, 2, 3, 4].map(() => post("leads", tenantId, sent)));
      same([await leads("Twin"), answers.filter((answer) => answer.status === 200 && !answer.body.duplicate).length], [1, 1], "one of four makes the lead");
      check(answers.every((answer) => answer.status === 200 || (answer.status === 503 && answer.retryAfter === "5")), "the others hear that it is done, or to come again", answers.map((answer) => answer.status));
      check((await post("leads", tenantId, sent)).body?.duplicate, "coming again they hear that it is done");
    });

    await section("A failed try", async () => {
      const sent = { body: person("Second try"), timestamp: now() };
      await switchModule("DATA_PLATFORM", "SUSPENDED");
      const refused = await post("leads", tenantId, sent);
      await switchModule("DATA_PLATFORM", "ENABLED");
      const again = await post("leads", tenantId, sent);
      check(refused.status === 403 && again.status === 200 && !again.body?.duplicate && (await leads("Second try")) === 1, "the same request is taken once the fault is gone", [refused, again]);
      const wrong = { body: JSON.stringify({ phone: "9800029999" }), timestamp: now() };
      same([(await post("leads", tenantId, wrong)).status, (await post("leads", tenantId, wrong)).status], [400, 400], "a request without a name hears each time what is wrong");
      same([(await post("leads", tenantId, { body: "{" })).status], [400], "a text that isn't JSON is refused");

      const died = { body: person("Died"), timestamp: now() };
      const nonce = createHash("sha256").update(["inbound", tenantId, died.timestamp, died.body].join("\n")).digest("hex");
      await q(`insert into "TelephonyWebhookNonce" (id, "tenantId", provider, nonce) values ($1, $2, 'inbound', $3)`, [`open:${randomUUID()}`, tenantId, nonce]);
      const held = await post("leads", tenantId, died);
      same([held.status, held.retryAfter, await leads("Died")], [503, "5", 0], "while another one works on it, it is to come again");
      await q(`update "TelephonyWebhookNonce" set "createdAt" = now() - interval '3 minutes' where nonce = $1`, [nonce]);
      const taken = await post("leads", tenantId, died);
      check(taken.status === 200 && !taken.body?.duplicate && (await leads("Died")) === 1, "one that was left unfinished is done by the repeat", taken);
    });

    await section("The idempotency key", async () => {
      const key = randomUUID(), body = person("Keyed");
      const answers = await Promise.all([1, 2, 3, 4].map((back) => post("leads", tenantId, { body, key, timestamp: now(back) })));
      same([await leads("Keyed"), answers.filter((answer) => answer.status === 200 && !answer.body.duplicate).length], [1, 1], "four requests with one key at the same moment make one lead");
      check(answers.every((answer) => [200, 503].includes(answer.status)), "none of them is a fault", answers);
      const done = await event(key);
      const later = await post("leads", tenantId, { body, key });
      same([done?.status, later.body], ["ACCEPTED", { duplicate: true, leadId: done?.leadId }], "a later one with the key is answered with the lead");
      check((await captures(done.leadId)) === 1, "and adds nothing to it");

      const fixed = randomUUID();
      same((await post("leads", tenantId, { body: JSON.stringify({ phone: "9800028888" }), key: fixed })).status, 400, "a wrong body is refused");
      same((await event(fixed))?.status, "REJECTED", "and noted");
      const right = await post("leads", tenantId, { body: person("Put right"), key: fixed });
      check(right.status === 200 && !right.body?.duplicate && (await event(fixed))?.status === "ACCEPTED", "the corrected body with the same key is taken", right);

      const failed = randomUUID(), waiting = { body: person("Nobody yet"), key: failed, timestamp: now() };
      same([(await post("leads", empty, waiting)).status, (await event(failed, empty))?.status], [400, "FAILED"], "a failure is noted");
      const owner = await make.admin(empty);
      const after = await post("leads", empty, waiting);
      check(after.status === 200 && !after.body?.duplicate && (await event(failed, empty))?.leadId === after.body.id, "the same request and key work once the cause is gone", after);
      const button = randomUUID();
      await q(`insert into "InboundWebhookEvent" (id, "tenantId", "idempotencyKey", status, payload, "errorMessage") values ($1, $2, $3, 'FAILED', $4, 'x')`, [button, empty, `k-${button}`, JSON.parse(person("Button"))]);
      const pressed = await runInWorkspace(empty, () => retryInboundWebhookEvent({ ...owner, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } } } as any, button));
      const sender = await post("leads", empty, { body: person("Button"), key: `k-${button}` });
      same([pressed.leadId !== null, sender.body], [true, { duplicate: true, leadId: pressed.leadId }], "after the Retry button the sender's own next try makes no second lead");
    });

    await section("Case messages", async () => {
      const message = (subject: string, more: Record<string, unknown> = {}) => JSON.stringify({ channel: "EMAIL", fromAddress: `${randomUUID()}@test.invalid`, subject, body: "Hello", ...more });
      const sent = { body: message("Case repeat"), timestamp: now() };
      const first = await post("case-messages", tenantId, sent), again = await post("case-messages", tenantId, sent);
      same([first.status, first.body?.status, again.status, again.body], [200, "ROUTED", 200, { status: "DUPLICATE", caseId: first.body?.caseId }], "the repeat is answered with the case");
      const comments = await q(`select 1 from "CaseComment" where "caseId" = $1`, [first.body.caseId]);
      same([await cases("Case repeat"), comments.length], [1, 0], "and adds no case and no comment");
      const twin = { body: message("Case twin"), timestamp: now() };
      await Promise.all([1, 2, 3].map(() => post("case-messages", tenantId, twin)));
      same(await cases("Case twin"), 1, "three at the same moment make one case");
      const off = { body: message("Desk off"), timestamp: now() };
      await switchModule("SERVICE_DESK", "SUSPENDED");
      const refused = await post("case-messages", tenantId, off);
      await switchModule("SERVICE_DESK", "ENABLED");
      same([refused.body?.status, (await post("case-messages", tenantId, off)).body?.status], ["REJECTED", "ROUTED"], "one that came while the module was off can be sent again");

      const file = { filename: "scan.txt", contentType: "text/plain", base64: Buffer.alloc(300 * 1024, "a").toString("base64") };
      const large = await post("case-messages", tenantId, { body: message("With a file", { attachments: [file] }) });
      const kept = await q(`select "byteSize" from "CaseAttachment" where "caseId" = $1`, [large.body?.caseId]);
      same([large.status, large.body?.status, kept.map((row) => Number(row.byteSize))], [200, "ROUTED", [300 * 1024]], "a message of 400 KB with a file is taken");
      const wrong = await post("case-messages", tenantId, { body: message("Wrong file", { attachments: [file] }), secret: "another" });
      const old = await post("case-messages", tenantId, { body: message("Old file", { attachments: [file] }), timestamp: now(900) });
      same([wrong.status, old.status, await cases("Wrong file")], [403, 413, 0], "one with a wrong signature isn't; one with an old time isn't even read");
      const address = anAddress(), statuses: number[] = [];
      for (let index = 0; index < 11; index++) statuses.push((await post("case-messages", tenantId, { body: message("Wrong file", { attachments: [file] }), secret: "another", address })).status);
      same([statuses.filter((status) => status === 403).length, statuses[10]], [10, 429], "ten large wrong ones a minute, then no more from there");
    });

    await section("Call updates", async () => {
      const callId = randomUUID(), sent = { body: JSON.stringify({ tenantId, provider: "custom", callId, direction: "INBOUND", fromNumber: "+919800030001", toNumber: "+918000000000", status: "completed", durationSeconds: 20 }), timestamp: now() };
      const first = await post("calls", tenantId, sent);
      const before = await q(`select * from "TelephonyCallLog" where "tenantId" = $1`, [tenantId]);
      const again = await post("calls", tenantId, sent);
      same([first.status, again.status, again.body], [200, 200, { id: first.body?.id, status: "completed", deduped: true }], "the repeat is answered with the call");
      same(await q(`select * from "TelephonyCallLog" where "tenantId" = $1`, [tenantId]), before, "and changes nothing on it");
      const other = JSON.stringify({ tenantId, provider: "custom", callId, direction: "INBOUND", fromNumber: "+919800030001", toNumber: "+918000000000", status: "completed", durationSeconds: 21 });
      check((await post("calls", tenantId, { body: other })).status === 200, "a new update of the call is taken");
    });

    await section("Size", async () => {
      const big = JSON.stringify({ name: "Big", phone: "9800027777", notes: "n".repeat(260 * 1024) });
      same([(await post("leads", tenantId, { body: big })).status, await leads("Big")], [413, 0], "a lead over 256 KB is refused");
    });

    await section("Limits", async () => {
      const address = anAddress(), body = person("Real sender");
      const statuses: number[] = [];
      for (let round = 0; round < 12; round++) statuses.push(...(await Promise.all(Array.from({ length: 50 }, () => post("leads", tenantId, { body, secret: "another", address })))).map((answer) => answer.status));
      check(statuses.every((status) => status === 403), "600 wrong requests are refused one by one", statuses.filter((status) => status !== 403).slice(0, 5));
      const stopped = await post("leads", tenantId, { body, secret: "another", address });
      check(stopped.status === 429 && Number(stopped.retryAfter) > 0, "the next one from there has to wait", stopped);
      same((await post("leads", tenantId, { body })).status, 200, "the real sender gets through");
    });
  } finally {
    const files = await q(`select "storageKey" from "FileObject" where "tenantId" = any($1)`, [make.tenants]).catch(() => []);
    for (const { storageKey } of files) await rm(resolveLocalStoragePath(storageKey), { force: true }).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = any($1)`, [make.tenants]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1)`, [make.tenants]).catch(() => undefined);
  }
  if (failures.length) { console.error(`webhook-abuse-smoke: ${failures.length} of ${checks} checks failed\n- ${failures.join("\n- ")}`); process.exit(1); }
  console.log(`webhook-abuse-smoke: ${checks} checks passed`);
}
withTemporaryTenantRole(main).then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
