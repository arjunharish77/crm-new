const main = (page) => page.locator('main');
const dialog = (page) => page.getByRole('dialog').last();
const form = async (find) => `/dashboard/forms/${(await find.get('/api/forms')).find((item) => item.name === 'Website enquiry').id}`;
const openAutomation = async (page) => {
  await page.locator('a:visible', { hasText: 'Walk-in: call within the hour' }).first().click();
  await page.getByText('Safety guards').waitFor();
  await page.waitForTimeout(1500);
};
const tab = (name) => async (page) => { await page.getByRole('tab', { name }).first().click(); await page.waitForTimeout(1500); };

module.exports = [
  { id: 'marketing-forms', path: '/dashboard/forms', ready: (page) => page.locator('a:visible', { hasText: 'Website enquiry' }), clip: main },
  { id: 'marketing-form-builder', path: form, size: [1280, 900], ready: (page) => page.getByText('Canvas preview'), clip: main },
  { id: 'marketing-form-submissions', path: form, ready: (page) => page.getByText('Canvas preview'), steps: tab('Submissions'), clip: main },
  { id: 'marketing-form-analytics', path: form, ready: (page) => page.getByText('Canvas preview'), steps: async (page) => { await tab('Analytics')(page); await page.getByText('Performance snapshot').waitFor(); }, clip: main },
  { id: 'marketing-form-placement', path: form, size: [1280, 900], ready: (page) => page.getByText('Canvas preview'), steps: tab('CRM placement'), clip: main },
  { id: 'marketing-automations', path: '/dashboard/automations-v2', ready: (page) => page.locator('a:visible', { hasText: 'Walk-in: call within the hour' }), clip: main },
  { id: 'marketing-automation-builder', path: '/dashboard/automations-v2', size: [1280, 900], steps: openAutomation, clip: main },
  {
    id: 'marketing-automation-steps', path: '/dashboard/automations-v2', size: [1280, 900],
    steps: async (page) => { await openAutomation(page); await page.getByRole('tab', { name: 'Steps' }).click(); await page.getByRole('button', { name: /Add a step after/ }).first().click(); await page.getByText('Add automation step').waitFor(); }, clip: dialog,
  },
  {
    id: 'marketing-automation-triggers', path: '/dashboard/automations-v2', size: [1280, 800],
    steps: async (page) => { await openAutomation(page); await page.getByRole('combobox', { name: 'Trigger', exact: true }).first().click(); const last = page.getByRole('option', { name: 'Portal question asked' }); await last.scrollIntoViewIfNeeded(); await last.waitFor(); }, clip: (page) => page.getByRole('listbox'),
  },
  { id: 'marketing-whatsapp-campaign-new', path: '/dashboard/marketing/campaigns/new?channel=WHATSAPP', size: [1280, 900], ready: (page) => page.getByText('Send through'), clip: main },
  { id: 'marketing-journeys', path: '/dashboard/marketing', ready: (page) => page.getByText('Edit workflow').first(), clip: main },
  {
    id: 'marketing-journey-new', path: '/dashboard/marketing',
    steps: async (page) => { await page.getByRole('button', { name: 'New journey' }).first().click(); await page.getByRole('dialog').getByText('Audience').first().waitFor(); }, clip: dialog,
  },
  {
    id: 'marketing-cost-add', path: '/dashboard/marketing?tab=costs',
    steps: async (page) => { await page.getByRole('button', { name: 'Add cost' }).first().click(); await page.getByRole('dialog').getByText('Amount').first().waitFor(); }, clip: dialog,
  },
];
