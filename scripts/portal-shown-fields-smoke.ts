/**
 * Local-only real-database check of the fields of the CRM a portal shows people, and of an application as a PDF
 * (docs/crm/modules/portals.md): nothing unless chosen, who may choose what, a lead that isn't proven to be the
 * person's own, a field that is switched off, staff who may not see a field, exports, and other people's PDFs.
 * Two temporary workspaces, removed afterwards. Run: npx tsx scripts/portal-shown-fields-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { newId } from "../src/lib/portals/blocks";
import { saveCustomFieldValues } from "../src/lib/repositories/custom-field-values-postgres";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { forgetPortalHosts } from "../src/lib/server/portals/hosts";
import { submissionDetail } from "../src/lib/server/portals/page";
import { sheetForPerson, sheetForStaff } from "../src/lib/server/portals/sheet";
import { sheetResponse } from "../src/lib/server/portals/sheet-pdf";
import { siteForPortal, type AccountRow } from "../src/lib/server/portals/site";
import * as store from "../src/lib/server/portals/store";
import { startSubmission } from "../src/lib/server/portals/submissions";
import { accountById, syncSubmission } from "../src/lib/server/portals/sync";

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
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `pf.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: `Aa1!${secret()}` });
  const one = await workspace("Portal fields"), two = await workspace("Portal fields other"), { tenantId } = one, both = [one, two];
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  try {
    for (const { tenantId: id } of both) for (const key of ["PORTALS", "PRODUCT_CATALOG"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), id, key]);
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
    const portalId = await build("Apply here");
    forgetPortalHosts();
    const site = async (id = portalId, test = false) => (await inside(() => siteForPortal(tenantId, id, test)))!;
    const show = (shownFields: unknown[], who: Person = one) => as(who, async (user) => { const now = await store.getPortal(user, portalId); return store.changePortal(user, portalId, { settings: { ...now.portal.settings, shownFields } }); });

    // ---- Fields and people
    const field = async (object: "lead" | "application" | "opportunity", key: string, label: string, type: string, programId: string | null = null) => {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") select $1, $2, $3, $3, now() where not exists (select 1 from "ObjectDefinition" where "tenantId" = $2 and name = $3)`, [randomUUID(), tenantId, object]);
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "entityTypeId", "updatedAt") values ($1, $2, (select id from "ObjectDefinition" where "tenantId" = $2 and name = $3 limit 1), $4, $5, $6, true, true, $7, now())`, [id, tenantId, object, key, label, type, programId]);
      return id;
    };
    const batch = await field("application", "batch", "Batch", "TEXT"), otherProgramme = randomUUID();
    await q('insert into "Program" (id,"tenantId","universityId",name,"durationMonths") values ($1,$2,$3,$4,12)', [otherProgramme, tenantId, university, "Law"]);
    await field("application", "reports_on", "Reports on", "DATE"); await field("application", "hostel", "Hostel", "BOOLEAN"); await field("application", "moot", "Moot court", "TEXT", otherProgramme);
    await field("lead", "counsellor", "Counsellor", "TEXT"); await field("lead", "score_note", "Internal note", "TEXT"); await field("opportunity", "deal", "Deal", "TEXT");
    const person = async (name: string, over: { leadId?: string; verified?: boolean; test?: boolean } = {}) => {
      const about = await lead(name), id = randomUUID();
      await q(`insert into "PortalAccount" (id, "tenantId", "portalId", "isTest", name, email, "emailVerifiedAt", "leadId") values ($1, $2, $3, $4, $5, $6, now(), $7)`, [id, tenantId, portalId, !!over.test, name, about.email, over.test ? null : over.leadId ?? about.id]);
      if (over.test) await q(`insert into "PortalTester" (id, "tenantId", "portalId", name, email) values ($1, $2, $3, $4, $5)`, [randomUUID(), tenantId, portalId, name, about.email]);
      const account = (await inside(() => accountById(tenantId, id)))! as AccountRow, submissionId = (await inside(async () => startSubmission(await site(portalId, over.test), account, { programId: programme, requestKey: randomUUID() }))).id;
      if (!over.test) await inside(() => syncSubmission(tenantId, submissionId));
      return { lead: about, account, submissionId };
    };
    const asha = await person("Asha Demo"), [{ applicationId }] = await q(`select "applicationId" from "PortalSubmission" where id = $1`, [asha.submissionId]);
    ok(applicationId, "starting made an application");
    const fill = (object: "LEAD" | "APPLICATION", id: string, values: object) => inside(() => saveCustomFieldValues(tenantId, object, id, object === "LEAD" ? null : programme, values as never, undefined, { rules: { enforce: false } } as never));
    await fill("LEAD", asha.lead.id, { counsellor: "Room 4", score_note: "Asks for a discount" }); await fill("APPLICATION", applicationId, { batch: "Morning", reports_on: "2027-07-01", hostel: true });
    const detail = (who = asha, account = who.account, test = false) => inside(async () => submissionDetail(await site(portalId, test), account, who.submissionId)), facts = async (...args: Parameters<typeof detail>) => (await detail(...args)).facts;

    // ---- What is shown
    equal(await facts(), [], "nothing is shown unless somebody chose it");
    ok(!JSON.stringify(await detail()).includes("Asks for a discount"), "and nothing of it travels to the browser");
    const chosen = [{ field: "application.custom.batch", label: "Your batch" }, { field: "application.custom.reports_on" }, { field: "application.custom.hostel" }, { field: "application.custom.moot" }, { field: "lead.custom.counsellor" }];
    await show(chosen);
    const seen = await facts();
    equal(seen.map((fact) => [fact.label, fact.kind]), [["Your batch", "TEXT"], ["Reports on", "DAY"], ["Hostel", "YESNO"], ["Counsellor", "TEXT"]], "the chosen ones in their order, without a field of another programme");
    equal([seen[0].value, seen[1].value.slice(0, 10), seen[2].value, seen[3].value], ["Morning", "2027-07-01", "yes", "Room 4"], "with their values");
    await fill("APPLICATION", applicationId, { batch: null }); equal((await facts()).map((fact) => fact.label), ["Reports on", "Hostel", "Counsellor"], "an empty field isn't shown");
    await fill("APPLICATION", applicationId, { batch: "Evening" }); equal((await facts())[0].value, "Evening", "a change in the CRM counts at once");
    await q(`update "FieldDefinition" set "isActive" = false where id = $1`, [batch]); equal((await facts()).some((fact) => fact.value === "Evening"), false, "a field that was switched off isn't shown");
    await show(chosen); ok(true, "and doesn't stop the settings from being saved");
    await q(`update "FieldDefinition" set "isActive" = true where id = $1`, [batch]);

    // ---- Whose they are
    const noor = await person("Noor Demo", { leadId: asha.lead.id });
    equal((await facts(noor)).map((fact) => fact.label), [], "a lead that isn't proven to be theirs shows nothing");
    await q(`update "PortalAccount" set source = source || jsonb_build_object('madeLeadId', $2::text) where id = $1`, [noor.account.id, asha.lead.id]);
    equal((await facts(noor)).map((fact) => fact.value), ["Room 4"], "one that signing up made does");
    await q(`update "PortalAccount" set source = source - 'madeLeadId' where id = $1`, [noor.account.id]);
    equal(await facts(noor, { ...noor.account, email: asha.lead.email, emailVerifiedAt: null }), [], "nor does an address that wasn't confirmed");
    await refused(inside(async () => submissionDetail(await site(), noor.account, asha.submissionId)), /belongs to somebody else/, "somebody else's can't be opened at all");
    equal(await facts(asha, { ...asha.account, kind: "PARTNER" } as AccountRow).catch(() => []), [], "a partner sees none of them");
    const tester = await person("Tess Demo", { test: true }); equal(await facts(tester, tester.account, true), [], "staging has no record, so it shows none");

    // ---- Who chooses
    const modules = { leads: "full", applications: "full", portals: "full", settings: "read", reports: "full" };
    const limited = await colleague("Limited", { modules, recordAccess: "ALL", fieldPermissions: { leads: { score_note: "hidden", counsellor: "hidden" }, applications: { reports_on: "hidden" } } });
    await refused(show([...chosen, { field: "lead.custom.score_note" }], limited), /hidden from you/, "a field that is hidden from somebody can't be chosen by them");
    await show([...chosen].reverse(), limited); ok(true, "what was chosen before stays, also when they save");
    await show(chosen);
    await refused(show([{ field: "lead.custom.nowhere" }]), /isn't there any more/, "a field that isn't there");
    await refused(show([{ field: "opportunity.custom.deal" }]), /can't be shown/, "a field of a record this portal doesn't make");
    await refused(show([{ field: "lead.email" }]), /./, "only own fields can be chosen");
    await refused(show([{ field: "lead.custom.counsellor" }, { field: "lead.custom.counsellor" }]), /./, "each only once");
    const reader = await colleague("Reader", { modules: { ...modules, portals: "read" }, recordAccess: "ALL" });
    await refused(show([], reader), /./, "choosing needs full rights to portals");
    await refused(as({ tenantId: two.tenantId, userId: two.userId }, (user) => store.changePortal(user, portalId, { name: "Mine" })), /./, "another workspace can't reach it");
    const staffUser = await as(limited, async (user) => user), helped = { ...asha.account, staff: { id: randomUUID(), mode: "VIEW", submissionId: null, user: staffUser, name: "Limited", until: new Date() } } as unknown as AccountRow;
    equal((await facts(asha, helped)).map((fact) => fact.label), ["Your batch", "Hostel"], "staff who look at the page see no field that is hidden from them");

    // ---- As a PDF
    const mine = await inside(async () => sheetForPerson(await site(), asha.account, asha.submissionId)), textOf = (label: string) => mine.facts.find((fact) => fact.label === label)?.text;
    equal([textOf("Your batch"), textOf("Reports on"), textOf("Hostel"), textOf("Name")], ["Evening", "01/07/2027", "Yes", "Asha Demo"], "the person's PDF has their name and the chosen fields");
    const file = await sheetResponse(mine), bytes = Buffer.from(await file.arrayBuffer());
    equal([file.headers.get("content-type"), bytes.subarray(0, 5).toString()], ["application/pdf", "%PDF-"], "it is a PDF");
    ok(/no-store/.test(file.headers.get("cache-control") ?? "") && /attachment/.test(file.headers.get("content-disposition") ?? ""), "that is saved and never kept by a cache");
    await refused(inside(async () => sheetForPerson(await site(), noor.account, asha.submissionId)), /belongs to somebody else/, "nobody gets somebody else's");
    const made = async () => (await q(`select count(*)::int as n from "PortalSubmissionEvent" where "submissionId" = $1 and kind = 'PDF_MADE' and not "isShown"`, [asha.submissionId]))[0].n;
    ok((await as(one, (user) => sheetForStaff(user, asha.submissionId))).facts.some((fact) => fact.text === asha.lead.email), "staff get theirs"); equal(await made(), 1, "and the history says so, for staff only");
    const masked = await colleague("Masked", { modules, recordAccess: "ALL", actions: { report: { view: true, export: true } }, fieldPermissions: { leads: { email: "hidden", phone: "hidden" } } });
    const theirs = await as(masked, (user) => sheetForStaff(user, asha.submissionId)); ok(!JSON.stringify(theirs).includes(asha.lead.email) && !JSON.stringify(theirs).includes(asha.lead.phone), "an email and a phone that are hidden from them aren't in the file");
    const stranger = await colleague("Own only", { modules, recordAccess: "OWN", actions: { report: { view: true, export: true } } });
    await refused(as(stranger, (user) => sheetForStaff(user, asha.submissionId)), /./, "somebody who can't open the lead gets no file");
    await refused(as({ tenantId: two.tenantId, userId: two.userId }, (user) => sheetForStaff(user, asha.submissionId)), /./, "nor does another workspace");
    await q(`insert into "ExportSensitiveFieldRule" (id, "tenantId", "moduleName", "fieldKey") values ($1, $2, 'LEADS', 'email')`, [randomUUID(), tenantId]);
    await refused(as(one, (user) => sheetForStaff(user, asha.submissionId)), /approves files/, "with an approval rule for the email there is no way around it");
    equal(await made(), 2, "a refused file isn't in the history");
    console.log(`portal-shown-fields-smoke: ${checks} checks passed`);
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
