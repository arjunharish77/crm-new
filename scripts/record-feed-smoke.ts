/**
 * Local-only real-database check of the record feed and history APIs:
 * stable cursor paging while new rows arrive, tombstones for deleted notes, hidden fields,
 * record access (OWN reps), tenant isolation and grouped history paging.
 * A temporary tenant (and a second one for isolation), removed afterwards.
 * Run: npx tsx scripts/record-feed-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { createNoteForTenant, deleteNoteForTenant } from "../src/lib/server/crm";
import { getRecordFeedForUser } from "../src/lib/server/record-feed";
import { getRecordHistoryForUser } from "../src/lib/server/record-history";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenants = [randomUUID(), randomUUID()];
  try {
    for (const [index, id] of tenants.entries()) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [id, `Record feed smoke ${index}`]);
    const [tenantId, otherTenant] = tenants;
    const mkRole = async (tid: string, permissions: unknown) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $4, $3, now())`, [id, tid, permissions, 'Smoke role ' + id.slice(0, 8)]);
      return id;
    };
    const mkUser = async (tid: string, name: string, roleId: string) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tid, `feed.${id.slice(0, 8)}@smoke.invalid`, name, roleId]);
      return id;
    };
    const adminRole = await mkRole(tenantId, { recordAccess: "ALL" });
    const adminId = await mkUser(tenantId, "Priya Admin", adminRole);
    const repId = await mkUser(tenantId, "Ravi Rep", await mkRole(tenantId, { recordAccess: "OWN" }));
    const hiddenId = await mkUser(tenantId, "Hidden Viewer", await mkRole(tenantId, { recordAccess: "ALL", fieldPermissions: { leads: { phone: "hidden" }, activities: { notes: "hidden" } } }));
    const otherAdminRole = await mkRole(otherTenant, { recordAccess: "ALL" });
    const otherAdminId = await mkUser(otherTenant, "Other Admin", otherAdminRole);
    const asUser = async (id: string, tid: string, permissions: unknown) => ({ id, tenantId: tid, name: "Smoke", isTenantAdmin: false, role: { permissions } }) as any;
    const admin = await asUser(adminId, tenantId, { recordAccess: "ALL" });
    const rep = await asUser(repId, tenantId, { recordAccess: "OWN" });
    const hiddenViewer = await asUser(hiddenId, tenantId, { recordAccess: "ALL", fieldPermissions: { leads: { phone: "hidden" }, activities: { notes: "hidden" } } });
    const otherAdmin = await asUser(otherAdminId, otherTenant, { recordAccess: "ALL" });

    const objectId = async (tid: string, name: string) => {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [id, tid, name]);
      return id;
    };
    const leadObject = await objectId(tenantId, "lead");
    const activityObject = await objectId(tenantId, "activity");
    const leadId = randomUUID();
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, email, "ownerId", "updatedAt") values ($1, $2, $3, 'Feed lead', 'lead@smoke.invalid', $4, now())`, [leadId, tenantId, leadObject, adminId]);
    const typeId = randomUUID();
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "order", "isActive", "updatedAt") values ($1, $2, $3, 'Meeting', 0, true, now())`, [typeId, tenantId, activityObject]);

    // 60 rows, many sharing one timestamp (ties are ordered by id), mixed notes and activities.
    const base = Date.UTC(2026, 11, 1, 9, 0, 0);
    const expectedIds: string[] = [];
    for (let index = 0; index < 60; index++) {
      // Ten rows per second share one millisecond and differ only in microseconds.
      const at = `${new Date(base + Math.floor(index / 10) * 1000).toISOString().slice(0, 19)}.123${String(index * 7).padStart(3, "0")}Z`;
      const id = randomUUID();
      if (index % 3 === 0) {
        await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", notes, "createdBy", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $8)`, [id, tenantId, activityObject, typeId, leadId, `secret note ${index}`, adminId, at]);
      } else {
        await q(`insert into "Note" (id, "tenantId", "entityType", "entityId", content, "authorId", mentions, "isPinned", "createdAt", "updatedAt") values ($1, $2, 'LEAD', $3, $4, $5, '{}', false, $6, $6)`, [id, tenantId, leadId, `note ${index}`, adminId, at]);
      }
      expectedIds.push(id);
    }

    // ---- Stable paging: rows arrive between page loads --------------------------------------------
    const first = await getRecordFeedForUser(admin, "LEAD", leadId, {});
    equal(first.items.length, 25, "first page has 25 items");
    check(first.nextCursor, "first page has a cursor");
    for (let index = 0; index < 5; index++) await createNoteForTenant(admin, "LEAD", leadId, `arrived later ${index}`);
    const second = await getRecordFeedForUser(admin, "LEAD", leadId, { cursor: first.nextCursor });
    const third = await getRecordFeedForUser(admin, "LEAD", leadId, { cursor: second.nextCursor });
    equal(third.nextCursor, null, "third page is the last");
    const seen = [...first.items, ...second.items, ...third.items].map((item) => item.id);
    equal(new Set(seen).size, seen.length, "no duplicates across pages");
    equal(seen.length, 60, "no gaps: all 60 original rows appear, none of the 5 that arrived later");
    equal([...seen].sort(), [...expectedIds].sort(), "exactly the original rows");
    const times = [...first.items, ...second.items, ...third.items].map((item) => item.at);
    check(times.every((time, index) => index === 0 || time <= times[index - 1]), "newest first");
    const newest = await getRecordFeedForUser(admin, "LEAD", leadId, {});
    check(newest.items.slice(0, 5).every((item) => item.title === "Note"), "a refresh shows the new notes first");

    // ---- Kind filters ----------------------------------------------------------------------------
    const notesOnly = await getRecordFeedForUser(admin, "LEAD", leadId, { kind: "notes", cursor: null });
    check(notesOnly.items.every((item) => item.kind === "note"), "notes filter returns only notes");
    const typed = await getRecordFeedForUser(admin, "LEAD", leadId, { kind: typeId });
    check(typed.items.length > 0 && typed.items.every((item) => item.kind === "activity"), "type filter returns only that activity type");

    // ---- Tombstones ------------------------------------------------------------------------------
    const doomed = await createNoteForTenant(admin, "LEAD", leadId, "Soon deleted\nsecond line");
    await deleteNoteForTenant(admin, doomed.id);
    const afterDelete = await getRecordFeedForUser(admin, "LEAD", leadId, {});
    const tomb = afterDelete.items.find((item) => item.kind === "deleted");
    check(tomb, "a deleted note leaves a tombstone");
    equal(tomb?.title, "Note deleted", "tombstone title");
    equal(tomb?.excerpt, "Soon deleted", "tombstone excerpt");
    check(!afterDelete.items.some((item) => item.id === doomed.id), "the note itself is gone");
    equal(tomb?.details[0]?.value, "Soon deleted\nsecond line", "tombstone keeps the last content");

    // ---- Hidden fields ---------------------------------------------------------------------------
    const maskedPage = await getRecordFeedForUser(hiddenViewer, "LEAD", leadId, {});
    const maskedActivity = maskedPage.items.find((item) => item.kind === "activity");
    check(maskedActivity, "masked viewer still sees activities");
    check(!JSON.stringify(maskedPage).includes("secret note"), "hidden activity notes never appear anywhere in the response");
    const openPage = await getRecordFeedForUser(admin, "LEAD", leadId, {});
    check(JSON.stringify(openPage).includes("secret note"), "a viewer without the restriction sees the notes");

    // ---- Access and tenants -----------------------------------------------------------------------
    await assert.rejects(getRecordFeedForUser(rep, "LEAD", leadId, {}), (error: any) => error?.message === "RECORD_NOT_FOUND");
    checks++;
    await assert.rejects(getRecordFeedForUser(otherAdmin, "LEAD", leadId, {}), (error: any) => error?.message === "RECORD_NOT_FOUND");
    checks++;
    await assert.rejects(getRecordHistoryForUser(rep, "LEAD", leadId, null), (error: any) => error?.message === "HISTORY_NOT_FOUND");
    checks++;
    await assert.rejects(getRecordHistoryForUser(otherAdmin, "LEAD", leadId, null), (error: any) => error?.message === "HISTORY_NOT_FOUND");
    checks++;

    // ---- History: grouped, paged, never splitting a save ------------------------------------------
    const hbase = Date.UTC(2026, 11, 2, 9, 0, 0);
    for (let index = 0; index < 120; index++) {
      // Every 3 rows share one second and one actor: three fields changed in one save.
      const group = Math.floor(index / 3);
      const at = new Date(hbase - group * 60_000 - (index % 3) * 100).toISOString();
      const field = ["name", "company", "source"][index % 3];
      await q(`insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", diff, "createdAt") values ($1, $2, $3, 'UPDATE', 'LEAD', $4, $5, $6)`,
        [`hist-${String(index).padStart(3, "0")}-${tenantId.slice(0, 6)}`, tenantId, adminId, leadId, { [field]: { before: `old${index}`, after: `new${index}` }, phone: { before: "+919000000001", after: "+919000000002" } }, at]);
    }
    const seenGroups: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: any = await getRecordHistoryForUser(admin, "LEAD", leadId, cursor);
      for (const item of page.items) {
        seenGroups.push(item.id);
        if (item.changes.some((change: any) => /^(Name|Company|Source)$/.test(change.label))) equal(item.changes.filter((change: any) => change.label !== "Phone").length, 3, "a save is never split across pages");
      }
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 20);
    equal(seenGroups.length, 40, "all 40 saves appear once (120 rows, 3 per save)");
    equal(new Set(seenGroups).size, 40, "no duplicate history items");
    const hiddenHistory = await getRecordHistoryForUser(hiddenViewer, "LEAD", leadId, null);
    check(!JSON.stringify(hiddenHistory).includes("9000000"), "a hidden phone never appears in history");
    const adminHistory = await getRecordHistoryForUser(admin, "LEAD", leadId, null);
    check(JSON.stringify(adminHistory).includes("9000000"), "an allowed viewer sees the phone change");

    console.log(`record feed smoke: ${checks} checks passed`);
  } finally {
    for (const tid of tenants) {
      for (const table of ["AuditLog", "Note", "Activity", "ActivityType", "Lead", "ObjectDefinition", "User", "Role"]) await q(`delete from "${table}" where "tenantId" = $1`, [tid]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [tid]).catch(() => undefined);
    }
    await pool.end();
  }
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(error);
  process.exit(1);
});
