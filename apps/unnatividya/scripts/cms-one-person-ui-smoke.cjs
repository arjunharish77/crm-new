// One-person CMS (facts plan Wave 2) in a real browser: Save draft, Preview, Publish, Mark verified,
// History, Discard, bulk Unpublish/Publish, search, the fees sheet, old links and admin-only access.
// Local only. Uses a disposable copy of a course and deletes everything it created.
const assert = require('node:assert/strict');
const { randomUUID, createHmac } = require('node:crypto');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
const { Client } = require('pg');
const base = process.env.UV_TEST_URL || 'http://localhost:3100';
const url = process.env.UNNATIVIDYA_DATABASE_URL;
if (!url || ![url, base].every(v => ['localhost', '127.0.0.1'].includes(new URL(v).hostname))) throw Error('Local endpoints required');
const db = new Client({ connectionString: url });
const prefix = `onecms-${randomUUID().slice(0, 8)}`;
const courseId = `${prefix}-course`;
const users = [];
let checks = 0; let browser;
const check = (actual, expected, message) => { assert.deepEqual(actual, expected, message); checks++; };
const ok = (value, message) => { assert.ok(value, message); checks++; };

function cookieFor(id, email, role) {
  const iat = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ userId: id, email, role, iat, exp: iat + 1800 })).toString('base64url');
  const signature = createHmac('sha256', process.env.UNNATIVIDYA_SESSION_SECRET || 'dev-secret-change-me').update(payload).digest('base64url');
  return `${payload}.${signature}`;
}
async function user(role) {
  const id = randomUUID(), email = `${prefix}-${role.toLowerCase()}@example.invalid`;
  await db.query('insert into cms_user(id,email,name,password_hash,role) values($1,$2,$3,$4,$5)', [id, email, `Smoke ${role}`, 'not-a-login-password', role]);
  users.push(id);
  return cookieFor(id, email, role);
}
const live = async () => (await db.query('select * from course where id=$1', [courseId])).rows[0];
const draft = async () => (await db.query("select * from catalog_working_draft where entity_type='course' and entity_id=$1", [courseId])).rows[0];

(async () => {
  await db.connect();
  const adminCookie = await user('ADMIN');
  const editorCookie = await user('EDITOR');
  await db.query(`insert into course(id,slug,university_id,name,short_name,level,program_type,ugc_approved,stream,fee_inr,duration,status,is_published,data)
    select $1,$1,university_id,'One-person CMS fixture',short_name,level,program_type,ugc_approved,stream,fee_inr,duration,'PUBLISHED',true,data from course where id='bba-smu'`, [courseId]);
  const { chromium } = require(process.env.UV_PLAYWRIGHT_MODULE || 'playwright');
  browser = await chromium.launch({ headless: true, ...(process.env.UV_CHROMIUM_PATH ? { executablePath: process.env.UV_CHROMIUM_PATH } : {}) });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: 'uv_admin_session', value: adminCookie, url: base }]);
  const page = await context.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.accept());
  const status = () => page.locator('.cms-record-status').innerText();

  // 1. The record page: tabs, Save draft.
  await page.goto(`${base}/admin/courses/${courseId}#overview`, { waitUntil: 'networkidle' });
  check(await page.getByRole('heading', { level: 1 }).innerText(), 'One-person CMS fixture');
  check((await page.getByRole('tab').allInnerTexts()).map(text => text.trim()), ['Overview', 'Fees', 'Eligibility', 'Curriculum', 'FAQs', 'Sources', 'History'], 'course tabs');
  ok(!(await page.getByRole('button', { name: /submit for review/i }).count()), 'no review step');
  await page.locator('#editor-name').fill('One-person CMS fixture (edited)');
  ok((await status()).includes('Unsaved changes'), 'unsaved changes shown');
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await page.getByText("Draft saved. It's private until you publish.").waitFor();
  check((await draft()).proposed_content.name, 'One-person CMS fixture (edited)', 'draft saved');
  check((await live()).name, 'One-person CMS fixture', 'live unchanged by Save draft');
  await page.reload({ waitUntil: 'networkidle' });
  check(await page.locator('#editor-name').inputValue(), 'One-person CMS fixture (edited)', 'draft reloads');
  ok((await status()).includes('Draft saved'), 'draft status after reload');

  // 2. Preview: the real page with the draft, for this admin only.
  const [preview] = await Promise.all([context.waitForEvent('page'), page.getByRole('button', { name: 'Preview', exact: true }).click()]);
  await preview.waitForURL(`**/courses/${courseId}`, { timeout: 60000 });
  await preview.waitForLoadState('networkidle');
  ok((await preview.getByRole('heading', { level: 1 }).innerText()).includes('(edited)'), 'preview shows the draft');
  await preview.locator('.uv-preview-banner').waitFor();
  const bypass = (await context.cookies()).filter(cookie => cookie.name !== 'uv_admin_session');
  const stranger = await browser.newContext();
  await stranger.addCookies(bypass.map(cookie => ({ ...cookie })));
  const strangerPage = await stranger.newPage();
  await strangerPage.goto(`${base}/courses/${courseId}`, { waitUntil: 'networkidle' });
  ok(!(await strangerPage.getByRole('heading', { level: 1 }).innerText()).includes('(edited)'), 'draft-mode cookie without a CMS session shows only live content');
  await stranger.close();
  await preview.getByRole('button', { name: 'Exit preview' }).click();
  await preview.waitForLoadState('networkidle');
  await preview.waitForFunction(() => !document.querySelector('.uv-preview-banner'));
  ok(!(await preview.getByRole('heading', { level: 1 }).innerText()).includes('(edited)'), 'exit preview shows live content');
  await preview.close();

  // 3. Publish with a summary of the changes.
  await page.getByRole('button', { name: 'Publish changes' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  ok((await dialog.innerText()).includes('Name'), 'publish dialog lists the change');
  await dialog.getByRole('button', { name: 'Publish changes' }).click();
  await page.getByText('Published. The live page now shows your changes.').waitFor();
  check((await live()).name, 'One-person CMS fixture (edited)', 'published');
  check(await draft(), undefined, 'draft cleared by publish');
  check((await db.query("select count(*)::int as n from catalog_revision where entity_id=$1 and status='APPLIED'", [courseId])).rows[0].n, 1, 'publish recorded in history');
  const publicPage = async () => { const response = await fetch(`${base}/courses/${courseId}`); return { status: response.status, html: await response.text() }; };
  ok((await publicPage()).html.includes('One-person CMS fixture (edited)'), 'visitors see the published change');

  // 4. Mark verified on the Fees tab updates the public "checked on" date.
  await page.getByRole('tab', { name: /Fees/ }).click();
  const fees = page.locator('.cms-fact').first();
  ok((await fees.innerText()).includes('Needs check'), 'fees start as Needs check');
  await fees.getByRole('button', { name: 'Mark verified' }).click();
  await page.getByText('Fees marked verified.', { exact: false }).waitFor();
  await page.waitForFunction(() => document.querySelector('.cms-fact')?.textContent?.includes('Verified'));
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  check((await live()).data.feeReview.checkedAt, today, 'checked date stamped');
  check((await db.query("select count(*)::int as n from catalog_fact_check where entity_id=$1 and block='fees' and verified_at is not null", [courseId])).rows[0].n, 1, 'verification recorded');

  // 5. History lists the publish with Restore.
  await page.getByRole('tab', { name: 'History' }).click();
  await page.locator('.cms-history-item').first().waitFor();
  ok((await page.locator('.cms-history').innerText()).includes('Published'), 'history shows the publish');
  ok(await page.getByRole('button', { name: /Restore this version as a draft/ }).count() >= 1, 'restore offered');

  // 6. Discard keeps the draft in history.
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.locator('#editor-short_name').fill('Throwaway');
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await page.getByText("Draft saved. It's private until you publish.").waitFor();
  await page.getByRole('button', { name: 'Discard draft' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Discard draft' }).click();
  await page.getByText('Draft discarded.', { exact: false }).waitFor();
  check(await draft(), undefined, 'draft discarded');
  check((await db.query("select count(*)::int as n from catalog_revision where entity_id=$1 and status='DISCARDED'", [courseId])).rows[0].n, 1, 'discarded draft kept');
  check(await page.locator('#editor-short_name').inputValue(), (await live()).short_name, 'form back to live');
  check(errors, [], 'no page errors on the record page');

  // 7. Courses list: search, select, bulk Unpublish then Publish.
  await page.goto(`${base}/admin/courses`, { waitUntil: 'networkidle' });
  await page.getByLabel('Search', { exact: true }).fill(prefix);
  await page.waitForFunction(() => document.querySelectorAll('.cms-table tbody tr').length === 1);
  ok(page.url().includes(`q=${prefix}`), 'search kept in the address');
  await page.getByLabel('Select One-person CMS fixture (edited)').check();
  await page.getByRole('region', { name: 'Bulk actions' }).getByRole('button', { name: 'Unpublish' }).click();
  let bulk = page.getByRole('dialog');
  await bulk.getByText('Taken off the site').waitFor();
  await bulk.getByRole('button', { name: 'Unpublish 1' }).click();
  await bulk.getByText('1 done, 0 not done.').waitFor();
  check((await live()).is_published, false, 'bulk unpublish');
  check((await publicPage()).status, 404, 'an unpublished course is gone for visitors');
  await bulk.getByRole('button', { name: 'Close' }).click();
  await page.waitForFunction(() => document.querySelector('.cms-table tbody tr')?.textContent?.includes('Not live'));
  await page.getByLabel('Select One-person CMS fixture (edited)').check();
  await page.getByRole('region', { name: 'Bulk actions' }).getByRole('button', { name: 'Publish', exact: true }).click();
  bulk = page.getByRole('dialog');
  await bulk.getByText('Goes live.').waitFor();
  await bulk.getByRole('button', { name: 'Publish 1' }).click();
  await bulk.getByText('1 done, 0 not done.').waitFor();
  check([(await live()).is_published, (await live()).status], [true, 'PUBLISHED'], 'bulk publish');
  check((await publicPage()).status, 200, 'published again for visitors');
  await bulk.getByRole('button', { name: 'Close' }).click();

  // 8. Home, search, the fees sheet and old links.
  await page.goto(`${base}/admin`, { waitUntil: 'networkidle' });
  check(await page.getByRole('heading', { level: 1 }).innerText(), 'Needs attention');
  ok(await page.getByRole('navigation', { name: 'CMS navigation' }).getByRole('link', { name: /Fees & eligibility/ }).count(), 'grouped sidebar');
  await page.getByLabel('Search the CMS').fill(prefix);
  await page.getByLabel('Search the CMS').press('Enter');
  await page.waitForURL('**/admin/search?q=*');
  ok(await page.getByRole('link', { name: 'One-person CMS fixture (edited)' }).count(), 'search finds the course');
  const sheet = await page.request.get(`${base}/api/admin/facts-csv`);
  check([sheet.status(), sheet.headers()['content-type']], [200, 'text/csv; charset=utf-8'], 'sheet download');
  ok((await sheet.text()).includes(courseId), 'sheet lists the course');
  for (const [from, to] of [['/admin/catalog-revisions', '/admin/courses'], ['/admin/publishing-checklist', '/admin'], ['/admin/source-imports', '/admin/facts']]) {
    await page.goto(base + from, { waitUntil: 'networkidle' });
    check(new URL(page.url()).pathname, to, `${from} redirects`);
  }
  // The fees sheet: change one cell, upload, check the preview, save as a draft.
  await page.goto(`${base}/admin/facts`, { waitUntil: 'networkidle' });
  ok(await page.getByRole('link', { name: 'Download the sheet (CSV)' }).count(), 'fees tools page');
  const csv = (await (await page.request.get(`${base}/api/admin/facts-csv`)).text()).replace(/^\uFEFF/, '');
  const lines = csv.trim().split(/\r?\n/);
  const header = lines[0].split(',');
  const at = lines.findIndex(line => line.startsWith(`${courseId},`));
  const cells = lines[at].split(','); // the fixture's cells have no commas except inside quotes after these columns
  const column = header.indexOf('application_fee');
  ok(column > 0 && !cells.slice(0, column + 1).some(cell => cell.startsWith('"')), 'fixture row is simple up to the application fee');
  cells[column] = '₹750 (sheet)';
  lines[at] = cells.join(',');
  await page.getByLabel('Upload the edited sheet (CSV)').setInputFiles({ name: 'fees.csv', mimeType: 'text/csv', buffer: Buffer.from(lines.join('\n')) });
  await page.getByRole('heading', { name: /fees\.csv: 1 course changed/ }).waitFor();
  ok((await page.locator('.cms-csv-table').innerText()).includes('₹750 (sheet)'), 'preview shows the new value');
  check((await live()).data.applicationFee !== '₹750 (sheet)', true, 'nothing saved by the preview');
  await page.getByRole('button', { name: 'Save 1 as draft' }).click();
  await page.getByText('1 course draft saved', { exact: false }).waitFor();
  check((await draft()).proposed_content.data.applicationFee, '₹750 (sheet)', 'sheet saved as a draft');

  // 9. Only administrators: an Editor account is signed out and refused.
  const editor = await browser.newContext();
  await editor.addCookies([{ name: 'uv_admin_session', value: editorCookie, url: base }]);
  const editorPage = await editor.newPage();
  await editorPage.goto(`${base}/admin/courses`, { waitUntil: 'networkidle' });
  ok(new URL(editorPage.url()).pathname === '/admin/login', 'editor sent to sign in');
  const refused = await editorPage.request.put(`${base}/api/admin/catalog-drafts`, { headers: { Origin: base }, data: { entityType: 'course', entityId: courseId, content: { data: {} }, version: null } });
  check(refused.status(), 401, 'editor API refused');
  await editor.close();

  // 10. Phone width: no sideways scrolling.
  await page.setViewportSize({ width: 390, height: 844 });
  for (const route of [`/admin/courses/${courseId}#fees`, '/admin/courses', '/admin']) {
    await page.goto(base + route, { waitUntil: 'networkidle' });
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${route} fits 390px`);
  }
  check(errors, [], 'no page errors');
  console.log(`PASS ${checks} one-person CMS browser checks (draft, preview, publish, verify, history, discard, bulk, search, sheet, admin-only); fixtures removed.`);
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await browser?.close();
  try {
    await db.query('delete from catalog_fact_check where entity_id=$1', [courseId]);
    await db.query('delete from catalog_working_draft where entity_id=$1', [courseId]);
    await db.query('delete from catalog_revision where entity_id=$1', [courseId]);
    await db.query('delete from course where id=$1', [courseId]);
    await db.query("delete from cms_audit_log where user_id=any($1) or entity_id=$2", [users, courseId]);
    await db.query('delete from cms_user where id=any($1)', [users]);
  } finally { await db.end(); }
});
