/**
 * Local-only real-database check of portals (docs/crm/modules/portals.md): building and publishing, web addresses,
 * signing in with a code, starting, saving and sending in, files and the scanner, questions, partners, staff access, and
 * what reaches the CRM. Everything a visitor does goes through the real routes, found by the Host header.
 * Two temporary workspaces, removed afterwards. Run: npx tsx scripts/portals-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { newId } from "../src/lib/portals/blocks";
import type { PortalDocument } from "../src/lib/portals/document";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { transitionApplication } from "../src/lib/repositories/applications-postgres";
import * as store from "../src/lib/server/portals/store";
import * as staff from "../src/lib/server/portals/staff";
import * as team from "../src/lib/server/portals/team";
import { fetchTableExport } from "../src/lib/server/table-exports";
import { portalDataAbout } from "../src/lib/server/portals/erase";
import { runPrivacyDeleteForLead } from "../src/lib/repositories/privacy-postgres";
import { checkDueDomains, makeMainDomain } from "../src/lib/server/portals/domains";
import { makeLink, openLink } from "../src/lib/server/portals/assets";
import { maskNotificationsForUser } from "../src/lib/server/notification-privacy";
import { askForCode, signInTemplateId } from "../src/lib/server/portals/codes";
import { setMetaHttpForTests } from "../src/lib/server/whatsapp/meta-client";
import { credentialRef } from "../src/lib/server/secret-locations";
import { sealSecretJson } from "../src/lib/server/secret-encryption";
import { forgetPortalHosts } from "../src/lib/server/portals/hosts";
import { fileById, scanWaiting } from "../src/lib/server/portals/files";
import { portalErrorResponse } from "../src/lib/server/portals/errors";
import { clear, noticeReviews, noticeStages, remind, sweepPortals } from "../src/lib/server/portals/watch";
import { deletePrivateFile, readPrivateFile } from "../src/lib/storage/file-storage";

process.env.FILE_SCANNER = "test";
process.env.TENANT_CUSTOM_DOMAINS_ENABLED = "true";
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const PDF = (text = "one") => Buffer.from(`%PDF-1.4\n% ${text}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF`);
const UNSAFE = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR", "-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"].join("");

const ROUTES: Record<string, () => Promise<any>> = {
  "sign-in/code": () => import("../src/app/api/portal/sign-in/code/route"), "sign-in/check": () => import("../src/app/api/portal/sign-in/check/route"), "sign-in/finish": () => import("../src/app/api/portal/sign-in/finish/route"),
  signout: () => import("../src/app/api/portal/signout/route"), me: () => import("../src/app/api/portal/me/route"), "me/contact": () => import("../src/app/api/portal/me/contact/route"), programmes: () => import("../src/app/api/portal/programmes/route"), eligibility: () => import("../src/app/api/portal/eligibility/route"),
  enquiry: () => import("../src/app/api/portal/enquiry/route"), submissions: () => import("../src/app/api/portal/submissions/route"), "submissions/[id]": () => import("../src/app/api/portal/submissions/[id]/route"), "submissions/[id]/send": () => import("../src/app/api/portal/submissions/[id]/send/route"),
  "submissions/[id]/withdraw": () => import("../src/app/api/portal/submissions/[id]/withdraw/route"), "submissions/[id]/files": () => import("../src/app/api/portal/submissions/[id]/files/route"), "submissions/[id]/files/[fileId]": () => import("../src/app/api/portal/submissions/[id]/files/[fileId]/route"), messages: () => import("../src/app/api/portal/messages/route"),
  robots: () => import("../src/app/api/portal/robots/route"), sitemap: () => import("../src/app/api/portal/sitemap/route"), "assets/[assetId]": () => import("../src/app/api/portal/assets/[assetId]/route"),
};

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Client } = require("pg");
  const direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const ok = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const refused = async (work: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(work, (error: any) => { assert.match(`${error?.message} ${error?.userMessage ?? ""} ${error?.explanation ?? ""}`, pattern, label); return true; }, label); checks++; };
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `po.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: "Smoke-Pass-2026!" });
  const { tenantId, userId: adminId } = await workspace("Portals"), other = await workspace("Portals other");
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  const mark = randomUUID().slice(0, 8), ip = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
  try {
    for (const id of [tenantId, other.tenantId]) for (const key of ["PORTALS", "PRODUCT_CATALOG", "SERVICE_DESK"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), id, key]);
    // ---- People and a catalogue
    const roles: Record<string, string> = {}, ids: Record<string, string> = { admin: adminId, stranger: other.userId };
    const role = async (name: string, permissions: object) => { const id = randomUUID(); roles[name] = id; await q(`insert into "Role" (id, "tenantId", name, permissions, "createdAt", "updatedAt") values ($1,$2,$3,$4,now(),now())`, [id, tenantId, name, JSON.stringify(permissions)]); };
    const modules = { leads: "full", opportunities: "full", activities: "full", applications: "full" };
    await role("Silent", { modules, recordAccess: "OWN" });
    await role("Reader", { modules: { ...modules, portals: "read" }, recordAccess: "OWN" });
    await role("Builder", { modules: { ...modules, portals: "write" }, recordAccess: "OWN" });
    await role("Hidden", { modules: { ...modules, portals: "read" }, recordAccess: "ALL", fields: { leads: { phone: "hidden", email: "hidden" } }, fieldPermissions: { leads: { phone: "hidden", email: "hidden" } } });
    const person = async (key: string, roleId: string) => { ids[key] = randomUUID(); await q(`insert into "User" (id, "tenantId", "roleId", email, name, password, "updatedAt") values ($1,$2,$3,$4,$5,'x',now())`, [ids[key], tenantId, roleId, `${key}.${ids[key].slice(0, 8)}@smoke.invalid`, key]); };
    for (const [key, name] of [["silent", "Silent"], ["reader", "Reader"], ["owner", "Reader"], ["builder", "Builder"], ["hidden", "Hidden"]] as const) await person(key, roles[name]);
    const as = async <T>(key: string, work: (user: any) => Promise<T>): Promise<T> => {
      const [row] = await q(`select "roleId", "tenantId" from "User" where id = $1`, [ids[key]]);
      return runWithTenantContext({ tenantId: row.tenantId, userId: ids[key], roleId: row.roleId }, async () => work(await getCurrentUserById(ids[key])));
    };
    const catalog = randomUUID(), university = randomUUID(), program = randomUUID(), hiddenProgram = randomUUID(), intake = randomUUID(), oldIntake = randomUUID(), paper = randomUUID();
    await q('insert into "ProductCatalog" (id,"tenantId",name) values ($1,$2,$3)', [catalog, tenantId, "Catalogue"]);
    await q('insert into "University" (id,"tenantId","catalogId",name) values ($1,$2,$3,$4)', [university, tenantId, catalog, "City University"]);
    for (const [id, name] of [[program, "BBA"], [hiddenProgram, "MCA"]]) await q('insert into "Program" (id,"tenantId","universityId",name,"durationMonths") values ($1,$2,$3,$4,36)', [id, tenantId, university, name]);
    const stage = { fresh: randomUUID(), review: randomUUID(), offer: randomUUID() };
    for (const [id, name, order] of [[stage.fresh, "New", 1], [stage.review, "Under review", 2], [stage.offer, "Offer", 3]] as const) await q('insert into "ApplicationStage" (id,"tenantId","programId",name,"order") values ($1,$2,$3,$4,$5)', [id, tenantId, program, name, order]);
    await q('insert into "Intake" (id,"tenantId","programId",name,"applicationDeadline") values ($1,$2,$3,$4,current_date + 30), ($5,$2,$3,$6,current_date - 2)', [intake, tenantId, program, "July", oldIntake, "January"]);
    await q('insert into "ApplicationChecklist" (id,"tenantId","programId",name,"isRequired") values ($1,$2,$3,$4,true)', [paper, tenantId, program, "Transcript"]);

    // ---- Who may do what
    await refused(as("silent", store.listPortals), /ACCESS_DENIED/, "a role that says nothing has no portals");
    await refused(as("reader", (user) => store.createPortal(user, { name: "Apply", packKey: "education" })), /not change/, "read can't build");
    const { id: portalId } = await as("builder", (user) => store.createPortal(user, { name: "Apply here", packKey: "education" }));
    const { id: requestId } = await as("admin", (user) => store.createPortal(user, { name: "Requests", packKey: "request" }));
    await refused(as("stranger", (user) => store.getPortal(user, portalId)), /doesn't exist/, "another workspace doesn't see it");
    await refused(as("builder", (user) => store.publishPortal(user, portalId, { to: "LIVE" })), /Only a workspace admin/, "only an admin publishes to live");
    await refused(as("admin", (user) => store.publishPortal({ ...user, changeSource: { kind: "AI_APP" } }, portalId, { to: "LIVE" })), /AI app/, "an AI app never does");
    await as("builder", (user) => store.publishPortal(user, portalId, { to: "STAGING" }));
    const saved = await as("admin", (user) => store.getPortal(user, portalId)), draft = saved.portal.draft as PortalDocument;
    // The first page of a privacy notice says "replace this": the check before live finds it.
    const publish = async (id: string) => as("admin", async (user) => {
      const now = await store.getPortal(user, id), document = structuredClone(now.portal.draft) as any;
      const privacy = document.pages.find((page: any) => page.path === "privacy"); privacy.sections = [{ id: newId(), type: "section", props: { width: "narrow" }, children: [{ id: newId(), type: "text", props: { html: "<p>We keep what you send for two years.</p>" } }] }];
      await store.saveDraft(user, id, { document, baseRevision: now.portal.draftRevision });
      return store.publishPortal(user, id, { to: "LIVE" });
    });
    equal((await publish(portalId)).version.number > 0, true, "on live"); await publish(requestId);
    const settings = (await as("admin", (user) => store.getPortal(user, portalId))).portal.settings as any;
    await as("admin", (user) => store.changePortal(user, portalId, { settings: { ...settings, pack: { ...settings.pack, programIds: [program] }, lead: { ...settings.lead, ownerId: ids.owner }, questions: { ...settings.questions, mode: "CHAT" }, partners: { mode: "FILL_CONFIRM" } } }));

    // ---- Web addresses
    const live = `apply-${mark}.localhost`, staging = `test-${mark}.localhost`, requests = `ask-${mark}.localhost`;
    for (const [hostname, id, environment] of [[live, portalId, "LIVE"], [staging, portalId, "STAGING"], [requests, requestId, "LIVE"]]) await q(`insert into "PortalDomain" (id, "tenantId", "portalId", environment, hostname, token, status, "isMain") values ($1, $2, $3, $4, $5, $6, 'CONNECTED', true)`, [randomUUID(), tenantId, id, environment, hostname, randomUUID()]);
    forgetPortalHosts();
    type Browser = { host: string; ip: string; cookies: Map<string, string> };
    const browser = (host: string): Browser => ({ host, ip: ip(), cookies: new Map() });
    const call = async (who: Browser, path: string, options: { method?: string; body?: unknown; file?: { bytes: Buffer; name: string; fieldKey: string; key?: string } } = {}): Promise<{ status: number; body: any; response: Response }> => {
      const [address, search = ""] = path.split("?"), parts = address.split("/");
      let pattern = address; const params: Record<string, string> = {};
      if (parts[0] === "submissions" && parts[1]) { params.id = parts[1]; parts[1] = "[id]"; if (parts[3]) { params.fileId = parts[3]; parts[3] = "[fileId]"; } pattern = parts.join("/"); }
      if (parts[0] === "assets") { params.assetId = parts[1]; pattern = "assets/[assetId]"; }
      const route = await ROUTES[pattern](), form = options.file ? new FormData() : null;
      if (form && options.file) { form.set("file", new Blob([new Uint8Array(options.file.bytes)]), options.file.name); form.set("fieldKey", options.file.fieldKey); form.set("requestKey", options.file.key ?? randomUUID()); }
      const method = options.method ?? (options.body !== undefined || form ? "POST" : "GET");
      const request = new Request(`http://${who.host}/api/portal/${address}${search ? `?${search}` : ""}`, { method, body: form ?? (options.body === undefined ? undefined : JSON.stringify(options.body)), headers: { host: who.host, "x-forwarded-for": who.ip, "x-real-ip": who.ip, cookie: [...who.cookies].map(([name, value]) => `${name}=${value}`).join("; ") } });
      const response: Response = await route[method](request, { params: Promise.resolve(params) });
      for (const cookie of response.headers.getSetCookie()) { const [pair] = cookie.split(";"), at = pair.indexOf("="); if (/max-age=0/i.test(cookie)) who.cookies.delete(pair.slice(0, at)); else who.cookies.set(pair.slice(0, at), pair.slice(at + 1)); }
      return { status: response.status, body: (response.headers.get("content-type") ?? "").includes("json") ? await response.clone().json() : null, response };
    };
    const codeFor = async (email: string) => /code is (\d{6})/.exec((await q(`select body from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2 and "sourceType" = 'PORTAL_CODE' order by "createdAt" desc limit 1`, [tenantId, email]))[0]?.body ?? "")?.[1] ?? "";
    const signUp = async (who: Browser, email: string, name: string, more: object = {}) => {
      const asked = await call(who, "sign-in/code", { body: { email } }); assert.equal(asked.status, 200, JSON.stringify(asked.body));
      const checked = await call(who, "sign-in/check", { body: { code: await codeFor(email) } }); assert.equal(checked.status, 200, JSON.stringify(checked.body));
      if (checked.body.next === "SIGN_UP") { const done = await call(who, "sign-in/finish", { body: { name, phone: "+91 90000 12345", consent: true, ...more } }); assert.equal(done.status, 201, JSON.stringify(done.body)); }
      return who;
    };
    equal((await call(browser("nobody.localhost"), "programmes")).status, 404, "an unknown address has nothing");
    const listed = (await call(browser(live), "programmes")).body.programmes;
    equal([listed.length, listed[0].name, listed[0].intakes.map((entry: any) => entry.isOpen).sort()], [1, "BBA", [false, true]], "only the programmes the portal offers, with their intakes");
    equal((await call(browser(requests), "programmes")).body.programmes, [], "a request portal has no programmes");
    ok(/Disallow: \/\n/.test(await (await call(browser(staging), "robots")).response.text()), "staging is closed to search engines");
    ok(/sitemap\.xml/.test(await (await call(browser(live), "robots")).response.text()), "live names its sitemap");

    // ---- Signing in
    const asha = browser(live), ashaEmail = `asha.${mark}@example.com`;
    equal((await call(asha, "submissions")).status, 401, "nothing without signing in");
    equal((await call(asha, "sign-in/code", { body: { email: "not an address" } })).status, 400, "an address that isn't one");
    const first = await call(asha, "sign-in/code", { body: { email: ashaEmail } });
    equal([first.status, first.body], [200, { sent: true, channel: "EMAIL" }], `a code goes out: ${JSON.stringify(first.body)}`);
    const cookie = first.response.headers.getSetCookie()[0];
    ok(/^__Host-portal_code=/.test(cookie) && /HttpOnly/i.test(cookie) && /Secure/i.test(cookie), "the browser's half is a cookie no script can read");
    equal((await call(browser(live), "sign-in/check", { body: { code: await codeFor(ashaEmail) } })).body.code, "CODE_ENDED", "a code only works in the browser that asked");
    const right = await codeFor(ashaEmail), wrong = right === "111111" ? "222222" : "111111";
    equal((await call(asha, "sign-in/check", { body: { code: wrong } })).body.code, "CODE_WRONG", "a wrong code");
    equal((await call(asha, "sign-in/check", { body: { code: right } })).body, { next: "SIGN_UP" }, "a new address signs up");
    equal((await call(asha, "sign-in/finish", { body: { name: "Asha Rao", consent: false } })).status, 400, "no account without the privacy notice");
    equal((await call(asha, "sign-in/finish", { body: { name: "Asha Rao", phone: "+91 90000 11111", consent: true, source: { campaign: { utm_source: "google" } } } })).status, 201, "signed up");
    ok(asha.cookies.has("__Host-portal_session") && !asha.cookies.has("__Host-portal_code"), "a session, and the code is over");
    equal((await call(asha, "me")).body.account.name, "Asha Rao", "their own details");
    const [account] = await q(`select * from "PortalAccount" where "tenantId" = $1 and email = $2`, [tenantId, ashaEmail]);
    ok(account.leadId, "the lead is there at sign-up");
    // Do not Email and a reached limit hold back everything but the code somebody asks for.
    await q('update "Lead" set "doNotEmail" = true where id = $1', [account.leadId]);
    await q('insert into "TenantUsageLimit" ("tenantId", "maxMonthlyMessages") values ($1, 0)', [tenantId]);
    const waiting = async () => Number((await q(`select count(*)::int as count from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2 and "sourceType" = 'PORTAL_CODE' and status = 'QUEUED'`, [tenantId, ashaEmail]))[0].count), had = await waiting();
    equal([(await call(browser(live), "sign-in/code", { body: { email: ashaEmail } })).status, await waiting()], [200, had + 1], "a code still goes out");
    await q(`insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "createdAt") values ($1, $2, 'EMAIL', $3, 'HARD_BOUNCE', now())`, [randomUUID(), tenantId, ashaEmail]);
    equal((await call(browser(live), "sign-in/code", { body: { email: ashaEmail } })).body.code, "NOT_SENT", "not to an address that bounced");
    await q('delete from "CommunicationSuppression" where "tenantId" = $1', [tenantId]); await q('delete from "TenantUsageLimit" where "tenantId" = $1', [tenantId]);
    await q('update "Lead" set "doNotEmail" = false where id = $1', [account.leadId]);
    const [lead] = await q(`select * from "Lead" where id = $1`, [account.leadId]);
    equal([lead.name, lead.email, lead.ownerId], ["Asha Rao", ashaEmail, ids.owner], "with their name, email and the owner the portal gives");
    equal((await call({ ...browser(requests), cookies: asha.cookies }, "me")).status, 401, "a session belongs to one portal");
    equal((await call({ ...browser(staging), cookies: asha.cookies }, "me")).status, 401, "and to one side of it");
    equal((await call(browser(staging), "sign-in/code", { body: { email: `noone.${mark}@example.com` } })).body.code, "TESTERS_ONLY", "staging is for testers");
    equal([(await call(browser(staging), "programmes")).status, (await call(browser(staging), "enquiry", { body: {} })).body.code], [401, "TESTERS_ONLY"], "who isn't signed in there sees nothing of it");
    // Somebody else asking for codes for the same address neither ends the person's code nor uses up their turns.
    const busy = `busy.${mark}@example.com`, waits = browser(live), nuisance = browser(live);
    await call(waits, "sign-in/code", { body: { email: busy } });
    const theirCode = await codeFor(busy);
    equal((await call(nuisance, "sign-in/code", { body: { email: busy } })).status, 200, "another browser may ask as well");
    equal((await call(nuisance, "sign-in/code", { body: { email: busy } })).body.code, "TOO_MANY", "but not again at once");
    equal((await call(waits, "sign-in/check", { body: { code: theirCode } })).body, { next: "SIGN_UP" }, "and the first code still works where it was asked for");

    // ---- An application
    equal((await call(asha, "submissions", { body: { programId: hiddenProgram, requestKey: randomUUID() } })).status >= 400, true, "a programme the portal doesn't offer");
    equal((await call(asha, "submissions", { body: { programId: program, intakeId: oldIntake, requestKey: randomUUID() } })).status >= 400, true, "an intake that is over");
    const requestKey = randomUUID(), [one, two] = await Promise.all([call(asha, "submissions", { body: { programId: program, intakeId: intake, requestKey } }), call(asha, "submissions", { body: { programId: program, intakeId: intake, requestKey } })]);
    equal([one.status, two.status, one.body.id], [201, 201, two.body.id], `a double press starts one: ${JSON.stringify([one.body, two.body])}`);
    const id = one.body.id as string;
    const load = async (who = asha, which = id) => (await call(who, `submissions/${which}`)).body.submission;
    let mine = await load();
    equal([mine.state, mine.title.includes("BBA"), mine.answers.firstName, mine.answers.email], ["IN_PROGRESS", true, "Asha", ashaEmail], "what is known is filled in");
    ok(!JSON.stringify(mine).includes("mapTo") && !JSON.stringify(mine).includes("notedKey"), "how the CRM is wired stays here");
    const [record] = await q(`select s."applicationId", a."stageId", a."leadId" from "PortalSubmission" s join "Application" a on a.id = s."applicationId" where s.id = $1`, [id]);
    equal([record.leadId, record.stageId], [account.leadId, stage.fresh], "an application of the same lead");
    equal((await q(`select count(*)::int as count from "Application" where "tenantId" = $1`, [tenantId]))[0].count, 1, "only one");
    const answers = { ...mine.answers, birthday: "2004-02-01", education: [{ level: "12", school: "City School", year: 2022 }], nothing: "slipped in" };
    const wroteBad = await call(asha, `submissions/${id}/send`, { body: { revision: mine.revision, declaration: true } });
    equal([wroteBad.status, wroteBad.body.code], [422, "INCOMPLETE"], "an unfinished one isn't sent in");
    const savedAnswers = await call(asha, `submissions/${id}`, { method: "PATCH", body: { answers, revision: mine.revision, stepId: mine.form.steps[1].id, done: true } });
    equal([savedAnswers.status, savedAnswers.body.errors, "nothing" in savedAnswers.body.answers], [200, {}, false], `saved, and only what the form asks: ${JSON.stringify(savedAnswers.body).slice(0, 300)}`);
    const stale = await call(asha, `submissions/${id}`, { method: "PATCH", body: { answers, revision: mine.revision } });
    equal([stale.status, stale.body.code, stale.body.revision], [409, "CHANGED", savedAnswers.body.revision], "another window's older copy doesn't win");

    // ---- Files
    mine = await load();
    equal([mine.documents.find((entry: any) => entry.name === "Transcript")?.state], ["MISSING"], "the programme's papers are asked for");
    const upload = (who: Browser, fieldKey: string, bytes: Buffer, name = "file.pdf", key?: string) => call(who, `submissions/${id}/files`, { file: { bytes, name, fieldKey, key } });
    equal((await upload(asha, "marksheet", Buffer.from("MZ not a paper"), "paper.pdf")).status, 415, "what a file is comes from its bytes");
    equal((await upload(asha, "nothing", PDF())).status, 404, "a file for nothing");
    const fileKey = randomUUID(), sheet = await upload(asha, "marksheet", PDF("sheet"), "../../sheet.pdf", fileKey);
    equal([sheet.status, sheet.body.file.state, sheet.body.file.fileName.includes("/")], [201, "READY", false], `a clean file: ${JSON.stringify(sheet.body)}`);
    equal((await upload(asha, "marksheet", PDF("sheet"), "sheet.pdf", fileKey)).body.file.id, sheet.body.file.id, "sent twice, kept once");
    equal((await upload(asha, "marksheet", PDF("more"))).status, 409, "one file fits here");
    const bad = await upload(asha, `doc:${paper}`, Buffer.concat([PDF("bad"), Buffer.from(UNSAFE)]), "bad.pdf");
    equal(bad.body.file.state, "UNSAFE", "the scanner's find");
    equal((await call(asha, `submissions/${id}/files/${bad.body.file.id}`)).status, 409, "nobody opens it");
    const latePaper = randomUUID();
    await q('insert into "ApplicationChecklist" (id,"tenantId","programId",name,"isRequired") values ($1,$2,$3,$4,false)', [latePaper, tenantId, program, "latest mark sheet"]);
    const transcript = await upload(asha, `doc:${paper}`, PDF("transcript"), "transcript.pdf");
    equal(transcript.body.file.state, "READY", "another copy is fine");
    const opened = await call(asha, `submissions/${id}/files/${transcript.body.file.id}`);
    equal([opened.status, opened.response.headers.get("cache-control"), (opened.response.headers.get("content-disposition") ?? "").startsWith("attachment")], [200, "private, no-store", true], "their own file opens, and no browser keeps it");
    ok((await q(`select "applicationDocumentId" from "PortalFile" where id = $1`, [transcript.body.file.id]))[0].applicationDocumentId, "it is on the application's checklist");
    equal((await q(`select d."checklistItemId" from "PortalFile" f join "ApplicationDocument" d on d.id = f."applicationDocumentId" where f.id = $1`, [sheet.body.file.id])).map((row: any) => row.checklistItemId), [latePaper], "a file that was there before its paper joined the checklist goes there too");
    await q(`update "ApplicationChecklist" set "isActive" = false where id = $1`, [latePaper]);

    // ---- Somebody else
    const ravi = await signUp(browser(live), `ravi.${mark}@example.com`, "Ravi Iyer");
    equal((await call(ravi, `submissions/${id}`)).status, 404, "somebody else's isn't there");
    equal((await call(ravi, `submissions/${id}/files/${transcript.body.file.id}`)).status, 404, "nor are its files");
    equal((await call(ravi, `submissions/${id}/send`, { body: { revision: 1, declaration: true } })).status, 404, "nor can it be sent in");
    equal((await call(ravi, "messages?submission=" + id)).status, 404, "nor its questions read");

    // ---- Sent in
    mine = await load();
    equal((await call(asha, `submissions/${id}/send`, { body: { revision: mine.revision } })).body.code, "DECLARATION", "the declaration first");
    const sent = await call(asha, `submissions/${id}/send`, { body: { revision: mine.revision, declaration: true } });
    equal([sent.status, sent.body], [200, { status: "SUBMITTED" }], `sent in: ${JSON.stringify(sent.body)}`);
    equal((await call(asha, `submissions/${id}/send`, { body: { revision: mine.revision, declaration: true } })).status, 200, "pressed twice, sent once");
    equal((await call(asha, `submissions/${id}`, { method: "PATCH", body: { answers, revision: mine.revision } })).body.code, "LOCKED", "and locked");
    equal((await q(`select count(*)::int as count from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2 and "sourceType" = 'PORTAL_MESSAGE'`, [tenantId, ashaEmail]))[0].count >= 1, true, "they hear that it arrived");
    ok((await q(`select count(*)::int as count from "PortalConsent" where "tenantId" = $1 and "accountId" = $2 and kind in ('PRIVACY', 'DECLARATION')`, [tenantId, account.id]))[0].count === 2, "both agreements are kept");

    // ---- Staff
    const all = await as("admin", (user) => staff.listSubmissions(user, new URLSearchParams()));
    equal([all.total, all.submissions[0].person.name, all.counts.FILES], [1, "Asha Rao", 1], "staff see it, with files to look at");
    equal((await as("owner", (user) => staff.listSubmissions(user, new URLSearchParams()))).total, 1, "the lead's owner sees it");
    equal((await as("reader", (user) => staff.listSubmissions(user, new URLSearchParams()))).total, 0, "somebody who can't open the lead doesn't");
    await refused(as("reader", (user) => staff.submissionForStaff(user, id)), /doesn't exist/, "nor by its address");
    await refused(as("stranger", (user) => staff.submissionForStaff(user, id)), /doesn't exist/, "nor another workspace");
    const veiled = await as("hidden", (user) => staff.submissionForStaff(user, id));
    ok(!JSON.stringify(veiled).includes(ashaEmail) && !/90000/.test(JSON.stringify(veiled)), "a hidden email and phone are hidden here too");
    equal((await as("hidden", (user) => staff.listSubmissions(user, new URLSearchParams({ q: ashaEmail })))).total, 0, "and can't be found by searching");
    await refused(as("admin", (user) => staff.reviewFile(user, id, transcript.body.file.id, { accept: false })), /wrong/, "a refusal has a reason");
    await as("admin", (user) => staff.reviewFile(user, id, transcript.body.file.id, { accept: false, reason: "It is cut off" }));
    mine = await load();
    const back = mine.documents.find((entry: any) => entry.name === "Transcript");
    equal([back.state, back.reason, back.canUpload, mine.todo.some((entry: any) => entry.kind === "DOCUMENT")], ["REFUSED", "It is cut off", true, true], "the person sees why and can send another");
    const again = await upload(asha, `doc:${paper}`, PDF("whole transcript"), "whole.pdf");
    equal(again.status, 201, `sent again without anything being opened: ${JSON.stringify(again.body)}`);
    const onApplication = (await q(`select "applicationDocumentId" from "PortalFile" where id = $1`, [again.body.file.id]))[0].applicationDocumentId;
    await q(`update "ApplicationDocument" set "verificationStatus" = 'VERIFIED', "updatedAt" = now() where id = $1`, [onApplication]);
    ok(await noticeReviews(), "a review on the application comes back");
    equal((await load()).documents.find((entry: any) => entry.name === "Transcript").state, "ACCEPTED", "and shows");
    await as("admin", (user) => transitionApplication(user, record.applicationId, { stageId: stage.review, expectedStageId: stage.fresh, reason: "Papers checked" }));
    equal(await noticeStages(), 1, "a new stage is noticed"); equal(await noticeStages(), 0, "once");
    mine = await load();
    equal([mine.status.label, mine.timeline[0].title], ["Under review", "Under review"], "and shown");
    await as("admin", (user) => staff.reopenSubmission(user, id, { sections: [mine.form.steps[1].id], note: "Please check your birthday" }));
    mine = await load();
    equal([mine.state, mine.canEdit, mine.openSections.length, mine.reopenNote], ["REOPENED", true, 1, "Please check your birthday"], "one section is open again");
    const partly = await call(asha, `submissions/${id}`, { method: "PATCH", body: { answers: { ...mine.answers, birthday: "2004-03-01", education: [] }, revision: mine.revision } });
    equal([partly.body.answers.birthday, partly.body.answers.education.length], ["2004-03-01", 1], "only what was opened changes");
    equal((await call(asha, `submissions/${id}/send`, { body: { revision: partly.body.revision, declaration: true } })).status, 200, "sent in again");

    // ---- Questions
    const questionKey = randomUUID(), asked = await call(asha, "messages", { body: { body: "When do classes start?", submissionId: id, requestKey: questionKey } });
    equal(asked.status, 201, `a question: ${JSON.stringify(asked.body)}`);
    await call(asha, "messages", { body: { body: "When do classes start?", submissionId: id, requestKey: questionKey } });
    equal((await as("owner", (user) => staff.listConversations(user, new URLSearchParams()))).conversations.map((entry: any) => entry.unread), [1], "once, waiting for the owner");
    equal((await as("reader", (user) => staff.listConversations(user, new URLSearchParams()))).conversations.length, 0, "not for somebody without the lead");
    await refused(as("reader", (user) => staff.sendAnswer(user, { accountId: account.id, submissionId: id, body: "x", requestKey: randomUUID() })), /doesn't exist/, "who can't answer either");
    await as("owner", (user) => staff.sendAnswer(user, { accountId: account.id, submissionId: id, body: "On 1 July.", requestKey: randomUUID() }));
    equal((await call(asha, `messages?submission=${id}`)).body.messages.map((entry: any) => [entry.from, entry.body]), [["PERSON", "When do classes start?"], ["STAFF", "On 1 July."]], "the answer arrives");

    // ---- An enquiry and a request
    const enquiryForm = draft.forms.find((form) => form.purpose === "ENQUIRY")!, enquiry = { formId: enquiryForm.id, consent: true, openFor: 9000, answers: { firstName: "Leela", email: `leela.${mark}@example.com`, phone: "+91 90000 22222", question: "Is there a hostel?" } };
    equal((await call(browser(live), "enquiry", { body: { ...enquiry, website: "http://spam.example" } })).status, 200, "a program gets the same thanks");
    equal((await q(`select count(*)::int as count from "Lead" where "tenantId" = $1 and email = $2`, [tenantId, enquiry.answers.email]))[0].count, 0, "and makes nothing");
    const askedUs = await call(browser(live), "enquiry", { body: enquiry });
    equal([askedUs.status, (await q(`select count(*)::int as count from "Lead" where "tenantId" = $1 and email = $2`, [tenantId, enquiry.answers.email]))[0].count], [200, 1], `a person makes a lead: ${JSON.stringify(askedUs.body)}`);
    // Anybody can type somebody else's address: it finds the lead, and changes nothing on it.
    const leadOf = async (where: string, value: string) => (await q(`select * from "Lead" where "tenantId" = $1 and ${where} = $2 and "deletedAt" is null`, [tenantId, value]));
    const notesOf = async (leadId: string) => (await q(`select string_agg(notes, ' | ') as notes from "Activity" where "leadId" = $1`, [leadId]))[0].notes ?? "";
    const victimMail = `vic.${mark}@example.com`;
    await call(browser(live), "enquiry", { body: { ...enquiry, answers: { ...enquiry.answers, firstName: "Vicky", email: victimMail, phone: "+91 90000 55555" } } });
    await q(`update "Lead" set phone = null, "phoneCountryCode" = null, "phoneNational" = null where "tenantId" = $1 and email = $2`, [tenantId, victimMail]);
    equal((await leadOf("email", victimMail)).map((row) => [row.name, row.phone]), [["Vicky", null]], "a lead with an email only");
    await call(browser(live), "enquiry", { body: { ...enquiry, answers: { ...enquiry.answers, firstName: "Stranger", email: victimMail, phone: "+91 90000 66666" } } });
    const victims = await leadOf("email", victimMail);
    equal(victims.map((row) => [row.name, row.phone]), [["Vicky", null]], "a stranger with the same address doesn't put their phone number on the lead");
    ok(/Is there a hostel/.test(await notesOf(victims[0].id)) && /wasn't confirmed/.test(await notesOf(victims[0].id)), "the owner reads what was typed, and that it wasn't confirmed");
    const told = (await q(`select title, message, data from "Notification" where "tenantId" = $1 and data->>'entityId' = $2 order by "createdAt" desc limit 1`, [tenantId, victims[0].id]))[0];
    ok(told && told.message.includes("Vicky") && !JSON.stringify(told).includes("Stranger"), `staff hear the lead's name, not the typed one: ${JSON.stringify(told)}`);
    const nameless = { id: ids.hidden, tenantId, isTenantAdmin: false, role: { permissions: { modules, fieldPermissions: { leads: { name: "hidden" } } } } } as any;
    const readBy = (news: any) => runWithTenantContext({ tenantId, userId: ids.hidden, roleId: null }, () => maskNotificationsForUser(nameless, [news]));
    ok(!JSON.stringify(await readBy(told)).includes("Vicky"), "and whose role hides names reads it without");
    const forStaff = (await q(`select title, message, data from "Notification" where "tenantId" = $1 and data->>'entityType' = 'PORTAL_SUBMISSION' and message like '%Asha Rao%' limit 1`, [tenantId]))[0];
    ok(forStaff?.data.leadId === lead.id && !JSON.stringify(await readBy(forStaff)).includes("Asha"), "the same for what was sent in");
    // With a rule that forbids a second lead with one phone, the lead that is there is used, and stays as it was.
    const ruleId = randomUUID(), victimPhone = "+91 90000 77777";
    await call(browser(live), "enquiry", { body: { ...enquiry, answers: { ...enquiry.answers, firstName: "Phoebe", email: `phoebe.${mark}@example.com`, phone: victimPhone } } });
    await q(`update "Lead" set email = null where "tenantId" = $1 and email = $2`, [tenantId, `phoebe.${mark}@example.com`]);
    await q(`insert into "DuplicateRule" (id, "tenantId", entity, name, fields, action) values ($1, $2, 'Lead', 'Same phone', $3, 'BLOCK')`, [ruleId, tenantId, ["phone"]]);
    await signUp(browser(live), `mallory.${mark}@example.com`, "Mallory", { phone: victimPhone });
    const [mallory] = await q(`select "leadId" from "PortalAccount" where "tenantId" = $1 and email = $2`, [tenantId, `mallory.${mark}@example.com`]), [phoebe] = await q(`select * from "Lead" where id = $1`, [mallory.leadId]);
    equal([phoebe.name, phoebe.email], ["Phoebe", null], "somebody's address isn't put on the lead whose phone they typed");
    await q(`delete from "DuplicateRule" where id = $1`, [ruleId]);
    const mina = await signUp(browser(requests), `mina.${mark}@example.com`, "Mina Shah"), started = await call(mina, "submissions", { body: { requestKey: randomUUID() } });
    equal(started.status, 201, `a request starts: ${JSON.stringify(started.body)}`);
    const request = await load(mina, started.body.id), filled = await call(mina, `submissions/${request.id}`, { method: "PATCH", body: { answers: { ...request.answers, title: "A new kitchen", details: "Three metres" }, revision: request.revision } });
    equal((await call(mina, `submissions/${request.id}/send`, { body: { revision: filled.body.revision, declaration: true } })).body, { status: "SUBMITTED" }, "and is sent in");
    const [made] = await q(`select s."opportunityId", o.title, o."leadId", s."leadId" as mine from "PortalSubmission" s join "Opportunity" o on o.id = s."opportunityId" where s.id = $1`, [request.id]);
    equal([made?.title, made?.leadId === made?.mine], ["A new kitchen", true], "it is an opportunity of the lead");

    // ---- Addresses and links end with the rights behind them
    const spare = randomUUID();
    await q(`insert into "PortalDomain" (id, "tenantId", "portalId", environment, hostname, token, status, "isMain") values ($1, $2, $3, 'LIVE', $4, $5, 'WAITING', false)`, [spare, tenantId, portalId, `spare-${mark}.localhost`, randomUUID()]);
    const fullOnly = (user: any) => ({ ...user, role: { permissions: { ...user.role.permissions, modules: { ...modules, portals: "full" } } } });
    await refused(as("builder", (user) => makeMainDomain(fullOnly(user), portalId, spare)), /Only a workspace admin/, "only an admin chooses the main live address");
    await refused(as("admin", (user) => makeMainDomain(user, portalId, spare)), /isn't connected/, "and only one that works");
    await q(`delete from "PortalDomain" where id = $1`, [spare]);
    const token = (await as("builder", (user) => makeLink(user, portalId, { kind: "PREVIEW" }))).url.split("/").pop()!;
    equal((await openLink(token, "PREVIEW")).portalId, portalId, "a private preview opens");
    await q(`update "User" set "roleId" = $2 where id = $1`, [ids.builder, roles.Silent]);
    await refused(openLink(token, "PREVIEW"), /has ended/, "until its maker may no longer build portals");
    await q(`update "User" set "roleId" = $2 where id = $1`, [ids.builder, roles.Builder]);

    // ---- A tester on staging
    await as("admin", (user) => team.addTester(user, portalId, { name: "Tester", email: `tess.${mark}@example.com` }));
    const leadsBefore = (await q(`select count(*)::int as count from "Lead" where "tenantId" = $1`, [tenantId]))[0].count;
    await as("admin", (user) => store.publishPortal(user, portalId, { to: "STAGING" }));
    const tess = await signUp(browser(staging), `tess.${mark}@example.com`, "Tess Ter"), tried = await call(tess, "submissions", { body: { programId: program, intakeId: intake, requestKey: randomUUID() } });
    equal(tried.status, 201, `a tester starts one: ${JSON.stringify(tried.body)}`);
    equal([(await q(`select count(*)::int as count from "Lead" where "tenantId" = $1`, [tenantId]))[0].count, (await q(`select count(*)::int as count from "Application" where "tenantId" = $1`, [tenantId]))[0].count], [leadsBefore, 1], "nothing of it reaches the CRM");
    equal((await as("admin", (user) => staff.listSubmissions(user, new URLSearchParams()))).submissions.some((entry) => entry.isTest), false, "nor the list of real ones");

    // ---- A partner fills one in, the person checks it and sends it
    const partnerEmail = `partner.${mark}@example.com`, partnerUser = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") select $1, $2, $3, 'Partner One', 'x', id, now() from "Role" where "tenantId" = $2 limit 1`, [partnerUser, tenantId, partnerEmail]);
    await q(`insert into "PartnerProfile" (id, "tenantId", "userId", "legalBusinessName", status, "updatedAt") values ($1, $2, $3, 'Bright Guides', 'ACTIVE', now())`, [randomUUID(), tenantId, partnerUser]);
    const guide = browser(live), noorEmail = `noor.${mark}@example.com`;
    await call(guide, "sign-in/code", { body: { email: partnerEmail } });
    equal((await call(guide, "sign-in/check", { body: { code: await codeFor(partnerEmail) } })).body.account?.name, "Bright Guides", "a partner is known by their sign-in address");
    const forNoor = await call(guide, "submissions", { body: { programId: program, intakeId: intake, person: { name: "Noor Khan", email: noorEmail }, requestKey: randomUUID() } });
    equal(forNoor.status, 201, `a partner starts one for somebody: ${JSON.stringify(forNoor.body)}`);
    const noorId = forNoor.body.id as string, begun = await load(guide, noorId);
    await call(guide, `submissions/${noorId}`, { method: "PATCH", body: { answers: { ...begun.answers, firstName: "Noor", lastName: "Khan", email: noorEmail, phone: "+91 90000 33333", birthday: "2004-02-01", education: answers.education }, revision: begun.revision } });
    equal((await call(guide, `submissions/${noorId}/files`, { file: { bytes: PDF("noor"), name: "noor.pdf", fieldKey: "marksheet" } })).status, 201, "and adds the papers");
    const handed = await call(guide, `submissions/${noorId}/send`, { body: { revision: (await load(guide, noorId)).revision, declaration: true } });
    equal(handed.body, { status: "WAITING_CONFIRM" }, `it waits for the person: ${JSON.stringify(handed.body)}`);
    equal((await call(asha, `submissions/${noorId}`)).status, 404, "nobody else sees it");
    const noor = await signUp(browser(live), noorEmail, "Noor Khan"), theirs = await load(noor, noorId);
    equal([theirs?.state, theirs?.answers.firstName], ["WAITING_CONFIRM", "Noor"], "the person finds it after proving the address");
    equal((await call(noor, `submissions/${noorId}/send`, { body: { revision: theirs.revision, declaration: true } })).body, { status: "SUBMITTED" }, "and sends it in");

    // ---- The file of the list
    const exported = await as("admin", (user) => fetchTableExport(user as never, { table: "PORTAL_SUBMISSIONS" }, "Asia/Kolkata")), ashaRow = exported.rows.find((row: any) => row.Name === "Asha Rao") as any;
    ok(ashaRow?.Email === ashaEmail && Object.keys(ashaRow).some((name) => name.startsWith("Answer: ")), "the export has the person and an answer in each column");
    const hiddenRows = await as("hidden", (user) => fetchTableExport(user as never, { table: "PORTAL_SUBMISSIONS" }, "Asia/Kolkata"));
    ok(!JSON.stringify(hiddenRows).includes(ashaEmail) && !/90000/.test(JSON.stringify(hiddenRows)), "hidden fields are hidden in the file");
    equal((await as("reader", (user) => fetchTableExport(user as never, { table: "PORTAL_SUBMISSIONS" }, "Asia/Kolkata"))).rows.length, 0, "and nobody gets rows they can't open");

    // ---- Withdrawn, reminded, blocked, signed out, paused
    const raviOwn = await call(ravi, "submissions", { body: { programId: program, intakeId: intake, requestKey: randomUUID() } });
    await q(`update "PortalSubmission" set "updatedAt" = now() - interval '49 hours' where id = $1`, [raviOwn.body.id]);
    equal([await remind(true), await remind(true)], [1, 0], "one reminder after two days");
    equal((await call(ravi, `submissions/${raviOwn.body.id}/withdraw`, { body: {} })).status, 200, "withdrawn");
    equal((await load(ravi, raviOwn.body.id)).state, "WITHDRAWN", "and says so");
    const [raviAccount] = await q(`select id from "PortalAccount" where "tenantId" = $1 and email = $2`, [tenantId, `ravi.${mark}@example.com`]);
    await refused(as("builder", (user) => staff.blockAccount(user, raviAccount.id, { blocked: true })), /settings/, "blocking needs full access");
    await as("admin", (user) => staff.blockAccount(user, raviAccount.id, { blocked: true }));
    equal((await call(ravi, "me")).status, 401, "a blocked person is out at once");
    equal((await call(asha, "signout", { body: {} })).status, 200, "signed out"); equal((await call(asha, "me")).status, 401, "for real");
    await as("admin", (user) => store.changePortal(user, requestId, { status: "PAUSED" }));
    equal((await call(mina, "me")).status, 503, "a paused portal is closed");
    ok(await as("admin", () => fileById(tenantId, bad.body.file.id)), "the note of the unsafe file stays"); await scanWaiting(); await clear(true);
    const round = await sweepPortals(); equal("failed" in round, false, `the whole round: ${JSON.stringify(round)}`);
    // ---- An address whose DNS records can't be found stays open for a day, so that one bad moment closes nothing
    const lookAgain = async (hours: number) => { await q(`update "PortalDomain" set "checkedAt" = now() - interval '25 hours', status = 'CONNECTED', "connectedAt" = now() - make_interval(hours => $2) where hostname = $1`, [live, hours]); await checkDueDomains(); return (await q(`select status, "lastError" from "PortalDomain" where hostname = $1`, [live]))[0]; };
    const gone = await lookAgain(25); equal([gone.status, !!gone.lastError], ["CONNECTED", true], "the first look that finds nothing");
    equal((await lookAgain(50)).status, "PROBLEM", "a day later it is off");
    // ---- A privacy request: everything in the file, then nothing of the person left; the others stay
    const about = await as("admin", () => portalDataAbout(tenantId, account.leadId)), aboutText = JSON.stringify(about);
    equal([about?.accounts.length, about?.submissions.length, (about?.files.length ?? 0) > 1, about?.messages.length], [1, 1, true, 2], "the file has their account, application, papers and questions");
    ok(aboutText.includes(ashaEmail) && !aboutText.includes(noorEmail), "and nobody else's");
    const stored = (await q(`select o."storageKey" from "PortalFile" f join "FileObject" o on o.id = f."fileObjectId" where f."tenantId" = $1 and f."accountId" = $2`, [tenantId, account.id])).map((row) => row.storageKey as string);
    // Messages that went out are pointed at by their delivery events, and the sending service keeps its own record.
    const older = randomUUID(), sealed = randomUUID(), told2 = randomUUID();
    for (const [mailId, dispatcher, key, type] of [[older, "LEGACY", null, "MANUAL"], [sealed, "COMM_SERVICE", `wf:portal.${mark}-news`, "COMM_WORKFLOW"], [told2, "COMM_SERVICE", null, "COMM_INDIVIDUAL"]] as const) {
      await q(`insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, subject, body, status, dispatcher, "sourceType", "idempotencyKey", "requestHash", "entityType", "entityId", "createdAt", "updatedAt")
        values ($1, $2, 'EMAIL', $3, 'About Asha', 'Dear Asha', 'SENT', $4, $5, $6, $7, $8, $9, now(), now())`, [mailId, tenantId, ashaEmail, dispatcher, type, key, key && "a".repeat(64), key ? null : "LEAD", key ? null : account.leadId]);
      await q(`insert into "CommunicationDeliveryEvent" (id, "tenantId", "outboxId", channel, "eventType", "providerPayload", "entityType", "entityId", "occurredAt", "createdAt") values ($1, $2, $3, 'EMAIL', 'SENT', $4, 'LEAD', $5, now(), now())`, [randomUUID(), tenantId, mailId, JSON.stringify({ to: ashaEmail }), account.leadId]);
    }
    const erased = await as("admin", (user) => runPrivacyDeleteForLead(user as never, account.leadId));
    equal([erased.status, erased.deletedCounts.portalAccounts, erased.deletedCounts.portalSubmissions], ["COMPLETED", 1, 1], `the request goes through: ${JSON.stringify(erased)}`);
    const [shell] = await q(`select name, email, phone, "leadId", status, source from "PortalAccount" where id = $1`, [account.id]);
    equal(shell, { name: "", email: null, phone: null, leadId: null, status: "ERASED", source: {} }, "an account without a person");
    const [left] = await q(`select answers, title, status, "leadId", "applicationId" from "PortalSubmission" where id = $1`, [id]);
    equal(left, { answers: {}, title: "", status: "CLOSED", leadId: null, applicationId: null }, "and an application without answers");
    for (const table of ["PortalFile", "PortalMessage", "PortalSession", "PortalSubmissionEvent"]) equal((await q(`select count(*)::int as count from "${table}" where "tenantId" = $1 and "${table === "PortalSubmissionEvent" ? "submissionId" : "accountId"}" = $2`, [tenantId, table === "PortalSubmissionEvent" ? id : account.id]))[0].count, 0, `nothing in ${table}`);
    equal((await q(`select count(*)::int as count from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2`, [tenantId, ashaEmail]))[0].count, 0, "nor a message to them");
    equal((await q(`select id, recipient, subject, body, "entityId", status from "CommunicationOutbox" where id = any($1::text[]) order by id`, [[older, sealed, told2]])), [sealed, told2].sort().map((mailId) => ({ id: mailId, recipient: "(deleted)", subject: null, body: "", entityId: null, status: "SENT" })), "what the sending service sent stays as an empty row");
    equal((await q(`select count(*)::int as count from "CommunicationDeliveryEvent" where "tenantId" = $1 and ("providerPayload"::text like $2 or "entityId" = $3)`, [tenantId, `%${ashaEmail}%`, account.leadId]))[0].count, 0, "and no delivery event names them");
    ok(stored.length > 0 && (await Promise.all(stored.map((key) => readPrivateFile(key).then(() => false, () => true)))).every(Boolean), "the stored files are gone too");
    equal((await q(`select answers ->> 'firstName' as name from "PortalSubmission" where id = $1`, [noorId]))[0].name, "Noor", "somebody else's is as it was");
    // ---- "Choose for me": the sign-in template WhatsApp codes use, and the partners a link can be made for
    {
      const connection = randomUUID(), pick = () => runWithTenantContext({ tenantId, userId: ids.admin, roleId: null }, () => signInTemplateId(direct, tenantId));
      await q(`insert into "WhatsAppConnection" (id, "tenantId", provider, name, "accountId") values ($1, $2, 'META', 'Codes', $1)`, [connection, tenantId]);
      const template = async (name: string, category: string, status = "APPROVED", hidden = false) => (await q(`insert into "WhatsAppTemplate" (id, "tenantId", "connectionId", name, source, language, category, status, "isHidden") values ($1, $2, $3, $4, 'SYNCED', 'en', $5, $6, $7) returning id`, [randomUUID(), tenantId, connection, name, category, status, hidden]))[0].id as string;
      await template("a_offer", "MARKETING"); await template("b_waiting", "AUTHENTICATION", "PENDING"); await template("c_hidden", "AUTHENTICATION", "APPROVED", true);
      const right = await template("d_code", "AUTHENTICATION"); await template("e_code", "AUTHENTICATION");
      equal(await pick(), null, "no number yet: no template");
      await q(`insert into "WhatsAppNumber" (id, "tenantId", "connectionId", "externalId", "displayPhone") values ($1, $2, $3, $1, '+91 80000 00000')`, [randomUUID(), tenantId, connection]);
      equal(await pick(), right, "the first approved sign-in template that isn't hidden");
      // Do not WhatsApp and a reached limit don't hold a code back; a blocked number does. Meta is a stand-in.
      await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COMMUNICATIONS_WHATSAPP', 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenantId]);
      await q(`update "WhatsAppConnection" set secrets = $2 where id = $1`, [connection, sealSecretJson({ accessToken: randomUUID(), appSecret: randomUUID(), verifyToken: randomUUID() }, { tenantId, purpose: "whatsapp.connection", ref: credentialRef("whatsapp.connection", connection) })]);
      const [flagged] = await q(`update "Lead" set "doNotWhatsapp" = true where id = (select id from "Lead" where "tenantId" = $1 and phone like '+91%' order by id limit 1) returning phone`, [tenantId]);
      ok(flagged?.phone, "a lead that wants no WhatsApp");
      await q('insert into "TenantUsageLimit" ("tenantId", "maxMonthlyMessages") values ($1, 0)', [tenantId]);
      const sent: any[] = []; setMetaHttpForTests(async (_url, init) => { sent.push(JSON.parse(String(init.body))); return { status: 200, ok: true, text: JSON.stringify({ messages: [{ id: `wamid.${sent.length}` }] }) }; });
      try {
        const now = await as("admin", (user) => store.getPortal(user, portalId)), site = { tenantId, portalId, environment: "LIVE", isTest: false, portal: now.portal, settings: now.portal.settings, document: now.portal.draft, origin: `https://${live}`, hostname: live } as any;
        const ask = () => runWithTenantContext({ tenantId, userId: null, roleId: null }, () => askForCode(site, { channel: "WHATSAPP", destination: flagged.phone, purpose: "SIGN_IN", ip: ip() }));
        ok((await ask()).challenge, "a WhatsApp code goes out"); equal([sent.length, sent[0]?.to], [1, flagged.phone.replace(/\D/g, "")], "to that number");
        await q(`insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "createdAt") values ($1, $2, 'WHATSAPP', $3, 'STOP reply', now())`, [randomUUID(), tenantId, flagged.phone]);
        await refused(ask(), /couldn't send/, "not to a blocked number"); equal(sent.length, 1, "nothing more went out");
      } finally { setMetaHttpForTests(null); }
      ok(Array.isArray((await as("admin", (user) => team.portalOptions(user))).partners), "who may change the settings gets the partners");
    }
    // ---- Module off
    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'PORTALS'`, [tenantId]);
    forgetPortalHosts();
    equal((await call(browser(live), "programmes")).status, 404, "module off: the address has nothing");
    equal(portalErrorResponse(await as("admin", store.listPortals).catch((error) => error), "").status, 403, "nor has the screen");
    console.log(`portals-smoke: ${checks} checks passed`);
  } finally {
    process.env.ENFORCE_TENANT_RLS = "false";
    for (const { storageKey } of await q(`select "storageKey" from "FileObject" where "tenantId" = any($1::text[])`, [[tenantId, other.tenantId]])) await deletePrivateFile(storageKey).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    for (const id of [tenantId, other.tenantId]) {
      for (const table of ["UserSession", "PasswordHistory"]) await q(`delete from "${table}" where "userId" in (select id from "User" where "tenantId" = $1)`, [id]).catch(() => undefined);
      for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]).catch(() => undefined);
    }
    await direct.end();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
