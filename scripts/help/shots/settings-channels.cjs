const settings = '/dashboard/settings';
const dialog = (page) => page.getByRole('dialog').last();
const main = (page) => page.locator('main');

const phoneSystem = async (page, name) => { await page.getByText(name, { exact: true }).first().click(); await page.getByRole('tab', { name: 'Compliance & queues' }).waitFor(); };

const messaging = '/dashboard/settings/messaging';

module.exports = [
  {
    id: 'settings-phone-system', path: `${settings}/integrations?section=phone-system`, size: [1280, 722],
    steps: async (page) => { await phoneSystem(page, 'Plivo'); await page.mouse.move(0, 0); }, clip: main,
  },
  {
    id: 'settings-phone-compliance', path: `${settings}/integrations?section=phone-system`, size: [1280, 1100],
    steps: async (page) => { await phoneSystem(page, 'Plivo'); await page.getByRole('tab', { name: 'Compliance & queues' }).click(); await page.getByText('Do-not-call list').first().waitFor(); }, clip: main,
  },
  { id: 'settings-call-outcomes', path: `${settings}/calling/outcomes`, ready: (page) => page.getByText('Wants a campus visit'), clip: main },
  {
    id: 'settings-call-outcome-edit', path: `${settings}/calling/outcomes`, size: [1280, 1000],
    steps: async (page) => { await page.getByRole('button', { name: 'Edit Interested' }).click(); await page.getByText('Fields on the Disposition form').waitFor(); }, clip: dialog,
  },
  {
    id: 'settings-call-script-edit', path: `${settings}/calling/scripts`, size: [1280, 1000],
    steps: async (page) => { await page.getByRole('button', { name: 'Edit First call to a new enquiry' }).click(); await page.getByLabel('Script content').waitFor(); }, clip: dialog,
  },
  { id: 'settings-call-campaigns', path: `${settings}/calling/campaigns`, ready: (page) => page.getByText('New enquiries: first call'), clip: main },
  {
    id: 'settings-call-campaign-new', path: `${settings}/calling/campaigns`, size: [1280, 900],
    steps: async (page) => {
      await page.getByRole('button', { name: 'Add campaign' }).click();
      const box = page.getByRole('dialog');
      await box.getByLabel('Name', { exact: true }).fill('Fee follow-up');
      await box.getByLabel('Audience source').click();
      await page.getByRole('option', { name: 'List', exact: true }).click();
      await box.getByLabel('List', { exact: true }).click();
      await page.getByRole('option').first().click();
    }, clip: dialog,
  },
  {
    id: 'settings-call-campaign-results', path: async (find) => `${settings}/calling/campaigns/${(await find.get('/api/call-campaigns')).find((item) => item.status === 'ACTIVE').id}/analytics`,
    ready: (page) => page.getByText('People in the campaign'), clip: main,
  },
  { id: 'settings-agent-capacity', path: `${settings}/calling/agent-capacity`, ready: (page) => page.getByText('Demo Counsellor 1').first(), clip: main },
  // Messaging & AI
  { id: 'settings-email-preferences', path: `${messaging}/email?section=preferences`, size: [1280, 900], ready: (page) => page.getByText('Workspace postal address'), clip: main },
  { id: 'settings-whatsapp-accounts', path: `${messaging}/whatsapp`, ready: (page) => page.getByText('Main account'), clip: main },
  {
    id: 'settings-whatsapp-connect', path: `${messaging}/whatsapp`, size: [1280, 900],
    steps: async (page) => { await page.getByRole('button', { name: 'Connect an account' }).first().click(); await page.getByRole('dialog').getByText('App ID (optional)').waitFor(); }, clip: dialog,
  },
  { id: 'settings-sms-blocked', path: `${messaging}/sms?section=blocked`, ready: (page) => page.getByText('They replied STOP').first(), clip: main },
  {
    id: 'settings-sms-template', path: `${messaging}/sms?section=templates`,
    steps: async (page) => {
      await page.getByRole('button', { name: 'New template' }).first().click();
      const box = page.getByRole('dialog');
      await box.getByLabel('Template name').fill('Campus visit reminder');
      await box.getByLabel('Message').fill('Hello {{leadName}}, your campus visit is tomorrow at 11 am. Please bring your marksheet.');
      await box.getByLabel('DLT template ID').fill('DEMO-1001');
    }, clip: dialog,
  },
  {
    id: 'settings-sms-provider', path: `${messaging}/sms`, size: [1280, 1000],
    steps: async (page, { pick }) => {
      await page.getByRole('button', { name: 'Add a provider' }).first().click();
      const box = page.getByRole('dialog');
      await box.getByLabel('Name', { exact: true }).fill('SMS for admissions');
      await pick(page, box.getByRole('combobox', { name: 'SMS provider' }), 'MSG91');
    }, clip: dialog,
  },
  { id: 'settings-sending-limits', path: `${messaging}/sending-limits`, size: [1280, 900], ready: (page) => page.getByText('Daily limit per channel'), clip: main },
  {
    id: 'settings-snippet-new', path: `${messaging}/snippets`,
    steps: async (page) => {
      await page.getByRole('button', { name: 'New snippet' }).first().click();
      const box = page.getByRole('dialog');
      await box.getByRole('textbox').nth(0).fill('office_hours');
      await box.getByRole('textbox').nth(1).fill('Our admissions office is open from 9 am to 6 pm, Monday to Saturday.');
    }, clip: dialog,
  },
  { id: 'settings-ai-assistant', path: `${messaging}/ai-assistant`, size: [1280, 1000], ready: (page) => page.getByText('Provider mode'), clip: main },
];
