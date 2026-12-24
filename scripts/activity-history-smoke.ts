/**
 * Local-only real-database check for the Activity and History tabs:
 *   - a person's activity edit records "updatedBy" and one audit row with core + custom changes;
 *   - a provider's change records "updatedSource", no "updatedBy", and an audit row with the source;
 *   - note edit and delete are audited, and the delete is a tombstone in the feed;
 *   - a colleague mentioned in a note is told once, only if they can open the record;
 *   - an automation's field write is audited with old/new values and its source;
 *   - the feed pages 25 at a time without repeats, newest first;
 *   - a hidden custom field never appears in either tab for the person it is hidden from.
 * Temporary tenant and users, removed afterwards.
 * Run: npx tsx scripts/activity-history-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { applyActivitySystemChange, createActivityForTenant, updateActivityForTenant } from "../src/lib/repositories/activities-postgres";
import { auditedRecordUpdate } from "../src/lib/repositories/automations-postgres";
import { createNoteForTenant, deleteNoteForTenant, updateNoteForTenant } from "../src/lib/server/crm";
import { updateLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { getRecordFeedForUser } from "../src/lib/server/record-feed";
import { getRecordHistoryForUser } from "../src/lib/server/record-history";
import { messageProviderSource } from "../src/lib/change-source";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Activity history smoke', now())`, [tenantId]);
    const object = async (name: string) => {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt") values ($1, $2, $3, $3, false, now(), now())`, [id, tenantId, name]);
      return id;
    };
    const [leadObject, activityObject] = [await object("lead"), await object("activity")];
    await object("opportunity");
    const typeId = randomUUID();
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Meeting', now())`, [typeId, tenantId, activityObject]);
    const fieldDef = async (objectId: string, key: string, label: string, type: string, options: unknown = null) =>
      q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, options, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, true, true, now())`, [randomUUID(), tenantId, objectId, key, label, type, options === null ? null : JSON.stringify(options)]);
    await fieldDef(activityObject, "course", "Course", "DROPDOWN", [{ value: "mba", label: "MBA" }, { value: "bba", label: "BBA" }]);
    await fieldDef(leadObject, "secret", "Secret note", "TEXT");
    const role = async (permissions: Record<string, unknown>) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, `Smoke ${id.slice(0, 6)}`, permissions]);
      return { id, permissions };
    };
    const allRole = await role({ recordAccess: "ALL" });
    const repRole = await role({ recordAccess: "OWN", fieldPermissions: { leads: { secret: "hidden" } } });
    const user = async (label: string, r: { id: string; permissions: any }, extra: Record<string, unknown> = {}) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenantId, `${label}.${id.slice(0, 6)}@smoke.invalid`, `Smoke ${label}`, r.id]);
      return { id, tenantId, name: `Smoke ${label}`, email: null, role: { permissions: r.permissions }, ...extra } as any;
    };
    const admin = await user("admin", allRole, { isTenantAdmin: true });
    const rep = await user("rep", repRole);
    const leadId = randomUUID();
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", "updatedAt") values ($1, $2, $3, 'Smoke Asha', 'NEW', $4, now())`, [leadId, tenantId, leadObject, rep.id]);

    // 1. A person's edit.
    const activity: any = await createActivityForTenant(admin, { typeId, leadId, notes: "First call", customFields: { course: "bba" } });
    await updateActivityForTenant(rep, activity.id, { outcome: "SUCCESS", customFields: { course: "mba" } });
    const edited = (await q(`select "updatedBy", "updatedSource" from "Activity" where id = $1`, [activity.id])).rows[0];
    check(edited.updatedBy === rep.id && edited.updatedSource === null, "a person's edit records updatedBy");
    const editAudit = (await q(`select diff from "AuditLog" where "entityType" = 'ACTIVITY' and "entityId" = $1 and action = 'UPDATE'`, [activity.id])).rows;
    check(editAudit.length === 1 && editAudit[0].diff.outcome && editAudit[0].diff["customFields.course"]?.after === "mba", "one audit row with core and custom changes");

    // 2. A provider's change.
    await applyActivitySystemChange({ tenantId, activityId: activity.id, patch: { outcome: "FAILED" }, source: messageProviderSource("EMAIL") });
    const system = (await q(`select "updatedBy", "updatedSource" from "Activity" where id = $1`, [activity.id])).rows[0];
    check(system.updatedBy === null && system.updatedSource?.kind === "MESSAGE_PROVIDER", "a system change records its source, no person");
    const systemAudit = (await q(`select metadata from "AuditLog" where "entityId" = $1 and action = 'UPDATE' order by "createdAt" desc limit 1`, [activity.id])).rows[0];
    check(systemAudit.metadata?.source?.label === "Email provider (delivery update)", "its audit row names the provider");
    check(!(await applyActivitySystemChange({ tenantId, activityId: activity.id, patch: { outcome: "FAILED" }, source: messageProviderSource("EMAIL") })), "a repeated callback writes nothing");

    // 3. Notes.
    const note: any = await createNoteForTenant(rep, "LEAD", leadId, "Wants hostel info");
    await updateNoteForTenant(rep, note.id, "Wants hostel and fee info");
    await deleteNoteForTenant(rep, note.id);
    const noteAudit = (await q(`select action, before from "AuditLog" where "entityType" = 'NOTE' and "entityId" = $1 order by "createdAt"`, [note.id])).rows;
    check(noteAudit.map((row: any) => row.action).join(",") === "CREATE,UPDATE,DELETE", "note create, edit and delete are audited");
    check(noteAudit[2].before?.content === "Wants hostel and fee info" && noteAudit[2].before?.entityId === leadId, "the delete keeps the last content");

    // 3b. Mentions: told once, by name of the record; someone who can't open it isn't, and the author is told so.
    const outsider = await user("outsider", repRole);
    const told = async (id: string) => (await q(`select title, message, data, category from "Notification" where "tenantId" = $1 and "userId" = $2 and category = 'MENTIONS'`, [tenantId, id])).rows;
    const mention: any = await createNoteForTenant(rep, "LEAD", leadId, "@Smoke admin and @Smoke outsider please check", [admin.id, outsider.id, rep.id, randomUUID(), 7]);
    check(mention.notTold.length === 1 && mention.notTold[0] === "Smoke outsider", "someone who can't open the lead isn't told, and the author learns it");
    const adminTold = await told(admin.id);
    check(adminTold.length === 1 && adminTold[0].title === "Smoke rep mentioned you" && adminTold[0].message.includes("Smoke Asha") && adminTold[0].data.entityId === leadId, "the mentioned colleague is told, with a link to the lead");
    check(!(await told(outsider.id)).length && !(await told(rep.id)).length, "nobody else is told");
    await updateNoteForTenant(rep, mention.id, "@Smoke admin please check the fees", [admin.id]);
    check((await told(admin.id)).length === 1, "editing the note doesn't tell them again");
    check((await q(`select mentions from "Note" where id = $1`, [mention.id])).rows[0].mentions.join() === admin.id, "the note keeps who was told");
    await deleteNoteForTenant(rep, mention.id);

    // 4. An automation's write.
    await auditedRecordUpdate({ user: { ...admin, changeSource: { kind: "AUTOMATION", id: randomUUID(), label: "Smoke flow" } }, automationId: null }, "Lead", leadId, { status: "CONTACTED" });
    const autoAudit = (await q(`select diff, metadata from "AuditLog" where "entityType" = 'LEAD' and "entityId" = $1 and action = 'UPDATE' order by "createdAt" desc limit 1`, [leadId])).rows[0];
    check(autoAudit.diff.status?.before === "NEW" && autoAudit.diff.status?.after === "CONTACTED" && autoAudit.metadata?.source?.label === "Smoke flow", "an automation's write has old/new values and its source");

    // 5. A hidden custom field.
    await updateLeadForTenant(admin, leadId, { customFields: { secret: "VIP" } });
    const repHistory = await getRecordHistoryForUser(rep, "LEAD", leadId, null);
    const adminHistory = await getRecordHistoryForUser(admin, "LEAD", leadId, null);
    const labels = (page: any) => page.items.flatMap((item: any) => item.changes.map((change: any) => change.label));
    check(labels(adminHistory).includes("Secret note") && !labels(repHistory).includes("Secret note"), "a hidden custom field is not in the rep's history");
    check(adminHistory.items.some((item: any) => item.by.text === "Automation: Smoke flow"), "the history names the automation");

    // 6. The feed: tombstone, paging, order.
    for (let index = 0; index < 30; index++) {
      await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", notes, "createdBy", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, now() - make_interval(mins => $8), now())`, [randomUUID(), tenantId, activityObject, typeId, leadId, `Bulk ${index}`, admin.id, index + 5]);
    }
    const first = await getRecordFeedForUser(rep, "LEAD", leadId, {});
    check(first.items.length === 25 && !!first.nextCursor, "the first page has 25 items and a cursor");
    const second = await getRecordFeedForUser(rep, "LEAD", leadId, { cursor: first.nextCursor });
    const all = [...first.items, ...second.items];
    check(new Set(all.map((item) => item.id)).size === all.length, "no item repeats across pages");
    check(all.every((item, index) => index === 0 || Date.parse(all[index - 1].at) >= Date.parse(item.at)), "newest first across pages");
    check(all.some((item) => item.kind === "deleted" && item.title === "Note deleted" && item.excerpt === "Wants hostel and fee info"), "the deleted note is a tombstone with its last text");
    const edited2 = all.find((item) => item.id === activity.id)!;
    check(edited2.lastModified?.by.text === "Email provider (delivery update)", "last modified names the provider");
    check(edited2.details.some((field) => field.label === "Course" && field.value === "MBA"), "custom fields show option labels");

    console.log(`activity-history-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
