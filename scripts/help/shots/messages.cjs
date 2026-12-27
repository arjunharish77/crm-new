const main = (page) => page.locator('main');
const dialog = (page) => page.getByRole('dialog').last();
const openMyLead = async (page) => {
  await page.locator('main a[href^="/dashboard/leads/"]').first().click();
  await page.waitForURL(/\/dashboard\/leads\/.+/);
  await page.getByRole('button', { name: 'Call', exact: true }).first().waitFor();
};
const openCampaign = (name) => async (page) => {
  await page.locator('a:visible', { hasText: name }).first().click();
  await page.waitForURL(/\/campaigns\/[0-9a-f-]{36}/);
  await page.getByRole('heading', { name }).waitFor();
};
// Opening a chat marks it read; the pictures must leave the made-up chats as they are.
const keepUnread = (page) => page.route('**/api/communications/whatsapp/chats/*/read', (route) => route.abort());
const openChats = async (page) => { await keepUnread(page); await page.getByRole('button', { name: /WhatsApp chats/ }).click(); await page.getByText('Open inbox').waitFor(); await page.getByText('Demo Student 1', { exact: true }).last().waitFor(); };
const chatWindow = (page) => page.getByText('Open inbox').locator('xpath=ancestor::*[@aria-label="WhatsApp chats"][1]');
const whatsappTemplates = '/dashboard/settings/messaging/whatsapp?section=templates';
const campaigns = '/dashboard/communications/campaigns';

module.exports = [
  {
    id: 'messages-send-email', as: 'counsellor', path: '/dashboard/leads',
    steps: async (page) => {
      await openMyLead(page);
      await page.getByRole('button', { name: 'Email', exact: true }).first().click();
      const box = page.getByRole('dialog');
      await box.getByLabel('Subject').fill('Your counselling session');
      await box.locator('[contenteditable=true]').click();
      await page.keyboard.type('Hello, thank you for your time today. Your counselling session is on Saturday at 11 am.');
    }, clip: dialog,
  },
  {
    id: 'messages-new-campaign', path: campaigns,
    steps: async (page) => { await page.getByRole('button', { name: 'New campaign' }).or(page.getByRole('link', { name: 'New campaign' })).first().click(); await page.getByText('Which channel is it for?').waitFor(); }, clip: dialog,
  },
  { id: 'messages-campaigns', path: campaigns, ready: (page) => page.locator('a:visible', { hasText: 'Document checklist nudge' }), clip: main },
  { id: 'messages-email-campaign-new', path: `${campaigns}/new`, size: [1280, 1250], ready: (page) => page.getByText('Ready to submit'), clip: main },
  { id: 'messages-email-campaign', path: campaigns, size: [1280, 900], steps: openCampaign('New enquiry welcome email'), clip: main },
  { id: 'messages-sms-campaign', path: campaigns, steps: openCampaign('Document checklist nudge'), clip: main },
  { id: 'messages-email-templates', path: '/dashboard/communications/templates', ready: (page) => page.getByText('Drag-and-drop').first(), clip: main },
  { id: 'messages-template-builder', path: '/dashboard/communications/templates/new?type=blocks', size: [1280, 1000], ready: (page) => page.getByText('Email settings').first(), clip: main },
  { id: 'messages-email-reports', path: '/dashboard/communications/reports', size: [1280, 900], ready: (page) => page.getByText('Email delivery').first(), clip: main },
  { id: 'messages-chat-button', as: 'counsellor', chat: true, path: '/dashboard/leads', steps: openChats },
  {
    id: 'messages-chat', as: 'counsellor', chat: true, path: '/dashboard/leads',
    steps: async (page) => { await openChats(page); await page.locator('[aria-label="WhatsApp chats"] button', { hasText: 'Demo Student 2' }).first().click(); await page.getByText('Noted. I will call you').last().waitFor(); await page.waitForTimeout(1000); },
    clip: (page) => page.locator('#whatsapp-window'),
  },
  {
    id: 'messages-inbox', as: 'counsellor', path: '/dashboard/communications/whatsapp',
    steps: async (page) => { await keepUnread(page); await page.locator('main button:visible, main a:visible', { hasText: 'Demo Student 2' }).first().click(); await page.getByText('Noted. I will call you').filter({ visible: true }).first().waitFor(); await page.waitForTimeout(1200); }, clip: main,
  },
  { id: 'messages-log', path: '/dashboard/communications/whatsapp-log', ready: (page) => page.getByText('Demo Student 2').filter({ visible: true }), clip: main },
  {
    id: 'messages-do-not-contact', as: 'counsellor', path: '/dashboard/leads', size: [1280, 1000],
    steps: async (page) => { await openMyLead(page); await page.getByText('Can be contacted').click(); await page.getByText('Do not Email', { exact: true }).waitFor(); },
    clip: (page) => page.getByText('Can be contacted').locator('xpath=ancestor::section[1]'),
  },
  { id: 'messages-whatsapp-templates', path: whatsappTemplates, ready: (page) => page.getByText('Welcome enquiry').first(), clip: main },
  {
    id: 'messages-whatsapp-template-setup', path: whatsappTemplates, size: [1280, 900],
    steps: async (page) => { await page.getByRole('button', { name: 'Set up Fee reminder' }).click(); await page.getByRole('dialog').getByText('How it will look').or(page.getByRole('dialog').getByText('On the phone')).first().waitFor(); }, clip: dialog,
  },
  {
    id: 'messages-whatsapp-template-new', path: whatsappTemplates, size: [1280, 1000],
    steps: async (page) => {
      await page.getByRole('button', { name: 'New template' }).first().click();
      const box = page.getByRole('dialog');
      await box.getByLabel('Name', { exact: false }).first().fill('Campus visit reminder');
      await box.getByLabel('Message', { exact: false }).first().fill('Hello, your campus visit is tomorrow at 11 am. Please bring your marksheet.');
    }, clip: dialog,
  },
];
