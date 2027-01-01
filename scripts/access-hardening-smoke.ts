/**
 * Local-only real-database check for the access fixes made with My account (UI/UX plan Phase 3):
 *   - the workspace audit log: admins see every entry, anyone else only their own;
 *   - reviewing the audit log (status, comments, legal hold) is admin-only;
 *   - a record's history and notes are only for people who can open the record, and fields
 *     hidden from the user stay hidden in the history;
 *   - pinning a note needs access to its record;
 *   - only the owner or an admin can change or delete a custom report, or delete an export
 *     template;
 *   - a record's push history, the preview and sending of a push, and an opportunity's stage history
 *     (audit Jan 2027, AUTHZ-01 to 03): through the real routes, a colleague's record gives nothing, a
 *     hidden phone is never in the answer, and a partner login gets nothing.
 * Temporary tenant, removed afterwards.
 * Run: tsx scripts/access-hardening-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { getPool } from "../src/lib/db/pool";
import { createExternalIntegrationForTenant } from "../src/lib/repositories/external-integrations-postgres";
import { GET as pushHistory } from "../src/app/api/external-integrations/attempts/route";
import { POST as pushOrPreview } from "../src/app/api/external-integrations/[id]/push/route";
import { GET as stageHistory } from "../src/app/api/opportunities/[id]/history/route";
import {
  createCustomReportForTenant,
  createNoteForTenant,
  deleteCustomReportForTenant,
  getGovernanceHistoryForTenant,
  listAuditLogsForTenant,
  listNotesForTenant,
  toggleNotePinForTenant,
  updateCustomReportForTenant,
} from "../src/lib/server/crm";
import { addAuditLogComment, listAuditLogComments, setAuditLogLegalHold, updateAuditLogReview } from "../src/lib/server/audit-review";
import { createExportTemplateForTenant, deleteExportTemplateForTenant } from "../src/lib/server/exports";
import { createLeadForTenant } from "../src/lib/repositories/leads-postgres";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const rejects = async (run: () => Promise<unknown>, code: string, label: string) => {
    await assert.rejects(run, (error: any) => error?.message === code, `${label} (expected ${code})`);
    checks++;
  };

  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Access hardening smoke', now())`, [tenantId]);
    const adminRole = randomUUID();
    const repRole = randomUUID();
    const repPermissions = { recordAccess: "OWN", fieldPermissions: { leads: { email: "hidden" } } };
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', '{"recordAccess":"ALL"}', now()), ($3, $2, 'Smoke rep', $4, now())`, [adminRole, tenantId, repRole, JSON.stringify(repPermissions)]);
    const ids = { admin: randomUUID(), rep: randomUUID(), other: randomUUID() };
    for (const [label, id] of Object.entries(ids)) {
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenantId, `access.${label}.${id.slice(0, 6)}@smoke.invalid`, `Smoke ${label}`, label === "admin" ? adminRole : repRole]);
    }
    const admin = { id: ids.admin, tenantId, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } } as any;
    const rep = { id: ids.rep, tenantId, isTenantAdmin: false, role: { permissions: repPermissions } } as any;
    const other = { id: ids.other, tenantId, isTenantAdmin: false, role: { permissions: repPermissions } } as any;

    // Records owned by each rep (created as the admin, then given to them).
    const repLead = await createLeadForTenant(admin, { name: "Rep lead", email: "rep.lead@smoke.invalid" });
    const otherLead = await createLeadForTenant(admin, { name: "Other lead", email: "other.lead@smoke.invalid" });
    await q(`update "Lead" set "ownerId" = $1 where id = $2`, [ids.rep, repLead.id]);
    await q(`update "Lead" set "ownerId" = $1 where id = $2`, [ids.other, otherLead.id]);
    for (const [user, label] of [[rep, "rep"], [other, "other"]] as const) {
      await q(`insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", "createdAt") values ($1, $2, $3, 'EXECUTE', 'COMMAND', $4, now())`, [randomUUID(), tenantId, user.id, `smoke-${label}`]);
    }

    // Audit log.
    const repLogs = await listAuditLogsForTenant(rep, {});
    check(repLogs.length > 0 && repLogs.every((entry: any) => entry.user?.id === ids.rep), "a non-admin sees only their own audit entries");
    const repAsksForOther = await listAuditLogsForTenant(rep, { userId: ids.other });
    check(repAsksForOther.every((entry: any) => entry.user?.id === ids.rep), "asking for someone else's entries still returns only your own");
    const adminLogs = await listAuditLogsForTenant(admin, {});
    check(adminLogs.some((entry: any) => entry.user?.id === ids.other) && adminLogs.some((entry: any) => entry.user?.id === ids.rep), "an admin sees everyone's entries");
    const someEntry = adminLogs[0].id;
    await rejects(() => updateAuditLogReview(rep, someEntry, { reviewStatus: "RESOLVED" }), "FORBIDDEN", "a non-admin can't review an audit entry");
    await rejects(() => addAuditLogComment(rep, someEntry, "hi"), "FORBIDDEN", "a non-admin can't comment on an audit entry");
    await rejects(() => listAuditLogComments(rep, someEntry), "FORBIDDEN", "a non-admin can't read audit comments");
    await rejects(() => setAuditLogLegalHold(rep, someEntry, true), "FORBIDDEN", "a non-admin can't set legal hold");
    await updateAuditLogReview(admin, someEntry, { reviewStatus: "IN_REVIEW" });
    check((await q(`select "reviewStatus" from "AuditLog" where id = $1`, [someEntry])).rows[0].reviewStatus === "IN_REVIEW", "an admin can review an audit entry");

    // Record history.
    await rejects(() => getGovernanceHistoryForTenant(rep, "LEAD", otherLead.id), "HISTORY_NOT_FOUND", "a rep can't read the history of someone else's lead");
    const history = await getGovernanceHistoryForTenant(rep, "LEAD", repLead.id);
    check(history.length > 0, "a rep can read the history of their own lead");
    check(history.every((item: any) => !item.changes.after || !("email" in item.changes.after)), "a field hidden from the rep stays hidden in the history");
    const adminHistory = await getGovernanceHistoryForTenant(admin, "LEAD", repLead.id);
    check(adminHistory.some((item: any) => item.changes.after?.email === "rep.lead@smoke.invalid"), "an admin still sees the field");
    await rejects(() => getGovernanceHistoryForTenant(rep, "ROLE", repRole), "HISTORY_NOT_FOUND", "settings history is admin-only");

    // Notes.
    await rejects(() => listNotesForTenant(rep, "lead", otherLead.id), "RECORD_NOT_FOUND", "a rep can't read notes on someone else's lead");
    await rejects(() => createNoteForTenant(rep, "lead", otherLead.id, "Sneaky"), "RECORD_NOT_FOUND", "a rep can't add a note to someone else's lead");
    check((await q(`select count(*)::int n from "Note" where "entityId" = $1`, [otherLead.id])).rows[0].n === 0, "no note was written");
    const otherNote = await createNoteForTenant(other, "lead", otherLead.id, "Mine");
    const ownNote = await createNoteForTenant(rep, "lead", repLead.id, "Mine too");
    check((await listNotesForTenant(rep, "lead", repLead.id)).some((note: any) => note.id === ownNote.id), "a rep can read and add notes on their own lead");
    await rejects(() => toggleNotePinForTenant(rep, otherNote.id), "NOTE_NOT_FOUND", "a rep can't pin a note on someone else's lead");
    check((await q(`select "isPinned" from "Note" where id = $1`, [otherNote.id])).rows[0].isPinned === false, "the note isn't pinned");

    // Custom reports.
    const report = await createCustomReportForTenant(other, { name: "Other's report", module: "LEADS", config: {}, chartType: "TABLE" } as any);
    await rejects(() => updateCustomReportForTenant(rep, report.id, { name: "Hijacked", module: "LEADS", config: {} } as any), "FORBIDDEN", "only the owner or an admin can change a report");
    await rejects(() => deleteCustomReportForTenant(rep, report.id), "FORBIDDEN", "only the owner or an admin can delete a report");
    check((await q(`select name from "CustomReport" where id = $1`, [report.id])).rows[0]?.name === "Other's report", "the report is unchanged");
    check((await updateCustomReportForTenant(other, report.id, { name: "Renamed", module: "LEADS", config: {} } as any))?.name === "Renamed", "the owner can change their report");
    await deleteCustomReportForTenant(admin, report.id);
    // Delete archives a report (decision 31): it's kept, marked archived, for 30 days.
    check((await q(`select "deletedAt" is not null as archived from "CustomReport" where id = $1`, [report.id])).rows[0]?.archived === true, "an admin can delete (archive) it");

    // Export templates.
    const template = await createExportTemplateForTenant(other, { name: "Other's template", moduleName: "LEADS", columns: ["name"] });
    await rejects(() => deleteExportTemplateForTenant(rep, template.id), "EXPORT_TEMPLATE_NOT_FOUND", "only the creator or an admin can delete an export template");
    check((await q(`select count(*)::int n from "ExportTemplate" where id = $1`, [template.id])).rows[0].n === 1, "the template still exists");
    await deleteExportTemplateForTenant(other, template.id);
    check((await q(`select "deletedAt" is not null as archived from "ExportTemplate" where id = $1`, [template.id])).rows[0]?.archived === true, "the creator can delete (archive) it");

    // ---- External push and stage history, through the routes themselves (audit Jan 2027, AUTHZ-01, 02, 03) ----
    process.env.JWT_SECRET ||= "access-hardening-smoke-local-signing-value";
    // `add` fills every column that must have a value, so a new column doesn't break this.
    const add = async (table: string, given: Record<string, unknown>): Promise<string> => {
      const known = (await q(`select column_name as n, data_type as t, is_nullable = 'NO' and column_default is null as needed from information_schema.columns where table_schema = 'public' and table_name = $1`, [table])).rows as Array<{ n: string; t: string; needed: boolean }>;
      const row: Record<string, unknown> = {};
      for (const { n, t, needed } of known) if (needed) row[n] = n === "id" ? randomUUID() : t.startsWith("timestamp") ? new Date() : /int|num|double/.test(t) ? 1 : t.startsWith("json") ? "{}" : t === "boolean" ? false : t === "ARRAY" ? [] : "x";
      if (known.some(({ n }) => n === "tenantId")) row.tenantId = tenantId;
      Object.assign(row, given);
      const names = Object.keys(row);
      await q(`insert into "${table}" (${names.map((name) => `"${name}"`).join(", ")}) values (${names.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
      return row.id as string;
    };
    const PHONE = /9000041\d{3}/;
    const phoneOf = (n: number) => `+9190000${41230 + n}`;
    const mailOf = (n: number) => `zqpush${n}@mail.invalid`;
    // Two more people: one who manages integrations, sees only their own records and may not see phones; a partner login.
    const person = async (label: string, permissions: object) => {
      const roleId = await add("Role", { name: `Smoke ${label}`, permissions: JSON.stringify(permissions) });
      return add("User", { email: `access.${label}.${tenantId.slice(0, 6)}@smoke.invalid`, name: `Smoke ${label}`, password: "x", roleId });
    };
    const pusherId = await person("pusher", { recordAccess: "OWN", modules: { integrations: "full" }, fieldPermissions: { leads: { phone: "hidden" } } });
    const partnerId = await person("partner", { isPartnerRole: true, modules: { integrations: "full" } });
    await add("PartnerProfile", { userId: partnerId, legalBusinessName: "Smoke partner" });
    const tokenOf = async (userId: string) => {
      const sid = await add("UserSession", { userId, isImpersonation: false, createdAt: new Date(), lastActiveAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000) });
      return jwt.sign({ sub: userId, sid, tenantId, isPlatformAdmin: false, platformAdminId: null }, process.env.JWT_SECRET!, { expiresIn: "1h" });
    };
    // The admin of this check is an admin by its own say-so above; the routes read the role, so it gets a real one.
    await q(`update "Role" set permissions = $1 where id = $2`, [JSON.stringify({ recordAccess: "ALL", modules: { admin: "full" } }), adminRole]);
    const tokens = { admin: await tokenOf(ids.admin), rep: await tokenOf(ids.rep), pusher: await tokenOf(pusherId), partner: await tokenOf(partnerId) };

    // A lead and an opportunity for each of four owners, each pushed once, each opportunity moved once with a note.
    const objectId = await add("ObjectDefinition", { name: "opportunity", label: "Opportunity" });
    const typeId = await add("OpportunityType", { objectId, name: "Smoke type", isActive: true });
    const stageId = await add("StageDefinition", { opportunityTypeId: typeId, name: "New", order: 1 });
    const integration = await createExternalIntegrationForTenant(admin, {
      name: "Smoke university", endpointUrl: "https://example.invalid/push",
      config: { payloadTemplate: JSON.stringify({ student: "{{lead.name}}", mobile: "{{lead.phone.e164}}", mail: "{{lead.email}}", text: "Call {{lead.phone}}", deal: "{{opportunity.title}}" }) },
    });
    const owners = { rep: ids.rep, other: ids.other, pusher: pusherId, partner: partnerId };
    const leadOf: Record<string, string> = { rep: repLead.id, other: otherLead.id };
    const dealOf: Record<string, string> = {};
    for (const [n, [label, ownerId]] of Object.entries(owners).entries()) {
      leadOf[label] ??= (await createLeadForTenant(admin, { name: `${label} push lead`, email: mailOf(n) })).id;
      await q(`update "Lead" set "ownerId" = $1, phone = $2, email = $3 where id = $4`, [ownerId, phoneOf(n), mailOf(n), leadOf[label]]);
      dealOf[label] = await add("Opportunity", { objectId, title: `Deal of ${label}`, leadId: leadOf[label], ownerId, opportunityTypeId: typeId, stageId });
      await add("OpportunityStageHistory", { opportunityId: dealOf[label], toStageId: stageId, changedById: ids.admin, notes: `Parent is on ${phoneOf(n)} and ${mailOf(n)}`, reason: `Call ${phoneOf(n)}` });
      for (const link of [{ leadId: leadOf[label] }, { opportunityId: dealOf[label], leadId: leadOf[label] }]) {
        await add("ExternalPushAttempt", {
          ...link, integrationId: integration.id, status: "FAILED", responseStatusCode: 422, createdBy: ids.admin, errorMessage: `Refused for ${phoneOf(n)}`,
          requestPayload: JSON.stringify({ method: "POST", url: "https://example.invalid/push", headers: {}, body: { student: `${label} push lead`, mobile: phoneOf(n), mail: mailOf(n), text: `Call ${phoneOf(n)}`, deal: `Deal of ${label}` }, unresolvedTokens: [] }),
          responseBody: JSON.stringify({ error: `Duplicate of ${phoneOf(n)}`, contact: mailOf(n) }),
        });
      }
    }

    const ask = async (who: keyof typeof tokens, handler: (request: Request, context: any) => Promise<Response>, path: string, body?: unknown, params: Record<string, string> = {}) => {
      const request = new Request(`http://localhost:3000/api${path}`, {
        method: body ? "POST" : "GET", headers: { cookie: `token=${tokens[who]}`, authorization: `Bearer ${tokens[who]}`, origin: "http://localhost:3000", ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const response = await handler(request, { params: Promise.resolve(params) });
      const text = await response.text();
      return { status: response.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
    };
    const historyOf = (who: keyof typeof tokens, query: string) => ask(who, pushHistory, `/external-integrations/attempts?${query}`);
    const push = (who: keyof typeof tokens, body: Record<string, unknown>) => ask(who, pushOrPreview, `/external-integrations/${integration.id}/push`, body, { id: integration.id });
    const stagesOf = (who: keyof typeof tokens, id: string) => ask(who, stageHistory, `/opportunities/${id}/history`, undefined, { id });
    const attemptCount = async () => (await q(`select count(*)::int n from "ExternalPushAttempt" where "tenantId" = $1`, [tenantId])).rows[0].n as number;

    // Push history. The admin sees what was sent, or the checks below would prove nothing.
    const adminPushes = await historyOf("admin", `leadId=${leadOf.other}`);
    check(adminPushes.status === 200 && adminPushes.json.length === 2 && PHONE.test(adminPushes.text) && adminPushes.json[0].requestPayload?.body?.mobile, "an admin sees a lead's push history with what was sent");
    for (const query of [`leadId=${leadOf.other}`, `opportunityId=${dealOf.other}`, `leadId=${leadOf.rep}&opportunityId=${dealOf.other}`]) {
      for (const who of ["rep", "pusher", "partner"] as const) {
        const answer = await historyOf(who, query);
        check(answer.status === 200 && answer.text === "[]", `${who} gets no push history for a colleague's record (${query.replace(/=[^&]+/g, "")})`);
      }
    }
    const repOwn = await historyOf("rep", `leadId=${leadOf.rep}`);
    check(repOwn.status === 200 && repOwn.json.length === 2, "a counsellor sees that their own lead was pushed");
    check(repOwn.json.every((row: any) => Object.keys(row).sort().join() === "createdAt,errorMessage,id,integrationName,responseStatusCode,status"), "without the Integrations right only the status line comes back");
    check(!PHONE.test(repOwn.text) && !/zqpush|example\.invalid|requestPayload|responseBody/.test(repOwn.text), "and nothing of what was sent, the answer or the address");
    const pusherOwn = await historyOf("pusher", `leadId=${leadOf.pusher}`);
    check(pusherOwn.status === 200 && pusherOwn.json.length === 2 && pusherOwn.json[0].requestPayload.body.mobile === "[hidden]" && pusherOwn.json[0].requestPayload.body.mail === mailOf(2), "someone who manages integrations sees what was sent, a hidden phone as hidden");
    check(!PHONE.test(pusherOwn.text), "the hidden phone is nowhere in the push history: not in the body, the answer or the error");
    const partnerOwn = await historyOf("partner", `leadId=${leadOf.partner}`);
    check(partnerOwn.status === 200 && partnerOwn.text === "[]", "a partner login gets no push history, even for its own lead");

    // Preview and push.
    const before = await attemptCount();
    const adminPreview = await push("admin", { leadId: leadOf.other, opportunityId: dealOf.other, dryRun: true });
    check(adminPreview.status === 200 && adminPreview.json.body.mobile === phoneOf(1) && adminPreview.json.body.deal === "Deal of other", "an admin previews a push with the record's values");
    for (const body of [{ leadId: leadOf.other }, { opportunityId: dealOf.other }, { leadId: leadOf.pusher, opportunityId: dealOf.other }]) {
      for (const dryRun of [true, false]) {
        const answer = await push("pusher", { ...body, dryRun });
        check(answer.status === 400 && /not found/i.test(answer.text) && !PHONE.test(answer.text) && !/zqpush|Deal of/.test(answer.text), `a colleague's record can't be ${dryRun ? "previewed" : "pushed"} (${Object.keys(body).join("+")}): it reads as not found`);
      }
    }
    const pusherPreview = await push("pusher", { leadId: leadOf.pusher, opportunityId: dealOf.pusher, dryRun: true });
    check(pusherPreview.status === 200 && pusherPreview.json.body.mobile === "[hidden]" && pusherPreview.json.body.text === "[hidden]" && pusherPreview.json.body.mail === mailOf(2), "the preview of one's own record shows a hidden phone as hidden");
    check(!PHONE.test(pusherPreview.text), "the hidden phone is nowhere in the preview");
    for (const who of ["partner", "rep"] as const) {
      const answer = await push(who, { leadId: leadOf[who], dryRun: true });
      check(answer.status === 403 && !PHONE.test(answer.text), `${who === "partner" ? "a partner login" : "a role without the Integrations right"} can't preview or push`);
    }
    check((await attemptCount()) === before, "nothing was sent or saved by any of these");

    // Stage history of an opportunity.
    const adminStages = await stagesOf("admin", dealOf.other);
    check(adminStages.status === 200 && adminStages.json.length === 1 && PHONE.test(adminStages.text), "an admin reads an opportunity's stage history with its notes");
    for (const who of ["rep", "pusher", "partner"] as const) {
      const answer = await stagesOf(who, dealOf.other);
      check(answer.status === 404 && answer.text === "null", `${who} gets 404 for the stage history of a colleague's opportunity`);
    }
    const repStages = await stagesOf("rep", dealOf.rep);
    check(repStages.status === 200 && repStages.json.length === 1 && repStages.json[0].notes.includes("[email hidden]") && !/zqpush/.test(repStages.text), "one's own opportunity: the history comes, a hidden email taken out of its notes");
    const pusherStages = await stagesOf("pusher", dealOf.pusher);
    check(pusherStages.status === 200 && pusherStages.json.length === 1 && !PHONE.test(pusherStages.text) && pusherStages.json[0].reason === "Call [number hidden]", "a hidden phone is taken out of the notes and the reason");
    const partnerStages = await stagesOf("partner", dealOf.partner);
    check(partnerStages.status === 200 && partnerStages.json.length === 1, "a partner login still reads the history of its own opportunity, as on its page");

    console.log(`access-hardening-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
