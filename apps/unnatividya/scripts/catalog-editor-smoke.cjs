// The course editor's labelled fields in the one-person CMS (facts plan Wave 2, Q9). Local only:
// a disposable admin and a disposable published course; real courses are only read (every write
// is counted and must be zero there). Never sends email. Removes everything it created.
const assert = require('node:assert/strict');
const { randomUUID, createHmac } = require('node:crypto');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
const { Client } = require('pg');
const base = process.env.UV_TEST_URL || 'http://localhost:3100';
const url = process.env.UNNATIVIDYA_DATABASE_URL;
if (!url || ![url, base].every(v => ['localhost', '127.0.0.1'].includes(new URL(v).hostname))) throw Error('Local endpoints required');
const db = new Client({ connectionString: url });
const prefix = `cms-editor-${randomUUID().slice(0, 8)}`;
const users = [], entities = [];
let checks = 0; let browser;
function check(actual, expected) { assert.deepEqual(actual, expected); checks++; }
const snapshot = async id => (await db.query('select to_jsonb(t) as snapshot from course t where id=$1', [id])).rows[0].snapshot;

(async () => {
  await db.connect();
  const userId = randomUUID(), email = `${prefix}@example.invalid`;
  await db.query('insert into cms_user(id,email,name,password_hash,role) values($1,$2,$3,$4,$5)', [userId, email, 'Editor smoke admin', 'not-a-login-password', 'ADMIN']);
  users.push(userId);
  const iat = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ userId, email, role: 'ADMIN', iat, exp: iat + 1800 })).toString('base64url');
  const token = `${payload}.${createHmac('sha256', process.env.UNNATIVIDYA_SESSION_SECRET || 'dev-secret-change-me').update(payload).digest('base64url')}`;
  const courseId = `${prefix}-course`; entities.push(courseId);
  await db.query(`insert into course(id,slug,university_id,name,short_name,level,program_type,ugc_approved,stream,fee_inr,duration,status,is_published,data)
    select $1,$1,university_id,'Editor course fixture',short_name,level,program_type,ugc_approved,stream,fee_inr,duration,'PUBLISHED',true,data || '{"editorSmoke":{"preserve":true}}'::jsonb from course where id='mba-muj'`, [courseId]);
  await db.query(`update course set data=jsonb_set(jsonb_set(data,'{curriculum,0,editorNote}','"preserve term metadata"'::jsonb),'{dataQuality}',coalesce(data->'dataQuality','{}'::jsonb)||'{"curriculum":"verified"}'::jsonb) where id=$1`, [courseId]);
  const courseBefore = (await db.query('select * from course where id=$1', [courseId])).rows[0];
  const { chromium } = require(process.env.UV_PLAYWRIGHT_MODULE || 'playwright');
  browser = await chromium.launch({ headless: true, ...(process.env.UV_CHROMIUM_PATH ? { executablePath: process.env.UV_CHROMIUM_PATH } : {}) });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: 'uv_admin_session', value: token, url: base }]);
  const page = await context.newPage();
  page.on('dialog', dialog => dialog.accept());
  const tab = name => page.getByRole('tab', { name: new RegExp(`^${name}`) }).click();

  // 1. Every field of the fixture, across the tabs, then one Save draft.
  await page.goto(`${base}/admin/courses/${courseId}#overview`, { waitUntil: 'networkidle' });
  check(await page.getByText('Proposed content (JSON)').count(), 0); // no JSON editing (Q9)
  check(await page.getByLabel('Page address (slug)').isDisabled(), true); // live slug locked
  await page.getByLabel('Course name', { exact: true }).fill('Edited course fixture');
  await page.getByLabel('Specializations', { exact: true }).fill('Alpha\n\nBeta\n');
  check(await page.getByLabel('Specializations', { exact: true }).inputValue(), 'Alpha\n\nBeta\n');
  await tab('Fees');
  const planCount = courseBefore.data.feePlans.length;
  await page.getByRole('button', { name: 'Add payment plan', exact: true }).click();
  await page.getByLabel(`Plan name ${planCount + 1}`, { exact: true }).fill('Test plan');
  await page.getByRole('button', { name: `Remove payment plans ${planCount + 1}`, exact: true }).click();
  check(await page.getByLabel(`Plan name ${planCount + 1}`, { exact: true }).count(), 0);
  await page.getByLabel('Total fee for Indian applicants (₹)').fill('222000');
  await page.getByLabel('Total fee for Indian applicants (₹)').fill(String(courseBefore.fee_inr));
  await page.getByLabel('Application fee', { exact: true }).fill('');
  await tab('Eligibility');
  await page.getByLabel('Eligibility (shown on the course page)').fill('Updated eligibility fixture');
  await tab('Curriculum');
  await page.getByLabel('Semester or term 1', { exact: true }).fill('Reviewed term fixture');
  await page.getByLabel('Subjects for section 1', { exact: true }).fill('  First subject  \n\nSecond subject\n');
  check(await page.getByRole('button', { name: 'Move curriculum section 1 up', exact: true }).isDisabled(), true);
  const terms = courseBefore.data.curriculum.length;
  for (const index of [terms + 1, terms + 2]) {
    await page.getByRole('button', { name: 'Add semester or term', exact: true }).click();
    await page.getByLabel(`Semester or term ${index}`, { exact: true }).fill(`Semester ${index}`);
    await page.getByLabel(`Subjects for section ${index}`, { exact: true }).fill(`Fixture subject ${index}`);
  }
  await page.getByRole('button', { name: `Move curriculum section ${terms + 2} up`, exact: true }).click();
  check(await page.getByLabel(`Semester or term ${terms + 1}`, { exact: true }).inputValue(), `Semester ${terms + 2}`);
  await page.getByRole('button', { name: `Move curriculum section ${terms + 1} down`, exact: true }).click();
  check(await page.getByRole('button', { name: `Move curriculum section ${terms + 2} down`, exact: true }).isDisabled(), true);
  await page.getByRole('button', { name: 'Add semester or term', exact: true }).click();
  await page.getByRole('button', { name: `Remove curriculum section ${terms + 3}`, exact: true }).click();
  check(await page.getByLabel(`Semester or term ${terms + 3}`, { exact: true }).count(), 0);
  await tab('Sources');
  await page.getByLabel('Official source links', { exact: true }).fill('https://www.onlinemanipal.com/\n\n');
  await page.getByLabel('Note about this draft (optional)').fill('Friendly editor preservation test');
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await page.getByText("Draft saved. It's private until you publish.").waitFor();
  const draft = (await db.query("select proposed_content, reason from catalog_working_draft where entity_type='course' and entity_id=$1", [courseId])).rows[0];
  const proposal = draft.proposed_content;
  check(draft.reason, 'Friendly editor preservation test');
  check([proposal.name, proposal.data.eligibility], ['Edited course fixture', 'Updated eligibility fixture']);
  check(proposal.data.specializations, ['Alpha', 'Beta']);
  check(proposal.data.sourceUrls, ['https://www.onlinemanipal.com/']);
  check('applicationFee' in proposal.data, false);
  check(proposal.fee_inr, courseBefore.fee_inr);
  check(proposal.data.feePlans, courseBefore.data.feePlans);
  check(proposal.data.curriculum.length, terms + 2);
  check(proposal.data.curriculum[0], { ...courseBefore.data.curriculum[0], term: 'Reviewed term fixture', subjects: ['First subject', 'Second subject'] });
  check(proposal.data.curriculum.slice(1, terms), courseBefore.data.curriculum.slice(1));
  check(proposal.data.curriculum[terms + 1], { term: `Semester ${terms + 2}`, subjects: [`Fixture subject ${terms + 2}`] });
  check([proposal.data.dataQuality.curriculum, proposal.data.dataQuality.eligibility], ['generic', 'generic']);
  check('eligibilityRules' in proposal.data, false);
  check(proposal.data.editorSmoke, { preserve: true });
  check((await db.query('select name, data from course where id=$1', [courseId])).rows[0].data.curriculum, courseBefore.data.curriculum); // live unchanged
  await page.reload({ waitUntil: 'networkidle' });
  await tab('Curriculum');
  check(await page.getByLabel('Semester or term 1', { exact: true }).inputValue(), 'Reviewed term fixture');
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    check(await page.getByRole('navigation', { name: 'CMS navigation' }).isVisible(), true);
    await page.getByRole('button', { name: 'Close menu', exact: true }).click();
  }
  await page.setViewportSize({ width: 1280, height: 900 });

  // 2. Prepared facts load into the unsaved form only; real courses never get a write.
  let writes = 0;
  page.on('request', request => { if (!['GET', 'HEAD'].includes(request.method()) && request.url().includes('/api/admin/')) writes++; });
  const bbaBefore = await snapshot('bba-muj');
  await page.goto(`${base}/admin/courses/bba-muj#curriculum`, { waitUntil: 'networkidle' });
  await page.getByText('Preview prepared outline', { exact: true }).click();
  check(await page.getByRole('heading', { name: 'Semester 6', exact: true }).count(), 1);
  await tab('Overview');
  await page.getByLabel('Course name', { exact: true }).fill('Unsaved name retained');
  await tab('Curriculum');
  await page.getByRole('button', { name: 'Load prepared outline', exact: true }).click();
  check(await page.getByLabel('Semester or term 6', { exact: true }).inputValue(), 'Semester 6');
  await tab('Overview');
  check(await page.getByLabel('Course name', { exact: true }).inputValue(), 'Unsaved name retained');
  check((await page.locator('.cms-record-status').innerText()).includes('Unsaved changes'), true);
  await tab('Sources');
  check((await page.getByLabel('Official source links', { exact: true }).inputValue()).includes('https://www.onlinemanipal.com/online-bba-degree-muj'), true);
  check(await snapshot('bba-muj'), bbaBefore);
  await page.goto(`${base}/admin/courses/mba-smu#curriculum`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Load prepared outline', exact: true }).click();
  check(await page.getByLabel('Semester or term 4', { exact: true }).count(), 1);
  check(await page.getByLabel('Semester or term 5', { exact: true }).count(), 0);
  check((await page.getByRole('status').filter({ hasText: 'Outline loaded' }).innerText()).includes('all 4 terms'), true);
  for (const [id, routeLabel] of [['ba-smu', 'English combination:'], ['ba-amity', 'Economics route:']]) {
    await page.goto(`${base}/admin/courses/${id}#curriculum`, { waitUntil: 'networkidle' });
    await page.getByText('Preview prepared outline', { exact: true }).click();
    check(await page.getByRole('listitem').filter({ hasText: routeLabel }).count() > 0, true);
    await page.getByRole('button', { name: 'Load prepared outline', exact: true }).click();
    check((await page.locator('textarea[id^="editor-subjects-"]').evaluateAll(els => els.map(el => el.value).join('\n'))).includes(routeLabel), true);
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  for (const id of ['ba-amity', 'msc-mathematics-muj']) {
    await page.goto(`${base}/admin/courses/${id}#eligibility`, { waitUntil: 'networkidle' });
    check(await page.getByRole('button', { name: 'Load eligibility correction', exact: true }).count(), 1);
    await page.locator('.cms-notices > summary').click();
    const notice = page.getByRole('complementary', { name: 'Eligibility evidence needs review' });
    check(await notice.getByRole('link').count(), id === 'ba-amity' ? 1 : 3);
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  const feeBefore = await snapshot('majmc-amity');
  await page.goto(`${base}/admin/courses/majmc-amity#fees`, { waitUntil: 'networkidle' });
  const feeButton = page.getByRole('button', { name: 'Load fee correction', exact: true });
  await page.getByLabel('Total fee for Indian applicants (₹)').fill('130001');
  check(await feeButton.isDisabled(), true);
  await page.getByLabel('Total fee for Indian applicants (₹)').fill('130000');
  await feeButton.click();
  check(await page.getByLabel('Total fee for Indian applicants (₹)').inputValue(), '190000');
  check(await page.getByLabel('Plan name 1', { exact: true }).inputValue(), 'Semester-wise');
  check(await page.getByLabel('Total fee 1', { exact: true }).inputValue(), '₹1,90,000');
  check(await snapshot('majmc-amity'), feeBefore);
  check(writes, 0);

  // 3. New course and university: the short form creates an unpublished record and opens it.
  for (const kind of ['university', 'course']) {
    const plural = kind === 'course' ? 'courses' : 'universities';
    const id = `${prefix}-new-${kind}`; entities.push(id);
    await page.goto(`${base}/admin/${plural}/new`, { waitUntil: 'networkidle' });
    await page.getByLabel(kind === 'course' ? 'Course name' : 'University name', { exact: true }).fill(`New ${kind} fixture`);
    await page.getByLabel('Short name', { exact: true }).fill('Fixture');
    await page.getByLabel('Page address (slug)').fill(id);
    if (kind === 'course') {
      await page.getByLabel('University', { exact: true }).selectOption('muj');
      await page.getByLabel('Stream', { exact: true }).fill('Management');
    } else await page.getByLabel('Location', { exact: true }).fill('Jaipur');
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.getByRole('button', { name: `Create ${kind}`, exact: true }).click();
    await page.waitForURL(`${base}/admin/${plural}/${id}`);
    const row = (await db.query(`select * from ${kind} where id=$1`, [id])).rows[0];
    check([row.status, row.is_published, row.slug], ['DRAFT', false, id]);
    check((await page.locator('.cms-record-status').innerText()).includes('Not live'), true);
    check(await page.getByRole('button', { name: 'Publish', exact: true }).count(), 1);
    if (kind === 'course') check([row.fee_inr, row.ugc_approved], [null, false]);
  }
  console.log(`PASS ${checks} labelled-editor browser/data checks; real courses untouched, disposable fixtures removed.`);
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(async () => {
  if (browser) await browser.close();
  await db.query('delete from catalog_working_draft where entity_id=any($1::text[])', [entities]);
  await db.query('delete from catalog_revision where entity_id=any($1::text[])', [entities]);
  await db.query('delete from catalog_fact_check where entity_id=any($1::text[])', [entities]);
  await db.query('delete from cms_audit_log where entity_id=any($1::text[]) or user_id=any($2::uuid[])', [entities, users]);
  await db.query('delete from course where id=any($1::text[])', [entities]);
  await db.query('delete from university where id=any($1::text[])', [entities]);
  await db.query('delete from cms_user where id=any($1::uuid[])', [users]);
  await db.end();
});
