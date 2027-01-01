import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// Request sizes and sign-in limits (audit of January 2027, WEB-01 and WEB-02). The real route
// files are called with made-up requests; the database is a stand-in that records every statement,
// so nothing is stored, and no email or outside service is reached.
const root = join(import.meta.dirname, "..");
process.env.UNNATIVIDYA_DATABASE_URL = "postgresql://nobody:nobody@127.0.0.1:1/none";
for (const name of ["ZEPTOMAIL_API_KEY", "GROQ_API_KEY", "GROQ_MODEL", "UNNATIVIDYA_CMS_SETUP_TOKEN"]) delete process.env[name];
globalThis.fetch = async () => { throw new Error("No outside request is allowed in this check"); };

const { pool } = await import("../src/lib/db");
const { hashPassword } = await import("../src/lib/password");
const { hashOtp } = await import("../src/lib/otp");
const limiter = await import("../src/lib/rate-limit") as typeof import("../src/lib/rate-limit") & { MAX_BUCKETS: number; bucketCount: () => number };

const PASSWORD = "Request-limits-check-1";
const admin = { id: randomUUID(), email: "limits-admin@example.invalid", name: "Limits check", role: "ADMIN", two_factor_enabled: true, password_hash: hashPassword(PASSWORD) };
const seed = JSON.parse(readFileSync(join(root, "scripts/catalog-export.json"), "utf8"));
const published = { status: "PUBLISHED", is_published: true };
const universities = seed.universities.map((u: Record<string, unknown>) => ({ ...u, short_name: u.shortName, ...published }));
const courses = seed.courses.map((c: Record<string, unknown>) => ({ ...c, short_name: c.shortName, university_id: c.universityId, program_type: c.programType, ugc_approved: c.ugcApproved, fee_inr: c.fee, ...published }));

type Statement = { text: string; params: unknown[] };
let statements: Statement[] = [];
let twoFactor = true;
let savedOtp: { id: string; otp_hash: string; expires_at: string; attempts: number } | null = null;
const leadToken = randomBytes(32).toString("hex");
const lead = {
  id: randomUUID(), name: "Limits check", email: "limits-lead@example.invalid", phone: "+919999999999", preferences_completed_at: new Date(), marketing_consent: false,
  edit_token_hash: createHash("sha256").update(leadToken).digest("hex"), edit_expires_at: new Date(Date.now() + 3600_000),
};
function answer(text: string, params: unknown[] = []) {
  statements.push({ text, params });
  const rows = (() => {
    if (/from cms_user\s+where lower\(email\)/.test(text)) return String(params[0]).toLowerCase() === admin.email ? [admin] : [];
    if (/count\(\*\)::text as count from cms_user/.test(text)) return [{ count: "0" }];
    if (/insert into cms_user/.test(text)) return [{ id: randomUUID() }];
    if (/cms\.admin2fa\.enabled/.test(text)) return [{ value: twoFactor }];
    if (/insert into otp_request/.test(text)) return [{ id: randomUUID() }];
    if (/from otp_request\s+where cms_user_id/.test(text)) return savedOtp ? [savedOtp] : [];
    if (/select \* from lead_capture where id/.test(text)) return params[0] === lead.id ? [lead] : [];
    if (/select \* from otp_request where lead_capture_id/.test(text)) return [{ id: randomUUID(), target: lead.email, otp_hash: hashOtp("4321"), expires_at: new Date(Date.now() + 60_000), attempts: 0, verified_at: null }];
    if (/insert into lead_capture/.test(text)) return [{ id: randomUUID() }];
    if (/update newsletter_subscriber set status='CONFIRMED'/.test(text)) return [{ id: randomUUID() }];
    if (/update newsletter_subscriber set status='UNSUBSCRIBED'/.test(text)) return [{ email: lead.email }];
    if (/select \* from newsletter_subscriber/.test(text)) return [{ id: randomUUID(), status: "CONFIRMED" }];
    if (/select \* from university/.test(text)) return universities;
    if (/select \* from course/.test(text)) return courses;
    return [];
  })();
  return { rows, rowCount: rows.length };
}
const fakePool = pool as unknown as { query: unknown; connect: unknown };
fakePool.query = async (text: string, params?: unknown[]) => answer(text, params);
fakePool.connect = async () => ({ query: async (text: string, params?: unknown[]) => answer(text, params), release() {} });

const SITE = "http://localhost:3100";
type Handler = (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
const handler = async (file: string, method = "POST") => ((await import(`../src/app/api/${file}/route`)) as Record<string, Handler>)[method];
let lastIp = 0;
const newIp = () => `10.9.${Math.floor(++lastIp / 250)}.${(lastIp % 250) + 1}`;
const context = { params: Promise.resolve({ id: lead.id }) };

/** A body that arrives in pieces; `taken` says how much of it was read. */
function slowBody(totalBytes: number) {
  const sent = { taken: 0 };
  const piece = new Uint8Array(4096).fill(97);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent.taken >= totalBytes) return controller.close();
      sent.taken += piece.byteLength;
      controller.enqueue(piece);
    },
  }, { highWaterMark: 0 });
  return { stream, sent };
}
function post(path: string, body: BodyInit, headers: Record<string, string>, ip: string, method = "POST") {
  return new Request(SITE + path, { method, body, headers: { "x-forwarded-for": ip, ...headers }, duplex: "half" } as RequestInit);
}
const json = { "content-type": "application/json" };
const form = { "content-type": "application/x-www-form-urlencoded" };
const bearer = { authorization: `Bearer ${leadToken}` };
const audit = () => statements.filter(({ text }) => /insert into cms_audit_log/.test(text));

let checks = 0;
const failures: string[] = [];
async function check(name: string, work: () => Promise<void> | void) {
  statements = [];
  try { await work(); checks++; }
  catch (error) { failures.push(name); console.error(`FAIL ${name}\n     ${(error as Error).message.split("\n").slice(0, 6).join("\n     ")}`); }
}

// --- WEB-01: the admin sign-in -------------------------------------------------------------
const signIn = await handler("admin/login/request");
const verify = await handler("admin/login/verify");
const setup = await handler("admin/setup");
const signInRequest = (email: string, password: string, ip: string) => post("/api/admin/login/request", JSON.stringify({ email, password }), json, ip);

await check("a 2-million-character email is refused at once and nothing is stored", async () => {
  const before = Date.now();
  const response = await signIn(signInRequest(`${"a".repeat(2_000_000)}@example.invalid`, "x", newIp()), context);
  assert.equal(response.status, 413);
  assert.ok(Date.now() - before < 1000, "refused quickly");
  assert.deepEqual(statements, []);
});
await check("an email over 254 or a password over 200 characters is refused before any look-up", async () => {
  const long = `${"a".repeat(60)}@${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(20)}.invalid`;
  assert.ok(long.length > 254);
  assert.equal((await signIn(signInRequest(long, "x", newIp()), context)).status, 400);
  assert.equal((await signIn(signInRequest(admin.email, "x".repeat(201), newIp()), context)).status, 400);
  assert.equal((await verify(post("/api/admin/login/verify", JSON.stringify({ email: long, otp: "1234" }), json, newIp()), context)).status, 400);
  assert.deepEqual(statements, []);
});
await check("a failed sign-in keeps at most 100 characters of the typed address", async () => {
  const typed = `${"a".repeat(60)}@${"b".repeat(60)}.${"c".repeat(60)}.invalid`;
  assert.equal((await signIn(signInRequest(typed, "x", newIp()), context)).status, 401);
  assert.equal(audit().length, 1);
  assert.deepEqual(audit()[0].params, [{ email: typed.slice(0, 100) }]);
});
await check("the 21st sign-in from one address is refused, whatever the emails, before its body is read", async () => {
  const ip = newIp();
  for (let i = 1; i <= 20; i++) assert.equal((await signIn(signInRequest(`person-${i}@example.invalid`, "x", ip), context)).status, 401, `attempt ${i}`);
  const stored = audit().length;
  const { stream, sent } = slowBody(8192);
  assert.equal((await signIn(post("/api/admin/login/request", stream, json, ip), context)).status, 429);
  assert.equal(sent.taken, 0);
  assert.equal(audit().length, stored, "a refused attempt stores nothing");
  assert.equal((await signIn(signInRequest("person-1@example.invalid", "x", newIp()), context)).status, 401, "another visitor is not affected");
});
await check("ten sign-ins per address and email, as before", async () => {
  const ip = newIp();
  for (let i = 1; i <= 10; i++) assert.equal((await signIn(signInRequest(admin.email, "wrong", ip), context)).status, 401, `attempt ${i}`);
  assert.equal((await signIn(signInRequest(admin.email.toUpperCase(), "wrong", ip), context)).status, 429);
  assert.equal((await signIn(signInRequest("someone-else@example.invalid", "wrong", ip), context)).status, 401);
});
await check("the 21st code check and the 21st setup attempt from one address are refused", async () => {
  const ip = newIp();
  savedOtp = null;
  for (let i = 1; i <= 20; i++) assert.equal((await verify(post("/api/admin/login/verify", JSON.stringify({ email: admin.email, otp: "1234" }), json, ip), context)).status, 404, `code ${i}`);
  assert.equal((await verify(post("/api/admin/login/verify", JSON.stringify({ email: admin.email, otp: "1234" }), json, ip), context)).status, 429);
  process.env.UNNATIVIDYA_CMS_SETUP_TOKEN = "limits-check";
  for (let i = 1; i <= 20; i++) assert.equal((await setup(post("/api/admin/setup", "{}", { ...json, "x-cms-setup-token": "wrong" }, ip), context)).status, 403, `setup ${i}`);
  assert.equal((await setup(post("/api/admin/setup", "{}", { ...json, "x-cms-setup-token": "wrong" }, ip), context)).status, 429);
  delete process.env.UNNATIVIDYA_CMS_SETUP_TOKEN;
});
await check("a normal sign-in still works, with and without the emailed code", async () => {
  twoFactor = false;
  const direct = await signIn(signInRequest(` ${admin.email} `, PASSWORD, newIp()), context);
  assert.equal(direct.status, 200);
  assert.match(direct.headers.get("set-cookie") || "", /^uv_admin_session=/);
  twoFactor = true;
  const withCode = await signIn(signInRequest(admin.email, PASSWORD, newIp()), context);
  assert.equal(withCode.status, 200);
  assert.equal((await withCode.json()).requiresOtp, true);
  savedOtp = { id: randomUUID(), otp_hash: hashOtp("1234"), expires_at: new Date(Date.now() + 60_000).toISOString(), attempts: 0 };
  assert.equal((await verify(post("/api/admin/login/verify", JSON.stringify({ email: admin.email, otp: "0000" }), json, newIp()), context)).status, 400);
  const verified = await verify(post("/api/admin/login/verify", JSON.stringify({ email: admin.email, otp: "1234" }), json, newIp()), context);
  assert.equal(verified.status, 200);
  assert.match(verified.headers.get("set-cookie") || "", /^uv_admin_session=/);
});
await check("no way to set an admin password allows one that could not sign in", async () => {
  process.env.UNNATIVIDYA_CMS_SETUP_TOKEN = "limits-check";
  const create = (password: string, name = "Limits check") => setup(post("/api/admin/setup", JSON.stringify({ name, email: admin.email, password }), { ...json, "x-cms-setup-token": "limits-check" }, newIp()), context);
  const refused = await create("x".repeat(201));
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /200 characters/);
  assert.equal((await create("x".repeat(20), "n".repeat(151))).status, 400);
  assert.deepEqual(statements, []);
  assert.equal((await create("x".repeat(200))).status, 200);
  delete process.env.UNNATIVIDYA_CMS_SETUP_TOKEN;
  const script = spawnSync(process.execPath, [join(root, "scripts/create-admin.js"), "--email", admin.email, "--password", "x".repeat(201)], { encoding: "utf8", timeout: 30_000 });
  assert.equal(script.status, 1);
  assert.match(script.stderr, /at most 200 characters/);
});
await check("the limiter never holds more than its maximum, and keeps the long-running counters", () => {
  assert.equal(typeof limiter.MAX_BUCKETS, "number");
  limiter.checkRateLimit("limits-day", "all", 1, 24 * 3600_000);
  for (let i = 0; i < limiter.MAX_BUCKETS + 5000; i++) limiter.checkRateLimit("limits-flood", `visitor-${i}`, 5, 600_000);
  assert.ok(limiter.bucketCount() <= limiter.MAX_BUCKETS, `${limiter.bucketCount()} held`);
  assert.equal(limiter.checkRateLimit("limits-day", "all", 1, 24 * 3600_000).allowed, false, "the daily counter survived");
  assert.equal(limiter.checkRateLimit("limits-flood", `visitor-${limiter.MAX_BUCKETS + 4999}`, 1, 600_000).allowed, false, "the newest counter survived");
});

// --- WEB-02: every route a signed-out visitor can post to -----------------------------------
const subscriberId = randomUUID();
const unsubscribeToken = createHmac("sha256", process.env.UNNATIVIDYA_SESSION_SECRET || "dev-secret-change-me").update(`newsletter-unsubscribe:${subscriberId}`).digest("base64url");
const contact = { submissionKey: randomUUID(), name: "Limits check", email: lead.email, phone: lead.phone, consent: true, marketingConsent: true, intent: "apply_now" };
const answers = { level: "PG", qualification: "bachelors", stream: "Management", budget: "any", priority: "duration" };
const courseId = courses.find((course: Record<string, unknown>) => course.level === "PG" && course.stream === "Management").id;
type Case = { route: string; method?: string; headers: Record<string, string>; body: string; status: number };
const LIMIT = 16 * 1024;
const publicRoutes: Case[] = [
  { route: "newsletter", headers: json, body: JSON.stringify({ email: lead.email }), status: 202 },
  { route: "newsletter/confirm", headers: form, body: new URLSearchParams({ token: "a".repeat(43) }).toString(), status: 303 },
  { route: "newsletter/unsubscribe", headers: form, body: new URLSearchParams({ id: subscriberId, token: unsubscribeToken }).toString(), status: 303 },
  { route: "leads", headers: { ...json, ...bearer }, body: JSON.stringify(contact), status: 201 },
  { route: "leads/[id]", method: "PATCH", headers: { ...json, ...bearer }, body: JSON.stringify({ contact }), status: 200 },
  // 502: the code is prepared, and no email service is configured here.
  { route: "otp/send", headers: { ...json, ...bearer }, body: JSON.stringify({ leadId: lead.id }), status: 502 },
  { route: "otp/verify", headers: { ...json, ...bearer }, body: JSON.stringify({ leadId: lead.id, otp: "4321" }), status: 200 },
  { route: "recommender", headers: json, body: JSON.stringify(answers), status: 200 },
  { route: "recommender/follow-up", headers: json, body: JSON.stringify({ answers, courseIds: [courseId], question: "What are the fees?" }), status: 200 },
  { route: "admin/login/request", headers: json, body: JSON.stringify({ email: admin.email, password: PASSWORD }), status: 200 },
  { route: "admin/login/verify", headers: json, body: JSON.stringify({ email: admin.email, otp: "1234" }), status: 200 },
  { route: "admin/setup", headers: { ...json, "x-cms-setup-token": "limits-check" }, body: JSON.stringify({ name: "Limits check", email: admin.email, password: PASSWORD }), status: 200 },
];
process.env.UNNATIVIDYA_CMS_SETUP_TOKEN = "limits-check";
for (const { route, method = "POST", headers, body, status } of publicRoutes) {
  const call = await handler(route, method);
  const path = `/api/${route.replace("[id]", lead.id)}`;
  await check(`${route}: a normal request is accepted`, async () => {
    assert.equal((await call(post(path, body, headers, newIp(), method), context)).status, status);
    const stated = await call(post(path, body, { ...headers, "content-length": String(Buffer.byteLength(body)) }, newIp(), method), context);
    assert.equal(stated.status, status, "with a stated length");
  });
  await check(`${route}: a body whose stated length is over the limit is refused unread`, async () => {
    const { stream, sent } = slowBody(LIMIT * 20);
    const response = await call(post(path, stream, { ...headers, "content-length": String(LIMIT + 1) }, newIp(), method), context);
    assert.equal(response.status, 413);
    assert.equal(sent.taken, 0);
    assert.deepEqual(statements, []);
  });
  await check(`${route}: without a stated length, reading stops at the limit`, async () => {
    const { stream, sent } = slowBody(LIMIT * 20);
    const response = await call(post(path, stream, headers, newIp(), method), context);
    assert.equal(response.status, 413);
    assert.ok(sent.taken <= LIMIT + 4096, `${sent.taken} bytes read`);
    assert.deepEqual(statements, []);
  });
}
delete process.env.UNNATIVIDYA_CMS_SETUP_TOKEN;

const unsubscribe = await handler("newsletter/unsubscribe");
const link = `/api/newsletter/unsubscribe?id=${subscriberId}&token=${unsubscribeToken}`;
await check("one-click unsubscribe from a mail program works: form fields in either encoding, no Origin", async () => {
  const plain = await unsubscribe(post(link, "List-Unsubscribe=One-Click", form, newIp()), context);
  assert.deepEqual([plain.status, await plain.json()], [200, { ok: true }]);
  const fields = new FormData();
  fields.set("List-Unsubscribe", "One-Click");
  const multipart = await unsubscribe(new Request(SITE + link, { method: "POST", body: fields, headers: { "x-forwarded-for": newIp() } }), context);
  assert.equal(multipart.status, 200);
  assert.equal(statements.filter(({ text }) => /status='UNSUBSCRIBED'/.test(text)).length, 2);
});
await check("unsubscribe still refuses another site's form and a wrong token", async () => {
  const other = await unsubscribe(post("/api/newsletter/unsubscribe", new URLSearchParams({ id: subscriberId, token: unsubscribeToken }).toString(), { ...form, origin: "https://other.example" }, newIp()), context);
  assert.equal(other.status, 403);
  const wrong = await unsubscribe(post("/api/newsletter/unsubscribe", new URLSearchParams({ id: subscriberId, token: "wrong" }).toString(), form, newIp()), context);
  assert.equal(wrong.headers.get("location"), "/newsletter/unsubscribe?status=invalid");
  assert.deepEqual(statements, []);
});
for (const [route, limit] of [["newsletter/unsubscribe", 30], ["newsletter/confirm", 20]] as const) {
  await check(`${route}: the count comes before reading`, async () => {
    const call = await handler(route), ip = newIp();
    for (let i = 0; i < limit; i++) await call(post(`/api/${route}`, "token=wrong", form, ip), context);
    const { stream, sent } = slowBody(8192);
    const response = await call(post(`/api/${route}`, stream, form, ip), context);
    assert.ok(response.status === 429 || response.headers.get("location")?.endsWith("status=try-later"), `status ${response.status}`);
    assert.equal(sent.taken, 0);
  });
}

// --- No signed-out route reads a body directly ----------------------------------------------
// Every route file counts as signed out, except /api/admin/* without the addresses that
// src/proxy.ts lets through. A new public route is covered without being listed here.
await check("no route open to a signed-out visitor reads its body directly", () => {
  const routeFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? routeFiles(join(dir, entry.name)) : entry.name === "route.ts" ? [join(dir, entry.name)] : []);
  const open = new Set([...(readFileSync(join(root, "src/proxy.ts"), "utf8").match(/publicAdminPaths = new Set\(\[([^\]]+)\]/)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(match => match[1]));
  assert.ok(open.has("/api/admin/login/request") && open.has("/api/admin/setup"), "the list in src/proxy.ts was found");
  const files = routeFiles(join(root, "src/app")).map(file => ({ file, address: `/${relative(join(root, "src/app"), file).replace(/\/?route\.ts$/, "")}` }))
    .filter(({ address }) => !address.startsWith("/api/admin/") || open.has(address));
  const code = (file: string) => readFileSync(file, "utf8").split("\n").filter(line => !/^\s*(\/\/|\/\*|\*)/.test(line)).join("\n");
  const direct = /\.\s*(?:json|text|arrayBuffer|formData|blob|bytes)\(\s*\)|\bgetReader\(|\breadJson\(/;
  assert.ok(direct.test("await request.json()") && !direct.test("NextResponse.json({ ok: true }); await readJsonAtMost(request)"));
  assert.deepEqual(files.filter(({ file }) => direct.test(code(file))).map(({ address }) => address), []);
  const readers = files.filter(({ file }) => /read(?:Json|Text|Form)AtMost\(/.test(code(file))).map(({ address }) => address.slice(5)).sort();
  assert.deepEqual(readers, publicRoutes.map(({ route }) => route).sort(), "every route that reads a body is tried above");
});

if (failures.length) { console.error(`${failures.length} of ${checks + failures.length} request-limit checks failed.`); process.exit(1); }
console.log(`PASS ${checks} request-limit checks; no database, email or outside service used.`);
process.exit(0);
