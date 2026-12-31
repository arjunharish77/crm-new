/**
 * Local-only real-database check of what a public form does when the person is already a lead:
 *   - no duplicate rules: matched by the email (any case), or the phone when there is no email;
 *   - Create makes a second lead and marks the submission a duplicate; Skip keeps the lead as it is
 *     but still adds the form's task to it and notes the timeline; Update fills the lead;
 *   - with a workspace rule, the rule decides (and the email is no longer a fallback);
 *   - Create under a BLOCK rule keeps the existing lead instead of failing.
 * Temporary tenant, removed afterwards.
 * Run: npx tsx scripts/form-duplicates-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import { createFormForTenant, submitPublicForm, updateFormForTenant } from "../src/lib/repositories/forms-postgres";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };

  const tenantId = randomUUID();
  const roleId = randomUUID();
  const adminId = randomUUID();
  const admin = { id: adminId, tenantId, isPlatformAdmin: true };
  const tag = tenantId.slice(0, 6);
  // In the workspace, as a signed-in request or the public form's address opens it.
  try { await runInWorkspace(tenantId, async () => {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Form duplicates smoke', now())`, [tenantId]);
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', '{"recordAccess":"ALL"}', now())`, [roleId, tenantId]);
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke admin', 'x', $4, now())`, [adminId, tenantId, `dup.admin.${tag}@smoke.invalid`, roleId]);

    const form: any = await createFormForTenant(admin as any, { name: "Smoke duplicates" });
    const fields = [
      { id: "name", type: "TEXT", label: "Name", mapping: "lead.name" },
      { id: "email", type: "EMAIL", label: "Email", mapping: "lead.email" },
      { id: "phone", type: "PHONE", label: "Phone", mapping: "lead.phone" },
      { id: "followup", type: "TEXT", label: "Follow-up", mapping: "task.title", sourceModule: "task" },
    ];
    const setAction = async (duplicateAction: string) => {
      await updateFormForTenant(admin as any, form.id, { config: { fields, duplicateAction } });
      // The public form reads the published row; the smoke edits it directly like a publish would.
      await q(`update "Form" set "isActive" = true, "publishedVersion" = 1, "duplicateAction" = $2, config = config || jsonb_build_object('fields', $3::jsonb, 'duplicateAction', $2::text) where id = $1`, [form.id, duplicateAction, JSON.stringify(fields)]);
    };
    const email = `asha.${tag}@smoke.invalid`;
    const submit = (answers: Record<string, string>) => submitPublicForm(form.id, answers) as Promise<any>;
    const leadsWith = async (value: string) => Number((await q(`select count(*) from "Lead" where "tenantId" = $1 and lower(email) = lower($2)`, [tenantId, value])).rows[0].count);
    const submissionOf = async (leadId: string) => (await q(`select "isDuplicate", "duplicateLeadId" from "FormSubmission" where "tenantId" = $1 and "leadId" = $2 order by "createdAt" desc limit 1`, [tenantId, leadId])).rows[0];

    await setAction("SKIP");
    const first = await submit({ "lead.name": "Asha", "lead.email": email, "task.title": "First" });
    check((await submissionOf(first.leadId)).isDuplicate === false, "a first submission is not a duplicate");
    // A public form's task needs a lead owner; this workspace has no assignment rule.
    await q(`update "Lead" set "ownerId" = $2 where id = $1`, [first.leadId, adminId]);
    const skipped = await submit({ "lead.name": "Someone Else", "lead.email": ` ${email.toUpperCase()} `, "task.title": "Second" });
    check(skipped.leadId === first.leadId && (await leadsWith(email)) === 1, "Skip: the same email in other case reuses the lead");
    check((await q(`select name from "Lead" where id = $1`, [first.leadId])).rows[0].name === "Asha", "Skip: the lead's name is unchanged");
    check(Number((await q(`select count(*) from "Task" where "tenantId" = $1 and "leadId" = $2`, [tenantId, first.leadId])).rows[0].count) === 1, "Skip: the form's task is still created on the lead");
    const sub = await submissionOf(first.leadId);
    check(sub.isDuplicate === true && sub.duplicateLeadId === first.leadId, "Skip: the submission is a duplicate of that lead");
    const note = (await q(`select a.notes from "Activity" a join "ActivityType" t on t.id = a."typeId" where a."tenantId" = $1 and a."leadId" = $2 and t."systemKey" = 'LEAD_CAPTURE' order by a."createdAt"`, [tenantId, first.leadId])).rows;
    check(note.length === 2 && /This lead was created/.test(note[0].notes) && /recognised by email/.test(note[1].notes) && /keeps existing leads as they are/.test(note[1].notes), "Skip: both submissions are on the lead's timeline, and what became of the second");

    await setAction("CREATE");
    const created = await submit({ "lead.name": "Asha again", "lead.email": email, "task.title": "Third" });
    check(created.leadId !== first.leadId && (await leadsWith(email)) === 2, "Create: a second lead is made");
    const createdSub = await submissionOf(created.leadId);
    check(createdSub.isDuplicate === true && createdSub.duplicateLeadId === first.leadId, "Create: the submission is marked a duplicate of the first lead");

    await setAction("UPDATE");
    await q(`insert into "LeadScoringRule" (id, "tenantId", name, "fieldKey", operator, value, "scoreChange", "updatedAt") values ($1, $2, 'Named', 'name', 'EQUALS', 'Asha Rao', 40, now())`, [randomUUID(), tenantId]);
    const keptName = await submit({ "lead.name": "Asha Rao", "lead.email": email, "task.title": "Fourth" });
    check(keptName.leadId === first.leadId && (await q(`select name from "Lead" where id = $1`, [first.leadId])).rows[0].name === "Asha", "Update: a field that is filled in stays, as the capture rules say at first");
    await q(`insert into "CaptureSetting" ("tenantId", settings) values ($1, $2)`, [tenantId, JSON.stringify({ lead: { rules: { name: "OVERWRITE", email: "OVERWRITE", phone: "OVERWRITE" } } })]);
    const updated = await submit({ "lead.name": "Asha Rao", "lead.email": email, "task.title": "Fourth" });
    check(updated.leadId === first.leadId, "Update: the oldest matching lead is used");
    check((await q(`select name from "Lead" where id = $1`, [first.leadId])).rows[0].name === "Asha Rao", "Update: with the rule Overwrite the lead's name comes from the form");
    check(Number((await q(`select score from "Lead" where id = $1`, [first.leadId])).rows[0].score) === 40, "Update: the lead's rule score is recomputed");

    // Phone-only submissions, no rules.
    await setAction("SKIP");
    const phoneLead = await submit({ "lead.name": "Parent", "lead.phone": "+91 98765 43210", "task.title": "P1" });
    const phoneAgain = await submit({ "lead.name": "Sibling", "lead.phone": "98765 43210", "task.title": "P2" });
    check(phoneAgain.leadId === phoneLead.leadId, "No rules, no email: the same phone is the same person");
    const withEmail = await submit({ "lead.name": "Sibling", "lead.email": `sibling.${tag}@smoke.invalid`, "lead.phone": "98765 43210", "task.title": "P3" });
    check(withEmail.leadId === phoneLead.leadId && (await q(`select email from "Lead" where id = $1`, [phoneLead.leadId])).rows[0].email === null, "No rules, with a new email: the phone recognises the person, and a form that keeps leads adds nothing");

    // A workspace rule takes over: same phone (BLOCK). The email is no longer a fallback.
    await q(`insert into "DuplicateRule" (id, "tenantId", entity, name, fields, action, enabled) values ($1, $2, 'Lead', 'Same phone', array['phone'], 'BLOCK', true)`, [randomUUID(), tenantId]);
    const viaRule = await submit({ "lead.name": "Other", "lead.email": `other.${tag}@smoke.invalid`, "lead.phone": "+91 98765 43210", "task.title": "R1" });
    check(viaRule.leadId === phoneLead.leadId, "With a rule: matched by the rule's fields (phone)");
    const noPhone = await submit({ "lead.name": "No phone", "lead.email": email, "task.title": "R2" });
    check(noPhone.leadId !== first.leadId, "With a rule that needs a phone: a submission without a phone doesn't match by email");
    await setAction("CREATE");
    const blocked = await submit({ "lead.name": "Blocked", "lead.email": `blocked.${tag}@smoke.invalid`, "lead.phone": "98765 43210", "task.title": "R3" });
    check(blocked.leadId === phoneLead.leadId, "Create under a BLOCK rule keeps the existing lead instead of failing");
    check(Number((await q(`select count(*) from "Lead" where "tenantId" = $1 and email = $2`, [tenantId, `blocked.${tag}@smoke.invalid`])).rows[0].count) === 0, "Create under a BLOCK rule: no second lead");
    const blockedNote = (await q(`select a.notes from "Activity" a join "ActivityType" t on t.id = a."typeId" where a."tenantId" = $1 and a."leadId" = $2 and t."systemKey" = 'LEAD_CAPTURE' and a.notes like '%No second lead%'`, [tenantId, phoneLead.leadId])).rows;
    check(blockedNote.length === 1, "Create under a BLOCK rule: the timeline says why");

    console.log(`form-duplicates-smoke: ${checks} checks passed`);
  }); } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 4; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
