/* eslint-disable @typescript-eslint/no-require-imports -- Standalone CommonJS browser runner. */
// Uses the local test account. Drafts are deliberately never saved.
const { chromium, discardChanges } = require('./ui-lib.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
async function main() {
  if (!process.env.CRM_AUDIT_AUTH_STATE) throw new Error('Set CRM_AUDIT_AUTH_STATE.');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CRM_CHROMIUM_PATH || undefined });
  const output = process.env.CRM_UI_OUTPUT || path.resolve('ui-audit-2026-09/phase-e-settings-interactions');
  const base = require('./ui-lib.cjs').BASE;
  fs.mkdirSync(output, { recursive: true });
  const results = [];
  try {
    const context = await browser.newContext({ storageState: process.env.CRM_AUDIT_AUTH_STATE, viewport: { width: 390, height: 720 } });
    const page = await context.newPage();
    await page.goto(base + '/dashboard/settings/service/desk');
    const section = page.getByRole('combobox', { name: 'Service desk section', exact: true });
    await section.waitFor();
    // Adding and editing happen in a window since 24 Dec 2026 (the "New … name" boxes under each list are gone):
    // the window opens over the list, and Escape closes it with nothing saved.
    for (const [value, button, draft] of [['types', 'Add type', 'Unsaved type draft'], ['statuses', 'Add status', 'Unsaved status draft']]) {
      await section.selectOption(value);
      await page.locator('[role="tabpanel"]:not([hidden])').getByRole('button', { name: button, exact: true }).first().click();
      const addDialog = page.getByRole('dialog');
      await addDialog.getByRole('textbox', { name: /^Name/ }).fill(draft);
      const bounds = await addDialog.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 391 && bounds.y >= 0 && bounds.y + bounds.height <= 721, button + ' window fits the screen');
      await page.keyboard.press('Escape');
      await discardChanges(page); // typed text is never thrown away without asking (since 24 Dec 2026)
      await addDialog.waitFor({ state: 'detached' });
      assert.equal(await page.getByText(draft, { exact: true }).count(), 0);
    }
    results.push({ scenario: 'Service Desk add windows open, fit and close without saving', result: 'passed', fixture: false });
    for (const value of ['types', 'statuses', 'priorities', 'queues', 'sla', 'macros', 'kb', 'inbound']) {
      await page.setViewportSize({ width: 390, height: 720 });
      await section.selectOption(value);
      await page.waitForTimeout(600);
      for (const width of [320, 1280]) {
        await page.setViewportSize({ width, height: 720 });
        await page.waitForTimeout(300);
        const geometry = await page.evaluate(() => ({ document: document.documentElement.scrollWidth, width: innerWidth }));
        assert.ok(geometry.document <= width + 1, value + ' document overflow: ' + JSON.stringify(geometry));
        const controls = await page.locator('[data-slot="settings-content"]').locator('input:visible,button:visible,select:visible,textarea:visible').evaluateAll(elements => elements.filter(element => { /* a table that scrolls sideways inside its own box may run past the edge (DESIGN_SYSTEM section 9) */ for (let box = element.parentElement; box; box = box.parentElement) if (['auto', 'scroll'].includes(getComputedStyle(box).overflowX) && box.scrollWidth > box.clientWidth + 1) return false; return true; }).map(element => ({ label: element.getAttribute('aria-label') || element.textContent?.trim().slice(0,60), left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right })));
        assert.ok(controls.every(control => control.left >= 0 && control.right <= width + 1), value + ' clipped controls: ' + JSON.stringify(controls.filter(control => control.left < 0 || control.right > width + 1)));
        await page.screenshot({ path: path.join(output, 'service-' + value + '-' + width + '.png') });
        results.push({ scenario: 'Service Desk ' + value + ' containment', width, result: 'passed', fixture: false });
      }
    }
    await page.setViewportSize({ width: 390, height: 667 });
    await page.goto(base + '/dashboard/settings/access/roles?tab=templates');
    // With no template yet the empty message offers the same button as the header: either one will do.
    await page.getByRole('button', { name: 'Create template', exact: true }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Template name', { exact: true }).fill('Unsaved permissions draft');
    // "Module or type" is the app's own pick list since 23 Dec 2026: open it and choose, twice.
    const moduleList = dialog.getByLabel('Module or type', { exact: true });
    await moduleList.click();
    const options = page.getByRole('option');
    const optionCount = await options.count();
    if (optionCount > 1) {
      await options.nth(1).click();
      await moduleList.click();
      await page.getByRole('option').nth(0).click();
    } else {
      await page.keyboard.press('Escape');
    }
    assert.equal(await dialog.getByLabel('Template name', { exact: true }).inputValue(), 'Unsaved permissions draft');
    await dialog.getByRole('button', { name: 'Save template', exact: true }).scrollIntoViewIfNeeded();
    const bounds = await dialog.boundingBox();
    assert.ok(bounds && bounds.x >= 15 && bounds.x + bounds.width <= 376 && bounds.y >= 15 && bounds.y + bounds.height <= 653);
    await page.screenshot({ path: path.join(output, 'permission-template-dialog.png') });
    await page.keyboard.press('Escape');
    await discardChanges(page); // asks like the other windows (since 27 Dec 2026)
    await dialog.waitFor({ state: 'detached' });
    results.push({ scenario: 'Permission scope switch preserves draft; dialog fits; Escape asks before the draft is discarded', result: 'passed', fixture: false });
    await page.close();
    // Unavailable policy data must never turn into editable default policies.
    const failed = await context.newPage();
    let unavailable = true;
    await failed.route('**/api/settings/task-sla-policies', route => route.fulfill({ status: unavailable ? 503 : 200, contentType: 'application/json', body: JSON.stringify(unavailable ? { message: 'UI fixture: unavailable' } : []) }));
    await failed.goto(base + '/dashboard/settings/automation/service-levels');
    const error = failed.getByRole('alert').filter({ hasText: "The service levels couldn't be loaded." });
    await error.waitFor();
    await failed.waitForTimeout(1500);
    assert.equal(await failed.getByRole('button', { name: 'Save', exact: true }).count(), 0);
    unavailable = false;
    await error.getByRole('button', { name: 'Try again' }).click();
    await failed.getByRole('row', { name: 'Urgent priority', exact: true }).waitFor();
    results.push({ scenario: 'SLA load failure blocks editing; Retry recovers', result: 'passed', fixture: true });
    await failed.close();
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(results, null, 2));
    console.log(`PASS: ${results.length} settings section, draft, dialog and error-state checks.`);
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
