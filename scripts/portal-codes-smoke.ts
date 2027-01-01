/**
 * Local-only check of the codes of a portal on a real database and a real Redis (audit of January 2027, AUTH-19, AUTH-24
 * and ATK-06): 15 wrong codes a day for one address, also when many come at once; the browser that proved the address
 * before; limits apart for pictures and signing in; where paid codes may go, and their budget. Everything goes
 * through the real routes. One temporary workspace, removed afterwards; nothing is sent. Run: npx tsx scripts/portal-codes-smoke.ts
 */
import { createRequire } from "module";
import { randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { newId } from "../src/lib/portals/blocks";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { forgetPortalHosts } from "../src/lib/server/portals/hosts";
import * as store from "../src/lib/server/portals/store";
import { POST as askRoute } from "../src/app/api/portal/sign-in/code/route";
import { POST as checkRoute } from "../src/app/api/portal/sign-in/check/route";
import { POST as finishRoute } from "../src/app/api/portal/sign-in/finish/route";
import { GET as assetRoute } from "../src/app/api/portal/assets/[assetId]/route";
import { GET as listRoute } from "../src/app/api/portal/programmes/route";

process.env.TENANT_CUSTOM_DOMAINS_ENABLED = "true";
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const STOPPED = "Too many wrong codes were typed for this email address or phone number. Please try again tomorrow.";

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  assert.ok(process.env.REDIS_URL, "Redis required: wrong codes are counted there");
  process.env.JWT_SECRET ||= randomBytes(32).toString("hex");
  const { Client } = require("pg"), direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const { tenantId, userId } = await createTenantWithAdmin({ name: `Portal codes ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `pc.${randomUUID().slice(0, 8)}@check.invalid`, adminPassword: `Aa1!${randomUUID()}` });
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  try {
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'PORTALS', 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), tenantId]);
    const [{ roleId }] = await q(`select "roleId" from "User" where id = $1`, [userId]);
    const admin = <T>(work: (user: any) => Promise<T>) => runWithTenantContext({ tenantId, userId, roleId }, async () => work(await getCurrentUserById(userId)));
    const portal = async (host: string) => {
      const { id } = await admin((user) => store.createPortal(user, { name: "Requests", packKey: "request" })), now = await admin((user) => store.getPortal(user, id)), document = structuredClone(now.portal.draft) as any;
      const privacy = document.pages.find((page: any) => page.path === "privacy"); privacy.sections = [{ id: newId(), type: "section", props: { width: "narrow" }, children: [{ id: newId(), type: "text", props: { html: "<p>We keep what you send for two years.</p>" } }] }];
      await admin((user) => store.saveDraft(user, id, { document, baseRevision: now.portal.draftRevision })); await admin((user) => store.publishPortal(user, id, { to: "LIVE" }));
      const settings = (await admin((user) => store.getPortal(user, id))).portal.settings as any;
      await admin((user) => store.changePortal(user, id, { settings: { ...settings, signIn: { ...settings.signIn, mode: "EITHER", phoneChannel: "SMS" } } }));
      await q(`insert into "PortalDomain" (id, "tenantId", "portalId", environment, hostname, token, status, "isMain") values ($1, $2, $3, 'LIVE', $4, $5, 'CONNECTED', true)`, [randomUUID(), tenantId, id, host, randomUUID()]);
      return host;
    };
    const mark = randomUUID().slice(0, 8), here = await portal(`one-${mark}.localhost`), there = await portal(`two-${mark}.localhost`);
    forgetPortalHosts();

    type Browser = { host: string; ip: string; cookies: Map<string, string> };
    let visits = 0;
    const net = randomBytes(2).toString("hex"), browser = (host = here, ip = `2001:db8:${net}:${(visits += 1).toString(16)}::1`): Browser => ({ host, ip, cookies: new Map() });
    const call = async (who: Browser, route: (request: Request, context: any) => Promise<Response>, body?: unknown, params: Record<string, string> = {}) => {
      const response = await route(new Request(`http://${who.host}/api/portal/x`, { method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body), headers: { host: who.host, "x-forwarded-for": who.ip, "x-real-ip": who.ip, cookie: [...who.cookies].map(([name, value]) => `${name}=${value}`).join("; ") } }), { params: Promise.resolve(params) });
      for (const cookie of response.headers.getSetCookie()) { const [pair] = cookie.split(";"), at = pair.indexOf("="); if (/max-age=0/i.test(cookie)) who.cookies.delete(pair.slice(0, at)); else who.cookies.set(pair.slice(0, at), pair.slice(at + 1)); }
      return { status: response.status, body: (response.headers.get("content-type") ?? "").includes("json") ? await response.json() : null, cookies: response.headers.getSetCookie() };
    };
    const codeFor = async (email: string) => /code is (\d{6})/.exec((await q(`select body from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2 and "sourceType" = 'PORTAL_CODE' order by "createdAt" desc limit 1`, [tenantId, email]))[0]?.body ?? "")?.[1] ?? "";
    const wrongOf = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");
    const ask = async (who: Browser, email: string) => { const asked = await call(who, askRoute, { email }); assert.equal(asked.status, 200, JSON.stringify(asked.body)); return codeFor(email); };
    const type = (who: Browser, code: string) => call(who, checkRoute, { code });

    // ---- Somebody with an account, and the browser that proved the address
    const known = `known.${mark}@example.com`, unknown = `unknown.${mark}@example.com`, home = browser();
    const right = await type(home, await ask(home, known));
    equal(right.body, { next: "SIGN_UP" }, "the answer to a right code is as it was");
    equal((await call(home, finishRoute, { name: "Nila New", phone: "+91 98000 00101", consent: true })).status, 201, "and there is an account");
    const cookie = right.cookies.find((entry) => entry.startsWith("__Host-portal_known="))!;
    equal([/HttpOnly/i.test(cookie), /Secure/i.test(cookie), cookie.includes("known.") || cookie.includes(mark)], [true, true, false], "the browser keeps a mark that no script can read and that names nobody");

    // ---- Many at once: 10 codes, each in its own browser on its own network, and five tries with each at the same moment
    const attack = async (email: string) => {
      const spare = browser(), spareCode = await ask(spare, email), many: Array<[Browser, string]> = [];
      for (let n = 0; n < 10; n += 1) { const who = browser(); many.push([who, await ask(who, email)]); }
      const answers = await Promise.all(many.flatMap(([who, code]) => Array.from({ length: 5 }, () => type({ ...who, cookies: new Map(who.cookies) }, wrongOf(code)))));
      // Of the 15 that were compared, the last one is told that it is over for today.
      const compared = answers.filter(({ body }) => ["CODE_WRONG", "CODE_ENDED"].includes(body.code)).length;
      equal([answers.length, compared, answers.filter(({ body, status }) => status === 429 && body.code === "TOO_MANY_WRONG" && body.message === STOPPED).length], [50, 14, 36], "of fifty wrong codes at the same moment 15 were compared");
      const afterwards = await type(spare, spareCode), another = await call(browser(), askRoute, { email });
      equal([afterwards.status, afterwards.body.code, afterwards.body.message], [429, "TOO_MANY_WRONG", STOPPED], "the right code, never tried, is refused in the same words");
      equal([another.status, another.body.code, another.body.message], [429, "TOO_MANY_WRONG", STOPPED], "and no new one goes out");
      const plain = ({ status, body, cookies }: Awaited<ReturnType<typeof type>>) => ({ status, body: { ...body, retryAfter: 0 }, cookies });
      return [afterwards, another].map(plain);
    };
    equal(await attack(known), await attack(unknown), "whoever asks can't tell a known address from an unknown one");

    // ---- What the stranger can't take away
    home.cookies.delete("__Host-portal_session"); home.ip = browser().ip;
    const homeCode = await ask(home, known);
    equal((await type(home, homeCode)).body.account?.email, known, "the browser that proved the address before still signs in");
    for (let n = 0; n < 3; n += 1) { home.ip = browser().ip; const code = await ask(home, known); for (let turn = 0; turn < 5; turn += 1) await type(home, wrongOf(code)); }
    equal((await call(home, askRoute, { email: known })).body.code, "TOO_MANY_WRONG", "but has 15 wrong ones itself and not more");
    const other = browser(there);
    equal((await type(other, await ask(other, known))).body, { next: "SIGN_UP" }, "another portal isn't touched");
    const copied = browser(); copied.cookies.set("__Host-portal_known", `${"a".repeat(22)}${"b".repeat(43)}`);
    equal((await call(copied, askRoute, { email: known })).body.code, "TOO_MANY_WRONG", "a made-up mark is none");

    // ---- A page with many pictures
    const college = browser();
    for (let n = 0; n < 80; n += 1) { await call(college, assetRoute, undefined, { assetId: randomUUID() }); await call(college, listRoute); }
    equal((await call(college, askRoute, { email: `pictures.${mark}@example.com` })).status, 200, "80 pictures and 80 lists leave signing in alone");

    // ---- Codes that cost money. The provider isn't there, so nothing goes out.
    await q(`insert into "CommunicationProviderConfig" (id, "tenantId", channel, "providerType", name, config, "isActive", "updatedAt") values ($1, $2, 'SMS', 'GENERIC_HTTP', 'Nowhere', '{"endpointUrl":"http://127.0.0.1:1/"}', true, now())`, [randomUUID(), tenantId]);
    const phone = (n: number) => call(browser(), askRoute, { phone: `+91 98000 ${String(n).padStart(5, "0")}` });
    const abroad = await call(browser(), askRoute, { phone: "+1 415 555 2671" });
    equal([abroad.status, abroad.body.code, abroad.body.message], [400, "OTHER_COUNTRY", "We can only send codes to phone numbers in India. Use your email address instead."], "not to another country");
    const texts = await Promise.all(Array.from({ length: 65 }, (_, n) => phone(n)));
    equal([texts.filter(({ body }) => body.code === "NOT_SENT").length, texts.filter(({ status, body }) => status === 429 && body.message === "We can't send any more codes by SMS or WhatsApp at the moment. Use your email address instead.").length], [60, 5], "60 an hour for the workspace, also when they come at once");
    const told = await q(`select "userId", category, title, message, data from "Notification" where "tenantId" = $1 and data->>'type' = 'codes.paid-limit'`, [tenantId]);
    equal(told.map((entry) => [entry.userId, entry.category]), [[userId, "SECURITY"]], "the admin hears of it once"); equal(/98000|@/.test(JSON.stringify(told)), false, "without anybody's number or address");
    equal((await call(browser(), askRoute, { email: `mail.${mark}@example.com` })).status, 200, "codes by email go on");
    await q(`insert into "PublicEntrySettings" ("tenantId", "codeCountries") values ($1, '{US}') on conflict ("tenantId") do update set "codeCountries" = excluded."codeCountries"`, [tenantId]);
    equal((await call(browser(), askRoute, { phone: "+1 415 555 2671" })).body.code, "TOO_MANY", "a country that an admin added is asked for next, and the budget is the same one");

    console.log(`portal-codes-smoke: ${checks} checks passed`);
  } finally {
    process.env.ENFORCE_TENANT_RLS = "false";
    const tables = (await q(`select table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and table_type = 'BASE TABLE'`)).map((row) => row.table_name as string);
    for (const table of ["UserSession", "PasswordHistory"]) await q(`delete from "${table}" where "userId" in (select id from "User" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    for (let pass = 0; pass < 8; pass += 1) for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]).catch(() => undefined);
    await direct.end();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
