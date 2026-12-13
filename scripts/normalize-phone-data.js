/* eslint-disable no-console */
// Phone data normaliser, version 0149-phone-v2. Same parser as UI/API/imports (rules live in
// src/lib/phone-normalization.ts). Called by scripts/db-migrate-local.js under the migration
// advisory lock, after migrations. Supersedes 0148-phone-v1 (which stored "+91-9876543210"):
// v2 reads raw, dashed or E.164 values and stores E.164 plus the two parts on Lead and User.
require("tsx/cjs");
const { phoneCountry } = require("../src/lib/phone.ts");
const { PHONE_TARGETS, PHONE_REVIEW_REASON, NORMALIZE_SINGLE_TRANSACTION_LIMIT, convertStoredPhone, convertPhoneFilters } = require("../src/lib/phone-normalization.ts");
const V1 = "0148-phone-v1";
const VERSION = "0149-phone-v2";
const BATCH_ROWS = 1000;
const FILTER_TABLES = ["CustomReport", "CustomReportVersion", "AutomationV2", "AutomationVersion", "MarketingCampaign", "MarketingJourney", "MarketingJourneyVersion", "LeadList", "AssignmentRule", "DashboardTab", "DashboardTabVersion"];

const tenantFilter = (tenantIds) => tenantIds ? `and "tenantId"::text = any($TENANTS::text[])` : "";
function bind(sql, values, tenantIds) {
  if (!tenantIds) return { sql, values };
  return { sql: sql.replace("$TENANTS", `$${values.length + 1}`), values: [...values, tenantIds] };
}

async function countPhoneRows(client, tenantIds) {
  let total = 0;
  for (const target of PHONE_TARGETS) {
    const q = bind(`select count(*)::int as n from "${target.table}" where "${target.column}" is not null ${target.where ? `and ${target.where}` : ""} ${tenantFilter(tenantIds)}`, [], tenantIds);
    total += (await client.query(q.sql, q.values)).rows[0].n;
  }
  return total;
}

async function backup(client, table, recordId, column, tenantId, original, normalized, error) {
  await client.query(
    'insert into "PhoneNormalizationBackup" ("tableName", "recordId", "columnName", "tenantId", original, normalized, error, version) values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing',
    [table, recordId, column, tenantId, original, normalized, error, VERSION],
  );
}

// One page of one target; returns the last id seen, or null when the target is finished.
async function convertPage(client, target, defaults, stats, after, tenantIds) {
  const parts = target.kind === "parts" ? ', "phoneCountryCode", "phoneNational"' : "";
  const q = bind(
    `select id::text, "tenantId"::text, "${target.column}" as value${parts} from "${target.table}"
      where id::text > $1 and "${target.column}" is not null ${target.where ? `and ${target.where}` : ""} ${tenantFilter(tenantIds)}
      order by id::text limit ${BATCH_ROWS}`,
    [after], tenantIds,
  );
  const rows = (await client.query(q.sql, q.values)).rows;
  if (!rows.length) return null;
  for (const row of rows) {
    const result = convertStoredPhone(target, row, defaults.get(row.tenantId) || "IN");
    if (result.action === "unchanged") { stats.unchanged++; continue; }
    if (result.action === "invalid") {
      stats.invalid++;
      if (target.review) {
        await backup(client, target.table, row.id, target.column, row.tenantId, row.value, null, PHONE_REVIEW_REASON);
        // The parts CHECK allows any phone while both parts are null.
        await client.query(`update "${target.table}" set "phoneReviewReason" = $1, "phoneCountryCode" = null, "phoneNational" = null where id::text = $2 and ("phoneReviewReason" is distinct from $1 or "phoneCountryCode" is not null)`, [PHONE_REVIEW_REASON, row.id]);
      }
      continue;
    }
    if (target.suppression) {
      // An equivalent opt-out already exists under the new spelling: keep both rows (and their
      // ids and reasons) untouched; suppression matching compares digits anyway.
      const collision = await client.query('select 1 from "CommunicationSuppression" where "tenantId"::text = $1 and channel = (select channel from "CommunicationSuppression" where id::text = $2) and address = $3 and id::text <> $2', [row.tenantId, row.id, result.phone]);
      if (collision.rowCount) { stats.unchanged++; continue; }
    }
    await backup(client, target.table, row.id, target.column, row.tenantId, row.value, result.phone, null);
    if (target.kind === "parts") {
      // Phone and both parts in one statement, or the parts CHECK refuses the row.
      await client.query(
        `update "${target.table}" set "${target.column}" = $1, "phoneCountryCode" = $2, "phoneNational" = $3${target.review ? ', "phoneReviewReason" = null' : ""} where id::text = $4`,
        [result.phone, result.phoneCountryCode, result.phoneNational, row.id],
      );
    } else {
      await client.query(`update "${target.table}" set "${target.column}" = $1 where id::text = $2`, [result.phone, row.id]);
    }
    stats.converted++;
  }
  return rows[rows.length - 1].id;
}

// Saved exact-match phone conditions follow the stored value. Partial matches and audit payloads
// stay untouched.
async function convertFilters(client, defaults, stats, tenantIds) {
  const columns = (await client.query(`select table_name, column_name from information_schema.columns c where table_schema = 'public' and table_name = any($1::text[]) and data_type in ('json','jsonb') and exists(select 1 from information_schema.columns t where t.table_schema = c.table_schema and t.table_name = c.table_name and t.column_name = 'tenantId')`, [FILTER_TABLES])).rows;
  for (const { table_name: table, column_name: column } of columns) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(column)) continue;
    const q = bind(`select id::text, "tenantId"::text, "${column}" as value from "${table}" where "${column}" is not null ${tenantFilter(tenantIds)} for update`, [], tenantIds);
    for (const row of (await client.query(q.sql, q.values)).rows) {
      const normalized = convertPhoneFilters(row.value, defaults.get(row.tenantId) || "IN");
      if (JSON.stringify(normalized) === JSON.stringify(row.value)) continue;
      await backup(client, table, row.id, column, row.tenantId, JSON.stringify(row.value), JSON.stringify(normalized), null);
      await client.query(`update "${table}" set "${column}" = $1 where id::text = $2`, [JSON.stringify(normalized), row.id]);
      stats.filtersUpdated++;
    }
  }
  const q = bind(`select id::text, "tenantId"::text, field, operator, value from "DistributionCondition" where field in ('phone', 'lead.phone') ${tenantFilter(tenantIds)} for update`, [], tenantIds);
  for (const row of (await client.query(q.sql, q.values)).rows) {
    const normalized = convertPhoneFilters({ field: row.field, operator: row.operator, value: row.value }, defaults.get(row.tenantId) || "IN").value;
    if (JSON.stringify(normalized) === JSON.stringify(row.value)) continue;
    await backup(client, "DistributionCondition", row.id, "value", row.tenantId, JSON.stringify(row.value), JSON.stringify(normalized), null);
    await client.query('update "DistributionCondition" set value = $1 where id::text = $2', [JSON.stringify(normalized), row.id]);
    stats.filtersUpdated++;
  }
}

async function tenantDefaults(client) {
  const rows = (await client.query(`select "tenantId"::text, "featureFlags"->'generalSettings'->>'defaultPhoneCountry' as country from "TenantConfig"`)).rows;
  return new Map(rows.map(row => [row.tenantId, phoneCountry(row.country)]));
}

function chooseMode(mode, rows) {
  const chosen = mode || String(process.env.PHONE_NORMALIZE_MODE || "").trim().toLowerCase() || (rows > NORMALIZE_SINGLE_TRANSACTION_LIMIT ? "batch" : "single");
  if (chosen !== "single" && chosen !== "batch") throw new Error(`PHONE_NORMALIZE_MODE must be "single" or "batch", got "${chosen}"`);
  return chosen;
}

async function inTransaction(client, work) {
  await client.query("begin");
  try {
    const result = await work();
    await client.query("commit");
    return result;
  } catch (error) { await client.query("rollback"); throw error; }
}

// tenantIds limits the run to those workspaces (smoke tests) and never records completion.
async function runPhoneNormalization(client, { tenantIds = null, mode } = {}) {
  const stats = { converted: 0, invalid: 0, unchanged: 0, filtersUpdated: 0, rows: await countPhoneRows(client, tenantIds), mode: "" };
  stats.mode = chooseMode(mode, stats.rows);
  if (stats.mode === "single") {
    const lockTables = [...new Set(PHONE_TARGETS.map(target => `"${target.table}"`))].join(", ");
    await inTransaction(client, async () => {
      // Converting can make existing leads equal for the first time: keep every lead (the
      // duplicate trigger is off only inside this transaction, so normal writes never see it off).
      await client.query(`lock table ${lockTables} in access exclusive mode`);
      await client.query('lock table "TenantConfig" in share mode');
      const defaults = await tenantDefaults(client);
      await client.query('alter table "Lead" disable trigger lead_duplicate_rules');
      for (const target of PHONE_TARGETS) {
        let after = "";
        while ((after = await convertPage(client, target, defaults, stats, after, tenantIds)) !== null);
      }
      await convertFilters(client, defaults, stats, tenantIds);
      await client.query('alter table "Lead" enable trigger lead_duplicate_rules');
      if (!tenantIds) await recordDone(client, stats);
    });
  } else {
    // Large data: one short transaction per page, so normal traffic waits at most one page. A
    // crash part-way is safe to re-run: converted rows are unchanged, backups don't conflict.
    const defaults = await tenantDefaults(client);
    for (const target of PHONE_TARGETS) {
      let after = "";
      while (after !== null) {
        after = await inTransaction(client, async () => {
          if (target.table === "Lead") await client.query('alter table "Lead" disable trigger lead_duplicate_rules');
          const last = await convertPage(client, target, defaults, stats, after, tenantIds);
          if (target.table === "Lead") await client.query('alter table "Lead" enable trigger lead_duplicate_rules');
          return last;
        });
      }
    }
    await inTransaction(client, async () => {
      await convertFilters(client, defaults, stats, tenantIds);
      if (!tenantIds) await recordDone(client, stats);
    });
  }
  return stats;
}

async function recordDone(client, stats) {
  // Where v1 never ran (production), v2 did its work: v1 must not run afterwards.
  await client.query('insert into "PhoneNormalizationState" (version, stats) values ($1, $2) on conflict (version) do nothing', [V1, { supersededBy: VERSION }]);
  await client.query('insert into "PhoneNormalizationState" (version, stats) values ($1, $2)', [VERSION, stats]);
}

async function normalizePhoneData(client) {
  if ((await client.query('select 1 from "PhoneNormalizationState" where version = $1', [VERSION])).rowCount) return;
  const stats = await runPhoneNormalization(client);
  console.log("Phone normalization completed:", stats);
}

module.exports = { normalizePhoneData, runPhoneNormalization };
