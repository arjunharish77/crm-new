/**
 * Local-only real-database check of what a lead may hold (audit of January 2027, INT-14 and CQ-04), through every way a
 * lead arrives:
 *   - typed by a person (the screens, a bulk change, a public form): a wrong email or a text that is too long is refused
 *     with a sentence beside the field; saving another field of an old lead with a wrong email works;
 *   - by itself (the API, the webhook, a connected app, an AI app, a lead source, every other way of the capture step, a
 *     portal): the lead is saved without the wrong email, its timeline keeps what was sent, and the answer says so;
 *   - a file: the row is marked before the import runs and in its report, and is imported without the wrong email;
 *   - whoever may not see emails, names or companies doesn't read them in that note;
 *   - the database's own guard is answered with a sentence and not as a fault.
 * Every check is made, also after one that fails. Temporary workspace, removed afterwards.
 * Run: tsx scripts/lead-input-smoke.ts
 */
import { randomUUID } from "crypto";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import { captureSettings } from "../src/lib/capture/settings";
import { createApiKeyForTenant } from "../src/lib/repositories/api-keys-postgres";
import { listActivitiesForTenant } from "../src/lib/repositories/activities-postgres";
import { updateTenantFeatureFlags } from "../src/lib/repositories/auth-admin-postgres";
import { createFormForTenant, submitPublicForm } from "../src/lib/repositories/forms-postgres";
import { createLeadForTenant, getLeadForTenant, updateLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { applyBulkFieldUpdate, undoBulkChange } from "../src/lib/server/bulk-field-update";
import { runCapture, type CaptureWay } from "../src/lib/server/capture/capture";
import { keep, processNow } from "../src/lib/server/capture/intake";
import { createSource, readSource } from "../src/lib/server/capture/sources";
import { previewImportForTenant, processImportJob } from "../src/lib/server/crm";
import { serverError } from "../src/lib/server/http";
import { captureInboundLead } from "../src/lib/server/inbound-webhooks";
import { setMcpUserAccess, updateMcpWorkspaceSettings } from "../src/lib/server/mcp/settings";
import { leadFor } from "../src/lib/server/portals/people";
import { encryptSecretAtRest } from "../src/lib/server/secret-encryption";
import * as leadsRoute from "../src/app/api/v1/leads/route";
import * as bothRoute from "../src/app/api/v1/leads-with-opportunity/route";
import * as appLeadsRoute from "../src/app/api/v1/apps/leads/route";
import * as appLeadRoute from "../src/app/api/v1/apps/leads/[id]/route";
import { as, connect, localPool, mcpFixtures, tool } from "./lib/mcp-smoke";

const WRONG = "asha at example.com", LONG = `Asha ${"x".repeat(400)}`;
const SAID = "The email that was sent isn't a valid address: ";

async function main() {
  const pool = localPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0, part = "";
  const failures: string[] = [];
  const check = (value: unknown, label: string, seen?: unknown) => { checks += 1; if (!value) failures.push(`${part}: ${label}${seen === undefined ? "" : ` (${JSON.stringify(seen)?.slice(0, 400)})`}`); };
  const same = (actual: unknown, expected: unknown, label: string) => check(JSON.stringify(actual) === JSON.stringify(expected), label, actual);
  const section = async (name: string, work: () => Promise<void>) => { part = name; try { await work(); } catch (error) { failures.push(`${name}: stopped with ${error instanceof Error ? `${error.message} ${error.stack?.split("\n")[1] ?? ""}` : String(error)}`); } };
  const refusal = async (work: () => Promise<unknown>): Promise<any> => work().then(() => null, (error) => error);
  const make = mcpFixtures((sql, args) => pool.query(sql, args));
  let phone = 9800010000;
  const nextPhone = () => String((phone += 1));

  try {
    const tenantId = await make.workspace("Lead input check"), admin = await make.admin(tenantId), kind = make.of(tenantId);
    for (const key of ["DATA_PLATFORM", "MARKETPLACE", "OPPORTUNITIES", "FORMS"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict do nothing`, [randomUUID(), tenantId, key]);
    const user = { ...admin, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } } } as any;
    const inside = <T>(work: () => Promise<T>) => runInWorkspace(tenantId, work);
    await inside(() => updateTenantFeatureFlags(tenantId, { apiAccessEnabled: true, opportunityEnabled: true, formBuilderEnabled: true }));
    const lead = async (id: string) => (await q(`select * from "Lead" where id = $1`, [id]))[0];
    const byPhone = async (digits: string) => (await q(`select * from "Lead" where "tenantId" = $1 and phone = $2`, [tenantId, `+91${digits}`]))[0];
    const notes = async (id: string) => (await q(`select a.notes from "Activity" a join "ActivityType" t on t.id = a."typeId" where a."leadId" = $1 and t."systemKey" = 'LEAD_CAPTURE' order by a."createdAt"`, [id])).map((row) => String(row.notes)).join("\n");
    /** Saved without the email, and the timeline has it. */
    const saved = async (row: any, what: string) => {
      check(row && row.email === null, `${what}: the lead is saved without the wrong email`, row && { email: row.email });
      if (row) check((await notes(row.id)).includes(SAID + WRONG), `${what}: the timeline keeps what was sent`, await notes(row.id));
    };
    const warned = (body: any, what: string) => check(body?.warnings?.some((item: any) => item.field === "email" && /valid address/.test(item.message)) && !JSON.stringify(body.warnings).includes(WRONG), `${what}: the answer says so`, body?.warnings ?? null);

    await section("A person on the screen", async () => inside(async () => {
      const refused = await refusal(() => createLeadForTenant(user, { name: "Asha", email: WRONG }));
      same([refused?.code, refused?.status, Object.keys(refused?.fieldErrors ?? {})], ["LEAD_INPUT_INVALID", 400, ["email"]], "a wrong email is refused beside its field");
      const both = await refusal(() => createLeadForTenant(user, { name: LONG, email: WRONG, company: "c".repeat(501) }));
      same(Object.keys(both?.fieldErrors ?? {}), ["name", "email", "company"], "every wrong field is named");
      for (const name of ["", "  ", "\u200b\u202e", null, undefined]) check((await refusal(() => createLeadForTenant(user, { name })))?.fieldErrors?.name, `a lead named ${JSON.stringify(name)} is refused`);
      const made = await createLeadForTenant(user, { name: "  Asha\u202e\u0007 Rao\u200b ", email: " Asha.Rao@Example.com ", company: " Acme\u0000 " });
      same([made.name, made.email, made.company], ["Asha Rao", "Asha.Rao@Example.com", "Acme"], "spaces and characters nobody can see are taken out");
      const hindi = await createLeadForTenant(user, { name: "श्रीमती".repeat(40) });
      check(hindi?.id, "a long name in another script counts its letters, not its signs");
      const changed = await refusal(() => updateLeadForTenant(user, made.id, { email: "nobody@" }));
      same(Object.keys(changed?.fieldErrors ?? {}), ["email"], "changing an email to a wrong one is refused");
      check((await refusal(() => updateLeadForTenant(user, made.id, { name: " " })))?.fieldErrors?.name, "a name can't be emptied");
      await updateLeadForTenant(user, made.id, { email: "" });
      same((await lead(made.id)).email, null, "an email can be emptied");
    }));

    await section("An old lead", async () => inside(async () => {
      const old = { name: "N".repeat(400), email: "old.address@", company: "C".repeat(700), source: "S".repeat(600) };
      const id = await make.lead(admin, old.name, null, old.email, { company: old.company, source: old.source });
      const all = { ...old, phone: "9800011111", status: undefined };
      await updateLeadForTenant(user, id, all);
      const now = await lead(id);
      same([now.name, now.email, now.company, now.source, now.phone], [old.name, old.email, old.company, old.source, "+919800011111"], "a screen that sends everything back saves the field that changed");
      check((await refusal(() => updateLeadForTenant(user, id, { ...all, email: "new.address@" })))?.fieldErrors?.email, "another wrong email is refused");
      await updateLeadForTenant(user, id, { ...all, email: "right@example.com" });
      same((await lead(id)).email, "right@example.com", "a right one is saved");
    }));

    await section("The guard of the database", async () => inside(async () => {
      const made = await make.lead(admin, "Guard", null, null);
      const error = await refusal(() => pool.query(`update "Lead" set company = $2 where id = $1`, [made, "c".repeat(1200)]));
      same([error?.code, error?.constraint], ["23514", "Lead_lengths_check"], "the database refuses what is far too long");
      const answer = serverError("Failed", error), body = await answer.json() as any;
      check(answer.status === 400 && body.code === "USER_MESSAGE" && /too long/.test(body.message), "and that is answered with a sentence", { status: answer.status, body });
    }));

    await section("A bulk change", async () => inside(async () => {
      const old = "C".repeat(700), made = await make.lead(admin, "Bulk", null, "old.address@", { company: old });
      const answer: any = await applyBulkFieldUpdate(user, { module: "LEAD", field: "company", value: "c".repeat(900), ids: [made] });
      same([answer.changed, (await lead(made)).company.length <= 500], [1, true], "a company holds 500 characters at most, and the lead's old email is in nobody's way");
      await undoBulkChange(user, "LEAD", answer.runId);
      same((await lead(made)).company, old, "an undo puts back what was there, also when it is too long today");
    }));

    // --- By itself ---
    const key = await inside(() => createApiKeyForTenant(user, { name: "Lead input", permissions: { leads: "full", opportunities: "full" }, rateLimitPerMinute: 500 } as any)) as any;
    const bearer = `Bearer ${key.id}.${key.secret}`;
    const call = async (handler: (request: Request, context?: any) => Promise<Response>, method: string, address: string, headers: Record<string, string>, body: unknown, context?: unknown) => {
      const response = await handler(new Request(`http://localhost/api/v1/${address}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), context);
      return { status: response.status, body: await response.json() as any };
    };
    const api = (body: unknown, retryKey?: string) => call(leadsRoute.POST, "POST", "leads", { authorization: bearer, ...(retryKey ? { "Idempotency-Key": retryKey } : {}) }, body);

    await section("The API", async () => {
      const at = nextPhone(), made = await api({ name: "Asha", email: WRONG, phone: at }, "input-1");
      same([made.status, made.body.email], [201, null], "the lead is made");
      await saved(await byPhone(at), "API"); warned(made.body, "API");
      warned((await api({ name: "Asha", email: WRONG, phone: at }, "input-1")).body, "the same request again");
      const long = nextPhone(), answer = await api({ name: LONG, phone: long }), row = await byPhone(long);
      check(answer.status === 201 && row?.name.length === 200 && LONG.startsWith(row.name), "a name that is too long is shortened", { status: answer.status, length: row?.name.length });
      if (row) check((await notes(row.id)).includes(LONG), "and its timeline has the whole name");
      check(answer.body.warnings?.[0]?.field === "name", "which the answer says", answer.body.warnings ?? null);
      check(!(await api({ name: "Right", email: "right.one@example.com", phone: nextPhone() })).body.warnings, "nothing is said about a lead that is right");
      same((await api({ name: "Right again", email: WRONG, phone: at })).body.capture?.result, "EXISTS", "a wrong email changes nothing on a lead that is there");
      same((await api({ name: "No such field", mail: "x" })).status, 400, "an unknown field is still refused");
      same((await api({ name: "Wrong phone", phone: "12" })).status, 400, "and so is a wrong phone number");
      const two = nextPhone(), pair = await call(bothRoute.POST, "POST", "leads-with-opportunity", { authorization: bearer, "Idempotency-Key": "input-2" }, { lead: { name: "Asha", email: WRONG, phone: two }, opportunity: { title: "MBA", opportunityTypeId: kind.opportunityType } });
      same(pair.status, 201, "a lead and its opportunity are made");
      await saved(await byPhone(two), "with an opportunity"); warned(pair.body.lead, "with an opportunity");
    });

    await section("The webhook", async () => inside(async () => {
      const at = nextPhone(), answer: any = await captureInboundLead(tenantId, { name: "Asha", email: WRONG, phone: at });
      await saved(await byPhone(at), "webhook"); warned(answer.lead, "webhook");
      check(/name/.test((await refusal(() => captureInboundLead(tenantId, { email: "a@example.com" })))?.message ?? ""), "without a name it is refused as before");
    }));

    await section("A connected app", async () => {
      const appId = randomUUID(), installId = randomUUID(), pass = `check-${randomUUID()}`;
      await q(`insert into "MarketplaceApp" (id, "tenantId", name, "ownerId", "updatedAt") values ($1, $2, 'Input app', $3, now())`, [appId, tenantId, admin.id]);
      await q(`insert into "TenantAppInstall" (id, "tenantId", "appId", status, "requestedBy", "recordAccess", "ownerUserId") values ($1, $2, $3, 'INSTALLED', $4, 'ALL', $4)`, [installId, tenantId, appId, admin.id]);
      await q(`insert into "TenantAppPermissionGrant" (id, "tenantId", "installId", "moduleKey", scope) values ($1, $2, $3, 'leads', 'write')`, [randomUUID(), tenantId, installId]);
      const sealed = encryptSecretAtRest(pass, { purpose: "marketplace.app_secret", tenantId });
      await q(`insert into "TenantAppSecret" (id, "tenantId", "appId", secret, "signingSecret") values ($1, $2, $3, $4, $5)`, [randomUUID(), tenantId, appId, sealed, encryptSecretAtRest(randomUUID(), { purpose: "marketplace.signing_secret", tenantId })]);
      const headers = { authorization: `Bearer ${appId}.${pass}`, "x-app-id": appId, "x-app-secret": pass };
      const at = nextPhone(), made = await inside(() => call(appLeadsRoute.POST, "POST", "apps/leads", headers, { name: "Asha", email: WRONG, phone: at }));
      same(made.status, 201, `the lead is made ${JSON.stringify(made.body).slice(0, 200)}`);
      const row = await byPhone(at);
      await saved(row, "app"); warned(made.body, "app");
      const change = (id: string, body: unknown) => inside(() => call(appLeadRoute.PATCH as any, "PATCH", `apps/leads/${id}`, headers, body, { params: Promise.resolve({ id }) }));
      const changed = await change(row.id, { email: WRONG, company: "Acme" });
      same([changed.status, (await lead(row.id)).company, (await lead(row.id)).email], [200, "Acme", null], "an update saves the rest");
      warned(changed.body, "an app's update");
      const old = await make.lead(admin, "Old", null, "old.address@"), synced = await change(old, { name: "Old", email: "old.address@", company: "New Co" });
      same([synced.status, (await lead(old)).email, (await lead(old)).company, synced.body.warnings], [200, "old.address@", "New Co", undefined], "an app that sends the whole record back changes what it changed");
    });

    await section("An AI app", async () => {
      await make.open(admin, [admin], "CHANGE");
      await as(admin, () => updateMcpWorkspaceSettings(admin, { changesEnabled: true }));
      await as(admin, () => setMcpUserAccess(admin, { userIds: [admin.id], level: "CHANGE" }));
      const { pass } = await connect(admin), at = nextPhone(), made = await tool(pass, "create_lead", { name: "Asha", email: WRONG, phone: at });
      check(made.ok && /valid address/.test(made.text), "the lead is made, and the answer says what was left out", made.text);
      await saved(await byPhone(at), "AI app");
      const row = await byPhone(at);
      if (row) check(!(await tool(pass, "update_lead", { leadId: row.id, email: WRONG })).ok, "changing an email to a wrong one is refused");
    });

    await section("A lead source", async () => inside(async () => {
      const id = await createSource({ id: admin.id, tenantId }, { kind: "AGENCY", isActive: true, connectionId: null, settings: {}, name: "Bright Leads" } as never), at = nextPhone();
      const from = (await readSource(tenantId, id))!, kept = await keep(from, { values: { Name: "Asha", Mobile: at, Email: WRONG } } as never), done: any = await processNow(tenantId, kept.id);
      same(done.state, "DONE", "what the agency sent becomes a lead");
      await saved(await byPhone(at), "agency");
    }));

    await section("Every way of the capture step", async () => inside(async () => {
      const ways: CaptureWay[] = ["API", "WEBHOOK", "FORM", "PORTAL", "WHATSAPP", "VOICE_BOT", "AI_APP", "APP", "META", "GOOGLE_ADS", "AGENCY"];
      for (const way of ways) for (const lenient of [false, true]) {
        const at = nextPhone();
        await runCapture({ actor: { id: admin.id, tenantId, changeSource: { kind: "API_KEY", id: "k", label: "Website" } }, origin: { way, lenient }, settings: captureSettings.parse({}), lead: { values: { name: LONG, email: WRONG, phone: at, company: "c".repeat(600) } }, answer: () => null });
        const row = await byPhone(at), what = `${way}${lenient ? ", nobody to ask" : ""}`;
        await saved(row, what);
        same([row?.name.length, row?.company.length], [200, 500], `${what}: long texts are shortened`);
      }
    }));

    await section("A portal", async () => inside(async () => {
      const at = nextPhone(), settings = { lead: { source: "", statusId: null, ownerId: admin.id } } as any;
      await leadFor(tenantId, { id: randomUUID(), name: "Applicants" }, settings, { name: "  Asha\u202e\u0007 Rao ", email: WRONG, phone: `+91${at}`, emailProven: false, phoneProven: false }, "Signed up.");
      const row = await byPhone(at);
      await saved(row, "portal");
      same(row?.name, "Asha Rao", "the name is cleaned");
    }));

    await section("A public form", async () => inside(async () => {
      const form: any = await createFormForTenant({ ...user, isPlatformAdmin: true }, { name: "Input check" });
      const fields = [{ id: "name", type: "TEXT", label: "Name", mapping: "lead.name" }, { id: "email", type: "EMAIL", label: "Email", mapping: "lead.email" }, { id: "phone", type: "PHONE", label: "Phone", mapping: "lead.phone" }];
      await q(`update "Form" set "isActive" = true, "publishedVersion" = 1, config = config || jsonb_build_object('fields', $2::jsonb) where id = $1`, [form.id, JSON.stringify(fields)]);
      const wrong = await refusal(() => submitPublicForm(form.id, { "lead.name": "Asha", "lead.email": WRONG }));
      check(wrong?.fieldErrors?.email, "the person is asked to correct a wrong email", wrong?.message);
      check((await refusal(() => submitPublicForm(form.id, { "lead.name": LONG, "lead.email": "asha@example.com" })))?.fieldErrors?.name, "and a name that is too long");
      const made: any = await submitPublicForm(form.id, { "lead.name": "Asha", "lead.email": "asha.form@example.com" });
      same((await lead(made.leadId)).email, "asha.form@example.com", "a right answer makes the lead");
      const unseen: any = await submitPublicForm(form.id, { "lead.name": "  Asha\u202e\u0007 Rao ", "lead.email": "Asha Rao <asha.unseen@example.com>" });
      const clean = await lead(unseen.leadId);
      same([clean.name, clean.email], ["Asha Rao", "asha.unseen@example.com"], "the lead holds the cleaned values, as any other new lead");
    }));

    await section("A file", async () => inside(async () => {
      const [first, second, third] = [nextPhone(), nextPhone(), nextPhone()];
      const known = await make.lead(admin, "Known", `+91${third}`, "known@example.com");
      const rows = [{ name: "Asha", phone: first, email: WRONG }, { name: LONG, phone: second }, { phone: nextPhone() }, { name: "Right", email: "right.row@example.com" }];
      const preview: any = await previewImportForTenant(user, { module: "LEAD", rows, mappings: [], duplicateMode: "CREATE" });
      same([preview.wouldCreate, preview.wouldFail], [3, 1], "the preview counts the row without a name as one that fails");
      check(preview.sampleWarnings.some((item: any) => item.row === 1 && /email isn't a valid address/.test(item.message)) && preview.sampleWarnings.some((item: any) => item.row === 2 && /name is longer/.test(item.message)), "and marks the two rows before the import runs", preview.sampleWarnings);
      check(!JSON.stringify(preview.sampleWarnings).includes(WRONG), "without repeating the value");
      const run = async (list: unknown[], duplicateMode: string) => {
        const job = randomUUID();
        await q(`insert into "ImportJob" (id, "tenantId", "userId", module, status, mapping, rows, "filePath", "updatedAt") values ($1, $2, $3, 'LEAD', 'QUEUED', $4, $5, 'inline.csv', now())`, [job, tenantId, admin.id, JSON.stringify({ fields: [], duplicateMode, defaultPhoneCountry: "IN" }), JSON.stringify(list)]);
        const done: any = await processImportJob(job);
        return { done, report: JSON.stringify((await q(`select report from "ImportJob" where id = $1`, [job]))[0].report) };
      };
      const { done, report } = await run(rows, "CREATE");
      same([done.stats.created, done.stats.failed], [3, 1], "the run does what the preview said");
      same([(await byPhone(first))?.email, (await byPhone(second))?.name.length], [null, 200], "the rows are saved without the wrong email and with a shortened name");
      check(/email isn't a valid address/.test(report) && /name is longer/.test(report), "and the report marks them", report);
      await run([{ name: "Known", email: "known@example.com", company: "Acme" }, { email: "known@", name: "Somebody else" }], "UPDATE");
      same([(await lead(known)).email, (await lead(known)).company], ["known@example.com", "Acme"], "an import that updates never empties an email");
    }));

    await section("Who may read it", async () => inside(async () => {
      const at = nextPhone();
      await runCapture({ actor: { id: admin.id, tenantId, changeSource: { kind: "API_KEY", id: "k", label: "Website" } }, origin: { way: "API" }, settings: captureSettings.parse({}), lead: { values: { name: LONG, email: WRONG, phone: at, company: `Acme ${"c".repeat(600)}` } }, answer: () => null });
      const row = await byPhone(at);
      const seen = async (fields: Record<string, string>, search?: string) => {
        const reader = { ...user, permissionTemplates: [{ permissions: { fieldPermissions: { lead: fields } } }] };
        return (await listActivitiesForTenant(reader, 50, [{ field: "leadId", operator: "equals", value: row.id }], 1, search ? { search } : {})).data.map((item: any) => String(item.notes)).join("\n");
      };
      check((await seen({})).includes(WRONG), "somebody who may see emails reads what was sent");
      const noEmail = await seen({ email: "hidden" });
      check(!noEmail.includes(WRONG) && !noEmail.includes("asha at") && noEmail.includes("[email hidden]") && noEmail.includes(LONG), "somebody who may not sees that there was one", noEmail.slice(0, 300));
      check(!(await seen({ name: "hidden" })).includes(LONG) && !(await seen({ company: "hidden" })).includes("Acme c"), "the same for a hidden name and company");
      same([!!(await seen({}, "asha at example")), !!(await seen({ email: "hidden" }, "asha at example"))], [true, false], "nor can it be found by searching for it");
      check((await getLeadForTenant(user, row.id))?.name.length === 200, "the lead itself has the short name");
    }));
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = any($1)`, [make.tenants]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1)`, [make.tenants]).catch(() => undefined);
    await pool.end();
  }
  if (failures.length) { console.error(`lead-input-smoke: ${failures.length} of ${checks} checks failed\n- ${failures.join("\n- ")}`); process.exit(1); }
  console.log(`lead-input-smoke: ${checks} checks passed`);
}
main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
