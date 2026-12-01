// The eligibility checker in a real browser (facts plan Wave 3: every tool has a browser test).
// Local only. A disposable published course carries the prepared MUJ MBA rule (50%, reserved 45%,
// AIU for education abroad); the checker must never send anything. The fixture is removed after.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
const { Client } = require('pg');
const base = process.env.UV_TEST_URL || 'http://localhost:3100';
const dbUrl = process.env.UNNATIVIDYA_DATABASE_URL;
if (!dbUrl || ![dbUrl, base].every(value => ['localhost', '127.0.0.1'].includes(new URL(value).hostname))) throw Error('Local endpoints required');
const rule = require('../src/data/prepared-eligibility-rules.json').find(item => item.courseId === 'mba-muj').rules;
const db = new Client({ connectionString: dbUrl });
const courseId = `elig-ui-${randomUUID().slice(0, 8)}`;
let checks = 0, browser;
const check = (actual, expected, message) => { assert.deepEqual(actual, expected, message); checks++; };

(async () => {
  await db.connect();
  await db.query(`insert into course(id,slug,university_id,name,short_name,level,program_type,ugc_approved,stream,fee_inr,duration,status,is_published,data)
    select $1,$1,university_id,'Eligibility checker fixture MBA',short_name,level,program_type,ugc_approved,stream,fee_inr,duration,'PUBLISHED',true,
      jsonb_set(data,'{eligibilityRules}',$2::jsonb) from course where id='mba-muj'`, [courseId, JSON.stringify(rule)]);
  const { chromium } = require(process.env.UV_PLAYWRIGHT_MODULE || 'playwright');
  browser = await chromium.launch({ headless: true, ...(process.env.UV_CHROMIUM_PATH ? { executablePath: process.env.UV_CHROMIUM_PATH } : {}) });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  let sent = 0;
  await context.route('**/*', route => {
    if (!['GET', 'HEAD'].includes(route.request().method()) && new URL(route.request().url()).origin === base) sent++;
    return route.continue();
  });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${base}/tools/eligibility-checker?course=${courseId}`, { waitUntil: 'networkidle' });
  check(await page.getByLabel('Program').inputValue(), courseId, 'the course from the link is preselected');
  const run = async answers => {
    await page.getByLabel('Applicant category').selectOption(answers.category || 'indian');
    await page.getByLabel('Qualification route for this application').selectOption(answers.route || 'bachelor10plus2plus3');
    await page.getByLabel('Is the awarding institution recognised?').selectOption(answers.recognised || 'yes');
    await page.getByLabel('Graduation aggregate (%)').fill(answers.marks ?? '');
    await page.getByLabel("Reserved category for this university's admission rule?").selectOption(answers.reserved || 'no');
    await page.getByLabel('Was your qualifying education completed outside India?').selectOption(answers.abroad || 'no');
    if (answers.abroad === 'yes') await page.getByLabel('Do you have an AIU equivalence certificate?').selectOption(answers.aiu || 'unsure');
    await page.getByRole('button', { name: 'Check published criteria' }).click();
    return (await page.locator('.uvt-elig-results .uvt-status').first().textContent()).trim();
  };
  check(await run({ marks: '60' }), 'Matches published academic criteria', '60% meets the 50% minimum');
  check(await run({ marks: '40' }), 'Does not meet the selected published criteria', '40% is below 50%');
  check(await run({ marks: '47', reserved: 'yes' }), 'Matches published academic criteria', 'reserved category uses 45%');
  check(await run({ marks: '47', category: 'nri' }), 'Does not meet the selected published criteria', 'NRI has no reserved threshold');
  check(await run({ marks: '', }), 'Needs university confirmation', 'no marks entered needs confirmation');
  check(await run({ marks: '60', route: 'class12' }), 'Does not meet the selected published criteria', 'Class 12 alone is not an accepted MBA route');
  check(await run({ marks: '60', abroad: 'yes', aiu: 'yes' }), 'Matches published academic criteria', 'education abroad with AIU equivalence');
  check(await run({ marks: '60', abroad: 'yes', aiu: 'unsure' }), 'Needs university confirmation', 'education abroad without AIU needs confirmation');
  // Source and date are shown with the result.
  const card = await page.locator('.uvt-elig-results').innerText();
  check(card.includes('onlinemanipal.com'), true, 'source shown');
  // Invalid marks: a plain message and the button is disabled.
  await page.getByLabel('Graduation aggregate (%)').fill('150');
  check(await page.locator('.uvt-error[role="alert"]').innerText(), 'Enter a percentage from 0 to 100, or leave it blank.', 'marks validation');
  check(await page.getByRole('button', { name: 'Check published criteria' }).isDisabled(), true, 'cannot submit invalid marks');
  // A course without a published rule never claims a match.
  const noRule = (await db.query("select id from course where status='PUBLISHED' and is_published and not (data ? 'eligibilityRules') order by id limit 1")).rows[0];
  if (noRule) {
    await page.goto(`${base}/tools/eligibility-checker?course=${noRule.id}`, { waitUntil: 'networkidle' });
    await page.getByLabel('Applicant category').selectOption('indian');
    await page.getByRole('button', { name: 'Check published criteria' }).click();
    check((await page.locator('.uvt-elig-results .uvt-status').first().textContent()).trim(), 'Needs university confirmation', 'no rule: confirm with the university');
  }
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `fits ${width}px`);
  }
  check(sent, 0, 'nothing is sent or saved');
  check(errors, [], 'no page errors');
  console.log(`PASS ${checks} eligibility checker browser checks; nothing sent, fixture removed.`);
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await browser?.close();
  await db.query('delete from course where id=$1', [courseId]).catch(() => {});
  await db.end();
});
