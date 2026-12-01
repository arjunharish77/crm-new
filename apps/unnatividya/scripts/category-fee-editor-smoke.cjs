// Fee tables entered by hand in the CMS (Wave 5 E1; one-person CMS since facts plan Wave 2). Local
// only. A disposable administrator fills the Fees tab of Amity's MBA with every write blocked, so
// nothing is saved; the check is that Save draft would send exactly what was typed. The identity is
// deleted afterwards.
const assert = require('node:assert/strict');
const { randomUUID, createHmac } = require('node:crypto');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
const { Client } = require('pg');
const { chromium } = require(process.env.UV_PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.UV_TEST_URL || 'http://localhost:3001';
const dbUrl = process.env.UNNATIVIDYA_DATABASE_URL;
if (!dbUrl || ![dbUrl, base].every(value => ['localhost', '127.0.0.1'].includes(new URL(value).hostname))) throw Error('Local endpoints required');
let checks = 0; const check = (a, b) => { assert.deepEqual(a, b); checks++; };

(async () => {
 const db = new Client({ connectionString: dbUrl }); await db.connect();
 const id = randomUUID(), email = `category-fees-${id}@example.invalid`;
 await db.query('insert into cms_user(id,email,name,password_hash,role) values($1,$2,$3,$4,$5)', [id, email, 'Disposable fee editor', 'not-a-login-password', 'ADMIN']);
 const browser = await chromium.launch({ headless: true, ...(process.env.UV_CHROMIUM_PATH ? { executablePath: process.env.UV_CHROMIUM_PATH } : {}) });
 try {
  const iat = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ userId: id, email, role: 'ADMIN', iat, exp: iat + 600 })).toString('base64url');
  const token = payload + '.' + createHmac('sha256', process.env.UNNATIVIDYA_SESSION_SECRET || 'dev-secret-change-me').update(payload).digest('base64url');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: 'uv_admin_session', value: token, url: base }]);
  const sent = [];
  await context.route('**/*', route => {
   const request = route.request();
   if (['GET', 'HEAD'].includes(request.method())) return route.continue();
   sent.push({ url: request.url(), body: JSON.parse(request.postData() || '{}') });
   return route.abort();
  });
  const page = await context.newPage();
  page.on('dialog', dialog => dialog.dismiss());
  await page.goto(base + '/admin/courses/mba-amity#fees', { waitUntil: 'networkidle' });
  const section = page.getByRole('region', { name: 'Fee table by applicant group' });
  check(await section.isVisible(), true);
  const saved = async () => {
   const count = sent.length;
   await page.getByRole('button', { name: 'Save draft', exact: true }).click();
   for (let i = 0; i < 200 && sent.length === count; i++) await page.waitForTimeout(50);
   const last = sent.at(-1);
   check(last.url.endsWith('/api/admin/catalog-drafts'), true);
   return last.body.content.data.categoryFees;
  };
  const existing = await page.locator('[id^="editor-cf-"][id$="-category"]').count();
  check(existing, 0);
  await section.getByRole('button', { name: 'Add fee row' }).click();
  await section.getByLabel('Official source URL').fill('https://amityonline.com/master-of-business-administration-online');
  await section.getByLabel('Source label').fill('Amity international fee page, read 24 October 2026');
  await section.getByLabel('Applicant group 1').fill('International applicants');
  check(await section.getByLabel('Currency 1').inputValue(), 'USD');
  await section.getByLabel('Total 1').fill('5000');
  await section.getByLabel('Per semester 1').fill('1250');
  await section.getByLabel('Semesters 1').fill('4');
  const today = new Date().toISOString().slice(0, 10);
  check(await saved(), {
   checkedAt: today, sourceUrl: 'https://amityonline.com/master-of-business-administration-online', sourceLabel: 'Amity international fee page, read 24 October 2026',
   rows: [{ category: 'International applicants', currency: 'USD', total: 5000, perSemester: 1250, semesters: 4 }],
  });
  // The SAARC button adds an INR row with the same number of semesters as the INR row (none here).
  await section.getByRole('button', { name: 'Add fee for Nepal, Bhutan, Bangladesh, Sri Lanka' }).click();
  check(await section.getByLabel('Currency 2').inputValue(), 'INR');
  check(await section.getByRole('button', { name: 'Add fee for Nepal, Bhutan, Bangladesh, Sri Lanka' }).count(), 0);
  // Removing every row clears the table: the form matches the live page again, so there is nothing to save.
  await section.getByRole('button', { name: 'Remove fee row 2' }).click();
  await section.getByRole('button', { name: 'Remove fee row 1' }).click();
  check(await section.getByLabel('Applicant group 1').count(), 0);
  check(await page.getByRole('button', { name: 'Save draft', exact: true }).isDisabled(), true);
  check((await page.locator('.cms-record-status').innerText()).includes('Unsaved changes'), false);
  check(await section.locator('input, select, button').evaluateAll(els => els.every(el => el.getBoundingClientRect().height >= 36)), true);
  check((await db.query("select count(*)::int n from catalog_working_draft where entity_id='mba-amity' and created_by=$1", [id])).rows[0].n, 0);
  await context.close();
  console.log(`PASS ${checks} fee-table editor checks; nothing saved.`);
 } finally {
  await browser.close();
  await db.query('delete from cms_audit_log where user_id=$1', [id]).catch(() => {});
  await db.query('delete from cms_user where id=$1', [id]).catch(() => {});
  await db.end().catch(() => {});
 }
})().catch(error => { console.error(error); process.exitCode = 1; });
