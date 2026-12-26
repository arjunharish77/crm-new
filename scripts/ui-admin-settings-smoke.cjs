/* eslint-disable @typescript-eslint/no-require-imports -- Standalone browser runner. */
// Read-only navigation and unsaved drafts; response fixtures never modify the server.
const { chromium, settle } = require('./ui-lib.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
async function main() {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CRM_CHROMIUM_PATH || undefined });
  const output = process.env.CRM_UI_OUTPUT || path.resolve('ui-audit-2026-09/phase-e-admin-interactions');
  const base = require('./ui-lib.cjs').BASE;
  fs.mkdirSync(output, { recursive: true });
  const results = [];
  try {
    const context = await browser.newContext({ storageState: process.env.CRM_AUDIT_AUTH_STATE, viewport: { width: 390, height: 720 } });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    async function fit(name, scope, fixture = false) {
      for (const width of [320, 1280]) {
        await page.setViewportSize({ width, height: 720 });
        await page.waitForTimeout(300);
        await settle(page); // a side panel takes half a second to slide in
        const doc = await page.evaluate(() => document.documentElement.scrollWidth);
        assert.ok(doc <= width + 1, name + ': document width ' + doc);
        const controls = await scope.locator('input:visible,button:visible,select:visible,textarea:visible').evaluateAll(els => els.filter(el => { if (el.closest('table')) return false; /* a row that scrolls sideways on its own may run past the edge */ for (let box = el.parentElement; box; box = box.parentElement) if (['auto', 'scroll'].includes(getComputedStyle(box).overflowX) && box.scrollWidth > box.clientWidth + 1) return false; return true; }).map(el => ({ name: el.getAttribute('aria-label') || el.textContent?.trim().slice(0,60), x: el.getBoundingClientRect().left, right: el.getBoundingClientRect().right, client: el.clientWidth, scroll: el.scrollWidth })));
        assert.ok(controls.every(el => el.x >= 0 && el.right <= width + 1), name + ': clipped controls ' + JSON.stringify(controls.filter(el => el.x < 0 || el.right > width + 1)));
        await page.screenshot({ path: path.join(output, name + '-' + width + '.png') });
        results.push({ scenario: name, width, fixture, result: 'passed' });
      }
    }
    await page.goto(base + '/dashboard/settings/access/roles');
    await page.getByRole('button', { name: 'Create role', exact: true }).first().waitFor();
    await page.waitForTimeout(2000);
    await page.getByRole('button', { name: 'Create role', exact: true }).first().click();
    let dialog = page.getByRole('dialog');
    await dialog.getByLabel('Role name', { exact: true }).fill('Unsaved role draft');
    await dialog.getByLabel('Leads', { exact: true }).click();
    await page.getByRole('option', { name: /^Create and edit/ }).click();
    assert.equal(await dialog.getByLabel('Role name', { exact: true }).inputValue(), 'Unsaved role draft');
    assert.equal(await dialog.getByLabel('Leads', { exact: true }).innerText(), 'Create and edit');
    await fit('role-editor', dialog);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 390, height: 720 });
    await page.goto(base + '/dashboard/settings/access/users');
    await page.getByRole('button', { name: 'Invite user', exact: true }).first().click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Full name', { exact: true }).fill('Unsaved invitation');
    await fit('invite-user-editor', dialog);
    assert.equal(await dialog.getByLabel('Full name', { exact: true }).inputValue(), 'Unsaved invitation');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await page.goto(base + '/dashboard/settings/automation/assignment-rules');
    await page.getByRole('button', { name: 'Add rule', exact: true }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Rule name', { exact: true }).fill('Unsaved assignment rule');
    await fit('assignment-rule-editor', dialog);
    assert.equal(await dialog.getByLabel('Rule name', { exact: true }).inputValue(), 'Unsaved assignment rule');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    for (const [routePath, endpoint, message] of [
      ['roles', '/roles', "The roles couldn't be loaded."],
      ['users', '/users', "The users couldn't be loaded."],
      ['assignment-rules', '/assignment/rules', 'Unable to load assignment rules.'],
      ['security/audit-log', '/governance/audit-logs', "We couldn't load these entries."],
      ['security/privacy-requests', '/governance/gdpr/requests', "Privacy requests couldn't be loaded."],
    ]) {
      let unavailable = true;
      const pattern = '**/api' + endpoint + '{,?*}';
      const handler = route => route.fulfill({ status: unavailable ? 503 : 200, contentType: 'application/json', body: JSON.stringify(unavailable ? { message: 'UI fixture: unavailable' } : []) });
      await page.route(pattern, handler);
      await page.goto(base + '/dashboard/settings/' + routePath);
      const alert = page.getByRole('alert').filter({ hasText: message });
      await alert.waitFor();
      unavailable = false;
      await alert.getByRole('button', { name: /^(Retry|Try again)$/ }).click();
      await alert.waitFor({ state: 'detached' });
      results.push({ scenario: routePath + ' load failure and Retry', fixture: true, result: 'passed' });
      await page.unroute(pattern, handler);
      console.log('PASS Retry', routePath);
    }
    await page.goto(base + '/dashboard/settings/security/audit-log');
    await page.setViewportSize({ width: 390, height: 720 });
    await page.screenshot({ path: path.join(output, 'audit-navigation.png') });
    console.log('Navigation URL', page.url());
    assert.match(await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button').first().innerText(), /Audit log/);
    await fit('audit-filter-controls', page.locator('[data-slot="settings-content"]'));
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(results, null, 2));
    console.log('PASS ' + results.length + ' admin settings checks');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
