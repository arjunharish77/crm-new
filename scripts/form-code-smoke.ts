/**
 * Local-only real-database check of what holds a flood of entries back on public forms and on the enquiry form of a portal
 * (audit of January 2027, ATK-03 and ATK-05): the code before an entry, a flood, the hourly ceiling, the steps of a
 * visit, housekeeping and a privacy delete. Needs Redis (REDIS_URL). Temporary tenants; nothing is sent.
 * Run: tsx scripts/form-code-smoke.ts
 */
import { createRequire } from "module";
import { randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { FORM_CODE_FIELD } from "../src/lib/forms/code-protocol";
import { formSchema } from "../src/lib/portals/forms";
import { readPortalSettings } from "../src/lib/portals/settings";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import { createFormForTenant, recordFormProgressEvent, sendPublicFormCode, submitPublicForm, updateFormForTenant } from "../src/lib/repositories/forms-postgres";
import { runPrivacyDeleteForLead } from "../src/lib/repositories/privacy-postgres";
import { FLOOD } from "../src/lib/server/entry-flood";
import { runHousekeeping } from "../src/lib/server/housekeeping";
import { sendEnquiry, sendEnquiryCode } from "../src/lib/server/portals/enquiry";
import { hasMark } from "../src/lib/server/rate-limit";
import { codeCountryRefusal } from "../src/lib/server/visitor-codes/paid-codes";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  assert.ok(process.env.REDIS_URL, "Redis required: a flood is counted there");
  process.env.JWT_SECRET ||= randomBytes(32).toString("hex");
  const { Client } = require("pg"), direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (a: unknown, b: unknown, label: string) => { assert.deepEqual(a, b, label); checks++; };
  const refused = async (work: Promise<unknown>, want: { status?: number; code?: string; says?: RegExp }, label: string) => {
    let caught: any = null;
    await assert.rejects(work, (error: any) => { caught = error; if (want.status) assert.equal(error.status, want.status, `${label}: ${error.message}`); if (want.code) assert.equal(error.code, want.code, `${label}: ${error.message}`); if (want.says) assert.match(`${error.message} ${error.userMessage ?? ""}`, want.says, label); return true; }, label); checks++;
    return caught;
  };
  const tenants = [randomUUID(), randomUUID()], [tenantId, otherId] = tenants;
  let visits = 0;
  // Each visitor comes from somewhere else, unless a check is about just that.
  const ip = () => `2001:db8:${(visits += 1).toString(16)}:${randomBytes(2).toString("hex")}::1`;
  try {
    const admins: Record<string, any> = {};
    for (const id of tenants) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Form code check', now())`, [id]);
      const roleId = randomUUID(), userId = randomUUID(), permissions = { recordAccess: "ALL", modules: { admin: "full" } };
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', $3, now())`, [roleId, id, JSON.stringify(permissions)]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Asha Admin', 'x', $4, 'ACTIVE', now())`, [userId, id, `${userId.slice(0, 8)}@check.invalid`, roleId]);
      admins[id] = { id: userId, tenantId: id, isTenantAdmin: true, role: { permissions } };
    }
    const admin = admins[tenantId], as = <T>(id: string, work: () => Promise<T>) => runInWorkspace(id, work);
    const EMAIL = { id: "email", type: "EMAIL", label: "Email", mapping: "lead.email" }, PHONE = { id: "phone", type: "PHONE", label: "Phone", mapping: "lead.phone" }, NAME = { id: "name", type: "TEXT", label: "Name", mapping: "lead.name" };
    const newForm = async (config: object, owner = tenantId) => { const form: any = await as(owner, () => createFormForTenant(admins[owner], { name: "Admissions" })); await as(owner, () => updateFormForTenant(admins[owner], form.id, { config: { fields: [NAME, EMAIL, PHONE], ...config } })); return form.id as string; };
    const mail = (name = "visitor") => `${name}.${randomUUID().slice(0, 8)}@check.invalid`;
    const send = (form: string, address: string, more: object = {}, from = ip(), owner = tenantId) => as(owner, () => submitPublicForm(form, { "lead.name": "Nila New", "lead.email": address, ...more }, { ip: from })) as Promise<{ leadId: string | null }>;
    const ask = async (form: string, address: string, owner = tenantId) => (await as(owner, () => sendPublicFormCode(form, { way: "EMAIL", answers: { "lead.name": "Nila New", "lead.email": address } }, { ip: ip() }))).challenge;
    const codeFor = async (address: string, owner = tenantId) => /code is (\d{6})/.exec((await q(`select body from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2 and "sourceType" = 'PORTAL_CODE' order by "createdAt" desc limit 1`, [owner, address.toLowerCase()]))[0]?.body ?? "")?.[1] ?? "";
    const withCode = (challenge: string, code: string) => ({ [FORM_CODE_FIELD]: { challenge, code } });
    const count = async (table: string, where = "true", args: unknown[] = []) => (await q(`select count(*)::int as n from "${table}" where "tenantId" = $1 and ${where}`, [tenantId, ...args]))[0].n as number;
    const wrongOf = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

    // ---- Off: as it always was
    const quiet = await newForm({});
    const plain = await send(quiet, mail());
    same((await q(`select "provenBy" from "FormSubmission" where "leadId" = $1`, [plain.leadId])).map((row) => row.provenBy), [null], "a form set to Off takes an entry without a code, as not proven");
    await refused(ask(quiet, mail()), { status: 409, code: "CODE_NOT_NEEDED" }, "and sends no codes");

    // ---- Always
    const strict = await newForm({ codeCheck: { mode: "ALWAYS", ways: [] } }), typed = `Nila.${randomUUID().slice(0, 6)}@Check.invalid`, address = typed.toLowerCase(), before = await count("Lead");
    const needs = await refused(send(strict, typed), { status: 428, code: "CODE_NEEDED" }, "an entry without a code is refused");
    same([needs.extra.ways, await count("Lead"), await count("FormSubmission", `"formId" = $2`, [strict])], [[{ way: "EMAIL", to: address }], before, 0], "nothing is kept of it, and the answer says where a code can go");
    const challenge = await ask(strict, typed), code = await codeFor(address), row = (await q(`select * from "VisitorCode" where "tenantId" = $1`, [tenantId]))[0];
    check(/^\d{6}$/.test(code) && row.scope === "FORM" && row.scopeId === strict && !JSON.stringify(row).includes(code) && !JSON.stringify(row).includes(challenge), "the code went to that address, and the database holds neither it nor the browser's half");
    await refused(send(strict, typed, withCode(challenge, wrongOf(code))), { code: "CODE_WRONG", says: /4 more times/ }, "a wrong code");
    await refused(send(strict, mail("other"), withCode(challenge, code)), { code: "CODE_ENDED" }, "a code proves only the address it went to");
    const both = await Promise.allSettled([1, 2, 3].map(() => send(strict, typed, withCode(challenge, code)))), through = both.filter((entry) => entry.status === "fulfilled") as PromiseFulfilledResult<{ leadId: string }>[];
    same(through.length, 1, "one code is good for one entry, also when three come at once");
    const made = (await q(`select l.email, s."provenBy", s.data::text as data from "Lead" l join "FormSubmission" s on s."leadId" = l.id where l.id = $1`, [through[0].value.leadId]))[0];
    check(made.email === address && made.provenBy === "EMAIL" && !made.data.includes(typed), "exactly the proven address is saved, and how it was proven");
    await refused(send(strict, typed, withCode(challenge, code)), { code: "CODE_ENDED" }, "and never again");
    const second = mail("tries"), secondHalf = await ask(strict, second), right = await codeFor(second);
    for (let n = 0; n < 5; n += 1) await send(strict, second, withCode(secondHalf, wrongOf(right))).catch(() => undefined);
    await refused(send(strict, second, withCode(secondHalf, right)), { code: "CODE_ENDED" }, "after five wrong tries the right code is no good either");

    // ---- One place's code is nothing elsewhere
    const elsewhere = await newForm({ codeCheck: { mode: "ALWAYS" } }), foreign = await newForm({ codeCheck: { mode: "ALWAYS" } }, otherId), third = mail("place"), half = await ask(strict, third), its = await codeFor(third);
    await refused(send(elsewhere, third, withCode(half, its)), { code: "CODE_ENDED" }, "on another form");
    await refused(send(foreign, third, withCode(half, its), ip(), otherId), { code: "CODE_ENDED" }, "in another workspace");

    // ---- Nobody hears whether an address is known or blocked
    const blocked = mail("blocked");
    await q(`insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason) values ($1, $2, 'EMAIL', $3, 'MANUAL')`, [randomUUID(), tenantId, blocked]);
    check(/^[\w-]{43}$/.test(await ask(strict, blocked)) && /^[\w-]{43}$/.test(await ask(strict, address)), "a blocked and a known address get the same answer as any other");
    same((await q(`select id from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2 and status <> 'SUPPRESSED'`, [tenantId, blocked])).length, 0, "and the blocked one gets nothing");

    // ---- Where paid codes may go
    check(/India/.test((await as(tenantId, () => codeCountryRefusal(tenantId, "+14155552671"))) ?? "") && (await as(tenantId, () => codeCountryRefusal(tenantId, "+919800000101"))) === null, "SMS and WhatsApp codes only to the workspace's own country");
    await q(`insert into "PublicEntrySettings" ("tenantId", "codeCountries") values ($1, '{US}')`, [tenantId]);
    same([await as(tenantId, () => codeCountryRefusal(tenantId, "+14155552671")), /and/.test((await as(tenantId, () => codeCountryRefusal(tenantId, "+447400123456"))) ?? "")], [null, true], "and to those an admin added");

    // ---- What can't be saved
    await refused(newForm({ fields: [NAME, PHONE], codeCheck: { mode: "ALWAYS" } }), { says: /SMS or WhatsApp/ }, "Always without a way to send a code");
    await refused(newForm({ fields: [NAME], codeCheck: { mode: "ALWAYS" } }), { says: /no email or phone question/ }, "Always without a question to prove");
    await refused(newForm({ hourlyLimit: 1_000_000 }), { says: /whole number/ }, "a ceiling beyond the most");

    // ---- The ceiling of the form
    const small = await newForm({ hourlyLimit: 2 });
    await send(small, mail()); await send(small, mail());
    await refused(send(small, mail()), { says: /RATE_LIMITED/ }, "the form's own ceiling holds, whoever sends");

    // ---- A flood
    const busy = await newForm({});
    for (let n = 0; n <= FLOOD.entries; n += 1) await send(busy, mail());
    check(await hasMark(`entry-flood:form:${busy}`), "more than 30 in ten minutes on a new form is a flood");
    const late = mail("late");
    await refused(send(busy, late), { code: "CODE_NEEDED" }, "then it asks by itself");
    await refused(send(busy, mail()), { code: "CODE_NEEDED" }, "everybody");
    same((await q(`select category, data->>'href' as href from "Notification" where "tenantId" = $1 and data->>'type' = 'entries.flood'`, [tenantId])).map((entry) => entry.href), [`/dashboard/forms/${busy}`], "and the admin hears of it once");
    const lateHalf = await ask(busy, late);
    check((await send(busy, late, withCode(lateHalf, await codeFor(late)))).leadId, "a person with the code gets through");
    check((await send(quiet, mail())).leadId, "other forms are as before");

    // ---- The steps of a visit
    const visit = randomUUID(), step = (sessionId: string, tabId: string) => as(tenantId, () => recordFormProgressEvent(quiet, { sessionId, tabId }));
    for (const [id, tab] of [[visit, "tab_1"], [visit, "tab_1"], [visit.toUpperCase(), "tab_1"], [visit, "made-up"], ["1767000000000-0.5", "tab_1"]]) await step(id, tab);
    await Promise.all(Array.from({ length: 10 }, () => step(visit, "tab_1")));
    same((await q(`select "sessionId", "tabId", "tabIndex" from "FormProgressEvent" where "formId" = $1`, [quiet])), [{ sessionId: visit, tabId: "tab_1", tabIndex: 0 }], "one row for a visit and a step that is there");

    // ---- The enquiry of a portal
    const form = formSchema.parse({ id: "ask", name: "Ask us", purpose: "ENQUIRY", steps: [{ id: "one", title: "One", fields: [{ id: "q1", key: "name", label: "Name", type: "text", mapTo: "lead.name" }, { id: "q2", key: "email", label: "Email", type: "email", mapTo: "lead.email" }] }] });
    const portalId = randomUUID(), site = (settings: object) => ({ tenantId, portalId, isTest: false, portal: { id: portalId, name: "Apply", packKey: "education", status: "ACTIVE" }, settings: readPortalSettings(settings), document: { site: { title: "Example" }, forms: [form] } }) as any;
    const enquiry = (email: string, more: object = {}) => ({ formId: "ask", answers: { name: "Pia Portal", email }, consent: true, website: "", openFor: 9000, ...more }), strictSite = site({ enquiry: { code: "ALWAYS" } }), asker = mail("portal");
    await as(tenantId, () => sendEnquiry(site({}), enquiry(mail("open")), ip())); checks++;
    const leads = await count("Lead");
    await refused(as(tenantId, () => sendEnquiry(strictSite, enquiry(asker), ip())), { status: 428, code: "CODE_NEEDED" }, "an enquiry without a code is refused");
    const portalHalf = (await as(tenantId, () => sendEnquiryCode(strictSite, { ...enquiry(asker), way: "EMAIL" }, ip()))).challenge, portalCode = await codeFor(asker);
    await refused(send(strict, asker, withCode(portalHalf, portalCode)), { code: "CODE_ENDED" }, "a code of a portal is nothing on a form");
    const pair = await Promise.allSettled([1, 2].map(() => as(tenantId, () => sendEnquiry(strictSite, enquiry(asker, withCode(portalHalf, portalCode)), ip()))));
    same([pair.filter((entry) => entry.status === "fulfilled").length, await count("Lead") - leads, await count("Lead", `email = $2`, [asker])], [1, 1, 1], "with it there is one lead, also when two come at once");
    const portalLead = (await q(`select id from "Lead" where "tenantId" = $1 and email = $2`, [tenantId, asker]))[0].id;

    // ---- Cleaning up, and a privacy delete
    await ask(strict, mail("keep")); await as(tenantId, () => sendEnquiryCode(strictSite, { ...enquiry(asker), way: "EMAIL" }, ip()));
    check(await count("VisitorCode", `destination = $2`, [asker]), "a code is there for the person");
    await as(tenantId, () => runPrivacyDeleteForLead(admin, portalLead));
    same([await count("VisitorCode", `destination = $2`, [asker]), (await count("VisitorCode", `destination like 'keep.%'`)) > 0], [0, true], "a privacy delete takes the codes of that person, and nobody else's");
    await q(`update "VisitorCode" set "expiresAt" = now() - interval '2 hours' where "tenantId" = $1`, [tenantId]); await q(`update "FormProgressEvent" set "createdAt" = now() - interval '181 days' where "tenantId" = $1`, [tenantId]);
    const fresh = randomUUID(); await step(fresh, "tab_1");
    await runHousekeeping();
    same([await count("VisitorCode"), (await q(`select "sessionId" from "FormProgressEvent" where "tenantId" = $1`, [tenantId])).map((entry) => entry.sessionId)], [0, [fresh]], "housekeeping removes ended codes and steps older than 180 days");

    console.log(`form-code-smoke: ${checks} checks passed`);
  } finally {
    for (const id of tenants) await cleanUp(q, id);
    await direct.end();
  }
}

async function cleanUp(q: (sql: string, args?: unknown[]) => Promise<any[]>, tenantId: string) {
  const tables = (await q(`select table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and table_type = 'BASE TABLE'`)).map((row) => row.table_name as string);
  for (let pass = 0; pass < 8; pass += 1) for (const table of tables) await q(`delete from "${table}" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
  await q(`delete from "Tenant" where id = $1`, [tenantId]);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
