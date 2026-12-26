import { randomUUID } from "crypto";
import { formatPhone, isPhoneFormat, PhoneValidationError } from "@/lib/phone";
import { query, queryOne, execute, queryAsSystem } from "@/lib/db/query";
import { assertModuleEnabled, isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { getLeadForTenant, getOpportunityForTenant, updateLeadForTenant, updateOpportunityForTenant, listLeadsForTenant, listOpportunitiesForTenantByType } from "@/lib/server/crm";
import { writeAuditRow, type AuditWriter } from "@/lib/server/audit-write";
import { buildAppScopedActor, hasAppPermission } from "@/lib/server/marketplace-inbound";
import type { RecordAccessLevel } from "@/lib/server/record-scope";
import { appendWhere, leadListWhere } from "@/lib/repositories/leads-postgres";
import { opportunityListWhere } from "@/lib/repositories/opportunities-postgres";
import { createUserNotification } from "@/lib/server/notifications";
import { APP_SIGNING_COLUMNS, appSignatureHeaders, type AppSigningRow } from "@/lib/server/app-signing";
import { PHONE_TOKEN_VARIANTS, type PhoneTokenVariant } from "@/lib/phone-token-names";
import { safeOutboundFetch } from "@/lib/server/safe-fetch";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { redactForLog } from "@/lib/log-redaction";

type TenantUser = { id: string; tenantId: string | null };
type SyncModule = "leads" | "opportunities";

const REQUEST_TIMEOUT_MS = 15_000;
const RESPONSE_MAX_BYTES = 16 * 1024;

// Real, tenant-visible field lists per module -- mapping validation rejects anything outside
// this set rather than silently accepting a typo'd field name that would never actually sync.
// Matches the exact columns leads-postgres.ts/opportunities-postgres.ts already select.
const PHONE_VARIANT_FIELDS = Object.keys(PHONE_TOKEN_VARIANTS).map((variant) => `phone.${variant}`);

const MAPPABLE_FIELDS: Record<SyncModule, string[]> = {
  leads: ["name", "email", "phone", "company", "source", "status", "score", "tags", "ownerId", ...PHONE_VARIANT_FIELDS],
  opportunities: ["leadId", "opportunityTypeId", "stageId", "title", "amount", "expectedCloseDate", "priority", "tags", "ownerId"],
};

async function assertMarketplaceEnabled(user: TenantUser) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertModuleEnabled(user.tenantId, "MARKETPLACE", {});
}

async function requireOwnInstall(user: TenantUser, installId: string) {
  const install = await queryOne<{ id: string; appId: string }>(`select id, "appId" from "TenantAppInstall" where "tenantId" = $1 and id = $2 limit 1`, [user.tenantId, installId]);
  if (!install) throw new Error("APP_INSTALL_NOT_FOUND");
  return install;
}

export async function getOrCreateSyncConfig(user: TenantUser, installId: string) {
  await assertMarketplaceEnabled(user);
  await requireOwnInstall(user, installId);
  const existing = await queryOne<any>(`select * from "TenantAppSyncConfig" where "installId" = $1`, [installId]);
  if (existing) return existing;
  const now = new Date().toISOString();
  const created = await queryOne<any>(
    `insert into "TenantAppSyncConfig" (id, "tenantId", "installId", "createdAt", "updatedAt") values ($1, $2, $3, $4, $4) returning *`,
    [randomUUID(), user.tenantId, installId, now],
  );
  if (!created) throw new Error("SYNC_CONFIG_CREATE_FAILED");
  return created;
}

const PATCHABLE_FIELDS = ["syncDirection", "syncCadenceMinutes", "enabledModules", "defaultOwnerId", "conflictResolution", "notifyOnFailure"] as const;

export async function updateSyncConfig(user: TenantUser, installId: string, patch: Partial<Record<(typeof PATCHABLE_FIELDS)[number], unknown>>) {
  await getOrCreateSyncConfig(user, installId); // ensure a row exists
  if (patch.syncDirection !== undefined && !["CRM_TO_APP", "APP_TO_CRM", "BIDIRECTIONAL"].includes(String(patch.syncDirection))) {
    throw new Error("INVALID_SYNC_DIRECTION");
  }
  if (patch.conflictResolution !== undefined && !["CRM_WINS", "APP_WINS", "NEWEST_WINS"].includes(String(patch.conflictResolution))) {
    throw new Error("INVALID_CONFLICT_RESOLUTION");
  }
  if (patch.enabledModules !== undefined && !(patch.enabledModules as string[]).every((m) => m === "leads" || m === "opportunities")) {
    throw new Error("INVALID_ENABLED_MODULE");
  }

  const columns: string[] = [];
  const values: unknown[] = [];
  let index = 1;
  for (const field of PATCHABLE_FIELDS) {
    if (patch[field] === undefined) continue;
    columns.push(`"${field}" = $${index}`);
    values.push(patch[field]);
    index += 1;
  }
  if (!columns.length) return getOrCreateSyncConfig(user, installId);
  columns.push(`"updatedAt" = $${index}`);
  values.push(new Date().toISOString());
  index += 1;
  const updated = await queryOne<any>(
    `update "TenantAppSyncConfig" set ${columns.join(", ")} where "installId" = $${index} returning *`,
    [...values, installId],
  );
  if (!updated) throw new Error("SYNC_CONFIG_NOT_FOUND");
  return updated;
}

export async function listFieldMappingsForInstall(user: TenantUser, installId: string) {
  await assertMarketplaceEnabled(user);
  await requireOwnInstall(user, installId);
  return query<any>(`select id, module, "crmField", "appField", "phoneFormat" from "TenantAppFieldMapping" where "installId" = $1 order by module, "crmField"`, [installId]);
}

// "Mapping validation": every crmField must be a real, mappable column for its module --
// rejected at save time with a clear error rather than silently accepted and discovered broken
// only once a sync actually runs (or, worse, an app PATCH silently no-ops on a typo'd field).
export async function setFieldMappings(user: TenantUser, installId: string, moduleKey: SyncModule, mappings: Array<{ crmField: string; appField: string; phoneFormat?: string }>) {
  await assertMarketplaceEnabled(user);
  await requireOwnInstall(user, installId);
  const validFields = MAPPABLE_FIELDS[moduleKey];
  if (!validFields) throw new Error("INVALID_MODULE");
  for (const mapping of mappings) {
    if (mapping.phoneFormat !== undefined && !isPhoneFormat(mapping.phoneFormat)) throw new PhoneValidationError("Select a valid phone output format.");
    if (!validFields.includes(mapping.crmField)) throw new Error(`INVALID_CRM_FIELD:${mapping.crmField}`);
    if (!mapping.appField?.trim()) throw new Error("APP_FIELD_REQUIRED");
  }

  await execute(`delete from "TenantAppFieldMapping" where "installId" = $1 and module = $2`, [installId, moduleKey]);
  const now = new Date().toISOString();
  for (const mapping of mappings) {
    await execute(
      `insert into "TenantAppFieldMapping" (id, "tenantId", "installId", module, "crmField", "appField", "createdAt", "phoneFormat") values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [randomUUID(), user.tenantId, installId, moduleKey, mapping.crmField, mapping.appField.trim(), now, mapping.phoneFormat ?? null],
    );
  }
  return listFieldMappingsForInstall(user, installId);
}

// Pure, DB-free transform -- directly unit-testable, and reused by both the CRM_TO_APP
// reconciliation push and the inbound PATCH endpoint's APP_TO_CRM translation.
export function applyFieldMapping(record: Record<string, unknown>, mappings: Array<{ crmField: string; appField: string; phoneFormat?: string }>, direction: "toApp" | "toCrm") {
  if (!mappings.length) return { ...record };
  const result: Record<string, unknown> = {};
  const mapped = new Set<string>();
  // A bad legacy phone is data, not a reason to fail the whole sync.
  const safeFormat = (value: unknown, format: Parameters<typeof formatPhone>[1]) => { try { return formatPhone(value, format); } catch { return value; } };
  for (const { crmField, appField, phoneFormat } of mappings) {
    if (direction === "toCrm" && crmField.includes(".")) { mapped.add(appField); continue; } // variants are outbound only
    const variant = crmField.startsWith("phone.") && Object.hasOwn(PHONE_TOKEN_VARIANTS, crmField.slice(6)) ? PHONE_TOKEN_VARIANTS[crmField.slice(6) as PhoneTokenVariant] : null;
    const sourceKey = direction === "toApp" ? (variant ? "phone" : crmField) : appField;
    const targetKey = direction === "toApp" ? appField : crmField;
    if (sourceKey in record) {
      result[targetKey] = direction === "toApp" && variant ? safeFormat(record.phone, variant)
        : direction === "toApp" && crmField === "phone" && isPhoneFormat(phoneFormat) ? safeFormat(record.phone, phoneFormat) : record[sourceKey];
      mapped.add(sourceKey);
    }
  }
  for (const [key, value] of Object.entries(record)) {
    if (!mapped.has(key) && !(key in result)) result[key] = value;
  }
  return result;
}

// BE-15 (owner, 25 Dec 2026: "A"). A sync sends every record changed since the app last had
// everything, oldest first, SYNC_BATCH at a time, and stops after SYNC_RUN_LIMIT per part of the CRM;
// the next run, a minute later, carries on. It used to look at the 200 newest records only, so in a
// busy workspace older changes never reached the app. "lastSyncedAt" says how far the app has
// everything: a run that fails leaves it where it was. A newly connected app starts from the moment it
// was connected. Older records go only when an admin asks for everything (sendEverythingToApp).
const SYNC_BATCH = 200;
const SYNC_RUN_LIMIT = 1000;
// "More to send": a run stopped at its limit, or an admin asked for everything. The status column only
// allows OK and FAILED (a database rule), so it is kept beside an OK status, where an error would be.
export const MORE_TO_SEND = "MORE_TO_SEND";
const SYNC_TABLES: Record<SyncModule, string> = { leads: `"Lead"`, opportunities: `"Opportunity"` };
// A time as text with its microseconds: read as a JavaScript date it loses them, and the next run
// would send the records of that last moment again.
const exact = (column: string) => `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const syncedModules = (config: { enabledModules?: unknown }) => (Array.isArray(config.enabledModules) ? config.enabledModules : []).filter((key): key is SyncModule => Object.hasOwn(SYNC_TABLES, key));

type Change = { id: string; at: string };
type SyncState = { syncedThrough: string | null; lastSyncStatus: string | null };

/**
 * The next of the reader's own records (the conditions of its lists: record access, no duplicate merged
 * away) changed after `since` up to `until`, oldest first, after the one sent last.
 */
async function nextChanges(reader: TenantUser, moduleKey: SyncModule, since: string, until: string, after: Change | null): Promise<Change[]> {
  const own = moduleKey === "leads" ? await leadListWhere(reader, null) : await opportunityListWhere(reader, null);
  const where = appendWhere(own, {
    sql: `"updatedAt" > $1::timestamptz and "updatedAt" <= $2::timestamptz${after ? ` and ("updatedAt", id) > ($3::timestamptz, $4)` : ""}`,
    values: after ? [since, until, after.at, after.id] : [since, until],
  });
  return query<Change>(`select id, ${exact('"updatedAt"')} as at from ${SYNC_TABLES[moduleKey]} ${where.sql} order by "updatedAt", id limit ${SYNC_BATCH}`, where.values);
}

type InstallRow = { id: string; tenantId: string; appId: string; recordAccess: RecordAccessLevel; ownerUserId: string | null; fieldPermissions: Record<string, unknown> | null };
const INSTALLED = `select id, "tenantId", "appId", "recordAccess", "ownerUserId", "fieldPermissions" from "TenantAppInstall" where id = $1 and status = 'INSTALLED'`;

/**
 * The app as a reader, the same as for its own API calls (marketplace-inbound.ts): only the parts of the
 * CRM it was granted, the records its install may see, and without the fields hidden from it. The sync
 * used to read as nobody in particular, so it sent an app more than the app could ask for itself.
 */
async function appReader(install: InstallRow, config: { enabledModules?: unknown }) {
  const grants = await query<{ moduleKey: string; scope: "read" | "write" }>(`select "moduleKey", scope from "TenantAppPermissionGrant" where "installId" = $1`, [install.id]);
  const permissions = Object.fromEntries(grants.map((grant) => [grant.moduleKey, grant.scope]));
  return { reader: await buildAppScopedActor(install), modules: syncedModules(config).filter((key) => hasAppPermission(permissions, key, "read")) };
}

/** How many records the app's reader sees, with one of them. `only`: a condition on the records. */
async function seenByApp(reader: TenantUser, moduleKey: SyncModule, only?: { sql: string; values: unknown[] }) {
  const options = only ? { extraWhere: only } : {};
  const result: any = moduleKey === "leads" ? await listLeadsForTenant(reader, 1, 1, null, options) : await listOpportunitiesForTenantByType(reader, 1, null, null, 1, options);
  return { count: Number(result?.meta?.total ?? 0), sample: result?.data?.[0] ?? null };
}

/** The records as the app gets them, in the order of `ids`. One that can no longer be read is left out. */
async function recordsForSync(user: TenantUser, moduleKey: SyncModule, ids: string[]) {
  const only = { extraWhere: { sql: "id = any($1::text[])", values: [ids] } };
  const result = moduleKey === "leads" ? await listLeadsForTenant(user, 1, ids.length, null, only) : await listOpportunitiesForTenantByType(user, ids.length, null, null, 1, only);
  const rows: any[] = Array.isArray(result) ? result : ((result as any)?.data ?? []);
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

const SYNC_STATE = `select c.*, ${exact('c."lastSyncedAt"')} as "syncedThrough", ${exact('coalesce(i."approvedAt", i."createdAt")')} as "connectedAt", ${exact("now()")} as "readAt"
  from "TenantAppSyncConfig" c join "TenantAppInstall" i on i.id = c."installId" where c."installId" = $1`;

/** From when a sync has to send: how far the app has everything, or the moment it was connected. */
async function syncStart(installId: string, config: SyncState & { connectedAt: string }): Promise<string> {
  if (!config.syncedThrough) return config.connectedAt;
  // Until 25 Dec 2026 a run that failed moved "lastSyncedAt" on as well. What such a run held starts
  // from the last run that worked.
  const movedOnByFailure = config.lastSyncStatus === "FAILED" && !!(await queryOne<{ id: string }>(
    `select id from "TenantAppSyncRun" where "installId" = $1 and status = 'FAILED' and "createdAt" = $2::timestamptz limit 1`, [installId, config.syncedThrough]));
  if (!movedOnByFailure) return config.syncedThrough;
  const worked = await queryOne<{ at: string }>(`select ${exact('"createdAt"')} as at from "TenantAppSyncRun" where "installId" = $1 and status = 'SUCCESS' order by "createdAt" desc limit 1`, [installId]);
  return worked?.at ?? config.connectedAt;
}

async function sendSyncBatch(webhookUrl: string, signingRow: AppSigningRow, tenantId: string, moduleKey: SyncModule, records: unknown[]) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const rawBody = JSON.stringify({ type: "sync", module: moduleKey, records });
  // This sends real tenant record data (leads/opportunities) to an app-supplied URL, so the
  // destination is checked and the connection pinned to the checked address; redirects are not followed.
  const headers: Record<string, string> = { "content-type": "application/json", "x-app-timestamp": timestamp, "x-app-event": "sync" };
  Object.assign(headers, appSignatureHeaders(signingRow, tenantId, timestamp, rawBody));
  const response = await safeOutboundFetch(webhookUrl, { method: "POST", headers, body: rawBody }, { timeoutMs: REQUEST_TIMEOUT_MS, maxResponseBytes: RESPONSE_MAX_BYTES });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}

async function incrementSyncCount(tenantId: string, appId: string) {
  const today = new Date().toISOString().slice(0, 10);
  const existing = await queryOne<{ id: string }>(`select id from "TenantAppUsage" where "tenantId" = $1 and "appId" = $2 and date = $3`, [tenantId, appId, today]);
  if (existing) {
    await execute(`update "TenantAppUsage" set "syncCount" = "syncCount" + 1 where id = $1`, [existing.id]);
  } else {
    await execute(
      `insert into "TenantAppUsage" (id, "tenantId", "appId", date, "requestCount", "webhookDeliveryCount", "errorCount", "syncCount") values ($1, $2, $3, $4, 0, 0, 0, 1)`,
      [randomUUID(), tenantId, appId, today],
    );
  }
}

// The actual CRM_TO_APP scheduled reconciliation: unlike the real-time event bus (fires once,
// on the exact moment a record changes), this is a periodic pass over the records changed since
// the app last had everything -- it catches what the event bus missed (a delivery that exhausted
// its retries).
export async function runSyncForInstall(installId: string) {
  const config = await queryOne<any>(SYNC_STATE, [installId]);
  if (!config || config.syncDirection === "APP_TO_CRM") return { skipped: true };

  const install = await queryOne<InstallRow>(INSTALLED, [installId]);
  if (!install) return { skipped: true };
  // Skipped (not failed/retried) while the tenant's Marketplace module is off: no CRM data leaves.
  if (!(await isModuleEnabledForTenant(install.tenantId, "MARKETPLACE"))) return { skipped: true };
  const app = await queryOne<{ webhookUrl: string | null; name: string }>(`select "webhookUrl", name from "MarketplaceApp" where id = $1 and "isActive" = true`, [install.appId]);
  const signingRow = await queryOne<NonNullable<AppSigningRow>>(`select ${APP_SIGNING_COLUMNS} from "TenantAppSecret" where "tenantId" = $1 and "appId" = $2`, [install.tenantId, install.appId]);
  const now = new Date().toISOString();

  if (!app?.webhookUrl) {
    await execute(`update "TenantAppSyncConfig" set "lastSyncStatus" = 'FAILED', "lastSyncError" = $1 where "installId" = $2`, ["App has no webhookUrl configured", installId]);
    return { skipped: true };
  }

  const failedBefore = config.lastSyncStatus === "FAILED";
  const { reader, modules } = await appReader(install, config);
  const since = await syncStart(installId, config);
  // How far every part of the CRM has been sent. A part that stops at its limit holds the others back
  // to the same moment, so one time says it for all of them.
  let reached: string = config.readAt;
  let more = false;
  let totalSynced = 0;
  let errorMessage: string | null = null;
  try {
    for (const moduleKey of modules) {
      const mappings = await query<{ crmField: string; appField: string; phoneFormat?: string }>(`select "crmField", "appField", "phoneFormat" from "TenantAppFieldMapping" where "installId" = $1 and module = $2`, [installId, moduleKey]);
      let after: Change | null = null;
      let found = 0;
      for (;;) {
        let changes = await nextChanges(reader, moduleKey, since, reached, after);
        if (!changes.length) break;
        if (after && found >= SYNC_RUN_LIMIT) {
          // At the limit. Records changed at the same moment as the last one still go (a bulk change
          // gives thousands the same time), so the next run can start after a moment, not inside one.
          const last: Change = after;
          changes = changes.filter((change) => change.at === last.at);
          if (!changes.length) { reached = last.at; more = true; break; }
        }
        const records = await recordsForSync(reader, moduleKey, changes.map((change) => change.id));
        if (records.length) await sendSyncBatch(app.webhookUrl, signingRow, install.tenantId, moduleKey, records.map((record) => applyFieldMapping(record, mappings, "toApp")));
        totalSynced += records.length;
        found += changes.length;
        after = changes[changes.length - 1];
      }
    }
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : "Sync failed";
  }

  if (errorMessage) {
    await execute(`update "TenantAppSyncConfig" set "lastSyncStatus" = 'FAILED', "lastSyncError" = $1 where "installId" = $2`, [errorMessage, installId]);
  } else {
    await execute(
      `update "TenantAppSyncConfig" set "lastSyncedAt" = $1::timestamptz, "lastSyncStatus" = 'OK', "lastSyncError" = $2 where "installId" = $3`,
      [reached, more ? MORE_TO_SEND : null, installId],
    );
  }
  await execute(
    `insert into "TenantAppSyncRun" (id, "tenantId", "installId", status, "recordsSynced", "errorMessage", "createdAt") values ($1, $2, $3, $4, $5, $6, $7)`,
    [randomUUID(), install.tenantId, installId, errorMessage ? "FAILED" : "SUCCESS", totalSynced, errorMessage, now],
  );
  if (!errorMessage) await incrementSyncCount(install.tenantId, install.appId);

  // Told when it starts failing, not after every try.
  if (errorMessage && config.notifyOnFailure && !failedBefore) {
    const owner = await queryOne<{ id: string }>(`select id from "User" where "tenantId" = $1 order by "createdAt" asc limit 1`, [install.tenantId]);
    if (owner) {
      await createUserNotification({
        tenantId: install.tenantId,
        userId: owner.id,
        title: "App sync failed",
        message: `Scheduled sync for "${app.name}" failed: ${errorMessage}`,
        data: { type: "marketplace.syncFailed", appId: install.appId, installId },
        category: "INTEGRATIONS",
      }).catch(() => undefined);
    }
  }

  return { recordsSynced: totalSynced, status: errorMessage ? "FAILED" : "SUCCESS", errorMessage, more };
}

const syncing = new Set<string>();

// Worker-invoked recurring job: finds every sync config whose cadence has elapsed and runs it.
// A config with syncCadenceMinutes null is manual-only (triggered via sync-now), never picked
// up here.
// WP07 (F04): BACKGROUND_JOB, disposition B -- worker-invoked recurring job, discovers due
// sync configs across every tenant at once.
// Only installs that can sync: the others are skipped without a mark, and 25 of them took every place (BE-16).
// One that is catching up (a run stopped at its limit, or an admin asked for everything) is due at once,
// also when it has no cadence; one that failed waits a cadence (15 minutes without one) before it is tried again.
export async function processDueAppSyncs(limit = 25) {
  const due = await queryAsSystem<{ installId: string; tenantId: string }>(
    `select c."installId", c."tenantId" from "TenantAppSyncConfig" c
     join "TenantAppInstall" i on i.id = c."installId" and i.status = 'INSTALLED'
     join "MarketplaceApp" a on a.id = i."appId" and a."isActive" and coalesce(a."webhookUrl", '') <> ''
     join "Tenant" t on t.id = c."tenantId" and t.status = 'ACTIVE'
     where c."syncDirection" <> 'APP_TO_CRM'
       and ((c."lastSyncStatus" = 'OK' and c."lastSyncError" = '${MORE_TO_SEND}')
         or (c."syncCadenceMinutes" is not null and (c."lastSyncedAt" is null or c."lastSyncedAt" < now() - (c."syncCadenceMinutes" || ' minutes')::interval)))
       and not exists (select 1 from "TenantAppSyncRun" r where r."installId" = c."installId" and r.status = 'FAILED'
         and r."createdAt" > now() - (coalesce(c."syncCadenceMinutes", 15) || ' minutes')::interval)
       and not exists (select 1 from "TenantModuleEntitlement" e where e."tenantId" = c."tenantId" and e."moduleKey" = 'MARKETPLACE' and e.status in ('DISABLED', 'SUSPENDED'))
     order by c."lastSyncedAt" asc nulls first
     limit $1`,
    [limit],
  );
  let processed = 0;
  for (const row of due) {
    // A slow app can take longer than the time between two runs of this job.
    if (syncing.has(row.installId)) continue;
    syncing.add(row.installId);
    try {
      await runWithTenantContext({ tenantId: row.tenantId, userId: null, roleId: null }, () => runSyncForInstall(row.installId));
      processed += 1;
    } catch (error) {
      console.error("App sync failed", { installId: row.installId, error: redactForLog(error instanceof Error ? error.message : String(error)) });
    } finally {
      syncing.delete(row.installId);
    }
  }
  return { processed };
}

export async function listSyncRunsForInstall(user: TenantUser, installId: string, limit = 50) {
  await assertMarketplaceEnabled(user);
  await requireOwnInstall(user, installId);
  return query<any>(
    `select id, status, "recordsSynced", "errorMessage", "createdAt" from "TenantAppSyncRun" where "installId" = $1 order by "createdAt" desc limit $2`,
    [installId, Math.min(200, Math.max(1, limit))],
  );
}

export async function triggerSyncNow(user: TenantUser, installId: string) {
  await assertMarketplaceEnabled(user);
  await requireOwnInstall(user, installId);
  return runSyncForInstall(installId);
}

// "Sync dry run": computes exactly what a real sync would send -- record counts per module and
// a sample mapped payload -- without ever calling the app's webhookUrl or writing a run row.
export async function dryRunSync(user: TenantUser, installId: string) {
  await assertMarketplaceEnabled(user);
  await requireOwnInstall(user, installId);
  const config = await queryOne<any>(SYNC_STATE, [installId]);
  if (!config) throw new Error("SYNC_CONFIG_NOT_FOUND");

  const install = await queryOne<InstallRow>(INSTALLED, [installId]);
  if (!install) throw new Error("APP_INSTALL_NOT_INSTALLED");
  const { reader, modules } = await appReader(install, config);

  const preview: Record<string, { count: number; sample: unknown }> = {};
  // Nothing goes to the app when it only writes to the CRM.
  const since = config.syncDirection === "APP_TO_CRM" ? null : await syncStart(installId, config);
  for (const moduleKey of syncedModules(config)) {
    if (!since || !modules.includes(moduleKey)) { preview[moduleKey] = { count: 0, sample: null }; continue; }
    const mappings = await query<{ crmField: string; appField: string; phoneFormat?: string }>(`select "crmField", "appField", "phoneFormat" from "TenantAppFieldMapping" where "installId" = $1 and module = $2`, [installId, moduleKey]);
    const { count, sample } = await seenByApp(reader, moduleKey, { sql: `"updatedAt" > $1::timestamptz and "updatedAt" <= $2::timestamptz`, values: [since, config.readAt] });
    preview[moduleKey] = { count, sample: sample ? applyFieldMapping(sample, mappings, "toApp") : null };
  }
  return { syncDirection: config.syncDirection, preview };
}

/** How many records "Send everything" would send, for each part of the CRM this app syncs and may read. */
export async function countEverythingForApp(user: TenantUser, installId: string): Promise<Record<string, number>> {
  await assertMarketplaceEnabled(user);
  await requireOwnInstall(user, installId);
  const config = await queryOne<{ syncDirection: string; enabledModules: SyncModule[] | null }>(`select "syncDirection", "enabledModules" from "TenantAppSyncConfig" where "installId" = $1`, [installId]);
  if (!config) throw new Error("SYNC_CONFIG_NOT_FOUND");
  if (config.syncDirection === "APP_TO_CRM") throw new Error("SYNC_SENDS_NOTHING");
  const install = await queryOne<InstallRow>(INSTALLED, [installId]);
  if (!install) throw new Error("APP_INSTALL_NOT_INSTALLED");
  const { reader, modules } = await appReader(install, config);
  const counts: Record<string, number> = {};
  for (const moduleKey of modules) counts[moduleKey] = (await seenByApp(reader, moduleKey)).count;
  return counts;
}

/**
 * An admin's choice to send the app every record it may read, not only what changes from now on (owner,
 * 25 Dec 2026). Nothing is sent here: the scheduled job sends it, a run at a time, starting within a minute.
 */
export async function sendEverythingToApp(user: TenantUser & AuditWriter, installId: string) {
  const counts = await countEverythingForApp(user, installId);
  await execute(`update "TenantAppSyncConfig" set "lastSyncedAt" = 'epoch'::timestamptz, "lastSyncStatus" = 'OK', "lastSyncError" = '${MORE_TO_SEND}', "updatedAt" = now() where "installId" = $1`, [installId]);
  await writeAuditRow(user, { action: "SYNC_EVERYTHING", entityType: "APP_INSTALL", entityId: installId, after: counts });
  return { counts };
}

export { MAPPABLE_FIELDS };
export async function getLeadOrOpportunityForConflictCheck(user: TenantUser, moduleKey: SyncModule, id: string) {
  return moduleKey === "leads" ? getLeadForTenant(user, id) : getOpportunityForTenant(user, id);
}
export async function applyModuleUpdate(user: TenantUser, moduleKey: SyncModule, id: string, payload: Record<string, unknown>) {
  return moduleKey === "leads" ? updateLeadForTenant(user, id, payload) : updateOpportunityForTenant(user, id, payload);
}

// Used directly on the inbound PATCH hot path -- an already-authenticated request already knows
// its own installId, so this skips the tenant-ownership re-check getOrCreateSyncConfig does for
// the settings UI. A config/mappings that were never configured are treated as "no mapping, no
// conflict policy beyond the CRM_WINS default" rather than an error -- sync settings are opt-in.
export async function loadSyncContext(installId: string, moduleKey: SyncModule) {
  const config = await queryOne<any>(`select * from "TenantAppSyncConfig" where "installId" = $1`, [installId]);
  const mappings = await query<{ crmField: string; appField: string; phoneFormat?: string }>(`select "crmField", "appField", "phoneFormat" from "TenantAppFieldMapping" where "installId" = $1 and module = $2`, [installId, moduleKey]);
  return { config, mappings };
}

// Conflict resolution, stated honestly as an approximation: the two systems don't share a
// clock or a version number, so "conflict" here specifically means "the app's PATCH included
// expectedUpdatedAt (what it last read) and the CRM record has since changed." Without
// expectedUpdatedAt, there's nothing to compare against, so the update is always allowed --
// an app that never sends it gets the pre-existing, no-conflict-detection behavior. NEWEST_WINS
// can't truly compare "newest" without the app's own last-modified timestamp (which we don't
// have), so it degrades to the same outcome as CRM_WINS in this asymmetric case -- the CRM's
// current state is trusted over a stale read, not a coin flip.
// Applied on the way IN from the app (both create and update): translate app-field-named keys
// back to real CRM field names, then fill in "default ownership" if the app didn't specify an
// owner itself -- both no-ops when no sync config/mapping was ever set up (opt-in, not a
// behavior change for an app that never touches this feature).
export async function prepareIncomingPayload(installId: string, moduleKey: SyncModule, body: Record<string, unknown>) {
  const { config, mappings } = await loadSyncContext(installId, moduleKey);
  const translated = mappings.length ? applyFieldMapping(body, mappings, "toCrm") : { ...body };
  if (!translated.ownerId && config?.defaultOwnerId) translated.ownerId = config.defaultOwnerId;
  return translated;
}

export function resolveUpdateConflict(conflictResolution: string, currentUpdatedAt: string, expectedUpdatedAt: unknown) {
  if (typeof expectedUpdatedAt !== "string" || !expectedUpdatedAt) return { allowed: true as const };
  if (new Date(expectedUpdatedAt).getTime() === new Date(currentUpdatedAt).getTime()) return { allowed: true as const };
  if (conflictResolution === "APP_WINS") return { allowed: true as const };
  return {
    allowed: false as const,
    reason: conflictResolution === "NEWEST_WINS" ? "CRM record is newer than what the app last saw" : "CRM record has been modified since the app last read it",
  };
}
