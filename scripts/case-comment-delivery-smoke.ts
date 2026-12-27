/**
 * Local-only real-database check that a case says of each comment whether it was sent (owner, 27 Dec 2026):
 * a typed comment, a macro's message (waiting, sent, for approval), the requester's own message, an internal note.
 * Also: only a colleague's comment is the first reply; reopening a case clears its solved time; and the message
 * history leaves out the messages of a lead the reader can't open. Nothing is sent. Temporary workspace, removed afterwards. Run: npx tsx scripts/case-comment-delivery-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { applyCaseMacro, createCaseMacroForTenant } from "../src/lib/repositories/case-macros-postgres";
import { captureInboundCaseMessage } from "../src/lib/repositories/case-inbound-postgres";
import { addCommentToCase, getCaseCommunicationHistoryForTenant, getCaseForTenant, updateCaseForTenant } from "../src/lib/repositories/cases-postgres";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  // The workspace is set up by the platform; the checks themselves run as its people, also with row security on.
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const { tenantId, userId } = await createTenantWithAdmin({ name: `Case comments smoke ${randomUUID().slice(0, 8)}`, adminName: "Smoke Admin", adminEmail: `ccd.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: "Smoke-Pass-2026!" });
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  try {
    const admin: any = await runWithTenantContext({ tenantId, userId, roleId: null }, () => getCurrentUserById(userId));
    await runWithTenantContext({ tenantId, userId, roleId: admin.roleId ?? null }, async () => {
      // A case that came in by email, and the requester's next message in it.
      const mail = (body: string) => captureInboundCaseMessage(tenantId, { channel: "EMAIL", fromAddress: "demo.student1@example.com", toAddress: null, subject: "Fee receipt", body, providerMessageId: randomUUID() } as any);
      const first: any = await mail("Please send my receipt");
      equal(first.status, "ROUTED", "the message makes a case");
      const caseId = first.caseId as string;
      await addCommentToCase(admin, caseId, { body: "Looking into it", isInternal: true });
      equal((await getCaseForTenant(admin, caseId)).firstRespondedAt, null, "an internal note isn't the first reply");
      equal(((await mail("Any news?")) as any).caseId, caseId, "the requester's next message joins the case");
      equal((await getCaseForTenant(admin, caseId)).firstRespondedAt, null, "and isn't our first reply");
      await addCommentToCase(admin, caseId, { body: "Told by phone", isInternal: false });
      equal(!!(await getCaseForTenant(admin, caseId)).firstRespondedAt, true, "a saved comment counts as the first reply");
      const macro: any = await createCaseMacroForTenant(admin, { name: "Receipt", bodyTemplate: "Here is your receipt", channel: "EMAIL", isInternalNote: false });
      const asked: any = await createCaseMacroForTenant(admin, { name: "Asked", bodyTemplate: "Needs a yes", channel: "EMAIL", isInternalNote: false, requiresApprovalForExternalReply: true });
      await applyCaseMacro(admin, caseId, macro.id);
      await applyCaseMacro(admin, caseId, asked.id);
      await addCommentToCase(admin, caseId, { body: "Typed after it", isInternal: false });

      const told = async () => Object.fromEntries((await getCaseForTenant(admin, caseId)).comments.map((comment: any) => [comment.body, comment.delivery]));
      const outbox = (await q(`select status from "CommunicationOutbox" where "tenantId" = $1 and "sourceType" = 'CASE_MACRO'`, [tenantId])).rows;
      equal(outbox.length, 1, "one message was made, by the macro that needs no approval");
      const expected = { "Looking into it": null, "Told by phone": "NOT_SENT", "Any news?": "RECEIVED", "Here is your receipt": outbox[0].status === "QUEUED" ? "WAITING" : "SEND_FAILED", "Needs a yes": "WAITING_APPROVAL", "Typed after it": "NOT_SENT" };
      equal(await told(), expected, "each comment says what happened to it");
      await q(`update "CommunicationOutbox" set status = 'SENT' where "tenantId" = $1`, [tenantId]);
      await q(`update "PrivilegedActionRequest" set status = 'REJECTED' where "tenantId" = $1`, [tenantId]);
      equal(await told(), { ...expected, "Here is your receipt": "SENT", "Needs a yes": "REFUSED" }, "and follows the message and the approval");

      // Reopened: no longer solved, and solved again later at a new time.
      const statuses = (await q(`select id, "isClosedStatus" as closed from "CaseStatus" where "tenantId" = $1 order by "order"`, [tenantId])).rows;
      const [open, closed] = [statuses.find((row) => !row.closed)!.id, statuses.find((row) => row.closed)!.id];
      const solved = await updateCaseForTenant(admin, caseId, { statusId: closed });
      const reopened = await updateCaseForTenant(admin, caseId, { statusId: open });
      equal([!!solved.resolvedAt, reopened.resolvedAt, reopened.closedAt, reopened.reopenedCount], [true, null, null, 1], "reopening clears the solved time");
      equal(new Date((await updateCaseForTenant(admin, caseId, { statusId: closed })).resolvedAt) > new Date(solved.resolvedAt), true, "and it is solved anew");

      // The case belongs to someone who can't open its lead.
      const [leadId, roleId, agentId] = [randomUUID(), randomUUID(), randomUUID()];
      const objectId = (await q(`select id from "ObjectDefinition" where "tenantId" = $1 and name = 'lead'`, [tenantId])).rows[0].id;
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", "updatedAt") values ($1, $2, $3, 'Smoke lead', 'NEW', $4, now())`, [leadId, tenantId, objectId, userId]);
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke desk', $3, now())`, [roleId, tenantId, { recordAccess: "OWN" }]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke agent', 'x', $4, now())`, [agentId, tenantId, `ccd.${agentId.slice(0, 8)}@smoke.invalid`, roleId]);
      await q(`update "Case" set "relatedLeadId" = $2, "ownerId" = $3 where id = $1`, [caseId, leadId, agentId]);
      const outboxId = randomUUID();
      await q(`insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, subject, body, status, "entityType", "entityId", "updatedAt") values ($1, $2, 'EMAIL', 'demo.student1@example.com', 'About the lead', 'x', 'SENT', 'LEAD', $3, now())`, [outboxId, tenantId, leadId]);
      await q(`insert into "CommunicationDeliveryEvent" (id, "tenantId", "outboxId", channel, "eventType", "entityType", "entityId", "occurredAt") values ($1, $2, $3, 'EMAIL', 'DELIVERED', 'LEAD', $4, now())`, [randomUUID(), tenantId, outboxId, leadId]);
      await q(`insert into "CommunicationConsent" (id, "tenantId", channel, status, "entityType", "entityId", "updatedAt") values ($1, $2, 'EMAIL', 'OPTED_IN', 'LEAD', $3, now())`, [randomUUID(), tenantId, leadId]);
      const seen = async (user: any) => {
        const history: any = await getCaseCommunicationHistoryForTenant(user, caseId);
        return [history.events.length, history.outbox.some((row: any) => row.subject === "About the lead"), history.outbox.length > 0, history.consent.length, history.leftOut];
      };
      const agent: any = await getCurrentUserById(agentId);
      equal(await seen(admin), [1, true, true, 1, false], "someone who can open the lead sees its messages");
      equal(await seen(agent), [0, false, true, 0, true], "the case's owner who can't open the lead sees the case's messages, not the lead's");
      await q(`update "Lead" set "ownerId" = $2 where id = $1`, [leadId, agentId]);
      equal(await seen(agent), [1, true, true, 1, false], "once the lead is theirs, they do");
    });
    console.log(`case-comment-delivery-smoke: ${checks} checks passed`);
  } finally {
    const { Client } = require("pg");
    const direct = new Client({ connectionString: d.directDatabaseUrl() });
    await direct.connect();
    const tables = (await direct.query(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row: any) => row.table_name as string);
    for (const table of ["UserSession", "PasswordHistory"]) await direct.query(`delete from "${table}" where "userId" in (select id from "User" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    for (let pass = 0; pass < 8; pass++) for (const table of tables) await direct.query(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await direct.query(`delete from "Tenant" where id = $1`, [tenantId]);
    await direct.end();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
