/**
 * Local-only real-database check that a case says of each comment whether it was sent (owner, 27 Dec 2026):
 * a typed comment, a macro's message (waiting, sent, for approval), the requester's own message, an internal note.
 * Nothing is sent. Temporary workspace, removed afterwards. Run: npx tsx scripts/case-comment-delivery-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { applyCaseMacro, createCaseMacroForTenant } from "../src/lib/repositories/case-macros-postgres";
import { captureInboundCaseMessage } from "../src/lib/repositories/case-inbound-postgres";
import { addCommentToCase, getCaseForTenant } from "../src/lib/repositories/cases-postgres";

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
      await addCommentToCase(admin, caseId, { body: "Told by phone", isInternal: false });
      equal(!!(await getCaseForTenant(admin, caseId)).firstRespondedAt, true, "a saved comment counts as the first reply");
      equal(((await mail("Any news?")) as any).caseId, caseId, "the next one joins it");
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
