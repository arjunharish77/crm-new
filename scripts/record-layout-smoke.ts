/**
 * Real-database check: Lead Details / Opportunity Details and the Disposition form's read-only fields
 * (owner decisions, 22 Dec 2026), stored in TenantConfig."featureFlags" -> 'recordLayout'.
 *   - a workspace with no setting reads today's six lead facts and seven opportunity facts, and no
 *     Disposition fields;
 *   - saving one list keeps the others; unknown entries and page-only facts on the Disposition lists are
 *     dropped; custom fields are stored as "custom:<key>";
 *   - the workspace's other settings in the same column (generalSettings: time zone, …) are untouched,
 *     and saving General settings afterwards keeps the layout;
 *   - a workspace without a TenantConfig row gets one;
 *   - each workspace reads only its own layout.
 * Temporary tenants, removed afterwards. Run: tsx scripts/record-layout-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getRecordLayoutForTenant, updateRecordLayoutForTenant } from "../src/lib/server/record-layout";
import { updateGeneralSettingsForTenant } from "../src/lib/repositories/admin-modules-postgres";
import { dismissOnboardingChecklistForTenant } from "../src/lib/repositories/onboarding-readiness-postgres";
import { DEFAULT_DETAIL_KEYS } from "../src/lib/record-details";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };

  const withConfig = randomUUID();
  const withoutConfig = randomUUID();
  const userA = { id: randomUUID(), tenantId: withConfig, roleId: null };
  const userB = { id: randomUUID(), tenantId: withoutConfig, roleId: null };
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Record layout smoke A', now()), ($2, 'Record layout smoke B', now())`, [withConfig, withoutConfig]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), withConfig, { generalSettings: { timezone: "Asia/Kolkata", currency: "INR", defaultPhoneCountry: "IN" }, other: { keep: true } }]);

    const fresh = await getRecordLayoutForTenant(userA);
    equal(fresh, { leadDetails: DEFAULT_DETAIL_KEYS.LEAD, opportunityDetails: DEFAULT_DETAIL_KEYS.OPPORTUNITY, dispositionLead: [], dispositionOpportunity: [] }, "no setting: today's facts, nothing on the Disposition form");

    const afterLead = await updateRecordLayoutForTenant(userA, { leadDetails: ["company", "custom:course_interest", "bogus", "company", "custom:bad key"] });
    equal(afterLead.leadDetails, ["company", "custom:course_interest"], "unknown, repeated and malformed entries dropped");
    equal(afterLead.opportunityDetails, DEFAULT_DETAIL_KEYS.OPPORTUNITY, "the other lists keep their values");

    const afterDisposition = await updateRecordLayoutForTenant(userA, { dispositionLead: ["openValue", "status", "custom:course_interest"], dispositionOpportunity: ["stage", "amount"] });
    equal(afterDisposition.dispositionLead, ["status", "custom:course_interest"], "page-only facts (open value) can't go on the Disposition form");
    equal(afterDisposition.leadDetails, ["company", "custom:course_interest"], "saving the Disposition lists keeps Lead Details");
    equal(await getRecordLayoutForTenant(userA), afterDisposition, "read back as saved");

    const flags = (await q(`select "featureFlags" from "TenantConfig" where "tenantId" = $1`, [withConfig])).rows[0].featureFlags;
    equal(flags.generalSettings, { timezone: "Asia/Kolkata", currency: "INR", defaultPhoneCountry: "IN" }, "General settings in the same column untouched");
    equal(flags.other, { keep: true }, "other keys untouched");

    // As a request runs it: inside the signed-in user's workspace context (its own reads rely on it under tenant RLS).
    await runWithTenantContext({ tenantId: withConfig, userId: userA.id, roleId: null, requestId: null }, () =>
      updateGeneralSettingsForTenant(userA as any, { companyName: "Record layout smoke A", timezone: "Asia/Dubai", currency: "AED" }));
    equal(await getRecordLayoutForTenant(userA), afterDisposition, "saving General settings afterwards keeps the layout");

    // Only what was sent is written (audit January 2027, INT-18).
    const as = <T,>(work: () => Promise<T>) => runWithTenantContext({ tenantId: withConfig, userId: userA.id, roleId: null, requestId: null }, work);
    const renamed = await as(() => updateGeneralSettingsForTenant(userA as any, { companyName: "Record layout smoke A2" }));
    equal([renamed.companyName, renamed.timezone, renamed.currency, renamed.defaultPhoneCountry], ["Record layout smoke A2", "Asia/Dubai", "AED", "IN"], "a change of the name alone keeps the time zone, the currency and the phone country");
    await assert.rejects(as(() => updateGeneralSettingsForTenant(userA as any, { timezone: "Mars/Base" })), /time zone/i); checks++;
    const rounds = 12;
    for (let round = 0; round < rounds; round++) {
      await Promise.all([
        as(() => updateGeneralSettingsForTenant(userA as any, { currency: round % 2 ? "INR" : "USD" })),
        as(() => updateGeneralSettingsForTenant(userA as any, { timezone: round % 2 ? "Asia/Tokyo" : "Europe/Paris" })),
        updateRecordLayoutForTenant(userA, { leadDetails: round % 2 ? ["status"] : ["company"] }),
        as(() => dismissOnboardingChecklistForTenant(userA as any)),
      ]);
      const now = (await q(`select "featureFlags" from "TenantConfig" where "tenantId" = $1`, [withConfig])).rows[0].featureFlags;
      equal([now.generalSettings.currency, now.generalSettings.timezone, now.generalSettings.defaultPhoneCountry, now.recordLayout.leadDetails, now.onboarding, now.other],
        [round % 2 ? "INR" : "USD", round % 2 ? "Asia/Tokyo" : "Europe/Paris", "IN", [round % 2 ? "status" : "company"], { dismissed: true }, { keep: true }], "four settings saved at the same moment: all four are kept");
    }

    equal(await getRecordLayoutForTenant(userB), fresh, "another workspace still reads the defaults");
    const created = await updateRecordLayoutForTenant(userB, { opportunityDetails: ["stage"] });
    equal(created.opportunityDetails, ["stage"], "a workspace without a settings row gets one");
    equal((await q(`select count(*)::int as n from "TenantConfig" where "tenantId" = $1`, [withoutConfig])).rows[0].n, 1, "exactly one settings row");
    equal((await getRecordLayoutForTenant(userA)).opportunityDetails, DEFAULT_DETAIL_KEYS.OPPORTUNITY, "workspace A unaffected by B's save");

    const cleared = await updateRecordLayoutForTenant(userB, { leadDetails: [] });
    equal(cleared.leadDetails, [], "an admin may show nothing (an empty list stays empty, not the defaults)");
    equal((await getRecordLayoutForTenant(userB)).leadDetails, [], "empty list read back as empty");

    console.log(`PASS: record layout (Lead/Opportunity Details, Disposition fields) on a real database, ${checks} checks.`);
  } finally {
    await q(`delete from "TenantConfig" where "tenantId" = any($1::text[])`, [[withConfig, withoutConfig]]);
    await q(`delete from "Tenant" where id = any($1::text[])`, [[withConfig, withoutConfig]]);
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
