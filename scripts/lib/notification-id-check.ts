// Only invoked by the existing disposable-database harness, after its context guards pass.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { subscribeToNotifications } from "../../src/lib/server/realtime-notifications";
import { readNotificationBatch, readUnreadNotificationSnapshot } from "../../src/lib/server/notification-reader";
import { RECORD_INVALIDATION_CHANNEL } from "../../src/lib/server/realtime-record-refs";

type FixtureUser = { id: string; tenantId: string };
async function waitFor(check: () => boolean | Promise<boolean>, label: string) {
  const until = Date.now() + 6000;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Notification fixture timeout: ${label}`);
}

export async function checkNotificationIds(input: { target: Client; runtimeUrl: URL; runtimeRole: string; a: FixtureUser; b: FixtureUser }) {
  const { target, runtimeRole, a, b } = input;
  const database = (await target.query<{ name: string }>('select current_database() as name')).rows[0].name;
  assert.match(database, /^comm_p0_check_[a-f0-9]+$/);
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  await target.query(`grant select on "Notification", "User", "Tenant" to "${runtimeRole}"`);
  const aMessages: { id?: string; title?: string }[] = [];
  const bMessages: { id?: string }[] = [];
  let resyncs = 0;
  const stops: (() => void)[] = [];
  const wire: Record<string, unknown>[] = [];
  const listener = new Client({ connectionString: input.runtimeUrl.toString() });
  const aScope = { userId: a.id, tenantId: a.tenantId };
  const bScope = { userId: b.id, tenantId: b.tenantId };
  const insert = async (user: FixtureUser, title: string) => {
    const id = randomUUID();
    await target.query('insert into "Notification" (id,"tenantId","userId",title,message,data) values ($1,$2,$3,$4,\'Private fixture body\',\'{}\')', [id, user.tenantId, user.id, title]);
    return id;
  };
  try {
    await listener.connect();
    listener.on("notification", event => { if (event.channel === "crm_notifications" && event.payload) wire.push(JSON.parse(event.payload)); });
    await listener.query('listen crm_notifications');
    stops.push(await subscribeToNotifications({ ...aScope, send: payload => aMessages.push(payload as { id?: string }), onResync: () => { resyncs++; } }));
    stops.push(await subscribeToNotifications({ ...bScope, send: payload => bMessages.push(payload as { id?: string }), onResync: () => { resyncs++; } }));
    // Reader-first compatibility: unchanged historical trigger still publishes full payloads.
    const legacy = await insert(a, "Legacy saved title");
    await waitFor(() => aMessages.some(row => row.id === legacy), "legacy reader compatibility");
    assert.equal(aMessages.find(row => row.id === legacy)?.title, "Legacy saved title");
    assert.ok(wire.some(row => row.id === legacy && row.message === "Private fixture body"));
    assert.equal(bMessages.length, 0);

    // The actual phase-two activation SQL is applied ONLY to this generated fixture database.
    await target.query(readFileSync("deploy/vps/sql/notifications-id-payload.sql", "utf8"));
    const minimal = await insert(a, "ID-only saved title");
    const foreign = await insert(b, "Foreign saved title");
    await waitFor(() => aMessages.some(row => row.id === minimal) && bMessages.some(row => row.id === foreign), "ID-only authorized fanout");
    const payload = wire.find(row => row.id === minimal);
    assert.ok(payload);
    assert.deepEqual(Object.keys(payload), ["id"]);
    assert.equal(aMessages.some(row => row.id === foreign), false);
    assert.deepEqual(await readNotificationBatch(aScope, [foreign]), []);
    assert.deepEqual(await readNotificationBatch({ userId: a.id, tenantId: b.tenantId }, [minimal]), []);
    assert.deepEqual(await readNotificationBatch({ userId: a.id, tenantId: null }, [minimal]), []);
    const snapshot = await readUnreadNotificationSnapshot(aScope);
    assert.ok(snapshot.some(row => row.id === minimal));
    assert.ok(snapshot.every(row => !Object.hasOwn(row, "userId") && !Object.hasOwn(row, "tenantId")));

    const count = aMessages.length;
    await target.query('select pg_notify(\'crm_notifications\',$1)', [JSON.stringify({ id: randomUUID(), userId: a.id, tenantId: a.tenantId, title: "Forged content", message: "Forged content" })]);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(aMessages.length, count);

    await target.query('update "User" set status=\'INACTIVE\' where id=$1', [a.id]);
    const inactive = await insert(a, "Do not deliver while inactive");
    await waitFor(() => wire.some(row => row.id === inactive), "inactive fixture signal");
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(await readNotificationBatch(aScope, [inactive]), []);
    assert.equal(aMessages.some(row => row.id === inactive), false);
    await target.query('update "User" set status=\'ACTIVE\' where id=$1', [a.id]);

    // Explicit owner-pool mode remains tenant/user filtered too.
    const oldFlag = process.env.ENFORCE_TENANT_RLS;
    try {
      process.env.ENFORCE_TENANT_RLS = "false";
      assert.deepEqual(await readNotificationBatch(aScope, [foreign]), []);
      assert.equal((await readNotificationBatch(aScope, [minimal])).length, 1);
    } finally { process.env.ENFORCE_TENANT_RLS = oldFlag; }

    await target.query('update "Tenant" set status=\'SUSPENDED\' where id=$1', [a.tenantId]);
    assert.deepEqual(await readNotificationBatch(aScope, [minimal]), []);
    await target.query('update "Tenant" set status=\'ACTIVE\' where id=$1', [a.tenantId]);
    await target.query('update "Notification" set "isRead"=true where id=$1', [minimal]);
    assert.deepEqual(await readNotificationBatch(aScope, [minimal]), []);
    await target.query('update "Notification" set "isRead"=false where id=$1', [minimal]);
    await target.query('delete from "Notification" where id=$1', [foreign]);
    assert.deepEqual(await readNotificationBatch(bScope, [foreign]), []);

    // Null-tenant platform notifications remain private and readable only via platform scope.
    const platformUser = randomUUID();
    const platformRole = randomUUID();
    await target.query('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,null,\'Fixture platform role\',\'{}\',now())', [platformRole]);
    await target.query('insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,null,$2,\'Fixture platform user\',\'not-a-login-password\',$3,now())', [platformUser, `${platformUser}@example.invalid`, platformRole]);
    await target.query('insert into "PlatformAdmin" (id,"userId",permissions,"updatedAt") values ($1,$2,\'{}\',now())', [randomUUID(), platformUser]);
    const platformNotification = randomUUID();
    await target.query('insert into "Notification" (id,"userId",title,message) values ($1,$2,\'Platform fixture\',\'Private platform fixture\')', [platformNotification, platformUser]);
    assert.deepEqual(await readNotificationBatch({ userId: platformUser, tenantId: null }, [platformNotification]), []);
    assert.equal((await readNotificationBatch({ userId: platformUser, tenantId: null, isPlatformAdmin: true }, [platformNotification])).length, 1);
    assert.deepEqual(await readNotificationBatch(aScope, [platformNotification]), []);
    await target.query('update "PlatformAdmin" set "isActive"=false where "userId"=$1', [platformUser]);
    assert.deepEqual(await readNotificationBatch({ userId: platformUser, tenantId: null, isPlatformAdmin: true }, [platformNotification]), []);

    // Final gate 2026-12-15: the shared listener also LISTENs on the record-invalidation channel (WP-L), so
    // its last query is either LISTEN.
    const currentPid = async () => (await target.query<{ pid: number }>(`select pid from pg_stat_activity where datname=current_database() and usename=current_user and query in ('listen crm_notifications', 'listen ${RECORD_INVALIDATION_CHANNEL}') order by pid limit 1`)).rows[0]?.pid;
    const oldPid = await currentPid();
    assert.ok(oldPid);
    // The PID is discovered only in the generated database and belongs to this test's listener.
    await target.query('select pg_terminate_backend($1)', [oldPid]);
    await waitFor(async () => { const pid = await currentPid(); return !!pid && pid !== oldPid; }, "automatic shared listener reconnect");
    assert.ok(resyncs >= 2);
    const recovered = await insert(a, "Recovered saved title");
    await waitFor(() => aMessages.some(row => row.id === recovered), "delivery after reconnect");
    console.log("PASS: real PostgreSQL legacy-reader compatibility, ID-only activation SQL, raw-channel privacy, authorized tenant/platform reads, forged/nonexistent/deleted IDs, read/inactive-user/suspended-tenant/revoked-admin denial, owner-mode scope and automatic reconnect.");
  } finally {
    stops.forEach(stop => stop());
    await listener.end();
  }
}
