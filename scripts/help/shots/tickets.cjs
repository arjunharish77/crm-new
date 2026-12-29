const dialog = (page) => page.getByRole('dialog').last();
const button = (page, name) => page.getByRole('button', { name, exact: true });
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { tickThree, tickedMarks } = require('../ticks.cjs');
const content = (page) => page.locator('main');
const MAIN = /Fee receipt shows the wrong amount/;
// The ticket the pictures show, and the lead it is about.
const ticket = async (find) => (await find.get('/api/internal-tickets?q=Fee+receipt+shows&limit=5')).items[0];
const lead = async (find) => `/dashboard/leads/${(await ticket(find)).link.id}`;
const openTab = async (page) => { await page.getByRole('tab', { name: /^Internal tickets/ }).click(); await page.getByRole('button', { name: MAIN }).waitFor(); };

module.exports = [
  { id: 'tickets-list', as: 'manager', path: '/dashboard/internal-tickets?tab=all&show=all', ready: (page) => page.getByRole('link', { name: MAIN }) },
  { id: 'tickets-list-bulk', as: 'manager', path: '/dashboard/internal-tickets?tab=all&show=all', ready: (page) => page.getByRole('link', { name: MAIN }), steps: tickThree, mark: tickedMarks },
  { id: 'tickets-lead-tab', as: 'counsellor', path: lead, steps: openTab, mark: (page) => [page.getByRole('tab', { name: /^Internal tickets/ }), button(page, 'Raise ticket')] },
  {
    id: 'ticket-raise', as: 'counsellor', path: lead, size: [1280, 1000],
    steps: async (page, { pick }) => {
      await openTab(page);
      await button(page, 'Raise ticket').click();
      await pick(page, dialog(page).getByRole('combobox', { name: /^Category/ }), 'Fees and accounts');
      await dialog(page).getByLabel(/^Subject/).fill('Fee receipt shows the wrong amount');
      await dialog(page).getByLabel(/^Receipt number/).fill('DEMO-2231');
      const message = dialog(page).getByRole('textbox', { name: 'Message' });
      await message.click();
      await page.keyboard.type('The student paid 45,000 but the receipt says 40,000. Can you send a corrected one?');
    },
    clip: dialog,
  },
  { id: 'ticket-page', as: 'manager', path: async (find) => `/dashboard/internal-tickets/${(await ticket(find)).id}`, size: [1280, 860], ready: (page) => page.getByText('Found it. You will get the corrected receipt today.') },
  {
    id: 'ticket-team-note', as: 'manager', path: async (find) => `/dashboard/internal-tickets/${(await ticket(find)).id}`, size: [1280, 860], ready: (page) => page.getByText('Done. The receipt can be printed again now.'),
    steps: async (page) => {
      await page.getByRole('radiogroup', { name: 'What to write' }).getByText('Team note').click();
      await page.getByRole('textbox', { name: /note/i }).click();
      await page.keyboard.type('The student called again. Please send it before 5 pm.');
    },
    mark: (page) => [page.getByText('Done. The receipt can be printed again now.'), button(page, 'Save team note')],
  },
  { id: 'settings-tickets', path: '/dashboard/settings/service/internal-tickets', ready: (page) => page.getByRole('link', { name: 'Fees and accounts' }), clip: content },
  {
    id: 'settings-ticket-category', path: async (find) => `/dashboard/settings/service/internal-tickets/${(await ticket(find)).category.id}?section=people`, size: [1280, 1000],
    ready: (page) => page.getByText('Fewest open tickets').first(), clip: content,
  },
];
