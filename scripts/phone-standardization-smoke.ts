/** Local-only integration check. Temporary tenants; no provider calls or real messages. */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { createLeadForTenant, updateLeadForTenant, previewImportForTenant, processImportJob } from "../src/lib/server/crm";
import { createFormForTenant, submitPublicForm, getPublicForm, updateFormForTenant } from "../src/lib/repositories/forms-postgres";
import { blockNumber } from "../src/lib/server/blocked-numbers";
import { isPhoneSuppressed } from "../src/lib/server/communications";
import { getInboundCallerContextForTenant } from "../src/lib/server/inbound-caller-context";
import { createExternalIntegrationForTenant, previewExternalIntegrationPush } from "../src/lib/repositories/external-integrations-postgres";
import { createTenantScopedUser } from "../src/lib/repositories/auth-admin-postgres";
import { createCustomFieldForTenant } from "../src/lib/server/admin-modules";
import { saveCustomFieldValues } from "../src/lib/repositories/custom-field-values-postgres";
import { fetchExportRows } from "../src/lib/server/exports";
import { forgetWorkspaceSetup } from "../src/lib/server/workspace-setup-cache";
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const value of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(value).hostname), "Local database required");
  delete process.env.REDIS_URL;
  const pool = getPool();
  const q = (sql: string, values: unknown[] = []) => pool.query(sql, values);
  const tenants = [randomUUID(), randomUUID()];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown) => { assert.deepEqual(actual, expected); checks++; };
  try {
    const actors: Array<{ id: string; tenantId: string; isTenantAdmin: boolean }> = [];
    for (const [index, tenantId] of tenants.entries()) {
      const roleId = randomUUID(), userId = randomUUID();
      await q('insert into "Tenant" (id,name,"updatedAt") values ($1,$2,now())', [tenantId, "Phone verification"]);
      await q('insert into "TenantConfig" (id,"tenantId","featureFlags") values ($1,$2,$3)', [randomUUID(), tenantId, { generalSettings: { defaultPhoneCountry: index ? "US" : "IN" } }]);
      await q('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,$3,$4,now())', [roleId, tenantId, "Tenant Admin", { recordAccess: "ALL" }]);
      await q('insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,$2,$3,$4,$5,$6,now())', [userId, tenantId, `${userId}@smoke.invalid`, "Phone admin", "not-a-real-password", roleId]);
      actors.push({ id: userId, tenantId, isTenantAdmin: true });
    }
    const lead = await createLeadForTenant(actors[0], { name: "Indian local", phone: "9876543210" });
    equal(lead.phone, "+919876543210");
    equal((await createLeadForTenant(actors[1], { name: "US local", phone: "2025550123" })).phone, "+12025550123");
    await assert.rejects(() => createLeadForTenant(actors[0], { name: "Invalid", phone: "12" }), /valid phone/); checks++;
    await assert.rejects(() => updateLeadForTenant(actors[0], lead.id, { phone: "not a phone" }), /valid phone/); checks++;
    equal((await q('select phone from "Lead" where id = $1', [lead.id])).rows[0].phone, "+919876543210");
    const partsOf = async (id: string) => (await q('select phone, "phoneCountryCode" c, "phoneNational" n from "Lead" where id = $1', [id])).rows[0];
    equal(await partsOf(lead.id), { phone: "+919876543210", c: "91", n: "9876543210" });
    equal("phoneCountryCode" in lead || "phoneNational" in lead, false);
    await updateLeadForTenant(actors[0], lead.id, { phone: "+44 20 7946 0958" });
    equal(await partsOf(lead.id), { phone: "+442079460958", c: "44", n: "2079460958" });
    await updateLeadForTenant(actors[0], lead.id, { phone: "" });
    equal(await partsOf(lead.id), { phone: null, c: null, n: null });
    await updateLeadForTenant(actors[0], lead.id, { phone: "9876543210" });
    await q('insert into "DuplicateRule" (id,"tenantId",entity,name,fields,action) values ($1,$2,$3,$4,$5,$6)', [randomUUID(), actors[0].tenantId, "Lead", "Phone unique", ["phone"], "BLOCK"]);
    await assert.rejects(() => createLeadForTenant(actors[0], { name: "Duplicate international", phone: "+919876543210" }), /DUPLICATE_RULE_BLOCK/); checks++;
    const india = await createLeadForTenant(actors[0], { name: "India landline", phone: "+91-2025550123" });
    const usa = await createLeadForTenant(actors[0], { name: "US international", phone: "+1-2025550123" });
    equal((await getInboundCallerContextForTenant(actors[0], "+1 202 555 0123")).leadMatches.map(row => row.id), [usa.id]);
    equal((await getInboundCallerContextForTenant(actors[0], "+91 20 2555 0123")).leadMatches.map(row => row.id), [india.id]);
    await blockNumber(actors[0], "PHONE", { number: "+91 - 98765 43210" });
    equal(await isPhoneSuppressed(actors[0].tenantId, "+919876543210"), true);
    equal(await isPhoneSuppressed(actors[0].tenantId, "9876543210"), true);
    equal(await isPhoneSuppressed(actors[1].tenantId, "+919876543210"), false);
    const preview = await previewImportForTenant(actors[0], { module: "LEAD", rows: [{ name: "Valid CSV", phone: "9000000099" }, { name: "Bad CSV", phone: "broken" }], mappings: [], duplicateMode: "CREATE" });
    equal([preview.wouldCreate, preview.wouldFail], [1, 1]);
    const jobId = randomUUID();
    await q(`insert into "ImportJob" (id,"tenantId","userId",module,status,mapping,rows,"filePath","updatedAt") values ($1,$2,$3,$4,$5,$6,$7,'inline.csv',now())`, [jobId, actors[0].tenantId, actors[0].id, "LEAD", "QUEUED", JSON.stringify({ fields: [], duplicateMode: "CREATE", defaultPhoneCountry: "IN" }), JSON.stringify([{ name: "Imported valid", phone: "9000000099" }, { name: "Imported invalid", phone: "broken" }])]);
    await q(`update "TenantConfig" set "featureFlags" = jsonb_set("featureFlags", '{generalSettings,defaultPhoneCountry}', '"US"') where "tenantId" = $1`, [actors[0].tenantId]);
    forgetWorkspaceSetup(actors[0].tenantId); // changed behind the CRM's back
    const processed = await processImportJob(jobId);
    await q(`update "TenantConfig" set "featureFlags" = jsonb_set("featureFlags", '{generalSettings,defaultPhoneCountry}', '"IN"') where "tenantId" = $1`, [actors[0].tenantId]);
    forgetWorkspaceSetup(actors[0].tenantId);
    equal([processed.status, processed.stats.created, processed.stats.failed], ["COMPLETED_WITH_ERRORS", 1, 1]);
    equal((await q('select phone from "Lead" where "tenantId" = $1 and name = $2', [actors[0].tenantId, "Imported valid"])).rows[0].phone, "+919000000099");
    const form = await createFormForTenant(actors[1], { name: "Phone public form" });
    // The public submit only reads answers to the form's own fields.
    await updateFormForTenant(actors[1], form.id, { config: { fields: [{ id: "name", type: "TEXT", label: "Name", mapping: "lead.name" }, { id: "email", type: "EMAIL", label: "Email", mapping: "lead.email" }, { id: "phone", type: "PHONE", label: "Phone", mapping: "lead.phone" }] } } as any);
    equal((await getPublicForm(form.id))?.config.defaultPhoneCountry, "US");
    await submitPublicForm(form.id, { "lead.name": "Public caller", "lead.email": "phone-form@smoke.invalid", "lead.phone": "4155550100" });
    equal((await q('select phone from "Lead" where "tenantId" = $1 and email = $2', [actors[1].tenantId, "phone-form@smoke.invalid"])).rows[0].phone, "+14155550100");
    equal((await q('select "phoneCountryCode" c, "phoneNational" n from "Lead" where "tenantId" = $1 and email = $2', [actors[1].tenantId, "phone-form@smoke.invalid"])).rows[0], { c: "1", n: "4155550100" });
    equal((await q('select "phoneCountryCode" c, "phoneNational" n from "Lead" where "tenantId" = $1 and name = $2', [actors[0].tenantId, "Imported valid"])).rows[0], { c: "91", n: "9000000099" });
    await q('update "Form" set "duplicateAction" = $1 where id = $2', ["UPDATE", form.id]);
    await submitPublicForm(form.id, { "lead.name": "Public caller", "lead.email": "phone-form@smoke.invalid", "lead.phone": "" });
    equal((await q('select phone from "Lead" where "tenantId" = $1 and email = $2', [actors[1].tenantId, "phone-form@smoke.invalid"])).rows[0].phone, "+14155550100");
    await assert.rejects(() => submitPublicForm(form.id, { "lead.name": "Bad public phone", "lead.phone": "123" }), (error: any) => error?.message === "FORM_VALIDATION" && /valid phone/.test(error.fieldErrors?.phone ?? "")); checks++;
    const integration = await createExternalIntegrationForTenant(actors[0], { name: "Phone preview", endpointUrl: "https://example.com", config: { phoneFormat: "DIGITS", payloadTemplate: '{"phone":"{{lead.phone}}","country":"{{lead.phoneCountryCodeDigits}}","number":"{{lead.phoneNational}}"}' } });
    equal((await previewExternalIntegrationPush(actors[0], integration.id, { leadId: lead.id })).body, { phone: "919876543210", country: "91", number: "9876543210" });
    // Second integration: the A9-10 token scheme (variants on one lead, owner phone, aliases).
    const owner = await createTenantScopedUser(actors[0].tenantId, { name: "Phone owner", email: `owner-${randomUUID()}@smoke.invalid`, phone: "9000000001", password: "Smoke-pass-1!", roleId: (await q('select "roleId" from "User" where id = $1', [actors[0].id])).rows[0].roleId });
    const userParts = (await q('select phone, "phoneCountryCode" c, "phoneNational" n from "User" where id = $1', [(owner as { id: string }).id])).rows[0];
    equal(userParts, { phone: "+919000000001", c: "91", n: "9000000001" });
    await q('update "Lead" set "ownerId" = $1 where id = $2', [(owner as { id: string }).id, lead.id]);
    const tokenIntegration = await createExternalIntegrationForTenant(actors[0], { name: "Phone tokens", endpointUrl: "https://example.com", config: { payloadTemplate: '{"e164":"{{lead.phone.e164}}","ownerNational":"{{owner.phone.national}}","cc":"{{lead.phone.countryCodeDigits}}"}' } });
    equal((await previewExternalIntegrationPush(actors[0], tokenIntegration.id, { leadId: lead.id })).body, { e164: "+919876543210", ownerNational: "9000000001", cc: "91" });

    // A custom Phone field is stored as E.164; garbage is refused.
    await q('insert into "ObjectDefinition" (id,"tenantId",name,label,"updatedAt") values ($1,$2,$3,$3,now()) on conflict do nothing', [randomUUID(), actors[0].tenantId, "lead"]);
    await createCustomFieldForTenant(actors[0] as never, { objectType: "LEAD", key: "alt_phone", label: "Alternate phone", type: "PHONE" });
    await saveCustomFieldValues(actors[0].tenantId, "LEAD", lead.id, null, { alt_phone: "09876543212" });
    equal((await q('select "valueString" from "CustomFieldValue" where "tenantId" = $1 and "recordId" = $2', [actors[0].tenantId, lead.id])).rows[0].valueString, "+919876543212");
    await assert.rejects(() => saveCustomFieldValues(actors[0].tenantId, "LEAD", lead.id, null, { alt_phone: "abc" }), /valid phone/); checks++;

    // Export: three phone columns.
    const exported = (await fetchExportRows(actors[0] as never, "LEADS", {})) as Array<Record<string, unknown>>;
    const exportedLead = exported.find(row => row["Lead Name"] === "Indian local");
    equal([exportedLead?.["Phone"], exportedLead?.["Phone Country Code"], exportedLead?.["Phone National Number"]], ["'+919876543210", "91", "9876543210"]);

    // Users export: the owner created above, with the phone and its two parts; the widened CHECK accepts the module.
    const userExport = (await fetchExportRows({ ...actors[0], isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } } as never, "USERS", {})) as Array<Record<string, unknown>>;
    const exportedOwner = userExport.find(row => row.Name === "Phone owner")!;
    equal([exportedOwner.Phone, exportedOwner["Phone Country Code"], exportedOwner["Phone National Number"], exportedOwner.Status, exportedOwner.Partner], ["'+919000000001", "91", "9000000001", "Active", "No"]);
    await q('insert into "ExportRequest" (id, "tenantId", "userId", "moduleName", "exportType", status, filters, columns, metadata, "queuedAt", "updatedAt") values ($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),now())',
      [randomUUID(), actors[0].tenantId, actors[0].id, "USERS", "CSV", "QUEUED", "{}", "[]", "{}"]); checks++;

    // The CHECK constraints (migration 0149) on the real tables: half-null parts refused, matching or all-null accepted.
    const probeLead = await createLeadForTenant(actors[1], { name: "Constraint probe" }); // tenant 1 has no blocking duplicate rule
    const probeUser = (owner as { id: string }).id;
    const probes: Array<{ table: string; id: string; constraint: RegExp }> = [
      { table: "Lead", id: probeLead.id, constraint: /Lead_phone_parts_consistent/ },
      { table: "User", id: probeUser, constraint: /User_phone_parts_consistent/ },
    ];
    for (const { table, id, constraint } of probes) {
      const set = (sql: string, values: unknown[]) => q(`update "${table}" set ${sql} where id = $${values.length + 1}`, [...values, id]);
      await set('phone = null, "phoneCountryCode" = null, "phoneNational" = null', []); // start clean (all-null accepted)
      await assert.rejects(() => set('"phoneNational" = $1', ["9876543210"]), constraint); checks++; // code NULL, national set
      await assert.rejects(() => set('"phoneCountryCode" = $1', ["91"]), constraint); checks++; // national NULL, code set
      await assert.rejects(() => set('phone = null, "phoneCountryCode" = $1, "phoneNational" = $2', ["91", "9876543210"]), constraint); checks++; // phone NULL, both parts set
      await assert.rejects(() => set('phone = $1, "phoneCountryCode" = $2, "phoneNational" = $3', ["+919876543210", "91", "1"]), constraint); checks++; // parts do not match phone
      await set('phone = $1, "phoneCountryCode" = $2, "phoneNational" = $3', ["+919876543210", "91", "9876543210"]); checks++; // matching parts accepted
      await set('phone = $1, "phoneCountryCode" = $2, "phoneNational" = $3', ["+442079460958", "44", "2079460958"]); checks++;
      await set('phone = null, "phoneCountryCode" = null, "phoneNational" = null', []); checks++; // all-null accepted
    }
    await assert.rejects(() => q('update "Lead" set "phoneNational" = $1 where id = $2', ["1", lead.id]), /Lead_phone_parts_consistent/); checks++;

    // Completeness: no valid phone is left without its parts in either temporary tenant.
    for (const table of ["Lead", "User"]) equal((await q(`select count(*)::int n from "${table}" where "tenantId"::text = any($1::text[]) and phone ~ '^\\+[1-9][0-9]{7,14}$' and ("phoneCountryCode" is null or "phoneNational" is null)`, [tenants])).rows[0].n, 0);
    console.log(`Phone standardization smoke passed (${checks} checks).`);
  } finally {
    for (const tenantId of tenants) {
      const tables = (await q(`select distinct table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map(row => row.table_name as string);
      for (let pass = 0; pass < 8; pass++) for (const table of tables) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) continue;
        await q(`delete from "${table}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
      }
      await q('delete from "Tenant" where id = $1', [tenantId]);
    }
    await pool.end();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
