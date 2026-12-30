/**
 * Local-only real-database check for tenant module switches (Module 21): dependency rules under
 * real transactions and concurrency, overlapping feature flags, the pre-disable impact scan, and
 * the Telephony / Data Platform gates on webhook paths. All fixtures belong to one temporary
 * tenant that is removed afterwards. Run: tsx scripts/module-switches-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import {
  getEffectiveModuleStates,
  setTenantModuleStatus,
  ModuleDependencyError,
} from "../src/lib/server/module-entitlements";
import { getModuleDisableImpact } from "../src/lib/server/module-impact";
import { enqueueWebhookEvent, processWebhookOutbox } from "../src/lib/server/webhook-outbox";
import { recordTelephonyCallEvent } from "../src/lib/server/telephony-webhook";
import { captureInboundLead } from "../src/lib/server/inbound-webhooks";
import { listCasesForTenant } from "../src/lib/repositories/cases-postgres";
import { assertPortals } from "../src/lib/server/portals/access";
import { assertTicketsOpen } from "../src/lib/server/internal-tickets/access";
import { enqueueAppEvent } from "../src/lib/server/marketplace-events";
import { listPayoutCyclesForTenant, canCurrentUserAccessPayoutModule } from "../src/lib/server/payouts";
import { listOpportunityTypesForTenant, listAvailableFormsForPlacement } from "../src/lib/server/crm";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  const tenant = randomUUID();
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const rejectsWith = async (promise: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(promise, pattern, label); checks++; };

  // Use real saved platform authority, not an ordinary user plus a caller-supplied flag.
  const admin = (await q(`select u.id from "User" u join "PlatformAdmin" p on p."userId"=u.id
    where p."isActive" and u."deletedAt" is null and coalesce(u.status,'ACTIVE')='ACTIVE' order by u."createdAt" limit 1`)).rows[0];
  assert.ok(admin, "An active local platform administrator is required as the audit actor");
  const actor = { id: admin.id as string, tenantId: null, isPlatformAdmin: true };

  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Module switch smoke', now())`, [tenant]);

    // 1. Dependency rules with real transactions.
    await rejectsWith(setTenantModuleStatus(actor, tenant, "PARTNERS", "DISABLED"), /Payouts depends on Partners/, "cannot disable Partners while Payouts is on");
    await setTenantModuleStatus(actor, tenant, "PAYOUTS", "DISABLED", "smoke");
    await setTenantModuleStatus(actor, tenant, "PARTNERS", "DISABLED", "smoke");
    await rejectsWith(setTenantModuleStatus(actor, tenant, "PAYOUTS", "ENABLED"), /Payouts requires Partners/, "cannot enable Payouts while Partners is off");
    const audit = (await q(`select count(*)::int as n from "TenantModuleAuditLog" where "tenantId" = $1`, [tenant])).rows[0].n;
    check(audit === 2, "refused changes write no audit rows");

    // 2. Concurrency: repeatedly race "enable Payouts" against "disable Partners". Without the
    // tenant lock both could pass their checks; with it, the end state is always valid.
    for (let round = 0; round < 8; round++) {
      await setTenantModuleStatus(actor, tenant, "PARTNERS", "ENABLED");
      await setTenantModuleStatus(actor, tenant, "PAYOUTS", "DISABLED");
      await Promise.allSettled([
        setTenantModuleStatus(actor, tenant, "PAYOUTS", "ENABLED"),
        setTenantModuleStatus(actor, tenant, "PARTNERS", "DISABLED"),
      ]);
      const { states } = await getEffectiveModuleStates(tenant);
      assert.ok(!(states.PAYOUTS && !states.PARTNERS), `round ${round}: Payouts on with Partners off`);
    }
    checks++;

    // 3. Automations can't be switched off while Journey Orchestration needs it (the feature-flags
    // API makes this same module change for the old Automations flag, decision 15).
    await setTenantModuleStatus(actor, tenant, "PAYOUTS", "DISABLED");
    await rejectsWith(
      setTenantModuleStatus(actor, tenant, "AUTOMATIONS", "DISABLED"),
      /Journey Orchestration depends on Automations/,
      "cannot switch Automations off while Journeys is on",
    );
    check((await getEffectiveModuleStates(tenant)).states.AUTOMATIONS === true, "refused change is not applied");
    check(new ModuleDependencyError("x") instanceof Error, "dependency error type");

    // 4. Impact scan runs against the real schema (every query valid, nothing fabricated).
    for (const moduleKey of ["DATA_PLATFORM", "TELEPHONY", "AUTOMATIONS", "MARKETING", "PAYOUTS", "SERVICE_DESK", "PRODUCT_CATALOG", "INTERNAL_TICKETS", "PORTALS"]) {
      const items = await getModuleDisableImpact(tenant, moduleKey);
      assert.ok(items.length > 0 && items.every((item) => item.count === 0), `${moduleKey} impact`);
    }
    checks++;

    // 5. Telephony off: provider events are refused and nothing is recorded. Voice bots is off by
    // default for real workspaces (migration 0161 / provisioning); switch it on here to test the rule.
    await setTenantModuleStatus(actor, tenant, "VOICE_BOT", "ENABLED", "smoke");
    await rejectsWith(
      setTenantModuleStatus(actor, tenant, "TELEPHONY", "DISABLED"),
      /Voice bots depends on Telephony/,
      "cannot switch Telephony off while Voice bots is on",
    );
    await setTenantModuleStatus(actor, tenant, "VOICE_BOT", "DISABLED", "smoke");
    await setTenantModuleStatus(actor, tenant, "TELEPHONY", "DISABLED", "smoke");
    await rejectsWith(setTenantModuleStatus(actor, tenant, "COUNSELING", "ENABLED"), /MODULE_NOT_AVAILABLE/, "an unbuilt module can't be switched on");
    await rejectsWith(recordTelephonyCallEvent(tenant, { callId: "smoke-call", direction: "INBOUND", fromNumber: "+919876543210", status: "ringing" }), /MODULE_DISABLED:TELEPHONY/, "telephony event refused");
    check((await q(`select count(*)::int as n from "TelephonyCallLog" where "tenantId" = $1`, [tenant])).rows[0].n === 0, "no call log written");

    // 6. Data Platform: inbound leads refused; outbound deliveries not queued, and a backlog
    // queued while enabled is cancelled (not sent) once disabled.
    await q(`insert into "WebhookSubscription" (id, "tenantId", url, events, "isActive", "updatedAt") values ($1, $2, 'https://hooks.example.com/smoke', '["lead.created"]', true, now())`, [randomUUID(), tenant]);
    await enqueueWebhookEvent(tenant, "lead.created" as never, { id: "smoke" });
    check((await q(`select count(*)::int as n from "WebhookOutbox" where "tenantId" = $1`, [tenant])).rows[0].n === 1, "enabled tenant queues a delivery");
    await setTenantModuleStatus(actor, tenant, "DATA_PLATFORM", "DISABLED", "smoke");
    await enqueueWebhookEvent(tenant, "lead.created" as never, { id: "smoke-2" });
    check((await q(`select count(*)::int as n from "WebhookOutbox" where "tenantId" = $1`, [tenant])).rows[0].n === 1, "disabled tenant queues nothing new");
    const impact = await getModuleDisableImpact(tenant, "DATA_PLATFORM");
    check(impact.find((item) => item.label.startsWith("Webhook deliveries"))?.count === 1, "impact scan counts the pending delivery");
    await q(`update "WebhookOutbox" set "createdAt" = now() - interval '10 years' where "tenantId" = $1`, [tenant]); // first in the worker's queue
    await processWebhookOutbox(5);
    check((await q(`select status from "WebhookOutbox" where "tenantId" = $1`, [tenant])).rows[0].status === "CANCELLED", "backlog cancelled, not delivered");
    await rejectsWith(captureInboundLead(tenant, { name: "Smoke lead", email: "smoke@example.invalid" }), /MODULE_DISABLED:DATA_PLATFORM/, "inbound lead refused");
    check((await q(`select count(*)::int as n from "Lead" where "tenantId" = $1`, [tenant])).rows[0].n === 0, "no lead created");

    // 7. Read paths of the older modules (2026-09-29 audit: reads used to skip the module gate).
    const member = { id: admin.id as string, tenantId: tenant, isPlatformAdmin: false } as never;
    await setTenantModuleStatus(actor, tenant, "SERVICE_DESK", "SUSPENDED", "smoke");
    await rejectsWith(listCasesForTenant(member), /MODULE_DISABLED:SERVICE_DESK/, "case list refused while Service Desk is suspended");
    await setTenantModuleStatus(actor, tenant, "MARKETPLACE", "DISABLED", "smoke");
    await enqueueAppEvent(tenant, "lead.created" as never, { id: "smoke" });
    check((await q(`select count(*)::int as n from "TenantAppDelivery" where "tenantId" = $1`, [tenant])).rows[0].n === 0, "no app event queued while Marketplace is off");
    await setTenantModuleStatus(actor, tenant, "PAYOUTS", "DISABLED", "smoke");
    await rejectsWith(listPayoutCyclesForTenant(member), /FEATURE_DISABLED:payoutsEnabled/, "payout cycles refused while Payouts is off");
    check((await canCurrentUserAccessPayoutModule(member)) === false, "partner payout access is 'no', not an error");
    await setTenantModuleStatus(actor, tenant, "OPPORTUNITIES", "DISABLED", "smoke");
    check(Array.isArray(await listOpportunityTypesForTenant(member)) && (await listOpportunityTypesForTenant(member)).length === 0, "opportunity types empty (not an error) while Opportunities is off");
    await setTenantModuleStatus(actor, tenant, "FORMS", "DISABLED", "smoke");
    check((await listAvailableFormsForPlacement(member, "LEAD_DETAIL")).length === 0, "lead-page forms panel empty while Forms is off");

    // 8. Internal tickets: off until the Super Admin switches it on; what is open is kept, and counted before it is switched off.
    const state = async () => (await getEffectiveModuleStates(tenant)).states.INTERNAL_TICKETS;
    check((await state()) === false, "a workspace without a switch of its own has no internal tickets");
    await rejectsWith(assertTicketsOpen(member), /MODULE_DISABLED:INTERNAL_TICKETS/, "internal tickets refused while never switched on");
    await setTenantModuleStatus(actor, tenant, "INTERNAL_TICKETS", "ENABLED", "smoke");
    check((await state()) === true && (await assertTicketsOpen(member)) === tenant, "open once it is switched on");
    const category = randomUUID();
    await q(`insert into "InternalTicketCategory" (id, "tenantId", name) values ($1, $2, 'Smoke')`, [category, tenant]);
    for (const [index, status] of ["OPEN", "RESOLVED", "CLOSED", "REJECTED"].entries()) await q(`insert into "InternalTicket" (id, "tenantId", number, "categoryId", subject, status, visibility) values ($1, $2, $3, $4, 'Smoke', $5, 'PEOPLE')`, [randomUUID(), tenant, 1001 + index, category, status]);
    check((await getModuleDisableImpact(tenant, "INTERNAL_TICKETS"))[0].count === 2, "the tickets that aren't over are counted before it is switched off");
    await setTenantModuleStatus(actor, tenant, "INTERNAL_TICKETS", "DISABLED", "smoke");
    await rejectsWith(assertTicketsOpen(member), /MODULE_DISABLED:INTERNAL_TICKETS/, "refused again once it is off");
    check((await q(`select count(*)::int as n from "InternalTicket" where "tenantId" = $1`, [tenant])).rows[0].n === 4, "and its tickets are still there");

    // 9. Portals: off until the Super Admin switches it on, its web addresses too.
    check((await getEffectiveModuleStates(tenant)).states.PORTALS === false, "a workspace without a switch of its own has no portals");
    await rejectsWith(assertPortals(member as never), /MODULE_DISABLED:PORTALS/, "portals refused while never switched on");
    await setTenantModuleStatus(actor, tenant, "PORTALS", "ENABLED", "smoke");
    check((await getEffectiveModuleStates(tenant)).states.PORTALS === true, "on once it is switched on");
    const portal = randomUUID();
    await q(`insert into "Portal" (id, "tenantId", name, "packKey", draft, settings) values ($1, $2, 'Smoke', 'request', '{}', '{}')`, [portal, tenant]);
    await setTenantModuleStatus(actor, tenant, "PORTALS", "DISABLED", "smoke");
    await rejectsWith(assertPortals(member as never), /MODULE_DISABLED:PORTALS/, "refused again once it is off");
    check((await q(`select count(*)::int as n from "Portal" where "tenantId" = $1`, [tenant])).rows[0].n === 1, "and the portal is still there");

    console.log(JSON.stringify({ status: "passed", checks, concurrencyRounds: 8 }));
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId" = $1`, [tenant]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenant]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
