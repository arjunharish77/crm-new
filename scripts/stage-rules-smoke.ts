/**
 * Local-only real-database check of the rules an admin sets on an opportunity type's stages (27 Dec 2026):
 *   - saved cleaned: unknown fields, repeated reasons and what doesn't fit the kind of stage are left out;
 *   - a person's move without the stage's fields is refused and changes nothing; with them (saved before, or sent
 *     together with the move) it goes through; a field hidden or read-only for them isn't asked;
 *   - a won or lost stage with reasons takes one of them only; it is kept beside the note on the history;
 *   - what the "move stage" window is told; a dropdown that depends on another is asked together with it;
 *   - the CRM's own moves (no `stageRules`) aren't held; a bulk change shows and leaves out what lacks a field;
 *   - since when, and longer than allowed: on the record, and as a filter (designed-reports-smoke runs the report fields).
 * Temporary tenant, removed afterwards.
 * Run: tsx scripts/stage-rules-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import * as opportunitiesRepo from "../src/lib/repositories/opportunities-postgres";
import * as stagesRepo from "../src/lib/repositories/stages-postgres";
import * as admins from "../src/lib/server/admin-modules";
import * as bulk from "../src/lib/server/bulk-field-update";
import { stageMoveQuestions } from "../src/lib/server/stage-rules";

const asRequest = <A extends unknown[], T>(run: (user: any, ...args: A) => Promise<T>) => (user: any, ...args: A) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => run(user, ...args));
const createType = asRequest(admins.createOpportunityTypeConfigForTenant);
const createDeal = asRequest(opportunitiesRepo.createOpportunityForTenant);
const updateDeal = asRequest(opportunitiesRepo.updateOpportunityForTenant);
const getDeal = asRequest(opportunitiesRepo.getOpportunityForTenant);
const history = asRequest(opportunitiesRepo.getOpportunityHistoryForTenant);
const listTypes = asRequest(opportunitiesRepo.listOpportunityTypesForTenant);
const listIds = asRequest(opportunitiesRepo.listOpportunityIdsForTenant);
const listStages = asRequest(stagesRepo.listStagesForType);
const addStage = asRequest(stagesRepo.createStageForType);
const saveStage = asRequest(stagesRepo.updateStage);
const questions = asRequest(stageMoveQuestions as any);
const preview = asRequest(bulk.previewBulkFieldUpdate);
const apply = asRequest(bulk.applyBulkFieldUpdate);

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (run: Promise<unknown>, pattern: RegExp, label: string, fields?: string[]) => {
    await assert.rejects(run, (error: any) => pattern.test(error.message) && (!fields || JSON.stringify(Object.keys(error.fieldErrors ?? {}).sort()) === JSON.stringify([...fields].sort())), label);
    checks++;
  };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Stage rules smoke', now())`, [tenantId]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { opportunityEnabled: true, generalSettings: { timezone: "Asia/Kolkata" } }]);
    const objects: Record<string, string> = {};
    for (const name of ["lead", "opportunity", "activity"]) {
      objects[name] = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objects[name], tenantId, name]);
    }
    const roleId = randomUUID(); const userId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', $3, now())`, [roleId, tenantId, { recordAccess: "ALL" }]);
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke person', 'x', $4, now())`, [userId, tenantId, `stage.${userId.slice(0, 8)}@smoke.invalid`, roleId]);
    const admin: any = { id: userId, tenantId, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } };
    const limited = (fields: Record<string, string>): any => ({ ...admin, isTenantAdmin: false, role: { permissions: { recordAccess: "ALL", fieldPermissions: { opportunities: fields } } } });

    const type: any = await createType(admin, { name: "Course" } as any);
    const typeId = type.id;
    const field = async (key: string, label: string, kind: string, options: unknown = null, entityTypeId: string | null = typeId) => {
      const id = randomUUID();
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, options, "entityTypeId", "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, true, true, now())`,
        [id, tenantId, objects.opportunity, key, label, kind, options === null ? null : JSON.stringify(options), entityTypeId]);
      return id;
    };
    const choices = (...names: string[]) => names.map((value) => ({ value, label: value }));
    const campus = await field("campus", "Campus", "DROPDOWN", choices("North", "South"));
    const batch = await field("batch", "Batch", "DROPDOWN", choices("Morning", "Evening"));
    await field("documents", "Documents seen", "CHECKBOX");
    await q(`insert into "FieldDependencyRule" (id, "tenantId", "sourceFieldId", "targetFieldId", action, condition) values ($1, $2, $3, $4, 'FILTER_OPTIONS', $5)`,
      [randomUUID(), tenantId, campus, batch, { optionParents: { Morning: ["North"], Evening: ["South"] } }]);

    // ---- settings ----
    const before = await listStages(admin, typeId);
    equal(before.map((stage) => stage.rules), before.map(() => ({ required: [], reasons: [], days: null })), "stages start without rules");
    const first = before.find((stage) => stage.kind === "OPEN")!; const lost = before.find((stage) => stage.kind === "LOST")!; const won = before.find((stage) => stage.kind === "WON")!;
    const offer: any = await addStage(admin, typeId, { name: "Offer", kind: "OPEN", probability: 50, rules: { required: ["amount", "custom:batch", "custom:nothing", "ownerId"], reasons: ["Not for open stages"], days: 7 } });
    equal(offer.rules, { required: ["amount", "custom:batch"], reasons: [], days: 7 }, "a new stage's rules are cleaned");
    const lostSaved: any = await saveStage(admin, typeId, lost.id, { rules: { required: [], reasons: ["Fees too high", "fees too HIGH", "Joined elsewhere"], days: 3 } });
    equal(lostSaved.rules, { required: [], reasons: ["Fees too high", "Joined elsewhere"], days: null }, "a lost stage keeps reasons, not days");
    equal(((await saveStage(admin, typeId, lost.id, { name: "Lost" })) as any).rules, lostSaved.rules, "changing its name leaves the rules alone");
    await refused(saveStage(admin, typeId, offer.id, { rules: { days: 0 } }), /whole number of days/, "zero days is refused");
    await refused(saveStage(admin, typeId, offer.id, { rules: "x" }), /couldn't be read/, "rules of another shape are refused");

    // ---- moves ----
    const leadId = randomUUID();
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, "ownerId", "updatedAt") values ($1, $2, $3, 'Smoke lead', $4, now())`, [leadId, tenantId, objects.lead, userId]);
    const deal = async (extra: Record<string, unknown> = {}) => (await createDeal(admin, { leadId, opportunityTypeId: typeId, title: "Deal", ...extra }, undefined, { creatorOwns: true }) as any).id as string;
    const move = (user: any, id: string, payload: Record<string, unknown>) => updateDeal(user, id, payload, { stageRules: true });
    const stageOf = async (id: string) => (await q(`select "stageId" from "Opportunity" where id = $1`, [id])).rows[0].stageId;

    const a = await deal();
    await refused(move(admin, a, { stageId: offer.id }), /Offer needs these first: Amount, Campus, Batch\./, "an empty opportunity can't move there", ["amount", "campus", "batch"]);
    await refused(move(admin, a, { stageId: offer.id, amount: 100, title: "Renamed" }), /Campus, Batch/, "what was sent with a refused move", ["campus", "batch"]);
    equal([await stageOf(a), (await q(`select title, amount from "Opportunity" where id = $1`, [a])).rows[0]], [first.id, { title: "Deal", amount: null }], "is not saved either");
    const asked: any = await questions(admin, await getDeal(admin, a), offer.id);
    equal(asked.fields.map((item: any) => [item.key, item.type, item.custom, item.options?.length ?? null, item.dependsOn?.parentKey ?? null]),
      [["amount", "NUMBER", false, null, null], ["campus", "DROPDOWN", true, 2, null], ["batch", "DROPDOWN", true, 2, "campus"]], "the window asks for them, the dropdown it depends on first");
    await move(admin, a, { customFields: { campus: "South" } });
    const narrowed: any = await questions(admin, await getDeal(admin, a), offer.id);
    equal(narrowed.fields.map((item: any) => [item.key, item.options?.map((option: any) => option.value) ?? null, item.dependsOn]), [["amount", null, null], ["batch", ["Evening"], null]], "with the campus saved, only the batches that fit are offered");
    const moved: any = await move(admin, a, { stageId: offer.id, amount: 0, customFields: { batch: "Evening" } });
    equal([moved.stageId, moved.amount === null ? null : Number(moved.amount), moved.customFields.batch], [offer.id, 0, "Evening"], "fields sent with the move count, an amount of 0 included");
    equal(await questions(admin, await getDeal(admin, a), randomUUID()), null, "a stage of another type has no questions");

    const b = await deal();
    await move(limited({ amount: "hidden", batch: "readonly" }), b, { stageId: offer.id });
    equal(await stageOf(b), offer.id, "fields this person can't change aren't asked of them");
    equal((await listTypes(limited({ amount: "hidden" })))[0].stages.find((stage: any) => stage.id === offer.id).rules.required, ["custom:batch"], "nor are they told that a field hidden from them is asked for");
    const c = await deal();
    await updateDeal(admin, c, { stageId: offer.id });
    equal(await stageOf(c), offer.id, "the CRM's own moves aren't held to it");

    await saveStage(admin, typeId, won.id, { rules: { required: ["custom:documents"] } });
    await refused(move(admin, c, { stageId: won.id }), /Won needs these first: Documents seen/, "a checkbox has to be ticked", ["documents"]);
    await refused(move(admin, c, { stageId: won.id, customFields: { documents: false } }), /Documents seen/, "and not just answered", ["documents"]);
    await move(admin, c, { stageId: won.id, customFields: { documents: true } });
    equal(await stageOf(c), won.id, "ticked, it goes through");

    // ---- reasons ----
    await refused(move(admin, a, { stageId: lost.id }), /Choose why it moves to Lost: Fees too high, Joined elsewhere\./, "a lost stage asks for a reason", ["stageId"]);
    await refused(move(admin, a, { stageId: lost.id, stageChangeReason: "Something else", stageChangeNote: "Long story" }), /Choose why/, "one of its own", ["stageId"]);
    await move(admin, a, { stageId: lost.id, stageChangeReason: "fees TOO high", stageChangeNote: "Asked for a discount" });
    await move(admin, b, { stageId: lost.id, stageChangeNote: "joined elsewhere" });
    const top = async (id: string) => { const row: any = (await history(admin, id))[0]; return [row.reason, row.notes]; };
    equal([await top(a), await top(b)], [["Fees too high", "Asked for a discount"], ["Joined elsewhere", null]], "the reason is kept as the list writes it; sent as the note, it isn't said twice");

    // ---- undo ----
    const u = await deal();
    await updateDeal(admin, u, { stageId: offer.id });
    await move(admin, u, { stageId: first.id });
    await move(admin, u, { stageId: offer.id });
    equal(await stageOf(u), offer.id, "taking back one's own move a moment later isn't asked anything");
    await move(admin, u, { stageId: lost.id, stageChangeReason: "Joined elsewhere" });
    await move(admin, u, { stageId: first.id });
    await move(admin, u, { stageId: lost.id });
    equal(await top(u), ["Joined elsewhere", null], "and the reason it had comes back with it");
    await move(admin, u, { stageId: first.id });
    await refused(move({ ...admin, id: randomUUID() }, u, { stageId: lost.id }), /Choose why/, "somebody else's move isn't an undo", ["stageId"]);
    await q(`update "OpportunityStageHistory" set "changedAt" = "changedAt" - interval '3 minutes' where "opportunityId" = $1`, [u]);
    await refused(move(admin, u, { stageId: lost.id }), /Choose why/, "nor is one's own of some minutes ago", ["stageId"]);
    await q(`delete from "OpportunityStageHistory" where "opportunityId" = $1`, [u]);
    await q(`delete from "Opportunity" where id = $1`, [u]);

    // ---- a field switched off for a while ----
    await q(`update "FieldDefinition" set "isActive" = false where id = $1`, [batch]);
    equal(((await saveStage(admin, typeId, offer.id, { color: "#336699" })) as any).rules.required, ["amount", "custom:batch"], "another change to the stage keeps the rule about it");
    await q(`update "FieldDefinition" set "isActive" = true where id = $1`, [batch]);

    // ---- bulk ----
    const [e, f] = [await deal({ amount: 5, customFields: { campus: "North", batch: "Morning" } }), await deal({ amount: 5 })];
    const seen = await preview(admin, { module: "OPPORTUNITY", field: "stageId", value: offer.id, selection: { ids: [e, f] } });
    equal([seen.ids, seen.refused.map((group: any) => [group.reason, group.count])], [[e], [["STAGE_FIELDS", 1]]], "the preview leaves out what lacks a field");
    const done = await apply(admin, { module: "OPPORTUNITY", field: "stageId", value: offer.id, ids: [e, f] });
    equal([done.changed, done.refused.length, await stageOf(e), await stageOf(f)], [1, 1, offer.id, first.id], "and so does the change");
    await refused(apply(admin, { module: "OPPORTUNITY", field: "stageId", value: lost.id, ids: [e], note: "No idea" }), /Choose why they move to Lost/, "a bulk change needs one of the reasons too");
    await apply(admin, { module: "OPPORTUNITY", field: "stageId", value: lost.id, ids: [e], note: "Fees too high" });
    equal(await top(e), ["Fees too high", null], "and keeps it");
    const offered = (await asRequest(bulk.listBulkFieldChoices)(admin, "OPPORTUNITY", typeId)).find((choice) => choice.key === "stageId")!;
    equal(offered.options!.find((option) => option.value === lost.id)!.reasons, ["Fees too high", "Joined elsewhere"], "its window has the reasons to offer");

    // ---- time in the stage ----
    const g = await deal({ amount: 5, customFields: { campus: "North", batch: "Morning" } });
    await move(admin, g, { stageId: offer.id });
    const age = (id: string, days: number) => q(`update "OpportunityStageHistory" set "changedAt" = now() - make_interval(days => $2) where "opportunityId" = $1 and "toStageId" = $3`, [id, days, offer.id]);
    const find = async (condition: Record<string, unknown>, user: any = admin) => (await listIds(user, [{ id: "g", logic: "AND", conditions: [{ id: "c", ...condition }] }] as any, null)).ids;
    const overdue = { field: "stageOverdue", operator: "equals", value: "YES" };
    await age(g, 7);
    equal(await find(overdue), [], "seven days with a limit of seven is still in time");
    await age(g, 8);
    equal(await find(overdue), [g], "the eighth is not");
    equal((await find({ field: "stageOverdue", operator: "equals", value: "NO" })).length, 5, "the others, closed ones and those without a limit included, are in time");
    equal(Math.round((Date.now() - new Date((await getDeal(admin, g) as any).stageSince).getTime()) / 86400000), 8, "the record says since when");
    equal((await getDeal(limited({ stageId: "hidden" }), g) as any).stageSince ?? null, null, "not to somebody who may not see its stage");
    equal((await find({ field: "stageSince", operator: "is_not_empty" })).length, 6, "since when can be filtered");
    equal(await find({ field: "stageSince", operator: "before", value: "2100-01-01" }, limited({ stageId: "hidden" })), [], "but not by them");
    console.log(`stage-rules-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((r: any) => r.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
