/**
 * Local-only real-database check of a portal's news by SMS and WhatsApp, and of the portal's link sent from a lead
 * (docs/crm/modules/portals.md): templates and blanks, what holds a message back, staging, the email switch, who may
 * send a link, what the page shows of the address, a link that has ended, and a privacy request.
 * Nothing leaves the computer: messages stay in the queue. Two temporary workspaces, removed afterwards.
 * Run: npx tsx scripts/portal-news-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { newId } from "../src/lib/portals/blocks";
import type { NewsKind } from "../src/lib/portals/news";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import * as accounts from "../src/lib/server/portals/accounts";
import { erasePortalPerson } from "../src/lib/server/portals/erase";
import { forgetPortalHosts } from "../src/lib/server/portals/hosts";
import * as links from "../src/lib/server/portals/invitations";
import { tellPerson } from "../src/lib/server/portals/mail";
import { newsTemplates } from "../src/lib/server/portals/news";
import { siteForPortal, type AccountRow } from "../src/lib/server/portals/site";
import * as store from "../src/lib/server/portals/store";
import { saveAnswers, startSubmission } from "../src/lib/server/portals/submissions";
import { submissionDetail } from "../src/lib/server/portals/page";
import { accountById } from "../src/lib/server/portals/sync";

process.env.TENANT_CUSTOM_DOMAINS_ENABLED = "true";
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const secret = () => randomUUID().replace(/-/g, "");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Client } = require("pg"), direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const ok = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const refused = async (work: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(work, (error: any) => { assert.match(String(error?.message), pattern, label); return true; }, label); checks++; };
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `pn.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: `Aa1!${secret()}` });
  const one = await workspace("Portal news"), two = await workspace("Portal news other"), { tenantId } = one, both = [one, two];
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  try {
    for (const { tenantId: id } of both) for (const key of ["PORTALS", "PRODUCT_CATALOG", "COMMUNICATIONS_WHATSAPP"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), id, key]);
    type Person = { tenantId: string; userId: string };
    const as = async <T>(who: Person, work: (user: any) => Promise<T>): Promise<T> => { const [{ roleId }] = await q(`select "roleId" from "User" where id = $1`, [who.userId]); return runWithTenantContext({ tenantId: who.tenantId, userId: who.userId, roleId }, async () => work(await getCurrentUserById(who.userId))); };
    const inside = <T>(work: () => Promise<T>, tenant = tenantId) => runWithTenantContext({ tenantId: tenant, userId: null, roleId: null }, work);
    const colleague = async (name: string, permissions: object): Promise<Person> => {
      const roleId = randomUUID(), userId = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenantId, `${name} ${roleId.slice(0, 6)}`, JSON.stringify(permissions)]);
      await q(`insert into "User" (id, "tenantId", "roleId", name, email, password, status, "updatedAt") values ($1, $2, $3, $4, $5, 'x', 'ACTIVE', now())`, [userId, tenantId, roleId, name, `${userId.slice(0, 8)}@smoke.invalid`]);
      return { tenantId, userId };
    };
    const lead = async (name: string) => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, email, phone, "ownerId", "updatedAt") values ($1, $2, (select id from "ObjectDefinition" where "tenantId" = $2 and name = 'lead' limit 1), $3, $4, $5, $6, now())`, [id, tenantId, name, `${id.slice(0, 8)}@smoke.invalid`, `+9190${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`, null]);
      return (await q(`select id, email, phone, name from "Lead" where id = $1`, [id]))[0] as { id: string; email: string; phone: string; name: string };
    };

    // ---- A portal with a live and a test address
    const group = randomUUID(), university = randomUUID(), programme = randomUUID();
    await q('insert into "ProductCatalog" (id,"tenantId",name) values ($1,$2,$3)', [group, tenantId, "Catalogue"]);
    await q('insert into "University" (id,"tenantId","catalogId",name) values ($1,$2,$3,$4)', [university, tenantId, group, "City University"]);
    await q('insert into "Program" (id,"tenantId","universityId",name,"durationMonths") values ($1,$2,$3,$4,36)', [programme, tenantId, university, "Design"]);
    await q('insert into "ApplicationStage" (id,"tenantId","programId",name,"order") values ($1,$2,$3,$4,0)', [randomUUID(), tenantId, programme, "New"]);
    const build = async (name: string, live = true) => {
      const { id } = await as(one, (user) => store.createPortal(user, { name, packKey: "education" }));
      await as(one, async (user) => {
        const now = await store.getPortal(user, id), document = structuredClone(now.portal.draft) as any;
        document.pages.find((page: any) => page.path === "privacy").sections = [{ id: newId(), type: "section", props: { width: "narrow" }, children: [{ id: newId(), type: "text", props: { html: "<p>We keep what you send for two years.</p>" } }] }];
        await store.saveDraft(user, id, { document, baseRevision: now.portal.draftRevision });
        if (live) for (const to of ["LIVE", "STAGING"]) await store.publishPortal(user, id, { to } as never);
      });
      for (const environment of ["LIVE", "STAGING"]) await q(`insert into "PortalDomain" (id, "tenantId", "portalId", environment, hostname, token, status, "isMain", "checkedAt") values ($1, $2, $3, $4, $5, $6, 'CONNECTED', true, now())`, [randomUUID(), tenantId, id, environment, `${environment.toLowerCase()}-${id.slice(0, 8)}.localhost`, secret()]);
      return id;
    };
    const portalId = await build("Apply here"), second = await build("Other place"); await build("Not live yet", false);
    forgetPortalHosts();
    const site = async (id = portalId, test = false) => (await inside(() => siteForPortal(tenantId, id, test)))!;
    const messages = (change: object, who: Person = one) => as(who, async (user) => { const now = await store.getPortal(user, portalId), settings = now.portal.settings as any; return store.changePortal(user, portalId, { settings: { ...settings, messages: { ...settings.messages, ...change } } }); });

    // ---- Templates the settings offer
    const smsTemplate = async (name: string, body: string, isActive = true) => { const id = randomUUID(); await q(`insert into "CommunicationTemplate" (id, "tenantId", channel, name, body, "isActive") values ($1, $2, 'SMS', $3, $4, $5)`, [id, tenantId, name, body, isActive]); return id; };
    const connection = randomUUID(), number = randomUUID();
    await q(`insert into "WhatsAppConnection" (id, "tenantId", provider, name, "accountId") values ($1, $2, 'META', 'Chats', $1)`, [connection, tenantId]);
    await q(`insert into "WhatsAppNumber" (id, "tenantId", "connectionId", "externalId", "displayPhone", "isDefault") values ($1, $2, $3, $1, '+91 80000 00000', true)`, [number, tenantId, connection]);
    const waTemplate = async (name: string, category: string, components: unknown[], status = "APPROVED") => { const id = randomUUID(); await q(`insert into "WhatsAppTemplate" (id, "tenantId", "connectionId", name, source, language, category, status, components) values ($1, $2, $3, $4, 'SYNCED', 'en', $5, $6, $7)`, [id, tenantId, connection, name, category, status, JSON.stringify(components)]); return id; };
    const news = await smsTemplate("News", "Hello {{name}}, your form for {{programme}}: {{status}}."), empty = await smsTemplate("With number", "Form {{number}}: {{status}}"), linkSms = await smsTemplate("Link", "Start here: {{link}}");
    await smsTemplate("Code", "Your code is {{code}}"); await smsTemplate("Old", "Old", false);
    const chat = await waTemplate("status_news", "UTILITY", [{ type: "BODY", text: "Hello {{1}}, it stands here now: {{2}}." }]);
    await waTemplate("sign_in", "AUTHENTICATION", [{ type: "BODY", text: "{{1}} is your code." }]); await waTemplate("waiting", "UTILITY", [{ type: "BODY", text: "Hi" }], "PENDING");
    const offered = await inside(() => newsTemplates(tenantId));
    equal([offered.sms.map((entry) => entry.name), offered.whatsapp.map((entry) => entry.name)], [["Link", "News", "With number"], ["status_news (en)"]], "templates with a code, switched off or not approved aren't offered");
    equal(offered.whatsapp[0].numbers?.map((entry) => entry.id), [number], "with the numbers it may go from");
    const fields = offered.whatsapp[0].fields.map((field) => field.key);
    equal(fields.length, 2, "and its two blanks");
    const blanks = { name: { from: "firstName" }, programme: { from: "title" }, status: { from: "detail" } }, words = { [fields[0]]: { from: "firstName" }, [fields[1]]: { from: "detail" } };
    await refused(messages({ phone: { STATUS: { sms: { templateId: news, blanks: { name: { from: "name" } } } } } }), /every blank/, "every blank needs something");
    await refused(messages({ phone: { STATUS: { sms: { templateId: chat, blanks } } } }), /can't be sent any more/, "a WhatsApp template isn't an SMS");
    await refused(messages({ phone: { STATUS: { whatsapp: { templateId: chat, numberId: randomUUID(), blanks: words } } } }), /chosen number/, "a number that isn't there is refused");
    const phone = { STATUS: { sms: { templateId: news, blanks }, whatsapp: { templateId: chat, blanks: words } }, ANSWER: { sms: { templateId: empty, blanks: { number: { from: "number" }, status: { from: "detail" } } } }, LINK: { sms: { templateId: linkSms, blanks: { link: { from: "link" } } } } };
    await messages({ phone });
    await q(`update "CommunicationTemplate" set "isActive" = false where id = $1`, [empty]);
    await messages({ onStatus: true }); ok(true, "a template that went away doesn't stop other changes of the settings");
    await q(`update "CommunicationTemplate" set "isActive" = true where id = $1`, [empty]);

    // ---- News
    const person = async (name: string, test = false) => {
      const about = await lead(name), id = randomUUID();
      await q(`insert into "PortalAccount" (id, "tenantId", "portalId", "isTest", name, email, phone, "emailVerifiedAt", "leadId") values ($1, $2, $3, $4, $5, $6, '+919000000001', now(), $7)`, [id, tenantId, portalId, test, name, about.email, test ? null : about.id]);
      if (test) await q(`insert into "PortalTester" (id, "tenantId", "portalId", name, email) values ($1, $2, $3, $4, $5)`, [randomUUID(), tenantId, portalId, name, about.email]);
      return { lead: about, account: (await inside(() => accountById(tenantId, id)))! as AccountRow };
    };
    const asha = await person("Asha Demo"), { id: submissionId } = await inside(async () => startSubmission(await site(), asha.account, { programId: programme, requestKey: randomUUID() }));
    const now = await inside(async () => submissionDetail(await site(), asha.account, submissionId)); await inside(async () => saveAnswers(await site(), asha.account, submissionId, { answers: now.answers, revision: now.revision }));
    const tell = (who: { account: AccountRow }, key: string, over: { news?: NewsKind; always?: boolean; submission?: boolean; test?: boolean } = {}) => inside(async () => tellPerson(await site(portalId, over.test), who.account, { subject: "It moved", lines: ["It stands here now"], link: "https://apply.example.test/status/1", key, news: over.news ?? "STATUS", detail: "Interview", always: over.always, submission: over.submission === false ? null : { id: submissionId, number: 12, title: "Design" } }));
    const outbox = (channel: string, who: { email: string; phone: string }) => q(`select body, status from "CommunicationOutbox" where "tenantId" = $1 and channel = $2 and recipient = any($3::text[]) and "sourceType" <> 'PORTAL_CODE' order by "createdAt"`, [tenantId, channel, [who.email, who.phone]]);
    const chats = (leadId: string) => q(`select m.* from "WhatsAppMessage" m join "WhatsAppConversation" c on c.id = m."conversationId" where c."leadId" = $1 order by m."createdAt"`, [leadId]);
    const history = async () => (await q(`select details, "isShown" from "PortalSubmissionEvent" where "submissionId" = $1 and kind = 'NEWS' order by "createdAt", id`, [submissionId])) as Array<{ details: { channel: string; sent: boolean; reason?: string }; isShown: boolean }>;
    equal(await tell(asha, "first"), true, "told");
    equal([(await outbox("EMAIL", asha.lead)).length, (await outbox("SMS", asha.lead)).map((row) => row.body)], [1, ["Hello Asha, your form for Design: Interview."]], "an email, and an SMS with its blanks filled");
    const [sent] = await chats(asha.lead.id);
    ok(sent && JSON.stringify(sent).includes("Interview") && JSON.stringify(sent).includes("Asha"), "and a WhatsApp message in the lead's chat");
    const noted = await history(); equal([noted.length, noted.every((entry) => entry.details.sent && !entry.isShown)], [2, true], "both are in the history of the form");
    ok(!JSON.stringify(await inside(async () => submissionDetail(await site(), asha.account, submissionId))).includes('"NEWS"'), "which the person doesn't see");
    await tell(asha, "first"); equal([(await outbox("EMAIL", asha.lead)).length, (await outbox("SMS", asha.lead)).length, (await chats(asha.lead.id)).length], [1, 1, 1], "the same news twice goes out once");
    await messages({ onStatus: false }); await tell(asha, "second");
    equal([(await outbox("EMAIL", asha.lead)).length, (await outbox("SMS", asha.lead)).length, (await chats(asha.lead.id)).length], [1, 2, 2], "with the email off, the others still go");
    await tell(asha, "third", { always: true }); equal((await outbox("EMAIL", asha.lead)).length, 2, "what they have to act on is emailed all the same");
    await messages({ onStatus: true });

    // ---- What holds a message back
    const reason = async (key: string, over = {}) => { const before = (await history()).length; await tell(asha, key, over); return (await history()).slice(before).map(({ details }) => [details.channel, details.sent, details.reason ?? null]).sort(); };
    await q(`update "Lead" set "doNotSms" = true, "doNotWhatsapp" = true where id = $1`, [asha.lead.id]);
    const held = await reason("held"); equal(held.map((entry) => entry.slice(0, 2)), [["SMS", false], ["WHATSAPP", false]], "Do not SMS and Do not WhatsApp hold");
    ok(/Do not SMS/.test(held[0][2] as string) && held[1][2], `and staff read why: ${JSON.stringify(held)}`);
    await q(`update "Lead" set "doNotSms" = false, "doNotWhatsapp" = false where id = $1`, [asha.lead.id]);
    await q('insert into "TenantUsageLimit" ("tenantId", "maxMonthlyMessages") values ($1, 0)', [tenantId]);
    equal((await reason("limit"))[0], ["SMS", false, "The monthly message limit is reached."], "so does the monthly limit");
    await q('delete from "TenantUsageLimit" where "tenantId" = $1', [tenantId]);
    const smsBefore = (await outbox("SMS", asha.lead)).length;
    await tell(asha, "blank", { news: "ANSWER", submission: false }); equal((await outbox("SMS", asha.lead)).length, smsBefore, "no message with an empty blank");
    await q(`update "CommunicationTemplate" set "isActive" = false where id = $1`, [news]);
    equal((await reason("gone"))[0], ["SMS", false, "The template isn't there any more."], "nor one from a template that was switched off");
    await q(`update "CommunicationTemplate" set "isActive" = true where id = $1`, [news]);
    await q(`update "Lead" set phone = null where id = $1`, [asha.lead.id]); equal((await reason("nophone"))[0], ["SMS", false, "The lead has no phone number."], "nor without a number");
    await q(`update "Lead" set phone = $2 where id = $1`, [asha.lead.id, asha.lead.phone]);
    const tester = await person("Tess Demo", true); await tell(tester, "test", { test: true, submission: false });
    equal([(await outbox("EMAIL", tester.lead)).length, (await outbox("SMS", tester.lead)).length, (await q(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and channel = 'SMS' and recipient = '+919000000001'`, [tenantId]))[0].n], [1, 0, 0], "a test sends emails only");

    // ---- The link from a lead: who, and how
    const mina = await lead("Mina Demo"), ravi = await colleague("Ravi Demo", { modules: { portals: "read", leads: "write" }, recordAccess: "OWN" }), looks = await colleague("Lee Demo", { modules: { portals: "read", leads: "read" }, recordAccess: "ALL" }), none = await colleague("Nia Demo", { modules: { leads: "write" }, recordAccess: "ALL" });
    const choices = await as(one, (user) => links.inviteChoices(user, mina.id));
    equal(choices.portals.map((entry) => entry.name), ["Apply here", "Other place"], "live portals only");
    equal(choices.portals[0].ways.map((way) => [way.channel, way.ready]), [["EMAIL", true], ["SMS", false], ["WHATSAPP", false]], "SMS isn't set up, WhatsApp has no template");
    ok(!JSON.stringify(choices).includes(mina.email) && !JSON.stringify(choices).includes(mina.phone), "nothing of the lead's contact details");
    await refused(as(ravi, (user) => links.inviteChoices(user, mina.id)), /isn't there/, "not for somebody else's lead");
    await refused(as(looks, (user) => links.sendInvitation(user, { leadId: mina.id, portalId, channels: ["EMAIL"] })), /can't change it/, "nor without the right to change leads");
    await refused(as(none, (user) => links.sendInvitation(user, { leadId: mina.id, portalId, channels: ["EMAIL"] })), /ACCESS_DENIED/, "nor without Portals");
    await refused(as(two, (user) => links.inviteChoices(user, mina.id)), /isn't there/, "nor from another workspace");
    await refused(as(one, (user) => links.sendInvitation(user, { leadId: mina.id, portalId, channels: ["WHATSAPP"] })), /No template/, "a way that isn't ready is refused");
    await q(`insert into "CommunicationProviderConfig" (id, "tenantId", channel, "providerType", name, config, "isActive") values ($1, $2, 'SMS', 'GENERIC_HTTP', 'Texts', '{"endpointUrl":"https://sms.example.test/send"}', true)`, [randomUUID(), tenantId]);
    equal(await as(one, (user) => links.sendInvitation(user, { leadId: mina.id, portalId, channels: ["EMAIL", "SMS"] })), { sent: ["EMAIL", "SMS"], failed: [] }, "sent both ways");
    const [mail] = await outbox("EMAIL", mina), [text] = await outbox("SMS", mina), token = /#invite=([\w-]+)/.exec(mail.body)![1];
    ok(text.body.includes(`#invite=${token}`) && mail.body.includes("Hello Mina,"), "with the same link");
    equal((await q(`select count(*)::int as n from "PortalInvitation" i where "tenantId" = $1 and i::text like $2`, [tenantId, `%${token}%`]))[0].n, 0, "the link itself isn't kept");
    await refused(as(one, (user) => links.sendInvitation(user, { leadId: mina.id, portalId, channels: ["EMAIL"] })), /just sent/, "not twice within a minute");

    // ---- What it opens
    const open = (value: unknown, id = portalId, test = false) => inside(async () => links.openInvitation(await site(id, test), value));
    equal(await open(token), { to: `${mina.email[0]}•••@smoke.invalid`, byPhone: false }, "the page shows a part of the address");
    for (const [label, value, id, test] of [["another portal", token, second, false], ["the test version", token, portalId, true], ["a made-up link", secret().slice(0, 24), portalId, false], ["something else", { $ne: 1 }, portalId, false]] as const) equal(await open(value, id, test), { to: null }, `nothing on ${label}`);
    const about = { ip: "10.0.0.1", userAgent: null }, codeFor = async (email: string) => /code is (\d{6})/.exec((await q(`select body from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2 and "sourceType" = 'PORTAL_CODE' order by "createdAt" desc limit 1`, [tenantId, email]))[0]?.body ?? "")?.[1] ?? "";
    const asked = await inside(async () => accounts.askSignInCode(await site(), { invite: token }, "10.0.0.1"));
    ok(!JSON.stringify(asked).includes("smoke.invalid"), "asking for a code doesn't say the address either");
    const right = await codeFor(mina.email), wrong = right === "111111" ? "222222" : "111111";
    await refused(inside(async () => accounts.checkSignInCode(await site(), asked.challenge, wrong, about)), /code/i, "the link alone signs nobody in");
    equal(await inside(async () => accounts.checkSignInCode(await site(), asked.challenge, right, about)), { next: "SIGN_UP", known: { name: "Mina Demo", phone: mina.phone } }, "after the code, what the CRM has is filled in");
    const signed = await inside(async () => accounts.finishSignUp(await site(), asked.challenge, { name: "Mina Demo", phone: mina.phone, consent: true }, about));
    equal((await q(`select "leadId" from "PortalAccount" where "tenantId" = $1 and email = $2`, [tenantId, mina.email])).map((row) => row.leadId), [mina.id], "the account belongs to that lead");
    ok(signed.token, "and they are signed in");
    equal((await as(one, (user) => links.inviteChoices(user, mina.id))).sent.map((entry) => [!!entry.openedAt, !!entry.usedAt, entry.channels]), [[true, true, ["EMAIL", "SMS"]]], "staff see that it was opened and used");
    equal((await q(`select count(*)::int as n from "Lead" where "tenantId" = $1 and lower(email) = $2`, [tenantId, mina.email]))[0].n, 1, "no second lead");
    const plain = await inside(async () => accounts.askSignInCode(await site(), { email: (await lead("Pia Demo")).email }, "10.0.0.2"));
    const pia = (await q(`select destination from "PortalCode" where "tenantId" = $1 order by "createdAt" desc limit 1`, [tenantId]))[0].destination;
    equal(await inside(async () => accounts.checkSignInCode(await site(), plain.challenge, await codeFor(pia), about)), { next: "SIGN_UP" }, "somebody without a link gets nothing filled in");

    // ---- A changed address, and links that have ended
    const noor = await lead("Noor Demo"), invite = async (who: { id: string; email: string }) => { await as(one, (user) => links.sendInvitation(user, { leadId: who.id, portalId, channels: ["EMAIL"] })); return /#invite=([\w-]+)/.exec((await outbox("EMAIL", { email: who.email, phone: "-" })).at(-1).body)![1]; };
    const link = await invite(noor), early = await inside(async () => accounts.askSignInCode(await site(), { invite: link }, "10.0.0.3")), code = await codeFor(noor.email);
    await q(`update "Lead" set email = $2 where id = $1`, [noor.id, `new.${noor.email}`]);
    equal(await inside(async () => accounts.checkSignInCode(await site(), early.challenge, code, about)), { next: "SIGN_UP" }, "an address that was changed meanwhile isn't this lead any more");
    equal(((await open(link)) as { to: string }).to[0], "n", "the link then writes to the new address");
    await q(`update "PortalInvitation" set "expiresAt" = now() - interval '1 minute' where "leadId" = $1`, [noor.id]);
    equal(await open(link), { to: null }, "a link past its day has ended");
    await refused(inside(async () => accounts.askSignInCode(await site(), { invite: link }, "10.0.0.4")), /link has ended/, "and sends no code");
    const omar = await lead("Omar Demo"), other = await invite(omar); await q(`update "Lead" set "deletedAt" = now() where id = $1`, [omar.id]);
    equal(await open(other), { to: null }, "nor does the link of a deleted lead");
    await as(one, (user) => erasePortalPerson(user, tenantId, mina.id));
    equal((await q(`select count(*)::int as n from "PortalInvitation" where "leadId" = $1`, [mina.id]))[0].n, 0, "a privacy delete takes the links away");
    console.log(`portal-news-smoke: ${checks} checks passed`);
  } finally {
    process.env.ENFORCE_TENANT_RLS = "false";
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((entry) => entry.table_name as string);
    for (const { tenantId: id } of both) {
      for (const table of ["UserSession", "PasswordHistory"]) await q(`delete from "${table}" where "userId" in (select id from "User" where "tenantId" = $1)`, [id]).catch(() => undefined);
      for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]).catch(() => undefined);
    }
    await direct.end();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
