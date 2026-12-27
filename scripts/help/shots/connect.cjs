const dialog = (page) => page.getByRole('dialog').last();
const button = (page, name) => page.getByRole('button', { name, exact: true });
const INTEGRATIONS = '/dashboard/settings/integrations';
const AI = `${INTEGRATIONS}/ai-apps`;

module.exports = [
  { id: 'connect-integrations', as: 'admin', path: `${INTEGRATIONS}?section=webhooks`, size: [1440, 560], ready: (page) => page.getByText('https://accounts.example.com/crm').first() },
  {
    id: 'connect-webhook-new', as: 'admin', path: `${INTEGRATIONS}?section=webhooks`, size: [1280, 1200],
    steps: async (page) => {
      await button(page, 'Add webhook').first().click();
      await dialog(page).getByLabel('Webhook name').fill('Accounts software');
      await dialog(page).getByLabel('Destination URL').fill('https://accounts.example.com/crm');
      await dialog(page).getByText('Lead created', { exact: true }).click();
    }, clip: dialog,
  },
  { id: 'connect-lead-capture', as: 'admin', path: `${INTEGRATIONS}?section=lead-capture`, ready: (page) => button(page, 'Send test payload'), clip: (page) => button(page, 'Send test payload').locator('xpath=ancestor::section[1]') },
  {
    id: 'connect-marketplace-new', as: 'admin', path: `${INTEGRATIONS}/marketplace`, size: [1280, 1200],
    steps: async (page) => {
      await button(page, 'Register app').first().click();
      await dialog(page).getByLabel('Name', { exact: true }).fill('Fee software');
    }, clip: dialog,
  },
  {
    id: 'connect-ai-people', as: 'admin', path: AI, size: [1280, 700], ready: (page) => page.getByRole('row', { name: /Demo Counsellor 1/ }),
    steps: async (page) => { await page.getByPlaceholder('Search people').fill('counsellor'); await page.getByRole('row', { name: /Demo Admin/ }).waitFor({ state: 'detached' }); },
  },
  {
    id: 'connect-agent-new', as: 'admin', path: `${AI}?section=agents`, size: [1280, 900],
    steps: async (page) => {
      await button(page, 'Add agent').first().click();
      await dialog(page).getByLabel(/^Name/).fill('Morning summary');
    }, clip: dialog,
  },
  { id: 'connect-my-ai-apps', as: 'admin', path: '/dashboard/account/ai-apps', size: [1280, 1000], ready: (page) => page.getByText('What you can ask'), clip: (page) => page.locator('section[aria-labelledby^="ai-steps-"]').first().locator('xpath=..') },
];
