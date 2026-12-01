// The "Current admission session" setting (facts plan Wave 3, Q12). Local only: a disposable admin
// changes the session through the CMS API, the public pages follow it, and the original value is
// restored afterwards.
const assert = require('node:assert/strict');
const { randomUUID, createHmac } = require('node:crypto');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
const { Client } = require('pg');
const base = process.env.UV_TEST_URL || 'http://localhost:3100';
const dbUrl = process.env.UNNATIVIDYA_DATABASE_URL;
if (!dbUrl || ![dbUrl, base].every(value => ['localhost', '127.0.0.1'].includes(new URL(value).hostname))) throw Error('Local endpoints required');
const db = new Client({ connectionString: dbUrl });
let checks = 0, original, userId;
const check = (actual, expected, message) => { assert.deepEqual(actual, expected, message); checks++; };
const page = async route => { const response = await fetch(base + route); return { status: response.status, html: (await response.text()).replace(/<!-- -->/g, '') }; };

(async () => {
  await db.connect();
  original = (await db.query("select value, updated_at from site_setting where key='site.currentSession'")).rows[0] || null;
  userId = randomUUID();
  const email = `session-${userId}@example.invalid`;
  await db.query("insert into cms_user(id,email,name,password_hash,role) values($1,$2,'Session smoke admin','x','ADMIN')", [userId, email]);
  const iat = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ userId, email, role: 'ADMIN', iat, exp: iat + 600 })).toString('base64url');
  const cookie = `uv_admin_session=${payload}.${createHmac('sha256', process.env.UNNATIVIDYA_SESSION_SECRET || 'dev-secret-change-me').update(payload).digest('base64url')}`;
  const save = async (value, withCookie = true) => {
    const response = await fetch(`${base}/api/admin/site-session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...(withCookie ? { Cookie: cookie } : {}) }, body: JSON.stringify({ session: value }) });
    return response.status;
  };
  check(await save('2027-28', false), 401, 'signed-in admins only');
  for (const bad of ['2027-29', '27-28', '2027/28', '']) check(await save(bad), 400, `refuses "${bad}"`);
  check(await save('2027-28'), 200, 'saves a valid session');
  check((await db.query("select value from site_setting where key='site.currentSession'")).rows[0].value, '2027-28');
  // Public pages follow the setting.
  const fees = await page('/online-degree-guides/fees');
  check(fees.html.includes('<title>Online Degree Fees 2027-28: MUJ, SMU and Amity'), true, 'fees guide title');
  check(fees.html.includes('2026-27'), false, 'no old label left on the fees guide');
  const recognition = await page('/tools/recognition-check');
  check(recognition.html.includes('UGC-DEB 2027-28'), true, 'recognition check');
  const home = await page('/');
  check(home.html.includes('2027-28 UGC-DEB status'), true, 'home page');
  const course = (await db.query("select slug, data ? 'recognition' as recognised from course where status='PUBLISHED' and is_published order by (data ? 'recognition'), id limit 1")).rows[0];
  if (course && !course.recognised) check((await page(`/courses/${course.slug}`)).html.includes('re-checked for 2027-28'), true, 'course without a result says which session it is being re-checked for');
  console.log(`PASS ${checks} admission-session checks; the setting is restored.`);
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  try {
    if (original) await db.query("update site_setting set value=$1, updated_at=$2 where key='site.currentSession'", [JSON.stringify(original.value), original.updated_at]);
    else await db.query("delete from site_setting where key='site.currentSession'");
    if (userId) { await db.query('delete from cms_audit_log where user_id=$1', [userId]); await db.query('delete from cms_user where id=$1', [userId]); }
  } finally { await db.end(); }
});
