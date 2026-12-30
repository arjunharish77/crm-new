/**
 * Local-only real-database check of staff on somebody's part of a portal (docs/crm/modules/portals.md): a sign-in link,
 * looking at the portal as a person, and filling in for somebody. Everything on the portal goes through its own routes,
 * as a browser would send it, with every way around the rules that we could think of.
 * No message, payment or provider is real. Two temporary workspaces, removed afterwards.
 * Run: npx tsx scripts/portal-staff-access-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import { readdirSync } from "fs";
import { join, resolve } from "path";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { newId } from "../src/lib/portals/blocks";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { erasePortalPerson, portalDataAbout } from "../src/lib/server/portals/erase";
import { forgetPortalHosts } from "../src/lib/server/portals/hosts";
import * as access from "../src/lib/server/portals/staff-access";
import * as staff from "../src/lib/server/portals/staff";
import * as store from "../src/lib/server/portals/store";
import { sendWaiting } from "../src/lib/server/portals/submissions";
import { syncSubmission } from "../src/lib/server/portals/sync";
import { clear } from "../src/lib/server/portals/watch";
import { deletePrivateFile } from "../src/lib/storage/file-storage";

process.env.FILE_SCANNER = "test";
process.env.TENANT_CUSTOM_DOMAINS_ENABLED = "true";
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const secret = () => randomUUID().replace(/-/g, "");
const PDF = () => Buffer.from(`%PDF-1.4\n% ${randomUUID()}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF`);
const PERSON = "__Host-portal_session", STAFF = "__Host-portal_staff";

const ROOT = "src/app/api/portal";
const files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(folder, entry.name)) : entry.name === "route.ts" ? [join(folder, entry.name)] : []));
const ROUTES = files(ROOT).map((file) => { const names: string[] = [], pattern = `/api/portal${file.slice(ROOT.length, -"/route.ts".length)}`.replace(/\[([^\]]+)\]/g, (_all, name: string) => { names.push(name); return "([^/]+)"; }); return { file, names, pattern: new RegExp(`^${pattern}$`) }; });
type Reply = { status: number; body: any; raw: string; cookies: Record<string, string>; headers: Headers };

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Client } = require("pg"), direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(work, (error: any) => { assert.match(String(error?.userMessage ?? error?.message), pattern, label); return true; }, label); checks++; };
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `ps.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: `Aa1!${secret()}` });
  const one = await workspace("Portal staff"), two = await workspace("Portal staff other"), { tenantId } = one, both = [one, two];
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  // Everything the server prints, to look for secrets in at the end.
  const printed: string[] = [], tokens: string[] = [];
  for (const name of ["log", "info", "warn", "error"] as const) { const own = console[name].bind(console); console[name] = (...parts: unknown[]) => { printed.push(parts.map(String).join(" ")); own(...parts); }; }
  try {
    for (const { tenantId: id } of both) for (const key of ["PORTALS", "PRODUCT_CATALOG"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), id, key]);
    const ids: Record<string, string> = { admin: one.userId, stranger: two.userId };
    const as = async <T>(who: string, work: (user: any) => Promise<T>, more: object = {}): Promise<T> => { const [row] = await q(`select "roleId", "tenantId" from "User" where id = $1`, [ids[who]]); return runWithTenantContext({ tenantId: row.tenantId, userId: ids[who], roleId: row.roleId }, async () => work({ ...(await getCurrentUserById(ids[who])), ...more })); };
    const modules = { leads: "full", opportunities: "full", activities: "full", applications: "full", portals: "read" };
    const roleIds: Record<string, string> = {};
    const role = async (key: string, permissions: object) => { roleIds[key] = randomUUID(); ids[key] = randomUUID(); await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleIds[key], tenantId, key, JSON.stringify(permissions)]); await q(`insert into "User" (id, "tenantId", "roleId", name, email, password, status, "updatedAt") values ($1, $2, $3, $4, $5, 'x', 'ACTIVE', now())`, [ids[key], tenantId, roleIds[key], `Staff ${key}`, `${key}.${ids[key].slice(0, 8)}@smoke.invalid`]); };
    await role("clerk", { modules, recordAccess: "ALL" });
    await role("manager", { modules: { ...modules, portals: "full" }, recordAccess: "ALL" });
    await role("narrow", { modules, recordAccess: "OWN" });
    await role("reader", { modules: { ...modules, leads: "read" }, recordAccess: "ALL" });
    await role("masked", { modules, recordAccess: "ALL", fieldPermissions: { leads: { phone: "hidden" } } });
    await role("locked", { modules, recordAccess: "ALL", fieldPermissions: { leads: { company: "readonly" } } });
    await role("partner", { isPartnerRole: true, modules: { portals: "full" } });

    // ---- Two portals of one workspace, one of another
    const field = (key: string, type: string, label: string, rest: object = {}) => ({ id: newId(), key, type, label, required: true, width: "full", ...rest });
    async function portal(who: string, name: string, tenant: string): Promise<{ id: string; live: string; staging: string }> {
      const { id } = await as(who, (user) => store.createPortal(user, { name, packKey: "request" }));
      await as(who, async (user) => {
        const now = await store.getPortal(user, id), document = structuredClone(now.portal.draft) as any;
        document.pages.find((page: any) => page.path === "privacy").sections = [{ id: newId(), type: "section", props: { width: "narrow" }, children: [{ id: newId(), type: "text", props: { html: "<p>We keep what you send for two years.</p>" } }] }];
        const main = document.forms.find((form: any) => form.purpose === "SUBMISSION");
        main.declaration = "What I wrote is true.";
        main.steps = [
          { id: "about", title: "About you", fields: [field("firstName", "text", "First name", { mapTo: "lead.firstName" }), field("phone", "phone", "Phone number", { mapTo: "lead.phone" }), field("company", "text", "Where you work", { mapTo: "lead.company", required: false })] },
          { id: "wishes", title: "Your wishes", fields: [field("reason", "text", "What do you need?"), field("paper", "file", "A paper", { accept: ["pdf"], required: false }), field("agree", "consent", "I agree to the house rules")] },
        ];
        await store.saveDraft(user, id, { document, baseRevision: now.portal.draftRevision });
      });
      for (const to of ["LIVE", "STAGING"]) await as(who, (user) => store.publishPortal(user, id, { to }));
      const hosts: Record<string, string> = {};
      for (const environment of ["LIVE", "STAGING"]) { hosts[environment] = `${environment.toLowerCase()}-${id.slice(0, 8)}.example.test`; await q(`insert into "PortalDomain" (id, "tenantId", "portalId", environment, hostname, token, status, "isMain", "checkedAt") values ($1, $2, $3, $4, $5, $6, 'CONNECTED', true, now())`, [randomUUID(), tenant, id, environment, hosts[environment], secret()]); }
      return { id, live: hosts.LIVE, staging: hosts.STAGING };
    }
    const main = await portal("admin", "Main portal", tenantId), second = await portal("admin", "Second portal", tenantId), foreign = await portal("stranger", "Other portal", two.tenantId);
    forgetPortalHosts();

    /** One request, as a browser sends it, to the route Next would pick. In a context of its own, as in the server. */
    let clock = 0;
    const call = async (host: string, method: string, path: string, { body, cookies = {}, form }: { body?: unknown; cookies?: Record<string, string>; form?: FormData } = {}): Promise<Reply> => {
      const url = new URL(`https://${host}/api/portal/${path}`), route = ROUTES.map((entry) => ({ entry, match: entry.pattern.exec(url.pathname) })).filter((found) => found.match).sort((a, b) => a.entry.names.length - b.entry.names.length)[0];
      assert.ok(route, `no route for ${path}`);
      const handler = (await import(resolve(route.entry.file)))[method], params = Object.fromEntries(route.entry.names.map((name, at) => [name, decodeURIComponent(route.match![at + 1])]));
      assert.equal(typeof handler, "function", `${method} ${path}`);
      const headers = new Headers({ host, "user-agent": "Test browser", "x-forwarded-for": `10.9.${Math.floor(clock / 200)}.${1 + (clock++ % 200)}`, ...(Object.keys(cookies).length ? { cookie: Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join("; ") } : {}), ...(form ? {} : { "content-type": "application/json" }) });
      const request = new Request(url, { method, headers, body: form ?? (body === undefined ? undefined : JSON.stringify(body)) });
      const response = await new Promise<Response>((done, fail) => setImmediate(() => { handler(request, { params: Promise.resolve(params) }).then(done, fail); }));
      const raw = await response.text(), set: Record<string, string> = {};
      for (const line of response.headers.getSetCookie()) { const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!; set[name] = value; }
      let parsed: any = null; try { parsed = JSON.parse(raw); } catch { /* a file */ }
      return { status: response.status, body: parsed, raw, cookies: set, headers: response.headers };
    };
    const keyOf = (url: string) => { const key = new URL(url).hash.slice(1); assert.match(key, /^[A-Za-z0-9_-]{43}$/); tokens.push(key); return key; };

    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now()) on conflict do nothing`, [randomUUID(), tenantId]);
    const [{ id: leadObject }] = await q(`select id from "ObjectDefinition" where "tenantId" = $1 and name = 'lead' limit 1`, [tenantId]);
    const lead = async (name: string, ownerId: string | null = ids.clerk, rest: { email?: string | null; phone?: string } = {}) => { const id = randomUUID(); await q(`insert into "Lead" (id, "tenantId", "objectId", name, email, phone, company, "ownerId", "updatedAt") values ($1, $2, $7, $3, $4, $5, 'Blue Ltd', $6, now())`, [id, tenantId, name, rest.email === undefined ? `${id.slice(0, 8)}@smoke.invalid` : rest.email, rest.phone ?? "+919812345678", ownerId, leadObject]); return id; };
    const person = async (name: string, { portalId = main.id, tenant = tenantId, isTest = false, leadId = null as string | null, agreed = true } = {}) => { const id = randomUUID(); await q(`insert into "PortalAccount" (id, "tenantId", "portalId", "isTest", name, email, phone, "leadId", "emailVerifiedAt") values ($1, $2, $3, $4, $5, $6, '+919812345678', $7, now())`, [id, tenant, portalId, isTest, name, `${id.slice(0, 8)}@smoke.invalid`, leadId]); if (agreed) await q(`insert into "PortalConsent" (id, "tenantId", "portalId", "accountId", kind, wording, "wordingHash", "versionId") select $1, $2, $3, $4, 'PRIVACY', 'x', 'x', "liveVersionId" from "Portal" where id = $3`, [randomUUID(), tenant, portalId, id]); return id; };
    const link = (accountId: string, who = "admin", more: object = {}) => as(who, (user) => access.makeSignInLink(user, accountId), more);
    const enter = (host: string, key: string, body: object = {}) => call(host, "POST", "sign-in/link", { body: { token: key, ...body } });
    const count = async (sql: string, args: unknown[]) => Number((await q(`select count(*)::int as n ${sql}`, args))[0].n);

    // ==== A. The sign-in link =======================================================================================
    const ashaLead = await lead("Asha Demo"), asha = await person("Asha Demo", { leadId: ashaLead });
    for (const who of ["clerk", "manager", "reader"]) await refused(link(asha, who), /Only a workspace admin/, `${who} can't make a link`);
    await refused(link(asha, "partner"), /./, "a partner can't");
    await refused(link(asha, "admin", { isImpersonating: true }), /signed in as somebody else/, "nor an admin who is signed in as somebody else");
    await refused(link(asha, "admin", { changeSource: { kind: "AI_APP", label: "An app" } }), /AI app/, "nor an AI app of an admin");
    await refused(link(asha, "stranger"), /doesn't have an account/, "nor the admin of another workspace");
    equal(await count(`from "PortalAccess" where "tenantId" = any($1)`, [[tenantId, two.tenantId]]), 0, "and nothing was made");

    const first = await link(asha), firstKey = keyOf(first.url);
    equal([new URL(first.url).pathname + new URL(first.url).search, new URL(first.url).hostname, first.hours], ["/sign-in-link", main.live, 24], "the key stands behind the #, on the portal's own address");
    const next = await link(asha), key = keyOf(next.url);
    equal((await enter(main.live, firstKey)).body.code, "LINK_ENDED", "a newer link ends the one before");
    equal((await as("admin", (user) => access.signInLink(user, asha))).link!.createdByName, "Demo Admin", "admins see that there is one, and not the link");
    equal([(await enter(second.live, key)).status, (await enter(main.staging, key)).status, (await enter(foreign.live, key)).status, (await enter(main.live, `${key.slice(0, 42)}${key.endsWith("A") ? "B" : "A"}`)).status, (await enter(main.live, "' or 1=1 --")).status], [410, 410, 410, 410, 410], "it works on no other portal, not on staging, in no other workspace, and not when it is changed");
    const pair = await Promise.all([enter(main.live, key), enter(main.live, key), enter(main.live, key)]);
    equal(pair.map((entry) => entry.status).sort(), [200, 410, 410], "of several at once one gets in");
    const cookies = { [PERSON]: pair.find((entry) => entry.status === 200)!.cookies[PERSON] }, me = await call(main.live, "GET", "me", { cookies });
    equal([me.status, me.body.account.name], [200, "Asha Demo"], "signed in as the person");
    equal((await enter(main.live, key)).body.message, "This link has ended. Ask for a new one.", "and never again");
    const [session] = await q(`select origin from "PortalSession" where "accountId" = $1`, [asha]);
    equal([session.origin.kind, session.origin.userId, session.origin.userName], ["LINK", ids.admin, "Demo Admin"], "the session says that it began with a link, and whose");
    const sent = async (jar: Record<string, string>, host = main.live) => { const made = await call(host, "POST", "submissions", { cookies: jar, body: { requestKey: randomUUID() } }); assert.equal(made.status, 201, made.raw); return made.body.id as string; };
    const see = async (jar: Record<string, string>, id: string, host = main.live) => (await call(host, "GET", `submissions/${id}`, { cookies: jar })).body.submission;
    const save = async (jar: Record<string, string>, id: string, answers: object) => { const now = await see(jar, id); return call(main.live, "PATCH", `submissions/${id}`, { cookies: jar, body: { answers: { ...now.answers, ...answers }, revision: now.revision } }); };
    const send = async (jar: Record<string, string>, id: string, more: object = {}) => { const now = await see(jar, id); return call(main.live, "POST", `submissions/${id}/send`, { cookies: jar, body: { revision: now.revision, declaration: true, ...more } }); };
    const early = await sent(cookies);
    await save(cookies, early, { reason: "A new roof", agree: true });
    equal((await send(cookies, early)).body.status, "SUBMITTED", "they may do everything");
    equal((await q(`select origin->>'kind' as kind from "PortalConsent" where "accountId" = $1 and kind = 'DECLARATION'`, [asha])).map((entry) => entry.kind), ["LINK"], "and what they agree to says how they came in");

    // Somebody who never agreed is asked first; the link isn't used up by that, nor by programs that open it.
    const newLead = await lead("New Person"), made = await as("admin", (user) => access.makeSignInLinkForLead(user, main.id, { leadId: newLead })), newKey = keyOf(made.url);
    const [fresh] = await q(`select "leadId", "emailVerifiedAt", kind from "PortalAccount" where id = $1`, [made.accountId]);
    equal([fresh.leadId, fresh.emailVerifiedAt, fresh.kind], [newLead, null, "PERSON"], "a lead without an account gets one, with an address that isn't proven");
    equal((await as("admin", (user) => access.makeSignInLinkForLead(user, main.id, { leadId: newLead }))).accountId, made.accountId, "and only one");
    const again = await as("admin", (user) => access.makeSignInLinkForLead(user, main.id, { leadId: newLead })), askKey = keyOf(again.url);
    equal((await enter(main.live, newKey)).status, 410, "that ended the first link");
    const asks = await enter(main.live, askKey);
    equal([asks.body, asks.cookies[PERSON]], [{ next: "CONSENT" }, undefined], "they are asked to agree first, and aren't signed in yet");
    equal((await enter(main.live, askKey, { agree: { consent: false } })).body.fields, { consent: "Please tick this to go on" }, "without the tick it doesn't go on");
    equal((await enter(main.live, askKey, { agree: { consent: true } })).status, 200, "with it they are in");
    equal((await q(`select kind, origin->>'userName' as by from "PortalConsent" where "accountId" = $1`, [made.accountId])), [{ kind: "PRIVACY", by: "Demo Admin" }], "what they agreed to is kept, with whose link it was");
    await refused(as("admin", async (user) => access.makeSignInLinkForLead(user, main.id, { leadId: await lead("No Address", null, { email: null }) })), /no email address/, "a lead without an address needs one first");
    const [{ email: ashaMail }] = await q(`select email from "PortalAccount" where id = $1`, [asha]);
    await refused(as("admin", async (user) => access.makeSignInLinkForLead(user, main.id, { leadId: await lead("Same Address", null, { email: ashaMail }) })), /Another lead's account/, "an address of somebody else's account isn't taken over");
    await refused(as("admin", (user) => access.makeSignInLinkForLead(user, foreign.id, { leadId: newLead })), /doesn't exist/, "another workspace's portal isn't there");
    await refused(as("stranger", (user) => access.makeSignInLinkForLead(user, foreign.id, { leadId: newLead })), /isn't there/, "nor another workspace's lead");

    // Ended in every other way
    const bala = await person("Bala Demo"), old = keyOf((await link(bala)).url);
    await q(`update "PortalAccess" set "expiresAt" = now() - interval '1 second' where "accountId" = $1`, [bala]);
    equal((await enter(main.live, old)).status, 410, "after its time it is over");
    const off = keyOf((await link(bala)).url);
    await refused(as("clerk", (user) => access.cancelSignInLink(user, bala)), /Only a workspace admin/, "only admins cancel one");
    await as("admin", (user) => access.cancelSignInLink(user, bala));
    equal([(await enter(main.live, off)).status, (await as("admin", (user) => access.signInLink(user, bala))).link], [410, null], "a cancelled link is over");
    const shut = keyOf((await link(bala)).url), staffShut = keyOf((await as("clerk", async (user) => { await q(`update "PortalAccount" set "leadId" = $2 where id = $1`, [bala, await lead("Bala Demo")]); return access.startView(user, await (async () => { const id = randomUUID(); await q(`insert into "PortalSubmission" (id, "tenantId", "portalId", "accountId", "isTest", number, "packKey", "formId", "versionId", form, title, subject, answers, progress, "leadId", "syncStatus") select $1, "tenantId", "portalId", $2, false, 900, "packKey", "formId", "versionId", form, title, subject, '{}', 0, (select "leadId" from "PortalAccount" where id = $2), 'DONE' from "PortalSubmission" where id = $3`, [id, bala, early]); return id; })()); })).url);
    await as("admin", (user) => staff.blockAccount(user, bala, { blocked: true }));
    equal([(await enter(main.live, shut)).status, (await call(main.live, "POST", "staff/open", { body: { token: staffShut } })).status], [410, 410], "blocking somebody ends their links, and the ones of staff");
    await refused(link(bala), /blocked/, "and no new one is made");
    await as("admin", (user) => staff.blockAccount(user, bala, { blocked: false }));
    equal((await enter(main.live, shut)).status, 410, "an old link doesn't come back with them");
    const tester = await person("Test Demo", { isTest: true });
    await refused(link(tester), /Only testers/, "staging is for its testers");
    await q(`insert into "PortalTester" (id, "tenantId", "portalId", name, email) select $1, "tenantId", "portalId", name, email from "PortalAccount" where id = $2`, [randomUUID(), tester]);
    const testKey = keyOf((await link(tester)).url), testKey2 = async () => keyOf((await link(tester)).url);
    equal([(await enter(main.live, testKey)).status, (await enter(main.staging, testKey)).status], [410, 200], "their link works there and not on live");
    const late = await testKey2(); await q(`delete from "PortalTester" where "portalId" = $1`, [main.id]);
    equal((await enter(main.staging, late)).status, 410, "nor for somebody who isn't a tester any more");
    await q(`update "Portal" set status = 'PAUSED' where id = $1`, [second.id]);
    await refused(link(await person("Closed Demo", { portalId: second.id })), /closed at the moment/, "no link to a portal that is closed");
    await q(`update "Portal" set status = 'ACTIVE' where id = $1`, [second.id]);

    // ==== B. Looking at it as the person ============================================================================
    const view = (submissionId: string, who = "clerk", more: object = {}) => as(who, (user) => access.startView(user, submissionId), more), fillIn = (submissionId: string, who = "clerk", more: object = {}) => as(who, (user) => access.startFill(user, submissionId), more);
    const come = async (url: string, jar: Record<string, string> = {}, host = main.live) => { const answer = await call(host, "POST", "staff/open", { body: { token: keyOf(url) }, cookies: jar }); assert.equal(answer.status, 200, answer.raw); return { ...jar, [STAFF]: answer.cookies[STAFF], to: answer.body.to as string }; };
    for (const [who, pattern] of [["stranger", /doesn't exist/], ["narrow", /doesn't exist/], ["partner", /Partners can't/], ["masked", /details are hidden from you/]] as const) await refused(view(early, who), pattern, `${who} can't look`);
    await refused(view(early, "admin", { isImpersonating: true }), /signed in as somebody else/, "nor somebody who is somebody else already");
    await q(`insert into "PortalMessage" (id, "tenantId", "portalId", "accountId", "submissionId", "from", "authorId", "authorName", body) values ($1, $2, $3, $4, $5, 'STAFF', $6, 'Staff', 'Here is the answer.')`, [randomUUID(), tenantId, main.id, asha, early, ids.admin]);
    const own = await call(main.live, "GET", "me", { cookies });
    await q(`update "PortalAccount" set "lastSeenAt" = now() - interval '3 days' where id = $1`, [asha]);
    const photo = async () => { const all: unknown[] = []; for (const [sql, id] of [
      [`select * from "PortalAccount" where id = $1`, asha],
      [`select * from "PortalSubmission" where "accountId" = $1 order by id`, asha],
      [`select * from "PortalSession" where "accountId" = $1 order by id`, asha],
      [`select * from "PortalMessage" where "accountId" = $1 order by id`, asha],
      [`select * from "PortalConsent" where "accountId" = $1 order by id`, asha],
      [`select * from "PortalFile" where "accountId" = $1`, asha],
      [`select * from "PortalCharge" where "submissionId" = $1`, early],
      [`select * from "PortalInterview" where "accountId" = $1`, asha],
    ]) all.push(await q(sql, [id])); return JSON.stringify(all); };
    const door = await view(early), doorKey = new URL(door.url).hash.slice(1), looking = await come(door.url, cookies), jar = { [PERSON]: cookies[PERSON], [STAFF]: looking[STAFF] };
    equal([looking.to.endsWith(early), (await call(main.live, "POST", "staff/open", { body: { token: doorKey } })).status, (await enter(main.live, doorKey)).status], [true, 410, 410], "the way in works once, leads to the submission, and is no sign-in link");
    equal((await call(main.live, "GET", "me", { cookies: { [PERSON]: looking[STAFF] } })).status, 401, "its key opens nothing as the person's own");
    const before = await photo(), list = await call(main.live, "GET", "submissions", { cookies: jar }), detail = await see(jar, early), talk = await call(main.live, "GET", `messages?submission=${early}`, { cookies: jar });
    equal([(await call(main.live, "GET", "me", { cookies: jar })).body.account.name, list.body.submissions.map((entry: any) => entry.id), detail.answers.reason, talk.body.messages.length], ["Asha Demo", [early], "A new roof", 1], "they see what the person sees");
    equal([detail.canEdit, detail.canSubmit, detail.canWithdraw, detail.canTakeBack, detail.documents.some((entry: any) => entry.canUpload)], [false, false, false, false, false], "without anything to press");
    let tried = 0;
    for (const { file, names } of ROUTES) {
      const route = await import(resolve(file)), known: Record<string, string> = { id: early, fileId: "f", chargeId: "c", token: "t".repeat(20), assetId: "a", receiptId: "r" }, path = file.slice(ROOT.length + 1, -"/route.ts".length).replace(/\[([^\]]+)\]/g, (_all, name: string) => known[name] ?? "x");
      void names;
      if (path.startsWith("staff/")) continue;
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) if (typeof route[method] === "function") { const answer = await call(main.live, method, path, { cookies: jar, body: {} }); equal([method, path, answer.status, answer.body?.code], [method, path, 403, "STAFF_VIEW"], `${method} ${path} is refused`); tried++; }
    }
    assert.ok(tried > 18, "every write was tried");
    equal((await photo()) === before, true, "and looking left nothing behind: no last seen, nothing read, nothing changed");
    equal([(await call(main.live, "GET", "pay/status?ref=x", { cookies: jar })).status, (await call(main.live, "GET", `pay/link/${"t".repeat(20)}`, { cookies: jar })).status], [403, 403], "nor can they look at what asks a payment company");
    equal([(await call(main.live, "GET", "me", { cookies })).body.account, (await call(main.live, "GET", "me", { cookies })).status], [own.body.account, 200], "the person's own sign-in goes on beside it");
    equal((await call(second.live, "GET", "me", { cookies: jar })).status, 401, "it is worth nothing on another portal");
    equal((await call(main.staging, "GET", "me", { cookies: jar })).status, 401, "nor on staging");
    // Rights that go away count at once, also in the middle of it.
    const early2 = await view(early, "locked").then((made) => come(made.url));
    equal((await call(main.live, "GET", "me", { cookies: { [STAFF]: early2[STAFF] } })).status, 200, "another colleague looks");
    await q(`update "Role" set permissions = jsonb_set(permissions, '{fieldPermissions}', '{"leads":{"phone":"hidden"}}') where id = $1`, [roleIds.locked]);
    equal((await call(main.live, "GET", "me", { cookies: { [STAFF]: early2[STAFF] } })).status, 401, "until the phone number is hidden from them");
    await q(`update "Role" set permissions = jsonb_set(permissions, '{fieldPermissions}', '{"leads":{"company":"readonly"}}') where id = $1`, [roleIds.locked]);
    equal((await call(main.live, "GET", "me", { cookies: { [STAFF]: early2[STAFF] } })).status, 401, "and that session doesn't come back");
    const gone = await view(early, "locked").then((made) => come(made.url));
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [ids.locked]);
    equal((await call(main.live, "GET", "me", { cookies: { [STAFF]: gone[STAFF] } })).status, 401, "nor does one of somebody who was switched off");
    await q(`update "User" set status = 'ACTIVE' where id = $1`, [ids.locked]);
    const out = await call(main.live, "GET", "signout", { cookies: jar });
    equal([out.status, out.cookies[STAFF], out.cookies[PERSON], (await call(main.live, "GET", "me", { cookies: { [STAFF]: jar[STAFF] } })).status, (await call(main.live, "GET", "me", { cookies })).status], [303, "", undefined, 401, 200], "signing out ends the looking and nobody's own sign-in");
    const brief = await view(early).then((made) => come(made.url));
    await q(`update "PortalAccess" set "createdAt" = "createdAt" - interval '31 minutes', "expiresAt" = "expiresAt" - interval '31 minutes', "usedAt" = "usedAt" - interval '31 minutes', "sessionExpiresAt" = "sessionExpiresAt" - interval '31 minutes' where "createdBy" = $1 and "sessionEndedAt" is null`, [ids.clerk]);
    equal((await call(main.live, "GET", "me", { cookies: { [STAFF]: brief[STAFF] } })).status, 401, "after half an hour it is over");
    const ends = await view(early).then((made) => come(made.url));
    equal([(await call(main.live, "POST", "staff/end", { cookies: { [STAFF]: ends[STAFF] }, body: {} })).status, (await call(main.live, "GET", "me", { cookies: { [STAFF]: ends[STAFF] } })).status], [200, 401], "and at once when they say so");
    // Something of the same person that this colleague can't open: then they can't look at all.
    const secretLead = await lead("Other Owner", ids.admin), hiddenOne = randomUUID();
    await q(`update "Lead" set "ownerId" = $2 where id = $1`, [ashaLead, ids.narrow]);
    equal((await view(early, "narrow")).url.includes("/staff-view#"), true, "the owner of the lead may look");
    await q(`insert into "PortalSubmission" (id, "tenantId", "portalId", "accountId", "isTest", number, "packKey", "formId", "versionId", form, title, subject, answers, progress, "leadId", "syncStatus") select $1, "tenantId", "portalId", "accountId", false, 901, "packKey", "formId", "versionId", form, 'Hidden one', subject, '{}', 0, $3, 'DONE' from "PortalSubmission" where id = $2`, [hiddenOne, early, secretLead]);
    await refused(view(early, "narrow"), /more on this portal than you can open/, "but not when something of theirs isn't theirs to open");
    await q(`delete from "PortalSubmission" where id = $1`, [hiddenOne]);

    // ==== C. Filling in for somebody ================================================================================
    const chitra = await lead("Chitra Demo"), other = await sent(cookies), start = (who: string, leadId: string, more: object = {}) => as(who, (user) => access.startNew(user, main.id, { leadId, requestKey: randomUUID() }), more);
    await refused(start("reader", chitra), /can't change leads/, "who can't change leads can't fill in");
    await refused(start("narrow", chitra), /isn't there/, "nor for a lead they can't open");
    await refused(start("partner", chitra), /./, "nor a partner from here");
    await refused(start("clerk", chitra, { isImpersonating: true }), /signed in as somebody else/, "nor somebody who is somebody else already");
    const begun = await start("clerk", chitra), filling = await come(begun.url), mine = begun.submissionId, staffJar = { [STAFF]: filling[STAFF] };
    equal([begun.existing, filling.to.endsWith(mine), (await start("clerk", chitra)).submissionId], [false, true, mine], "one is started, its form opens, and a second try finds it again");
    const [chitraAccount] = await q(`select a.id, a."leadId" from "PortalAccount" a join "PortalSubmission" s on s."accountId" = a.id where s.id = $1`, [mine]);
    equal(chitraAccount.leadId, chitra, "it belongs to the lead");
    for (const [method, path, body] of [["GET", `submissions/${other}`], ["PATCH", `submissions/${other}`, { answers: {}, revision: 1 }], ["POST", `submissions/${other}/send`, { revision: 1 }], ["POST", `submissions/${mine}/withdraw`, {}], ["DELETE", `submissions/${mine}/send`], ["POST", "submissions", { requestKey: randomUUID() }], ["POST", "messages", { body: "x", requestKey: randomUUID() }], ["GET", "messages"], ["PATCH", "me", { name: "Other" }], ["POST", "sign-in/code", { email: "x@example.com" }], ["POST", "signout", {}], ["POST", "pay/charges/c", {}], ["POST", "enquiry", {}]] as const) equal([method, path, (await call(main.live, method, path, { cookies: staffJar, body: method === "GET" || method === "DELETE" ? undefined : body })).status], [method, path, 403], `${method} ${path} isn't for them`);
    equal((await call(main.live, "GET", "submissions", { cookies: staffJar })).body.submissions.map((entry: any) => entry.id), [mine], "they see that one only");
    // Straight at the functions too, past the first check: the submission itself holds.
    const { ownSubmission } = await import("../src/lib/server/portals/submission-row");
    await refused(runWithTenantContext({ tenantId, userId: null, roleId: null }, () => ownSubmission({ tenantId, portalId: main.id, isTest: false }, { id: asha, kind: "PERSON", staff: { mode: "FILL", submissionId: mine } } as never, other)), /isn't here/, "and another one isn't there for them");
    const filled = await save(staffJar, mine, { reason: "Paint the house", company: "Green Ltd", agree: true });
    equal([filled.status, filled.body.answers.reason, filled.body.answers.agree], [200, "Paint the house", undefined], "answers are saved; what the person agrees to is left to them");
    const paper = new FormData(); paper.set("fieldKey", "paper"); paper.set("requestKey", randomUUID()); paper.set("file", new File([PDF()], "paper.pdf", { type: "application/pdf" }));
    equal((await call(main.live, "POST", `submissions/${mine}/files`, { cookies: staffJar, form: paper })).status, 201, "a file goes in as well");
    const given = await send(staffJar, mine, { declaration: false });
    equal([given.body.status, (await call(main.live, "PATCH", `submissions/${mine}`, { cookies: staffJar, body: { answers: {}, revision: 99 } })).body.code], ["WAITING_CONFIRM", "LOCKED"], "handed over, it is the person's");
    equal(await count(`from "PortalConsent" where "submissionId" = $1`, [mine]), 0, "and nobody agreed to anything for them");
    const shown = await as("admin", (user) => staff.submissionForStaff(user, mine));
    equal([shown.sections.flatMap((entry) => entry.fields).filter((entry) => entry.filledBy).map((entry) => entry.key).sort(), shown.events.filter((event) => event.actorKind === "STAFF").map((event) => event.kind).sort()], [["company", "reason"], ["FILE_UPLOADED", "STAFF_FILLED", "STARTED", "WAITING_CONFIRM"]], "staff see who filled in what");
    equal(shown.events.every((event) => event.kind !== "STAFF_FILLED" || (event.actorName === "Staff clerk" && !JSON.stringify(event.details).includes("Paint"))), true, "with a name, and never an answer in the history");
    const hers = { [PERSON]: (await enter(main.live, keyOf((await link(chitraAccount.id)).url), { agree: { consent: true } })).cookies[PERSON] }, check = await see(hers, mine);
    equal([check.canEdit, check.answers.reason, JSON.stringify(check).includes("Staff clerk")], [true, "Paint the house", false], "the person reads and changes it, and isn't told who it was");
    equal((await send(hers, mine)).body.code, "INCOMPLETE", "it doesn't go in without their own tick");
    await save(hers, mine, { reason: "Paint the garage", agree: true });
    equal((await send(hers, mine)).body.status, "SUBMITTED", "they send it in themselves");
    equal(Object.keys((await q(`select "staffAnswers" as marks from "PortalSubmission" where id = $1`, [mine]))[0].marks), ["company"], "what they changed is theirs now");

    // Reopened, changed by staff, and only that part for the person to check
    await as("admin", (user) => staff.reopenSubmission(user, mine, { sections: ["wishes"], note: "Which colour?" }));
    const back = await fillIn(mine).then((entry) => come(entry.url)), backJar = { [STAFF]: back[STAFF] };
    await save(backJar, mine, { reason: "Paint it blue", company: "Not open" });
    equal((await send(backJar, mine, { declaration: false })).body.status, "WAITING_CONFIRM", "handed over again");
    const part = await see(hers, mine);
    equal([part.openSections, part.answers.reason, part.answers.company], [["wishes"], "Paint it blue", "Green Ltd"], "only the reopened part was changed, and is open for the person");
    equal((await send(hers, mine)).body.status, "SUBMITTED", "and goes in once more");

    // Hidden and read-only questions
    const dev = await lead("Dev Demo"), hiddenFill = await start("masked", dev).then(async (entry) => ({ id: entry.submissionId, jar: { [STAFF]: (await come(entry.url))[STAFF] } }));
    const maskedSees = await call(main.live, "GET", `submissions/${hiddenFill.id}`, { cookies: hiddenFill.jar });
    equal([maskedSees.raw.includes("9812345678"), maskedSees.raw.includes("Phone number"), maskedSees.body.submission.answers.phone], [false, false, undefined], "a hidden question and its answer aren't in what they get");
    equal([(await call(main.live, "GET", "me", { cookies: hiddenFill.jar })).body.account.phone, (await call(main.live, "GET", "submissions", { cookies: hiddenFill.jar })).raw.includes("9812345678")], [null, false], "nor anywhere else");
    const slipped = await save(hiddenFill.jar, hiddenFill.id, { reason: "A shed", phone: "+911111111111" });
    equal([slipped.status, slipped.raw.includes("9812345678"), (await q(`select answers->>'phone' as phone from "PortalSubmission" where id = $1`, [hiddenFill.id]))[0].phone], [200, false, "+919812345678"], "an answer slipped in for it changes nothing and gives nothing away");
    const stale = await call(main.live, "PATCH", `submissions/${hiddenFill.id}`, { cookies: hiddenFill.jar, body: { answers: {}, revision: 1 } });
    equal([stale.body.code, stale.raw.includes("9812345678")], ["CHANGED", false], "nor does the newest version after a clash");
    await q(`update "PortalSubmission" set answers = answers - 'phone' where id = $1`, [hiddenFill.id]);
    equal((await send(hiddenFill.jar, hiddenFill.id, { declaration: false })).body.status, "WAITING_CONFIRM", "what they can't answer is left to the person");
    const ela = await lead("Ela Demo"), lockedFill = await start("locked", ela).then(async (entry) => ({ id: entry.submissionId, jar: { [STAFF]: (await come(entry.url))[STAFF] } }));
    await save(lockedFill.jar, lockedFill.id, { reason: "A fence", company: "Changed Ltd" });
    equal((await q(`select answers->>'company' as company from "PortalSubmission" where id = $1`, [lockedFill.id]))[0].company, null, "a read-only field stays as it was");

    // Sent in by staff right away
    await q(`update "Portal" set settings = jsonb_set(settings, '{staff}', '{"sendIn":"BY_STAFF"}') where id = $1`, [main.id]);
    const faiz = await lead("Faiz Demo"), direct2 = await start("clerk", faiz).then(async (entry) => ({ id: entry.submissionId, jar: { [STAFF]: (await come(entry.url))[STAFF] } }));
    await save(direct2.jar, direct2.id, { reason: "A gate", agree: true });
    equal((await send(direct2.jar, direct2.id, { declaration: false })).body.code, "DECLARATION", "the declaration has to be ticked");
    equal((await send(direct2.jar, direct2.id)).body.status, "SUBMITTED", "then it is in");
    equal(await count(`from "CommunicationOutbox" where "tenantId" = $1 and recipient = (select a.email from "PortalAccount" a join "PortalSubmission" s on s."accountId" = a.id where s.id = $2) and subject like 'We have your%'`, [tenantId, direct2.id]), 1, "the person hears of it, also at an address they haven't proven yet");
    const [declared] = await q(`select wording, origin from "PortalConsent" where "submissionId" = $1`, [direct2.id]);
    equal([declared.origin.kind, declared.origin.userId, declared.wording.includes("Given by Staff clerk")], ["STAFF", ids.clerk, true], "and says that staff gave it, and who");
    const gita = await lead("Gita Demo"), blind = await start("masked", gita).then(async (entry) => ({ id: entry.submissionId, jar: { [STAFF]: (await come(entry.url))[STAFF] } }));
    await save(blind.jar, blind.id, { reason: "A path", agree: true }); await q(`update "PortalSubmission" set answers = answers - 'phone' where id = $1`, [blind.id]);
    const cant = await send(blind.jar, blind.id);
    equal([cant.status, cant.body.message, cant.raw.includes("hone")], [422, "A question that you can't answer isn't answered yet. Ask the person, or an admin.", false], "it doesn't go in with a gap they can't see, and doesn't say which");
    await refused(fillIn(direct2.id), /Ask for a change first/, "what was sent in is asked back first");

    // With a fee to pay first: the person pays, never the staff member
    const { createFee } = await import("../src/lib/server/portals/payments/catalog");
    await as("admin", (user) => createFee(user, { portalId: main.id, kind: "APPLICATION", name: "Demo fee", amountMinor: 50_000, dueWhen: "BEFORE_SUBMIT", neededToSubmit: true }));
    const hari = await lead("Hari Demo"), paid = await start("clerk", hari).then(async (entry) => ({ id: entry.submissionId, jar: { [STAFF]: (await come(entry.url))[STAFF] } }));
    await save(paid.jar, paid.id, { reason: "A bridge", agree: true });
    equal((await send(paid.jar, paid.id)).body.code, "FEE_DUE", "a fee is asked for before it goes in");
    const waits = await send(paid.jar, paid.id, { whenPaid: true }), [charge] = await q(`select id, status from "PortalCharge" where "submissionId" = $1`, [paid.id]);
    equal([waits.body.status, charge.status], ["WAITING_PAYMENT", "DUE"], "a fee that is due holds it, and stays with the person");
    for (const path of [`pay/charges/${charge.id}`, `pay/charges/${charge.id}/${"proof"}`]) if (ROUTES.some((entry) => entry.pattern.test(`/api/portal/${path}`))) equal([path, (await call(main.live, "POST", path, { cookies: paid.jar, body: {} })).status], [path, 403], "the staff member can't pay it");
    equal(await count(`from "PortalPayment" where "chargeId" = $1`, [charge.id]), 0, "and no payment was begun");
    const door2 = keyOf((await view(paid.id)).url), both2 = await Promise.all([0, 1, 2].map(() => call(main.live, "POST", "staff/open", { body: { token: door2 } })));
    equal(both2.map((entry) => entry.status).sort(), [200, 410, 410], "the way in for staff works once too, also when it is used at the same moment");

    // ==== What is written down =======================================================================================
    const log = (await q(`select action, details, "actorName" from "PortalLog" where "tenantId" = $1`, [tenantId])), actions = new Set(log.map((entry) => entry.action));
    equal(["LINK_MADE", "LINK_USED", "LINK_CANCELLED", "VIEWED_AS", "FILLING_FOR"].filter((action) => !actions.has(action)), [], "all of it is in the portal's history");
    const audit = await q(`select action, "userId" as "actorId" from "AuditLog" where "tenantId" = $1 and action like 'PORTAL_%'`, [tenantId]);
    equal([audit.some((entry) => entry.action === "PORTAL_VIEWED_AS" && entry.actorId === ids.clerk), audit.some((entry) => entry.action === "PORTAL_LINK_MADE" && entry.actorId === ids.admin)], [true, true], "and in the audit trail, with who it was");
    const kept: string[] = [printed.join("\n")];
    for (const table of ["PortalLog", "AuditLog", "PortalAccess", "PortalSession", "PortalSubmissionEvent", "PortalConsent", "PortalSubmission", "PortalAccount", "Notification"]) kept.push(JSON.stringify(await q(`select * from "${table}" where "tenantId" = $1`, [tenantId]).catch(() => [])));
    equal(tokens.filter((token) => kept.some((text) => text.includes(token))), [], `none of ${tokens.length} keys is in a table or in what the server printed`);

    // ==== The other workspace, and somebody who is erased ===============================================================
    // ==== Whose lead it is ==========================================================================================
    {
      // Somebody signs up with an address of their own and types another lead's phone; a rule of the workspace forbids two leads with one phone.
      const sync = (id: string) => runWithTenantContext({ tenantId, userId: null, roleId: null }, () => syncSubmission(tenantId, id));
      const mails = async (id: string) => (await q(`select o.subject, o.body from "CommunicationOutbox" o join "PortalSubmission" s on s.id = $2 join "PortalAccount" a on a.id = s."accountId" where o."tenantId" = $1 and o.recipient = a.email order by o."createdAt"`, [tenantId, id])) as Array<{ subject: string; body: string }>;
      await q(`insert into "DuplicateRule" (id, "tenantId", name, entity, fields, action, enabled, "updatedAt") values ($1, $2, 'Same phone', 'Lead', $3, 'BLOCK', true, now())`, [randomUUID(), tenantId, ["phone"]]);
      const veena = await lead("Veena Demo", ids.admin, { phone: "+919811111111" }), other = await person("Other Person");
      await q(`update "PortalAccount" set phone = '+919811111111' where id = $1`, [other]);
      const theirs = await sent({ [PERSON]: (await enter(main.live, keyOf((await link(other)).url))).cookies[PERSON] }); await sync(theirs);
      equal((await q(`select "leadId" from "PortalAccount" where id = $1`, [other]))[0].leadId, veena, "the rule ties their account to that lead");
      const forVeena = await as("admin", (user) => access.makeSignInLinkForLead(user, main.id, { leadId: veena }));
      equal([forVeena.accountId === other, (await q(`select name, email from "PortalAccount" where id = $1`, [forVeena.accountId]))[0].name], [false, "Veena Demo"], "a link made for the lead opens an account of the lead's own, never theirs");
      const forHer = await as("clerk", (user) => access.startNew(user, main.id, { leadId: veena, requestKey: randomUUID() }));
      equal((await q(`select "accountId" from "PortalSubmission" where id = $1`, [forHer.submissionId]))[0].accountId, forVeena.accountId, "and what staff fill in for the lead lands there too");
      keyOf(forVeena.url); keyOf(forHer.url);
      await q(`delete from "DuplicateRule" where "tenantId" = $1`, [tenantId]);

      // What staff fill in for a lead reaches the lead, and the person hears what they have to act on.
      await q(`update "Portal" set settings = jsonb_set(settings, '{staff}', '{"sendIn":"BY_STAFF"}') where id = $1`, [main.id]);
      const hari = await lead("Hari Demo"); await q(`update "Lead" set company = null where id = $1`, [hari]);
      const forHari = await as("clerk", (user) => access.startNew(user, main.id, { leadId: hari, requestKey: randomUUID() })), hariJar = { [STAFF]: (await come(forHari.url))[STAFF] } as Record<string, string>;
      await save(hariJar, forHari.submissionId, { reason: "A gate", company: "Green Ltd", agree: true });
      equal((await send(hariJar, forHari.submissionId, { whenPaid: true })).body.status, "WAITING_PAYMENT", "staff send it in, and a fee is open");
      const asked = (await mails(forHari.submissionId)).at(-1)!;
      equal([/waits for your payment$/.test(asked.subject), /A gate|500/.test(asked.body)], [true, false], "the person hears that it waits for them, without the answers or the amount");
      await q(`update "PortalCharge" set status = 'PAID', "paidMinor" = "payableMinor" where "submissionId" = $1`, [forHari.submissionId]);
      equal(await runWithTenantContext({ tenantId, userId: null, roleId: null }, () => sendWaiting(tenantId)), 1, "paid: it goes in"); await sync(forHari.submissionId);
      equal((await q(`select company from "Lead" where id = $1`, [hari]))[0].company, "Green Ltd", "and the lead has what they filled in");
      await as("admin", (user) => staff.reopenSubmission(user, forHari.submissionId, { sections: ["wishes"], note: "Which colour?" }));
      const news = (await mails(forHari.submissionId)).at(-1)!;
      equal([/^There is news about your /.test(news.subject), /Which colour/.test(news.body), /Sign in with this email address/.test(news.body)], [true, false, true], "asked for a change: the person hears that there is something, and not what, as the address isn't proven");
      // The lead gets another address: whoever reads the old one isn't the lead any more.
      await q(`update "Lead" set email = 'new.hari@smoke.invalid', company = null where id = $1`, [hari]);
      await q(`update "PortalSubmission" set status = 'SUBMITTED', "syncStatus" = 'PENDING' where id = $1`, [forHari.submissionId]); await sync(forHari.submissionId);
      equal((await q(`select company from "Lead" where id = $1`, [hari]))[0].company, null, "once the lead has another address, that account changes nothing on it");
    }

    if (process.env.ENFORCE_TENANT_RLS === "true") equal((await runWithTenantContext({ tenantId: two.tenantId, userId: null, roleId: null }, async () => (await import("../src/lib/db/query")).query(`select id from "PortalAccess"`))).length, 0, "the database keeps workspaces apart too");
    const last = keyOf((await link(chitraAccount.id)).url), lastLook = await view(mine, "admin").then((entry) => come(entry.url));
    const about = JSON.stringify(await runWithTenantContext({ tenantId, userId: ids.admin, roleId: null }, () => portalDataAbout(tenantId, chitra)));
    equal(about.includes("signed in with a link from us"), true, "their own data says how they came in when they agreed");
    await runWithTenantContext({ tenantId, userId: ids.admin, roleId: null }, () => erasePortalPerson({ id: ids.admin }, tenantId, chitra));
    equal([(await enter(main.live, last)).status, (await call(main.live, "GET", "me", { cookies: { [STAFF]: lastLook[STAFF] } })).status, (await call(main.live, "GET", "me", { cookies: hers })).status, await count(`from "PortalAccess" where "accountId" = $1`, [chitraAccount.id]), (await q(`select "staffAnswers" as marks from "PortalSubmission" where id = $1`, [mine]))[0].marks], [410, 401, 401, 0, {}], "somebody who was erased can't be signed in, looked at or filled in for");
    await refused(link(chitraAccount.id), /erased|doesn't have/, "and gets no new link");
    await q(`update "PortalAccess" set "createdAt" = "createdAt" - interval '9 days', "expiresAt" = "expiresAt" - interval '9 days', "usedAt" = "usedAt" - interval '9 days', "sessionExpiresAt" = "sessionExpiresAt" - interval '9 days' where "accountId" = $1`, [asha]);
    await clear(true);
    equal(await count(`from "PortalAccess" where "accountId" = $1`, [asha]), 0, "what is long over is cleared away");
    console.log(`PASS portal-staff-access-smoke (${checks} checks)`);
  } finally {
    process.env.ENFORCE_TENANT_RLS = "false";
    const tenants = both.map((entry) => entry.tenantId);
    for (const { storageKey } of await q(`select "storageKey" from "FileObject" where "tenantId" = any($1::text[])`, [tenants])) await deletePrivateFile(storageKey).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((entry) => entry.table_name as string);
    for (const id of tenants) {
      for (const table of ["UserSession", "PasswordHistory"]) await q(`delete from "${table}" where "userId" in (select id from "User" where "tenantId" = $1)`, [id]).catch(() => undefined);
      for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]).catch(() => undefined);
    }
    await direct.end();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
