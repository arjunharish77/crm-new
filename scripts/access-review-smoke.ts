/**
 * Local-only real-database check of the access check page (old checklist item #120): what the page
 * says about a person must be what the CRM really does for that person.
 *   - a workspace with people of each kind: own records, team records (with and without a team), all
 *     records, managers two levels up the reporting line, a permission template that hides a phone,
 *     makes the owner read only and closes actions and one opportunity type, a template that closes
 *     Leads, a partner login with someone reporting to it, and a switched-off account;
 *   - every answer of the page is worked out first, and the tables are the same before and after
 *     (the page changes nothing);
 *   - then each person signs in for real (a session and a token) and calls the real routes: the lead,
 *     opportunity and task lists, single records, and the writes the page says are refused. Counts,
 *     the people whose records they see, yes/no for a second person and for one record, hidden
 *     fields and refused actions must all agree with the page;
 *   - the module levels agree with the check every request passes (requireCurrentUser);
 *   - a module switched off for the whole workspace says so on its own line, with the role's level beside it,
 *     the real route refuses everyone, and the export rule refuses by the same list (owner decision 26);
 *   - Reports switched off is marked too, with "dashboard counts stay on" (26 Dec 2026), and that is what the real
 *     routes do: a dashboard's own counts go on, reports, report widgets and metric values are refused. No other
 *     part has such an exception: with its module off, its own list refuses an admin;
 *   - another workspace's admin gets nothing, a person who isn't an admin is refused, and a person or
 *     record of another workspace doesn't exist.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/access-review-smoke.ts
 */
import { createRequire } from "module";
import { randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { lineExportText, partlyOffNotes, type AccessReview, type WhyAnswer } from "../src/lib/access-review";
import { PERMISSION_MODULES } from "../src/lib/module-access";
import * as admins from "../src/lib/server/admin-modules";
import * as stagesRepo from "../src/lib/repositories/stages-postgres";
import { reviewAccess, reviewPeople, whySeesPerson, whySeesRecord } from "../src/lib/server/access-review";
import { exportAccessDenial } from "../src/lib/server/exports";
import { requireCurrentUser, signAuthToken } from "../src/lib/server/auth";
import { ModuleAccessError } from "../src/lib/server/module-access-error";
import { createUserSession } from "../src/lib/server/sessions";
import { GET as reviewRoute } from "../src/app/api/admin/users/[id]/access-review/route";
import { GET as peopleRoute } from "../src/app/api/admin/users/[id]/access-review/people/route";
import { GET as whyRoute } from "../src/app/api/admin/users/[id]/access-review/why/route";
import { POST as reassignRoute } from "../src/app/api/assignment/reassign/route";
import { GET as internalTicketsRoute } from "../src/app/api/internal-tickets/route";
import { GET as portalsRoute } from "../src/app/api/portals/route";
import { GET as leadRoute } from "../src/app/api/leads/[id]/route";
import { DELETE as leadsDeleteRoute } from "../src/app/api/leads/bulk/route";
import { GET as leadsRoute, POST as leadCreateRoute } from "../src/app/api/leads/route";
import { GET as automationsRoute } from "../src/app/api/automation-v2/route";
import { GET as widgetDataRoute } from "../src/app/api/dashboard-widgets/[id]/data/route";
import { GET as formsRoute } from "../src/app/api/forms/route";
import { GET as metricValueRoute } from "../src/app/api/metrics/[id]/value/route";
import { GET as metricsRoute } from "../src/app/api/metrics/route";
import { GET as opportunityRoute } from "../src/app/api/opportunities/[id]/route";
import { GET as opportunitiesRoute } from "../src/app/api/opportunities/route";
import { GET as partnersRoute } from "../src/app/api/partners/route";
import { GET as payoutsRoute } from "../src/app/api/payouts/route";
import { GET as customReportsRoute } from "../src/app/api/reports/custom/route";
import { GET as tasksRoute } from "../src/app/api/tasks/route";
import { GET as voiceBotsRoute } from "../src/app/api/voice-bots/route";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

// Sessions are signed with the server's secret; a run without one makes its own for this process.
process.env.JWT_SECRET ||= randomBytes(32).toString("hex");

type Who = { id: string; tenantId: string; name: string };

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenants = [randomUUID(), randomUUID()];
  const [tenantId, otherTenantId] = tenants;
  const sorted = (values: Iterable<string>) => [...values].sort();

  try {
    for (const id of tenants) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Access check smoke', now())`, [id]);
    // Off unless switched on; the levels below are compared with it on, as every other module is.
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, "updatedAt") values ($1, $2, 'INTERNAL_TICKETS', 'ENABLED', now())`, [randomUUID(), tenantId]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, "updatedAt") values ($1, $2, 'PORTALS', 'ENABLED', now())`, [randomUUID(), tenantId]);

    // ---- the workspace ---------------------------------------------------------------------------------------------
    const role = async (tenant: string, name: string, permissions: Record<string, unknown>) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenant, name, permissions]);
      return id;
    };
    const person = async (tenant: string, name: string, roleId: string, extra: Record<string, unknown> = {}): Promise<Who> => {
      const id = randomUUID();
      const all: Record<string, unknown> = { id, tenantId: tenant, email: `${name.toLowerCase().replace(/[^a-z]+/g, ".")}.${id.slice(0, 8)}@smoke.invalid`, name, password: "x", roleId, status: "ACTIVE", updatedAt: new Date().toISOString(), ...extra };
      const columns = Object.keys(all);
      await q(`insert into "User" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(all));
      return { id, tenantId: tenant, name };
    };
    const team = async (name: string) => {
      const id = randomUUID();
      await q(`insert into "Team" (id, "tenantId", name, "updatedAt") values ($1, $2, $3, now())`, [id, tenantId, name]);
      return id;
    };
    const template = async (name: string, permissions: Record<string, unknown>, isActive = true) => {
      const id = randomUUID();
      await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "isActive", "updatedAt") values ($1, $2, $3, $4, $5, now())`, [id, tenantId, name, permissions, isActive]);
      return id;
    };

    const adminRole = await role(tenantId, "Admin", { modules: { admin: "full" }, recordAccess: "ALL" });
    const ownRole = await role(tenantId, "Counsellor", { recordAccess: "OWN" });
    const limitedRole = await role(tenantId, "Trainee", { recordAccess: "OWN", modules: { leads: "write", tasks: "read", reports: "none" } });
    const teamRole = await role(tenantId, "Team counsellor", { recordAccess: "TEAM" });
    const allRole = await role(tenantId, "Reviewer", { recordAccess: "ALL", modules: { leads: "read" } });
    const partnerRole = await role(tenantId, "Partner", { isPartnerRole: true, recordAccess: "ALL" });
    const [north, south] = [await team("North"), await team("South")];

    const admin = await person(tenantId, "Admin", adminRole);
    const asAdmin = <T>(run: () => Promise<T>) => runWithTenantContext({ tenantId, userId: admin.id, roleId: null }, run);
    const adminUser = { id: admin.id, tenantId, isTenantAdmin: true, role: { permissions: { modules: { admin: "full" }, recordAccess: "ALL" } } } as any;
    for (const [name, label] of [["lead", "Lead"], ["opportunity", "Opportunity"]]) await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $4, now())`, [randomUUID(), tenantId, name, label]);
    const objectId = async (name: string) => (await q(`select id from "ObjectDefinition" where "tenantId" = $1 and name = $2`, [tenantId, name])).rows[0].id as string;
    const [leadObject, opportunityObject] = [await objectId("lead"), await objectId("opportunity")];
    const openType = await asAdmin(() => admins.createOpportunityTypeConfigForTenant(adminUser, { name: "Degree" }));
    const closedType = await asAdmin(() => admins.createOpportunityTypeConfigForTenant(adminUser, { name: "Scholarship" }));
    const stageOf = async (typeId: string) => (await asAdmin(() => stagesRepo.listStagesForType(adminUser, typeId)))[0].id as string;
    const [openStage, closedStage] = [await stageOf(openType.id), await stageOf(closedType.id)];

    const maskedTemplate = await template("Phone masked", {
      actions: { lead: { view: true, edit: true }, [`opportunity:${closedType.id}`]: { view: false } },
      fieldPermissions: { lead: { phone: "hidden", ownerId: "readonly" }, [`opportunity:${openType.id}`]: { amount: "hidden" } },
    });
    const noLeadsTemplate = await template("No leads", { actions: { lead: { view: false } } });
    const offTemplate = await template("Switched off template", { fieldPermissions: { lead: { email: "hidden" } } }, false);

    const own = await person(tenantId, "Own", limitedRole);
    const teamA = await person(tenantId, "Team A", teamRole, { teamId: north });
    const teamB = await person(tenantId, "Team B", teamRole, { teamId: north });
    const loner = await person(tenantId, "Loner", teamRole, { permissionTemplateId: offTemplate });
    const southOne = await person(tenantId, "South", ownRole, { teamId: south });
    const manager = await person(tenantId, "Manager", ownRole);
    const rep1 = await person(tenantId, "Rep one", ownRole, { managerId: manager.id });
    const rep2 = await person(tenantId, "Rep two", ownRole, { managerId: rep1.id });
    const all = await person(tenantId, "Reviewer", allRole);
    const masked = await person(tenantId, "Masked", ownRole, { permissionTemplateId: maskedTemplate });
    const noLeads = await person(tenantId, "No leads", ownRole, { permissionTemplateId: noLeadsTemplate });
    const partner = await person(tenantId, "Partner", partnerRole);
    const sub = await person(tenantId, "Sub", ownRole, { managerId: partner.id });
    const off = await person(tenantId, "Off", ownRole, { status: "INACTIVE" });
    const people = [admin, own, teamA, teamB, loner, southOne, manager, rep1, rep2, all, masked, noLeads, partner, sub, off];
    const nameOf = (id: string) => people.find((entry) => entry.id === id)!.name;

    const otherAdminRole = await role(otherTenantId, "Admin", { modules: { admin: "full" }, recordAccess: "ALL" });
    const otherAdmin = await person(otherTenantId, "Other admin", otherAdminRole);

    // One lead, one opportunity and one task each; Masked also has an opportunity of the closed type.
    const leads = new Map<string, string>();
    const opportunities = new Map<string, string>();
    for (const entry of people) {
      const leadId = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, email, "ownerId", "createdBy", "updatedAt", tags) values ($1, $2, $3, $4, $5, $6, $7, $7, now(), '{}')`,
        [leadId, tenantId, leadObject, `Lead of ${entry.name}`, `+9198${String(10000000 + leads.size)}`, `lead.${leads.size}@smoke.invalid`, entry.id]);
      leads.set(entry.id, leadId);
      const opportunityId = randomUUID();
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "ownerId", "createdBy", "updatedAt", tags) values ($1, $2, $3, $4, $5, $6, $7, 5000, $8, $8, now(), '{}')`,
        [opportunityId, tenantId, opportunityObject, leadId, openType.id, openStage, `Deal of ${entry.name}`, entry.id]);
      opportunities.set(entry.id, opportunityId);
      await q(`insert into "Task" (id, "tenantId", title, "ownerId", "createdBy", "updatedAt") values ($1, $2, $3, $4, $4, now())`, [randomUUID(), tenantId, `Task of ${entry.name}`, entry.id]);
    }
    const closedDeal = randomUUID();
    await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "ownerId", "createdBy", "updatedAt", tags) values ($1, $2, $3, $4, $5, $6, 'Scholarship of Masked', 900, $7, $7, now(), '{}')`,
      [closedDeal, tenantId, opportunityObject, leads.get(masked.id), closedType.id, closedStage, masked.id]);
    // South's lead is shared with Own, one by one.
    await q(`insert into "RecordShare" (id, "tenantId", "recordType", "recordId", "sharedUserIds", "sharedTeamIds", "createdBy", "updatedAt") values ($1, $2, 'LEAD', $3, $4, '{}', $5, now())`, [randomUUID(), tenantId, leads.get(southOne.id), [own.id], admin.id]);
    const otherLead = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [randomUUID(), otherTenantId]);
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, "ownerId", "createdBy", "updatedAt", tags) select $1, $2, o.id, 'Lead elsewhere', $3, $3, now(), '{}' from "ObjectDefinition" o where o."tenantId" = $2 and o.name = 'lead'`, [otherLead, otherTenantId, otherAdmin.id]);

    // Whose records each person's lists must show: written out by hand, not worked out by the code under test.
    const everyone = people.map((entry) => entry.id);
    const sees = new Map<string, string[]>([
      [admin.id, everyone], [all.id, everyone],
      [own.id, [own.id]], [teamA.id, [teamA.id, teamB.id]], [teamB.id, [teamA.id, teamB.id]], [loner.id, [loner.id]], [southOne.id, [southOne.id]],
      [manager.id, [manager.id, rep1.id, rep2.id]], [rep1.id, [rep1.id, rep2.id]], [rep2.id, [rep2.id]],
      [masked.id, [masked.id]], [noLeads.id, [noLeads.id]], [partner.id, [partner.id]], [sub.id, [sub.id]], [off.id, [off.id]],
    ]);

    // ---- 1. the page's answers, and proof that working them out changes nothing ----------------------------------------
    const fingerprint = async () => (await q(
      `select string_agg(name || ':' || hash, ',' order by name) as value from (
         select 'User' as name, md5(coalesce(string_agg(to_jsonb(t)::text, '' order by t.id), '')) as hash from "User" t where t."tenantId" = any($1)
         union all select 'Role', md5(coalesce(string_agg(to_jsonb(t)::text, '' order by t.id), '')) from "Role" t where t."tenantId" = any($1)
         union all select 'PermissionTemplate', md5(coalesce(string_agg(to_jsonb(t)::text, '' order by t.id), '')) from "PermissionTemplate" t where t."tenantId" = any($1)
         union all select 'Lead', md5(coalesce(string_agg(to_jsonb(t)::text, '' order by t.id), '')) from "Lead" t where t."tenantId" = any($1)
         union all select 'Opportunity', md5(coalesce(string_agg(to_jsonb(t)::text, '' order by t.id), '')) from "Opportunity" t where t."tenantId" = any($1)
         union all select 'Task', md5(coalesce(string_agg(to_jsonb(t)::text, '' order by t.id), '')) from "Task" t where t."tenantId" = any($1)
         union all select 'RecordShare', md5(coalesce(string_agg(to_jsonb(t)::text, '' order by t.id), '')) from "RecordShare" t where t."tenantId" = any($1)
         union all select 'AuditLog', count(*)::text from "AuditLog" t where t."tenantId" = any($1)
         union all select 'UserSession', count(*)::text from "UserSession" t where t."tenantId" = any($1)
       ) rows`, [tenants])).rows[0].value as string;
    const before = await fingerprint();

    const reviews = new Map<string, AccessReview>();
    const seenPeople = new Map<string, string[]>();
    const whyPerson = new Map<string, WhyAnswer>();
    const whyLead = new Map<string, WhyAnswer>();
    // The owners and leads each person is asked about: themselves, a shared lead, a team mate, someone two levels down, a report of a partner.
    const askedOwners = [own, southOne, teamB, rep2, sub, masked];
    for (const entry of people) {
      reviews.set(entry.id, await asAdmin(() => reviewAccess(admin, entry.id)));
      const page = await asAdmin(() => reviewPeople(admin, entry.id, { limit: 100 }));
      seenPeople.set(entry.id, page.people.map((row) => row.id));
      for (const target of new Set([entry, ...askedOwners])) {
        whyPerson.set(`${entry.id}>${target.id}`, await asAdmin(() => whySeesPerson(admin, entry.id, target.id)));
        whyLead.set(`${entry.id}>${target.id}`, await asAdmin(() => whySeesRecord(admin, entry.id, "lead", leads.get(target.id)!)));
      }
    }
    const maskedClosedDeal = await asAdmin(() => whySeesRecord(admin, masked.id, "opportunity", closedDeal));
    const maskedOpenDeal = await asAdmin(() => whySeesRecord(admin, masked.id, "opportunity", opportunities.get(masked.id)!));
    equal(await fingerprint(), before, "working out the page changes no row and writes no audit line");

    // ---- 2. each person, signed in for real ---------------------------------------------------------------------------
    const tokens = new Map<string, string>();
    for (const entry of people) {
      const session = await createUserSession({ userId: entry.id, tenantId, userAgent: "access-review-smoke", ipAddress: "127.0.0.1" });
      tokens.set(entry.id, await signAuthToken({ sub: entry.id, tenantId, sid: session.id } as any, { expiresIn: "1h" }));
    }
    const otherSession = await createUserSession({ userId: otherAdmin.id, tenantId: otherTenantId, userAgent: "access-review-smoke", ipAddress: "127.0.0.1" });
    const otherToken = await signAuthToken({ sub: otherAdmin.id, tenantId: otherTenantId, sid: otherSession.id } as any, { expiresIn: "1h" });

    const requestOf = (method: string, path: string, token: string | null, body?: unknown) => new Request(`http://localhost${path}`, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", "x-forwarded-for": "127.0.0.1" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // Each call in a request context of its own, as the server gives every request.
    const inRequest = <T>(run: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestId: null, requestScoped: true }, run);
    const call = async (handler: (request: Request, context: any) => Promise<Response>, method: string, path: string, token: string | null, options: { body?: unknown; params?: Record<string, string> } = {}) => inRequest(async () => {
      const response = await handler(requestOf(method, path, token, options.body), { params: Promise.resolve(options.params ?? {}) });
      return { status: response.status, body: await response.json().catch(() => null) };
    });
    const count = (review: AccessReview, key: string) => review.records.counts.find((entry) => entry.key === key)!;
    const part = (review: AccessReview, key: string) => review.parts.find((entry) => entry.key === key)!;
    const right = (review: AccessReview, key: string) => review.rights.find((entry) => entry.key === key)!;

    for (const entry of people.filter((one) => one.id !== off.id)) {
      const review = reviews.get(entry.id)!;
      const token = tokens.get(entry.id)!;
      const expected = sees.get(entry.id)!;
      const shared = entry.id === own.id ? [southOne.id] : [];
      const closed = entry.id === noLeads.id;

      // The lead list: the same count, and exactly the owners written out above (plus the lead shared with Own).
      const list = await call(leadsRoute, "GET", "/api/leads?limit=100", token);
      equal(list.status, closed ? 403 : 200, `${entry.name}: the lead list answers ${closed ? "no access" : "with leads"}`);
      equal(part(review, "leads").level === "none", closed, `${entry.name}: the page says the same about the Leads module`);
      const leadOwners: string[] = closed ? [] : list.body.data.map((lead: any) => lead.ownerId ?? lead.assignedUserId);
      equal(count(review, "leads").visible, closed ? 0 : list.body.meta.total, `${entry.name}: the page's lead count is the list's`);
      // Masked may not see owners at all... they still see their own lead; its owner field stays readable (read only, not hidden).
      if (!closed) equal(sorted(leadOwners), sorted([...expected, ...shared]), `${entry.name}: the lead list holds the leads of ${[...expected, ...shared].map(nameOf).join(", ")}`);
      equal(count(review, "leads").total, people.length, `${entry.name}: the workspace total`);

      // Opportunities and tasks.
      const deals = await call(opportunitiesRoute, "GET", "/api/opportunities?limit=100", token);
      equal(deals.status, 200, `${entry.name}: the opportunity list answers`);
      equal(count(review, "opportunities").visible, deals.body.meta.total, `${entry.name}: the page's opportunity count is the list's`);
      const tasks = await call(tasksRoute, "GET", "/api/tasks", token);
      equal(count(review, "tasks").visible, tasks.body.length, `${entry.name}: the page's task count is the list's`);
      equal(sorted(tasks.body.map((task: any) => task.ownerId)), sorted(expected), `${entry.name}: the task list holds the tasks of ${expected.map(nameOf).join(", ")}`);

      // The people whose records they see.
      equal(sorted(seenPeople.get(entry.id)!), sorted(expected), `${entry.name}: the page lists the people whose records they see`);
      equal(review.records.peopleCount, expected.length === everyone.length ? null : expected.length, `${entry.name}: and how many`);

      // "Can they see X's records?" and "Can they open X's lead?", against the lists and the record route.
      for (const target of new Set([entry, ...askedOwners])) {
        const answer = whyPerson.get(`${entry.id}>${target.id}`)!;
        const realLeads = leadOwners.filter((id) => id === target.id).length;
        const realDeals = (deals.body.data as any[]).filter((deal) => deal.ownerId === target.id).length;
        const realTasks = (tasks.body as any[]).filter((task) => task.ownerId === target.id).length;
        equal(answer.counts.map((one) => one.visible), [realLeads, realDeals, realTasks], `${entry.name} about ${target.name}: the counts are what the lists return`);
        const totals = answer.counts.map((one) => one.total);
        const whole = realLeads === totals[0] && realDeals === totals[1] && realTasks === totals[2];
        const none = realLeads + realDeals + realTasks === 0;
        equal(answer.answer, whole && !closed ? "yes" : none ? "no" : "partly", `${entry.name} about ${target.name}: ${answer.headline}`);

        const record = await call(leadRoute, "GET", `/api/leads/${leads.get(target.id)}`, token, { params: { id: leads.get(target.id)! } });
        equal(whyLead.get(`${entry.id}>${target.id}`)!.answer, record.status === 200 ? "yes" : "no", `${entry.name} and the lead of ${target.name}: the page agrees with the record (${record.status})`);
      }
    }

    // ---- 3. the reasons ------------------------------------------------------------------------------------------------
    const reason = (viewer: Who, target: Who) => whyPerson.get(`${viewer.id}>${target.id}`)!.reasons.join(" ");
    check(reason(manager, rep2).includes("below Manager in the reporting line"), "a manager sees two levels down, and the page says why");
    check(reason(teamA, teamB).includes("both are in the team North"), "team records: the team is named");
    check(reason(loner, teamB).includes("Loner is in no team"), "team records without a team: only their own, and the page says so");
    check(reason(own, southOne).includes("1 lead of South's can be opened: each was shared"), "a lead shared one by one is found and explained");
    check(whyLead.get(`${own.id}>${southOne.id}`)!.reasons[0].includes("it was shared with Own"), "and the shared lead itself says it was shared");
    check(reason(partner, sub).includes("a partner login never sees records through the reporting line"), "a partner login never sees through the reporting line, and the page says so");
    equal([reviews.get(partner.id)!.records.level, reviews.get(partner.id)!.records.lineApplies, reviews.get(partner.id)!.records.peopleCount], ["OWN", false, 1], "a partner role set to all records still sees only its own");
    equal([reviews.get(manager.id)!.records.lineCount, reviews.get(rep1.id)!.records.lineCount, reviews.get(rep2.id)!.records.lineCount], [2, 1, 0], "how many people are below each");
    check(reviews.get(all.id)!.records.from.startsWith("Role: Reviewer"), "all records comes from the role");
    check(reason(noLeads, noLeads).includes("no access to leads at all"), "a closed Leads module is named as the reason");

    // ---- 4. module levels: the page against the check every request passes ----------------------------------------------
    const passes = async (who: Who, method: string, path: string) => inRequest(async () => {
      try {
        await requireCurrentUser(requestOf(method, path, tokens.get(who.id)!));
        return true;
      } catch (error) {
        if (error instanceof ModuleAccessError) return false;
        throw error;
      }
    });
    const RANK = { none: 0, read: 1, write: 2, full: 3 } as const;
    for (const entry of [admin, own, all, masked, noLeads, partner]) {
      const review = reviews.get(entry.id)!;
      for (const area of PERMISSION_MODULES.filter((one) => one.apiPrefixes.length && one.key !== "voiceBots")) {
        const level = part(review, area.key).level!;
        const real = [await passes(entry, "GET", area.apiPrefixes[0]), await passes(entry, "POST", `${area.apiPrefixes[0]}/x`), await passes(entry, "DELETE", `${area.apiPrefixes[0]}/x`)];
        equal(real, [RANK[level] >= 1, RANK[level] >= 2, RANK[level] >= 3], `${entry.name}: ${area.label} is ${part(review, area.key).value} on the page and for a real request`);
      }
    }
    const ownReview = reviews.get(own.id)!;
    equal([part(ownReview, "leads").value, part(ownReview, "tasks").value, part(ownReview, "reports").value, part(ownReview, "opportunities").value], ["Create and edit", "View only", "No access", "Not limited"], "the role's levels in the role window's words");
    equal(part(ownReview, "leads").from, "Role: Trainee", "and the role they come from");
    equal([part(reviews.get(noLeads.id)!, "leads").value, part(reviews.get(noLeads.id)!, "leads").from], ["No access", "Permission template: No leads"], "a template that closes Leads is named");
    check(reviews.get(admin.id)!.parts.filter((line) => line.level).every((line) => line.level === "full" && line.from.startsWith("Workspace admin")), "an admin has everything, as an admin");
    equal([right(reviews.get(admin.id)!, "import").value, right(ownReview, "import").value, right(ownReview, "approve-requests").value], ["Yes", "No", "No"], "import and approvals are for admins");

    // ---- 5. the template: hidden and read-only fields, closed actions, a closed type -------------------------------------
    const maskedReview = reviews.get(masked.id)!;
    const maskedToken = tokens.get(masked.id)!;
    const leadFields = maskedReview.fields.find((group) => group.key === "lead")!.fields;
    equal(leadFields.map((field) => [field.label, field.access, field.from]), [["Phone", "hidden", "Permission template: Phone masked"], ["Owner", "readonly", "Permission template: Phone masked"]], "the page names the hidden phone and the read-only owner, and the template");
    const maskedLead = await call(leadRoute, "GET", `/api/leads/${leads.get(masked.id)}`, maskedToken, { params: { id: leads.get(masked.id)! } });
    equal([maskedLead.body.phone, maskedLead.body.phoneHidden, typeof maskedLead.body.email], [null, true, "string"], "and the lead really comes without its phone, with its email");
    const ownLead = await call(leadRoute, "GET", `/api/leads/${leads.get(own.id)}`, tokens.get(own.id)!, { params: { id: leads.get(own.id)! } });
    check(typeof ownLead.body.phone === "string" && ownLead.body.phone.length > 5 && !ownReview.fields.length, "someone without the template sees the phone, and the page lists no field for them");
    check(maskedReview.fieldNotes.some((note) => note.startsWith("Phone numbers are hidden from them everywhere")), "the hidden phone's reach is said");
    equal(maskedReview.fields.find((group) => group.key === `opportunity:${openType.id}`)?.fields.map((field) => [field.label, field.access]), [["Amount", "hidden"]], "a field hidden for one opportunity type is listed under that type");
    const openDeal = await call(opportunityRoute, "GET", `/api/opportunities/${opportunities.get(masked.id)}`, maskedToken, { params: { id: opportunities.get(masked.id)! } });
    equal([openDeal.status, openDeal.body?.amount ?? null, maskedOpenDeal.answer], [200, null, "yes"], "that opportunity opens, without its amount");

    const cells = (key: string) => Object.fromEntries(Object.entries(maskedReview.types.find((row) => row.key === key)!.cells).map(([action, cell]) => [action, cell ? cell.allowed : null]));
    equal(cells("lead"), { view: true, create: false, edit: true, delete: false, import: false, export: false }, "the template's ticks for leads");
    equal(cells(`opportunity:${closedType.id}`).view, false, "the closed opportunity type is a line of its own, View off");
    equal(cells("opportunity").view, true, "the other types are not limited");
    const closedRecord = await call(opportunityRoute, "GET", `/api/opportunities/${closedDeal}`, maskedToken, { params: { id: closedDeal } });
    equal([closedRecord.status, maskedClosedDeal.answer], [404, "no"], "their own opportunity of the closed type doesn't open, and the page says no");
    check(maskedClosedDeal.reasons[0].includes("doesn't allow viewing Scholarship opportunities"), "with the type as the reason");
    equal(count(maskedReview, "opportunities").visible, 1, "and it is not counted");

    // What the page calls refused is refused by the real routes (each is refused before anything is written).
    const created = await call(leadCreateRoute, "POST", "/api/leads", maskedToken, { body: { name: "Should not exist" } });
    const deleted = await call(leadsDeleteRoute, "DELETE", "/api/leads/bulk", maskedToken, { body: { ids: [leads.get(masked.id)] } });
    const reassigned = await call(reassignRoute, "POST", "/api/assignment/reassign", maskedToken, { body: { entityType: "LEAD", entityId: leads.get(masked.id), newOwnerId: own.id, reason: "smoke" } });
    equal([created.status, deleted.status, reassigned.status], [403, 403, 403], "create, delete and owner change are refused for Masked");
    equal([right(maskedReview, "delete-leads").value, right(maskedReview, "owner-lead").value, right(maskedReview, "bulk-status").value, right(maskedReview, "export-leads").value], ["No", "No", "Yes", "No"], "as the page's special rights say");
    const ownDelete = await call(leadsDeleteRoute, "DELETE", "/api/leads/bulk", tokens.get(own.id)!, { body: { ids: [leads.get(own.id)] } });
    equal([ownDelete.status, right(ownReview, "delete-leads").value, right(ownReview, "owner-lead").value], [403, "No", "Yes"], "Create and edit can't delete; the page says so");
    equal((await q(`select count(*)::int as count from "Lead" where "tenantId" = $1`, [tenantId])).rows[0].count, people.length, "no lead was created or deleted");

    // ---- 6. the account ------------------------------------------------------------------------------------------------
    const account = (review: AccessReview, key: string) => review.account.find((line) => line.key === key)!;
    const offReview = reviews.get(off.id)!;
    equal([offReview.person.canSignIn, account(offReview, "account").value], [false, "Switched off"], "a switched-off account is shown as such");
    const offRequest = await inRequest(() => requireCurrentUser(requestOf("GET", "/api/leads", tokens.get(off.id)!)).then(() => "in", (error) => (error as Error).message));
    equal(offRequest, "UNAUTHORIZED", "and really can't make a request");
    equal([whyPerson.get(`${off.id}>${off.id}`)!.answer, whyPerson.get(`${off.id}>${off.id}`)!.headline], ["no", "No. Off can't sign in: the account is switched off."], "so every question about them is answered no, with the reason");
    equal([account(reviews.get(partner.id)!, "partner").value, account(ownReview, "partner").value, account(reviews.get(admin.id)!, "admin").value, account(ownReview, "admin").value], ["Yes", "No", "Yes", "No"], "partner login and workspace admin");
    equal([account(ownReview, "two-factor").value, account(reviews.get(teamA.id)!, "team").value, account(reviews.get(rep2.id)!, "manager").value], ["Off", "North", "Rep one"], "two-factor, team and manager");
    equal(reviews.get(masked.id)!.layers.map((layer) => layer.label), ["Role: Counsellor", "Permission template: Phone masked"], "the settings applied, in order");
    equal(reviews.get(loner.id)!.layers.at(-1), { label: "Permission template: Switched off template", detail: "Switched off, so it changes nothing" }, "a switched-off template is listed as doing nothing");
    check(!reviews.get(loner.id)!.fields.length, "and hides nothing");

    // ---- 7. who may ask ------------------------------------------------------------------------------------------------
    const notFound = async (run: () => Promise<unknown>) => run().then(() => "answered", (error) => (error as Error).message);
    const asOther = <T>(run: () => Promise<T>) => runWithTenantContext({ tenantId: otherTenantId, userId: otherAdmin.id, roleId: null }, run);
    equal([
      await asOther(() => notFound(() => reviewAccess(otherAdmin, own.id))),
      await asOther(() => notFound(() => reviewPeople(otherAdmin, own.id))),
      await asOther(() => notFound(() => whySeesPerson(otherAdmin, own.id, teamA.id))),
      await asOther(() => notFound(() => whySeesRecord(otherAdmin, own.id, "lead", leads.get(own.id)!))),
    ], ["USER_NOT_FOUND", "USER_NOT_FOUND", "USER_NOT_FOUND", "USER_NOT_FOUND"], "for another workspace's admin the person doesn't exist");
    equal([
      await asAdmin(() => notFound(() => whySeesPerson(admin, own.id, otherAdmin.id))),
      await asAdmin(() => notFound(() => whySeesRecord(admin, own.id, "lead", otherLead))),
      await asOther(() => notFound(() => whySeesRecord(otherAdmin, otherAdmin.id, "lead", leads.get(own.id)!))),
    ], ["USER_NOT_FOUND", "RECORD_NOT_FOUND", "RECORD_NOT_FOUND"], "nor does a person or a record of another workspace");

    const base = `/api/admin/users/${own.id}/access-review`;
    const params = { id: own.id };
    const routes: Array<[string, (request: Request, context: any) => Promise<Response>, string]> = [["the page", reviewRoute, base], ["its people", peopleRoute, `${base}/people`], ["its questions", whyRoute, `${base}/why?person=${teamA.id}`]];
    for (const [label, handler, path] of routes) {
      const answers = [
        (await call(handler, "GET", path, tokens.get(admin.id)!, { params })).status,
        (await call(handler, "GET", path, tokens.get(own.id)!, { params })).status,
        (await call(handler, "GET", path, tokens.get(partner.id)!, { params })).status,
        (await call(handler, "GET", path, otherToken, { params })).status,
        // Outside the web server there are no cookies to read, so "not signed in" is a token that isn't one.
        (await call(handler, "GET", path, "not-a-session", { params })).status,
      ];
      equal(answers, [200, 403, 403, 404, 401], `${label}: the admin gets it, a counsellor and a partner are refused, another workspace's admin finds nothing, without a valid sign-in it is refused`);
    }
    const viaRoute = await call(reviewRoute, "GET", base, tokens.get(admin.id)!, { params });
    equal(viaRoute.body, JSON.parse(JSON.stringify(ownReview)), "the route returns the same answer");
    const foreign = await call(reviewRoute, "GET", base, otherToken, { params });
    check(!JSON.stringify(foreign.body).includes(own.id) && !JSON.stringify(foreign.body).includes("Trainee"), "and tells another workspace nothing about the person");
    equal((await call(whyRoute, "GET", `${base}/why`, tokens.get(admin.id)!, { params })).status, 400, "a question without a person or record is refused in words");

    // ---- 6. a module switched off for the whole workspace (owner decision 26, 25 Dec 2026) -------------------------------
    // Its own line says so, with the role's level beside it; the other lines stay as they were; and it is the truth:
    // the real route refuses everyone, the admin included, and the export rule refuses by the same list.
    const switchOff = (moduleKey: string) => q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, "updatedAt") values ($1, $2, $3, 'DISABLED', now())`, [randomUUID(), tenantId, moduleKey]);
    const review = (who: Who) => asAdmin(() => reviewAccess(adminUser, who.id));
    const dealsFor = async (who: Who) => (await call(opportunitiesRoute, "GET", "/api/opportunities?limit=100", tokens.get(who.id)!)).status;
    const offLine = (reviewed: AccessReview, key: string) => { const line = part(reviewed, key); return [line.value, line.roleLevel ?? null, line.detail ?? null, line.tone, line.level ?? null, line.from]; };
    const asBefore = [part(ownReview, "opportunities").value, part(reviews.get(admin.id)!, "opportunities").value];
    equal([asBefore, await dealsFor(own), await dealsFor(admin), ownReview.workspaceOff], [["Not limited", "Full"], 200, 200, []], "before: Opportunities is on, the line gives the role's level and the list answers");

    await switchOff("OPPORTUNITIES");
    await switchOff("TELEPHONY");
    const [ownOff, adminOff] = [await review(own), await review(admin)];
    const SWITCH = "Opportunities is switched off in Settings › Workspace › Modules";
    equal(offLine(ownOff, "opportunities"), ["Off for this workspace", "Not limited", "Role level: Not limited", "off", "none", SWITCH], "the module's own line says it is off for the workspace, with the role's level beside it and the switch that decides it");
    equal(offLine(adminOff, "opportunities"), ["Off for this workspace", "Full", "Role level: Full", "off", "none", SWITCH], "for an admin too: a role that says Full is not the truth while the module is off");
    equal([await dealsFor(own), await dealsFor(admin)], [403, 403], "and that is what happens: the opportunity list refuses both");
    equal([ownOff.parts.filter((line) => line.key !== "opportunities"), adminOff.parts.filter((line) => line.key !== "opportunities")], [ownReview.parts.filter((line) => line.key !== "opportunities"), reviews.get(admin.id)!.parts.filter((line) => line.key !== "opportunities")], "every other line is exactly as before");
    equal([ownOff.workspaceOff, adminOff.workspaceOff], [["Telephony"], ["Telephony"]], "a module that is off and has no line of its own is still named under the table; Opportunities is not said twice");
    equal((await call(reviewRoute, "GET", base, tokens.get(admin.id)!, { params })).body.parts.find((line: any) => line.key === "opportunities"), JSON.parse(JSON.stringify(part(ownOff, "opportunities"))), "the route returns the same line");
    // The export rule reads the same list (module-access.ts): what the page calls off, an export refuses.
    const realAdmin = await inRequest(() => requireCurrentUser(requestOf("GET", "/api/leads", tokens.get(admin.id)!)));
    equal([exportAccessDenial(realAdmin as any, "OPPORTUNITIES"), exportAccessDenial(realAdmin as any, "LEADS"), exportAccessDenial(realAdmin as any, "PAYOUTS")], ["MODULE_DISABLED:OPPORTUNITIES", null, null], "an export of opportunities is refused for the workspace's switch; leads and payouts are not");

    // Payouts needs Partners as well: with Partners off, both lines are off and name Partners.
    await switchOff("PARTNERS");
    const partnersOff = await review(admin);
    const PARTNERS_SWITCH = "Partners is switched off in Settings › Workspace › Modules";
    equal([offLine(partnersOff, "partners"), offLine(partnersOff, "payouts")], [["Off for this workspace", "Full", "Role level: Full", "off", "none", PARTNERS_SWITCH], ["Off for this workspace", "Full", "Role level: Full", "off", "none", PARTNERS_SWITCH]], "a part that needs two modules is off when either is");
    const realAdminNow = await inRequest(() => requireCurrentUser(requestOf("GET", "/api/leads", tokens.get(admin.id)!)));
    equal(exportAccessDenial(realAdminNow as any, "PAYOUTS"), "MODULE_DISABLED:PARTNERS", "and the payouts export is refused for the same reason");
    equal(part(partnersOff, "leads"), part(reviews.get(admin.id)!, "leads"), "Leads depends on no module and never changes");

    // Switched on again, the page is as it was.
    await q(`delete from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = any($2::text[])`, [tenantId, ["OPPORTUNITIES", "TELEPHONY", "PARTNERS"]]);
    equal([JSON.parse(JSON.stringify(await review(own))), await dealsFor(own)], [JSON.parse(JSON.stringify(ownReview)), 200], "switched on again, the page and the list are as before");

    // ---- 7. Reports switched off: marked too, and dashboard metrics really stay on (owner's answer of 26 Dec 2026) --------
    const switchOn = (moduleKey: string) => q(`delete from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = $2`, [tenantId, moduleKey]);
    const widget = async (type: string, config: Record<string, unknown>) => {
      const id = randomUUID();
      await q(`insert into "DashboardWidget" (id, "tenantId", "userId", title, type, config, "updatedAt") values ($1, $2, $3, 'Smoke', $4, $5, now())`, [id, tenantId, admin.id, type, JSON.stringify(config)]);
      return id;
    };
    const widgets = {
      leads: await widget("STAT", { module: "LEADS", metric: "COUNT" }), leadsBySource: await widget("BAR", { module: "LEADS", groupBy: "source" }), leadsTrend: await widget("TREND", { module: "LEADS" }),
      deals: await widget("STAT", { module: "OPPORTUNITIES", metric: "COUNT" }), activities: await widget("STAT", { module: "ACTIVITIES", metric: "COUNT" }), fromReport: await widget("STAT", { reportKey: "rep_performance", metric: "totalLeads" }),
    };
    const metricId = randomUUID();
    await q(`insert into "Metric" (id, "tenantId", name, root, aggregation, filters, "ownerId", visibility, "createdBy", "createdAt", "updatedAt") values ($1, $2, 'All leads', 'lead', 'COUNT', '[]', $3, 'PRIVATE', $3, now(), now())`, [metricId, tenantId, admin.id]);
    const adminToken = tokens.get(admin.id)!;
    const widgetAnswer = async (id: string) => { const answer = await call(widgetDataRoute, "GET", `/api/dashboard-widgets/${id}/data`, adminToken, { params: { id } }); return { status: answer.status, body: answer.body }; };
    const everyWidget = async () => Object.fromEntries(await Promise.all(Object.entries(widgets).map(async ([name, id]) => [name, await widgetAnswer(id)]))) as Record<keyof typeof widgets, { status: number; body: any }>;
    const statusOf = async (handler: any, path: string, params?: Record<string, string>) => (await call(handler, "GET", path, adminToken, params ? { params } : {})).status;
    const reportSide = async () => ({ reports: await statusOf(customReportsRoute, "/api/reports/custom"), metricValue: await statusOf(metricValueRoute, `/api/metrics/${metricId}/value`, { id: metricId }), metricList: await statusOf(metricsRoute, "/api/metrics") });
    const widgetsOn = await everyWidget();
    equal([Object.values(widgetsOn).map((answer) => answer.status), await reportSide()], [[200, 200, 200, 200, 200, 200], { reports: 200, metricValue: 200, metricList: 200 }], "before: every widget, the reports and the metric answer");
    check(widgetsOn.leads.body > 0 && widgetsOn.deals.body > 0, "and the dashboard counts something");

    const [ownOn, adminOn] = [await review(own), await review(admin)];
    await switchOff("REPORTS");
    const [ownNoReports, adminNoReports] = [await review(own), await review(admin)];
    const REPORTS_SWITCH = "Reports is switched off in Settings › Workspace › Modules";
    equal(offLine(adminNoReports, "reports"), ["Off for this workspace (dashboard counts stay on)", "Full", "Role level: Full", "off", "none", REPORTS_SWITCH], "the Reports line is marked, with what stays on and the role's level beside it");
    equal(offLine(ownNoReports, "reports"), ["Off for this workspace (dashboard counts stay on)", "No access", "Role level: No access", "off", "none", REPORTS_SWITCH], "for someone whose role closes Reports as well");
    equal([ownNoReports, adminNoReports].map((one) => one.parts.filter((line) => line.key !== "reports")), [ownOn, adminOn].map((one) => one.parts.filter((line) => line.key !== "reports")), "every other line is exactly as before");
    equal([adminNoReports.workspaceOff, partlyOffNotes(adminNoReports.parts).length, partlyOffNotes(adminOn.parts).length], [[], 1, 0], "Reports is not named a second time under the table; a line there says what goes on and what stops");
    equal(lineExportText(part(adminNoReports, "reports")), "Off for this workspace (dashboard counts stay on; role level: Full)", "the downloaded file says the same in one cell");
    equal([right(adminOn, "reports-manager").value, right(adminNoReports, "reports-manager").value, right(adminNoReports, "reports-manager").from, right(adminNoReports, "delete-leads").value], ["Yes", "Off for this workspace", REPORTS_SWITCH, "Yes"], "and the rights to reports aren't a Yes while nobody can open one");
    // The truth of it, from the real routes.
    const widgetsOff = await everyWidget();
    for (const name of ["leads", "leadsBySource", "leadsTrend", "deals", "activities"] as const) equal(widgetsOff[name], widgetsOn[name], `a dashboard's own figure (${name}) is the same with Reports off`);
    check(widgetsOff.fromReport.status >= 400 && widgetsOff.fromReport.status < 500, "a widget drawn from a report is refused");
    const sideOff = await reportSide();
    check([sideOff.reports, sideOff.metricValue].every((status) => status >= 400 && status < 500), "so are the reports, and the value of a saved metric");
    equal(sideOff.metricList, 200, "the list of saved metrics still opens");
    // Marking the line changed no rule: files filed under Reports that aren't reports (cases, the call list) are still allowed.
    const adminOffNow = await inRequest(() => requireCurrentUser(requestOf("GET", "/api/leads", adminToken)));
    equal(exportAccessDenial(adminOffNow as any, "REPORTS"), null, "the export rule for Reports is as it was");
    await switchOn("REPORTS");
    equal(JSON.parse(JSON.stringify((await review(admin)).parts)), JSON.parse(JSON.stringify(adminOn.parts)), "switched on again, the lines are as before");

    // Has any other part such an exception? With its module off, the part's own list refuses even an admin, and so does a dashboard figure of its records.
    for (const [key, moduleKey, handler, path] of [["opportunities", "OPPORTUNITIES", opportunitiesRoute, "/api/opportunities?limit=100"], ["forms", "FORMS", formsRoute, "/api/forms"], ["automations", "AUTOMATIONS", automationsRoute, "/api/automation-v2"], ["payouts", "PAYOUTS", payoutsRoute, "/api/payouts?counts=1"], ["partners", "PARTNERS", partnersRoute, "/api/partners"], ["voiceBots", "VOICE_BOT", voiceBotsRoute, "/api/voice-bots"]] as const) {
      const [before, lineBefore] = [await statusOf(handler, path), part(await review(admin), key).value];
      await switchOff(moduleKey);
      const [after, lineAfter] = [await statusOf(handler, path), part(await review(admin), key).value];
      equal([before, lineBefore.startsWith("Off"), after, lineAfter], [200, false, 403, "Off for this workspace"], `${key}: its line says off with nothing left on, and its list refuses an admin`);
      if (key === "opportunities") equal([(await widgetAnswer(widgets.deals)).status, (await widgetAnswer(widgets.leads)).status], [403, 200], "with Opportunities off a dashboard doesn't count them either");
      await switchOn(moduleKey);
    }

    // Internal tickets is off unless Super Admin switched it on: no row means off, so it is switched by its row's status.
    const tickets = async (status: "ENABLED" | "DISABLED" | null) => {
      await switchOn("INTERNAL_TICKETS");
      if (status) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, "updatedAt") values ($1, $2, 'INTERNAL_TICKETS', $3, now())`, [randomUUID(), tenantId, status]);
      const seen = await review(admin);
      return [await statusOf(internalTicketsRoute, "/api/internal-tickets"), part(seen, "internalTickets").value, right(seen, "internal-tickets").value];
    };
    for (const status of [null, "DISABLED"] as const) equal(await tickets(status), [403, "Off for this workspace", "Off for this workspace"], `internal tickets with ${status ?? "no"} switch: the page says off and the list refuses an admin`);
    equal(await tickets("ENABLED"), [200, "Raise and assign", "Every ticket that isn't private"], "switched on, an admin sees every ticket that isn't private");
    equal([right(await review(own), "internal-tickets").value, right(await review(partner), "internal-tickets").value], ["Not every ticket", "No access"], "others are told not every ticket opens, a partner login gets none");

    // Portals is off in the same way. On, a role has to name it: one that says nothing about it opens nothing.
    const portals = async (status: "ENABLED" | "DISABLED" | null) => {
      await switchOn("PORTALS");
      if (status) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, "updatedAt") values ($1, $2, 'PORTALS', $3, now())`, [randomUUID(), tenantId, status]);
      const seen = await review(admin);
      return [await statusOf(portalsRoute, "/api/portals"), right(seen, "portal-submissions").value, right(seen, "portal-publish").value];
    };
    for (const status of [null, "DISABLED"] as const) equal(await portals(status), [403, "Off for this workspace", "Off for this workspace"], `portals with ${status ?? "no"} switch: the page says off and the list refuses an admin`);
    equal(await portals("ENABLED"), [200, "Every submission", "Yes"], "switched on, an admin sees every submission and publishes");
    equal([right(await review(own), "portal-submissions").value, right(await review(partner), "portal-submissions").value], ["No access", "No access"], "a role that doesn't name Portals, and a partner login, get none");

    console.log(`access-review-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((r: any) => r.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = any($1::text[])`, [tenants]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [tenants]);
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
