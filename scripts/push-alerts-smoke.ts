/**
 * Local-only real-database check of the alerts on phones and in browsers (docs/crm/FIRST_CONTACT_PLAN.md, decision 10): one key pair
 * for the installation, only the person's own devices, what a push service's answers do, muted categories, no message text, switched-off
 * people and closed workspaces, signing out, and the workspaces kept apart. The push services are a stand-in. Temporary tenants.
 * Run: tsx scripts/push-alerts-smoke.ts
 */
import { createRequire } from "module";
import { createDecipheriv, createECDH, hkdfSync, randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { withTransaction } from "../src/lib/db/transaction";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import { signAuthToken } from "../src/lib/server/auth";
import { createUserNotification } from "../src/lib/server/notifications";
import { forgetPushKeyForTests, pushKey } from "../src/lib/server/push/key";
import { sendPush, setPushHttpForTests } from "../src/lib/server/push/send";
import { createUserSession, revokeAllOtherSessions, revokeAllSessionsForUser, revokeSessionAsAdmin } from "../src/lib/server/sessions";
import * as alertsRoute from "../src/app/api/account/alerts/route";
import * as devicesRoute from "../src/app/api/account/alerts/devices/route";
import * as deviceRoute from "../src/app/api/account/alerts/devices/[id]/route";
import * as testRoute from "../src/app/api/account/alerts/test/route";
import * as logoutRoute from "../src/app/api/auth/logout/route";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
process.env.APP_URL ||= "http://localhost:3000";

type Sent = { endpoint: string; headers: Record<string, string>; message: any };
/** A browser: its keys, and what it reads of what is sent to it. */
function browser(service = "https://fcm.googleapis.com/fcm/send/") {
  const own = createECDH("prime256v1"), p256dh = own.generateKeys(), auth = randomBytes(16);
  const endpoint = `${service}${randomUUID()}`;
  const derive = (key: Buffer, salt: Buffer, info: Buffer, size: number) => Buffer.from(hkdfSync("sha256", key, salt, info, size));
  return {
    endpoint, subscription: { endpoint, keys: { p256dh: p256dh.toString("base64url"), auth: auth.toString("base64url") } },
    read(sent: Buffer) {
      const salt = sent.subarray(0, 16), sender = sent.subarray(21, 86), body = sent.subarray(86);
      const first = derive(own.computeSecret(sender), auth, Buffer.concat([Buffer.from("WebPush: info\0"), p256dh, sender]), 32);
      const open = createDecipheriv("aes-128-gcm", derive(first, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16), derive(first, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
      open.setAuthTag(body.subarray(-16));
      return JSON.parse(Buffer.concat([open.update(body.subarray(0, -16)), open.final()]).subarray(0, -1).toString("utf8"));
    },
  };
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (a: unknown, b: unknown, label: string) => { assert.deepEqual(a, b, label); checks++; };
  const tenants = [randomUUID(), randomUUID()], [tenantId, otherId] = tenants;
  const keyBefore = (await q(`select * from "PushKey"`))[0];

  // The push services: what they were sent, and what they answer.
  const browsers = new Map<string, ReturnType<typeof browser>>(), sent: Sent[] = [];
  let answer: number | "DOWN" = 201;
  setPushHttpForTests(async (url, init, options) => {
    assert.ok(init.method === "POST" && options.timeoutMs === 5000 && init.body.byteLength <= 4096);
    if (answer === "DOWN") throw new Error("no connection");
    sent.push({ endpoint: url, headers: init.headers, message: browsers.get(url)!.read(Buffer.from(init.body)) });
    return { status: answer, ok: answer < 300 };
  });
  const newBrowser = (service?: string) => { const made = browser(service); browsers.set(made.endpoint, made); return made; };
  const taken = () => sent.splice(0).map((item) => item.endpoint).sort();
  /** Alerts that aren't waited for: until the wanted number is there, or nothing more comes. */
  const settled = async (wanted: number) => { for (let at = 0; at < 40 && sent.length < wanted; at += 1) await new Promise((resolve) => setTimeout(resolve, 50)); if (!wanted) await new Promise((resolve) => setTimeout(resolve, 400)); return sent.length; };
  const devices = (userId: string) => q(`select * from "PushDevice" where "userId" = $1 order by "createdAt"`, [userId]);

  try {
    for (const id of tenants) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Alerts check', now())`, [id]);
    const role = async (tenant: string) => { const id = randomUUID(); await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Counsellor', $3, now())`, [id, tenant, { recordAccess: "OWN", modules: { leads: "write" } }]); return id; };
    const roles = { [tenantId]: await role(tenantId), [otherId]: await role(otherId) };
    const person = async (tenant: string, label: string) => { const id = randomUUID(); await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', now())`, [id, tenant, `${id}@example.test`, label, roles[tenant]]); return { id, tenantId: tenant }; };
    const one = await person(tenantId, "One"), two = await person(tenantId, "Two"), stranger = await person(otherId, "Stranger");
    type Who = typeof one;
    /** Signed in, as in the app: a session and its token. */
    const signIn = async (who: Who, more: Record<string, unknown> = {}) => {
      const session = await createUserSession({ userId: who.id, tenantId: who.tenantId });
      return { ...who, sessionId: session.id, token: await signAuthToken({ sub: who.id, email: "x@example.test", tenantId: who.tenantId, sid: session.id, ...more }) };
    };
    type Signed = Awaited<ReturnType<typeof signIn>>;
    const ask = async (route: (request: Request, context: any) => Promise<Response>, by: Signed, method: string, body?: unknown, id = "") => {
      const response = await runInWorkspace(by.tenantId, () => route(new Request("http://localhost:3000/api/account/alerts", { method, headers: { authorization: `Bearer ${by.token}`, "user-agent": "Mozilla/5.0 (Linux; Android 15) Chrome/140.0" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), { params: Promise.resolve({ id }) }));
      const text = await response.text();
      return { status: response.status, text, json: JSON.parse(text) };
    };
    const turnOn = async (by: Signed, kinds: string[], at = newBrowser()) => { const got = await ask(devicesRoute.POST, by, "POST", { subscription: at.subscription, kinds }); assert.equal(got.status, 200, got.text); return { id: got.json.id as string, at }; };
    const first = { kind: "FIRST_CALL" as const, title: "New lead to call", link: "/dashboard/call-center?tab=new", tag: "first-call:1" };

    // One key pair, also when two processes start at the same moment; the private half is sealed.
    await q(`delete from "PushKey"`);
    forgetPushKeyForTests();
    const oneStart = pushKey(); forgetPushKeyForTests(); const otherStart = pushKey();
    const [a, b] = await Promise.all([oneStart, otherStart]);
    same([a.publicKey, (await q(`select "publicKey" from "PushKey"`)).map((row) => row.publicKey)], [b.publicKey, [a.publicKey]], "two that start together have one key pair");
    const raw = JSON.stringify(await q(`select * from "PushKey"`)), secret = a.privateKey.export({ format: "jwk" }).d!;
    check(!raw.includes(secret) && raw.includes("__enc"), "the private half is sealed");

    // Switching on: what is kept, and what is answered.
    const signedOne = await signIn(one), phone = await turnOn(signedOne, ["FIRST_CALL", "BOOKING"]);
    const list = await ask(alertsRoute.GET, signedOne, "GET");
    same([list.json.publicKey, list.json.devices.map((row: any) => [row.id, row.name, row.kinds])], [a.publicKey, [[phone.id, "Chrome on Android", ["FIRST_CALL", "BOOKING"]]]], "the person sees their device");
    const everything = list.text + JSON.stringify(await devices(one.id)) + JSON.stringify(await q(`select * from "AuditLog" where "tenantId" = $1`, [tenantId]));
    check(![phone.at.endpoint, phone.at.subscription.keys.p256dh, phone.at.subscription.keys.auth, secret].some((value) => everything.includes(value)), "its address and keys are nowhere to be read");
    check((await q(`select 1 from "AuditLog" where "tenantId" = $1 and "entityType" = 'ALERT_DEVICE' and action = 'CREATE'`, [tenantId])).length === 1, "it is in the history");
    same((await ask(devicesRoute.POST, signedOne, "POST", { subscription: { ...phone.at.subscription, endpoint: "https://push.example.test/x" }, kinds: ["OTHER"] })).status, 400, "an address that is no push service's is refused");
    same((await ask(devicesRoute.POST, signedOne, "POST", { subscription: phone.at.subscription, kinds: [] })).status, 400, "so is no kind at all");

    // Only the person's own devices, only the chosen kinds.
    const laptop = await turnOn(signedOne, ["OTHER"], newBrowser("https://updates.push.services.mozilla.com/wpush/v2/")), signedTwo = await signIn(two), twos = await turnOn(signedTwo, ["FIRST_CALL"]);
    const signedStranger = await signIn(stranger), strangers = await turnOn(signedStranger, ["FIRST_CALL", "BOOKING", "OTHER"]);
    same([await sendPush(tenantId, one.id, first), sent[0].message], [1, { kind: "FIRST_CALL", title: "New lead to call", link: first.link, tag: first.tag }], "a new lead goes to the device that wants it");
    const { headers } = sent[0];
    check(headers.TTL === "120" && headers.Urgency === "high" && /^[A-Za-z0-9_-]{32}$/.test(headers.Topic) && headers["Content-Encoding"] === "aes128gcm" && /^vapid t=[^,]+, k=/.test(headers.Authorization), "with how long it lasts, how urgent it is and a topic");
    same(JSON.parse(Buffer.from(headers.Authorization.split(".")[1], "base64url").toString()).sub, new URL(process.env.APP_URL!).origin.replace("http:", "https:"), "signed with the CRM's address, not a person's");
    same(taken(), [phone.at.endpoint], "and to nobody else's");
    same([await sendPush(otherId, one.id, first), await sendPush(tenantId, stranger.id, first), await sendPush("", one.id, first), sent.length], [0, 0, 0, 0], "another workspace reaches nobody");
    same([(await ask(deviceRoute.DELETE, signedTwo, "DELETE", undefined, phone.id)).status, (await ask(deviceRoute.PATCH, signedStranger, "PATCH", { kinds: ["OTHER"] }, phone.id)).status, (await ask(testRoute.POST, signedTwo, "POST", { deviceId: phone.id })).status], [404, 404, 404], "nobody changes, removes or tests somebody else's device");
    same([(await ask(testRoute.POST, signedOne, "POST", { deviceId: laptop.id })).status, taken()], [200, [laptop.at.endpoint]], "a test goes to the one device");
    same([(await ask(deviceRoute.PATCH, signedOne, "PATCH", { kinds: ["BOOKING"] }, phone.id)).status, await sendPush(tenantId, one.id, first), (await ask(deviceRoute.PATCH, signedOne, "PATCH", { kinds: ["FIRST_CALL"] }, phone.id)).status], [200, 0, 200], "a kind that is switched off doesn't come");

    // The other notifications: the title only, never when muted, in a transaction, or for what has its own alert.
    const tell = (more: Record<string, unknown> = {}) => runInWorkspace(tenantId, () => createUserNotification({ tenantId, userId: one.id, title: "Task reminder", message: "Call Asha Rao on 9800000101", category: "TASKS", ...more }));
    await tell();
    await settled(1);
    same(sent.map((item) => [item.endpoint, item.message]), [[laptop.at.endpoint, { kind: "OTHER", title: "Task reminder", link: "/dashboard/notifications" }]], "a notification comes with its heading and without its text");
    sent.length = 0;
    await tell({ data: { type: "INBOUND_CALL" } }); await tell({ data: { type: "FIRST_CALL" } });
    await q(`update "User" set preferences = $2 where id = $1`, [one.id, { notifications: { mutedCategories: ["TASKS"] } }]);
    await tell();
    const deliveryId = randomUUID();
    await tell({ category: "CASES", userId: two.id });
    await withTransaction({ id: one.id, tenantId }, (tx) => createUserNotification({ tenantId, userId: one.id, title: "In a transaction", message: "x", category: "CASES" }, tx));
    same(await settled(0), 0, "nothing for a muted category, calls, people without the kind, or inside a transaction");
    await tell({ category: "CASES", deliveryId }); await tell({ category: "CASES", deliveryId });
    await settled(1);
    same([await settled(0), taken().length], [1, 1], "news that is written once is sent once");

    // The push service's answers.
    answer = 500;
    same([await sendPush(tenantId, one.id, first), (await devices(one.id)).find((row) => row.id === phone.id).failures], [0, 1], "a failure is counted");
    answer = "DOWN";
    same([await sendPush(tenantId, one.id, first), (await devices(one.id)).find((row) => row.id === phone.id).failures], [0, 2], "no answer too, and nothing is thrown");
    answer = 201;
    same([await sendPush(tenantId, one.id, first), (await devices(one.id)).find((row) => row.id === phone.id).failures], [1, 0], "one that arrives sets it back");
    await q(`update "PushDevice" set failures = 19 where id = $1`, [phone.id]);
    answer = 403;
    await sendPush(tenantId, one.id, first);
    check(!(await devices(one.id)).some((row) => row.id === phone.id), "twenty in a row end the device");
    for (const gone of [404, 410]) {
      const at = await turnOn(signedOne, ["BOOKING"]);
      answer = gone;
      same([await sendPush(tenantId, one.id, { ...first, kind: "BOOKING" }), (await devices(one.id)).map((row) => row.id)], [0, [laptop.id]], `${gone} deletes the device`);
      answer = 201; check(at.id !== laptop.id, "another one");
    }
    sent.length = 0;

    // A new address the browser got by itself, a browser somebody else uses now, and at most ten.
    const moved = newBrowser(), renewed = await ask(devicesRoute.POST, signedOne, "POST", { subscription: moved.subscription, oldEndpoint: laptop.at.endpoint });
    same([renewed.json.id, (await devices(one.id)).map((row) => row.kinds)], [laptop.id, [["OTHER"]]], "a new address keeps the device and what was chosen");
    same((await ask(devicesRoute.POST, signedOne, "POST", { subscription: newBrowser().subscription, oldEndpoint: "https://fcm.googleapis.com/unknown" })).status, 400, "but only for a device that is known");
    await turnOn(signedStranger, ["FIRST_CALL"], twos.at);
    same([(await devices(two.id)).length, (await devices(stranger.id)).length], [0, 2], "a shared browser belongs to who switched it on last");
    const many = await signIn(two), made = await Promise.all(Array.from({ length: 12 }, () => ask(devicesRoute.POST, many, "POST", { subscription: newBrowser().subscription, kinds: ["OTHER"] })));
    same([made.filter((item) => item.status === 200).length, (await devices(two.id)).length, /10 devices/.test(made.find((item) => item.status !== 200)!.json.message)], [10, 10, true], "at most ten devices");

    // Signing out ends the device's alerts, on whatever way it happens.
    await q(`delete from "PushDevice" where "userId" = any($1)`, [[one.id, two.id]]);
    const home = await signIn(one), work = await signIn(one), atHome = await turnOn(home, ["FIRST_CALL"]), atWork = await turnOn(work, ["FIRST_CALL"]);
    const left = async () => (await devices(one.id)).map((row) => row.id).sort();
    const signOut = (by: Signed, body?: unknown) => runInWorkspace(tenantId, () => logoutRoute.POST(new Request("http://localhost:3000/api/auth/logout", { method: "POST", headers: { authorization: `Bearer ${by.token}` }, ...(body ? { body: JSON.stringify(body) } : {}) })));
    same([(await signOut(home)).status, await left()], [200, [atWork.id]], "signing out ends the alerts of that device");
    const again = await signIn(one), late = await turnOn(again, ["FIRST_CALL"], atHome.at), next = await signIn(one);
    same([(await signOut(next, { alertsDevice: late.id })).status, await left()], [200, [atWork.id]], "also when it was switched on from an earlier sign-in");
    same([(await signOut(await signIn(two), { alertsDevice: atWork.id })).status, await left()], [200, [atWork.id]], "and never somebody else's");
    const office = await signIn(one), kept = await turnOn(again, ["FIRST_CALL"]);
    same((await ask(deviceRoute.PATCH, office, "PATCH", { here: true }, kept.id)).status, 200, "the device follows a new sign-in");
    await runInWorkspace(tenantId, () => revokeAllOtherSessions(one.id, office.sessionId, one.id));
    same(await left(), [kept.id], "signing out the other devices ends theirs and keeps this one's");
    await runInWorkspace(tenantId, () => revokeSessionAsAdmin(tenantId, one.id, office.sessionId, two.id));
    same(await left(), [], "an admin ending a sign-in ends its alerts");
    await turnOn(await signIn(one), ["FIRST_CALL"]);
    await runInWorkspace(tenantId, () => withTransaction({ id: one.id, tenantId }, (tx) => revokeAllSessionsForUser(one.id, "USER_DEACTIVATED", tx, tenantId)));
    same(await left(), [], "ending all sign-ins ends all of them");

    // Switched off, removed, or the workspace is closed: nothing, even when a device is still there.
    const last = await signIn(one);
    await turnOn(last, ["FIRST_CALL", "OTHER"]);
    const visitor = { ...last, token: await signAuthToken({ sub: one.id, email: "x@example.test", tenantId, sid: last.sessionId, isImpersonating: true, impersonatedBy: two.id }) };
    const blocked = await ask(devicesRoute.POST, { ...visitor }, "POST", { subscription: newBrowser().subscription, kinds: ["OTHER"] }).catch(() => ({ status: 0 }));
    same(blocked.status, 403, "somebody signed in as another person can't switch alerts on for them");
    for (const [off, on] of [[`update "User" set status = 'INACTIVE' where id = $1`, `update "User" set status = 'ACTIVE' where id = $1`], [`update "User" set "deletedAt" = now() where id = $1`, `update "User" set "deletedAt" = null where id = $1`]]) {
      await q(off, [one.id]);
      same(await sendPush(tenantId, one.id, first), 0, "a person who is switched off gets nothing");
      await q(on, [one.id]);
    }
    await q(`update "Tenant" set status = 'SUSPENDED' where id = $1`, [tenantId]);
    same(await sendPush(tenantId, one.id, first), 0, "nor does a closed workspace");
    await q(`update "Tenant" set status = 'ACTIVE' where id = $1`, [tenantId]);
    same([await sendPush(tenantId, one.id, { ...first, link: "https://evil.example.test/" }), sent[0]?.message.link], [1, "/dashboard"], "and it leads into the CRM only");
    sent.length = 0;

    // Not more than sixty an hour (counted in Redis; without one nothing is limited).
    if (process.env.REDIS_URL) {
      const results: number[] = [];
      for (let at = 0; at < 64; at += 1) results.push(await sendPush(tenantId, one.id, { ...first, kind: at < 50 ? "OTHER" : "FIRST_CALL" }));
      same([results.slice(0, 50).reduce((sum, n) => sum + n, 0), results.slice(50).reduce((sum, n) => sum + n, 0)], [44, 14], "other notifications stop at 45 in an hour and leave room for new leads");
      for (let at = 0; at < 5; at += 1) await sendPush(tenantId, one.id, first);
      same(sent.length, 59, "and all together at 60");
    }
    check((await devices(stranger.id)).some((row) => row.id === strangers.id), "the other workspace's devices are as they were");
    console.log(`push-alerts-smoke: ${checks} checks passed${process.env.ENFORCE_TENANT_RLS === "true" ? " (isolation on)" : ""}`);
  } finally {
    setPushHttpForTests(null);
    await q(`delete from "PushKey"`);
    if (keyBefore) await q(`insert into "PushKey" (id, "publicKey", "privateKey", "createdAt") values ($1, $2, $3::jsonb, $4)`, [keyBefore.id, keyBefore.publicKey, JSON.stringify(keyBefore.privateKey), keyBefore.createdAt]);
    await q(`delete from "UserSession" where "tenantId" = any($1)`, [tenants]).catch(() => undefined);
    for (const id of tenants) await cleanUp(q, id);
  }
}

async function cleanUp(q: (sql: string, args?: unknown[]) => Promise<any[]>, tenantId: string) {
  const tables = (await q(`select table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and table_type = 'BASE TABLE'`)).map((row) => row.table_name as string);
  for (let pass = 0; pass < 8; pass += 1) for (const table of tables) await q(`delete from "${table}" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
  await q(`delete from "Tenant" where id = $1`, [tenantId]);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
