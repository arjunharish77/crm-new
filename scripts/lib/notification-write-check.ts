// Existing disposable P0 harness only. No real tenant data, provider calls or grant rollout.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { withTransaction } from "../../src/lib/db/transaction";
import { createUserNotification, createUserNotificationForActor, createPlatformAdminNotification } from "../../src/lib/server/notifications";
import { writeAuditRow } from "../../src/lib/server/audit-write";

type Subject = { id: string; tenantId: string };
export async function checkNotificationWrites({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query<{ db: string }>("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  await target.query(`grant select,update on "User" to "${runtimeRole}"`);
  await target.query(`grant select,insert,delete on "Notification","AuditLog" to "${runtimeRole}"`);
  // Prove new paths do not need a global-recipient table grant on the tenant runtime role.
  await target.query(`revoke all on "PlatformAdmin" from "${runtimeRole}"`);
  const scoped = <T>(subject: Subject | null, work: () => Promise<T>) => runWithTenantContext({ tenantId: subject?.tenantId ?? null, userId: subject?.id ?? null, roleId: null }, work);
  const tag = randomUUID();
  const notice = (tenantId: string | null, userId: string, category?: "TASKS" | "SECURITY") => ({ tenantId, userId, title: tag, message: "Generated fixture", category });
  const audit = { action: "P0_FIXTURE", entityType: "USER", entityId: tag, extraMetadata: { fixture: tag } };
  const count = async (table: "Notification" | "AuditLog") => Number((await target.query<{ n: string }>(`select count(*) as n from "${table}" where ${table === "Notification" ? 'title=$1' : '"entityId"=$1'}`, [tag])).rows[0].n);
  const platformId = randomUUID(), platformRole = randomUUID(), membership = randomUUID();
  const preferences = (await target.query('select preferences,status from "User" where id=$1', [a.id])).rows[0];
  const oldFlag = process.env.ENFORCE_TENANT_RLS;
  try {
    await target.query('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,null,\'Fixture platform role\',\'{}\',now())', [platformRole]);
    await target.query('insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,null,$2,\'Fixture platform\',\'not-a-password\',$3,now())', [platformId, `${platformId}@test.invalid`, platformRole]);
    await target.query('insert into "PlatformAdmin" (id,"userId",permissions,"updatedAt") values ($1,$2,\'{}\',now())', [membership, platformId]);
    process.env.ENFORCE_TENANT_RLS = "true";
    await assert.rejects(scoped(null, () => createUserNotification(notice(a.tenantId, a.id))), /TENANT_CONTEXT_REQUIRED/);
    await scoped(null, () => createUserNotificationForActor(a, notice(a.tenantId, a.id)));
    assert.equal(await count("Notification"), 1);
    await scoped(a, () => createUserNotification(notice(a.tenantId, b.id, "SECURITY")));
    assert.equal(await count("Notification"), 1, "Foreign recipient must not receive a row under tenant A");
    await assert.rejects(scoped(a, () => createUserNotification(notice(b.tenantId, b.id))), /FORBIDDEN/);
    await target.query('update "User" set preferences=\'{"notifications":{"mutedCategories":["TASKS","SECURITY"]}}\' where id=$1', [a.id]);
    await scoped(a, () => createUserNotification(notice(a.tenantId, a.id, "TASKS")));
    assert.equal(await count("Notification"), 1, "Muted category suppressed");
    await scoped(a, () => createUserNotification(notice(a.tenantId, a.id, "SECURITY")));
    await scoped(a, () => createUserNotification(notice(a.tenantId, a.id)));
    assert.equal(await count("Notification"), 3, "Security and uncategorized notices still delivered");
    await target.query('update "User" set status=\'INACTIVE\' where id=$1', [a.id]);
    await scoped(a, () => createUserNotification(notice(a.tenantId, a.id, "SECURITY")));
    assert.equal(await count("Notification"), 3, "Security never bypasses inactive recipient checks");
    await target.query('update "User" set status=\'ACTIVE\',"deletedAt"=now() where id=$1', [a.id]);
    await scoped(a, () => createUserNotification(notice(a.tenantId, a.id, "SECURITY")));
    assert.equal(await count("Notification"), 3, "Deleted recipients cannot receive even security notices");
    await target.query('update "User" set "deletedAt"=null where id=$1', [a.id]);
    await scoped(null, () => createPlatformAdminNotification(notice(null, platformId)));
    await scoped(a, () => createPlatformAdminNotification(notice(null, b.id)));
    assert.equal(await count("Notification"), 4, "Platform destination accepts only null-tenant active platform users");
    await assert.rejects(scoped(null, () => withTransaction(a, tx => createPlatformAdminNotification(notice(null, platformId), tx))),
      (error: unknown) => (error as { code?: string }).code === "42501");
    assert.equal(await count("Notification"), 4, "Restricted tenant client cannot escape to owner pool for platform destination");
    await target.query('update "PlatformAdmin" set "isActive"=false where id=$1', [membership]);
    await createPlatformAdminNotification(notice(null, platformId));
    assert.equal(await count("Notification"), 4);
    await target.query('update "PlatformAdmin" set "isActive"=true where id=$1', [membership]);
    const source = { ...a, changeSource: { kind: "SYSTEM" as const, label: "Generated fixture job" } };
    await scoped(null, () => writeAuditRow(source, audit));
    assert.equal(await count("AuditLog"), 1, "Resolved real actor supports standalone headless tenant audit");
    await assert.rejects(scoped(null, () => writeAuditRow({ ...a, id: b.id }, audit)), /AUDIT_ACTOR_SCOPE_INVALID/);
    await assert.rejects(scoped(null, () => writeAuditRow({ ...a, id: "system" }, audit)), /AUDIT_ACTOR_SCOPE_INVALID/);
    await assert.rejects(scoped(a, () => writeAuditRow(b, audit)), /FORBIDDEN/);
    await scoped(null, () => writeAuditRow({ id: platformId, tenantId: b.tenantId, isPlatformAdmin: true }, audit));
    assert.equal(await count("AuditLog"), 2, "Platform audit retains real actor with target tenant");
    await assert.rejects(writeAuditRow({ ...a, isPlatformAdmin: true }, audit), /FORBIDDEN/);
    await target.query('update "PlatformAdmin" set "isActive"=false where id=$1', [membership]);
    await assert.rejects(writeAuditRow({ id: platformId, tenantId: b.tenantId, isPlatformAdmin: true }, audit), /FORBIDDEN/);
    await target.query('update "PlatformAdmin" set "isActive"=true where id=$1', [membership]);
    // A single transaction/connection carries record + notification + audit and all roll back.
    await assert.rejects(scoped(null, () => withTransaction(a, async tx => {
      await tx.query('update "User" set name=$2 where id=$1', [a.id, tag]);
      await createUserNotification(notice(a.tenantId, a.id, "SECURITY"), tx);
      await writeAuditRow(source, audit, tx);
      throw new Error("injected rollback");
    })), /injected rollback/);
    assert.equal(await count("Notification"), 4);
    assert.equal(await count("AuditLog"), 2);
    assert.notEqual((await target.query('select name from "User" where id=$1', [a.id])).rows[0].name, tag);
    await scoped(null, () => withTransaction(a, async tx => {
      await createUserNotification(notice(b.tenantId, b.id), tx);
      await assert.rejects(writeAuditRow(b, audit, tx), /AUDIT_ACTOR_SCOPE_INVALID/);
    }));
    assert.equal(await count("Notification"), 4);
    await scoped(null, () => withTransaction(a, async tx => {
      await createUserNotification(notice(a.tenantId, a.id, "SECURITY"), tx);
      await writeAuditRow(source, audit, tx);
    }));
    assert.equal(await count("Notification"), 5);
    assert.equal(await count("AuditLog"), 3);
    // Same explicit recipient/actor predicates protect the legacy owner pool as well.
    process.env.ENFORCE_TENANT_RLS = "false";
    await scoped(null, () => createUserNotification(notice(a.tenantId, b.id)));
    await assert.rejects(scoped(null, () => writeAuditRow({ ...a, id: b.id }, audit)), /AUDIT_ACTOR_SCOPE_INVALID/);
    await scoped(null, () => withTransaction(a, async tx => {
      await createUserNotification(notice(b.tenantId, b.id), tx);
      await assert.rejects(writeAuditRow(b, audit, tx), /AUDIT_ACTOR_SCOPE_INVALID/);
    }));
    assert.equal(await count("Notification"), 5);
    assert.equal(await count("AuditLog"), 3);
    // Both legacy owner connections are held simultaneously. Platform membership checks must
    // reuse each client, rather than requesting a third owner connection and deadlocking.
    let ready = 0;
    let release!: () => void;
    const bothClientsHeld = new Promise<void>(resolve => { release = resolve; });
    await scoped(null, () => Promise.all([a, b].map(subject => withTransaction(subject, async tx => {
      if (++ready === 2) release();
      await bothClientsHeld;
      return writeAuditRow({ id: platformId, tenantId: subject.tenantId, isPlatformAdmin: true }, audit, tx);
    }))));
    assert.equal(await count("AuditLog"), 5, "Concurrent owner platform audits finish on a two-connection pool");
    console.log("PASS: B04 writer foundation — resolved headless actor, recipient ownership/preferences/SECURITY, platform membership, same-client commit/rollback, foreign-client denial and owner-mode predicates. No caller-wide atomicity or production signoff.");
  } finally {
    process.env.ENFORCE_TENANT_RLS = oldFlag;
    await target.query('delete from "Notification" where title=$1', [tag]);
    await target.query('delete from "AuditLog" where "entityId"=$1', [tag]);
    await target.query('update "User" set preferences=$2,status=$3 where id=$1', [a.id, preferences.preferences, preferences.status]);
    await target.query('update "User" set "deletedAt"=null where id=$1', [a.id]);
    await target.query('delete from "PlatformAdmin" where id=$1', [membership]);
    await target.query('delete from "User" where id=$1', [platformId]);
    await target.query('delete from "Role" where id=$1', [platformRole]);
  }
}
