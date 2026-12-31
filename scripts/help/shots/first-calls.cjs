/* eslint-disable @typescript-eslint/no-require-imports -- Standalone browser runner. */
// First calls, booking pages, alerts, campaigns that go on by themselves and ad results: scripts/help/demo-first-calls.ts.
const dialog = (page) => page.getByRole('dialog').last();
const main = (page) => page.locator('main > *').last();
const button = (page, name) => page.getByRole('button', { name, exact: true });
const calling = '/dashboard/settings/calling';
const byItself = async (find) => (await find.get('/api/call-campaigns')).find((item) => item.name === 'Scholarship reminder');

module.exports = [
  { id: 'calls-first-offer', as: 'third', path: '/dashboard/call-center', size: [1280, 860], ready: (page) => button(page, 'Accept and call'), clip: (page) => page.locator('aside[role=complementary]').filter({ has: button(page, 'Accept and call') }) },
  { id: 'calls-new-leads', as: 'admin', path: '/dashboard/call-center/new-leads', size: [1280, 620], ready: (page) => page.getByRole('table') },
  { id: 'calls-bookings', as: 'manager', path: '/dashboard/call-center/bookings', size: [1280, 720], ready: (page) => page.getByRole('table') },
  {
    id: 'calls-book-for', as: 'counsellor', path: '/dashboard/leads', size: [1280, 900],
    steps: async (page) => {
      await page.locator('main a[href^="/dashboard/leads/"]').first().click();
      await page.waitForURL(/\/dashboard\/leads\/.+/);
      await button(page, 'Add').first().click();
      await page.getByRole('menuitem', { name: 'Booking' }).click();
      await dialog(page).getByRole('button', { name: /^\d+:\d\d [ap]m$/ }).first().waitFor();
    }, clip: dialog,
  },
  { id: 'calls-my-booking-page', as: 'senior', path: '/dashboard/account/booking', size: [1280, 900], ready: (page) => page.getByText('What they can book') },
  { id: 'calls-booking-public', as: 'nobody', path: '/book/demo-admissions', size: [1000, 760], ready: (page) => page.getByRole('heading', { name: 'Talk to admissions' }) },
  {
    id: 'calls-campaign-auto', as: 'counsellor', path: async (find) => `/dashboard/call-center/campaigns/${(await byItself(find)).id}`,
    size: [1000, 700], clip: main,
    // The demo workspace has no phone system: the page is told that there is one, for the usual words.
    steps: async (page) => {
      await page.route('**/api/call-campaigns/phone-system', (route) => route.fulfill({ json: { phone: 'DIALS' } }));
      await page.reload();
      await page.getByText(/Your phone rings, then theirs/).first().waitFor();
    },
  },
  { id: 'settings-first-calls', as: 'admin', path: `${calling}/first-call`, size: [1280, 560], ready: (page) => page.getByText('Website and ads').first() },
  {
    id: 'settings-first-call-who', as: 'admin', path: `${calling}/first-call`, size: [1280, 900],
    steps: async (page) => { await page.getByRole('button', { name: /Website and ads/ }).first().click(); await dialog(page).getByRole('tab', { name: 'Who calls' }).click(); }, clip: dialog,
  },
  { id: 'settings-booking-pages', as: 'admin', path: `${calling}/booking-pages`, size: [1280, 640], ready: (page) => page.getByText('Talk to admissions').first() },
  {
    id: 'settings-booking-page', as: 'admin', path: `${calling}/booking-pages`, size: [1280, 900],
    steps: async (page) => { await page.getByText('Talk to admissions').first().click(); await page.waitForURL(/booking-pages\/.+/); await page.getByText('What they can book').waitFor(); },
  },
  { id: 'my-work-alerts', as: 'counsellor', path: '/dashboard/account/notifications', size: [1280, 900], ready: (page) => page.getByText('Alerts on this device'),
    // A browser without a screen blocks alerts; people see the switch.
    steps: async (page) => {
      await page.addInitScript(() => Object.defineProperty(Notification, 'permission', { get: () => 'default' }));
      await page.reload();
      await page.getByText('Alerts on this device').locator('xpath=ancestor::section[1]').getByRole('switch').or(page.getByText('Alerts on this device').locator('xpath=ancestor::section[1]').getByRole('button')).first().waitFor();
    }, clip: (page) => page.getByText('Alerts on this device').locator('xpath=ancestor::section[1]') },
  { id: 'reports-first-calls', as: 'manager', path: '/dashboard/reports/standard/first_calls', size: [1280, 900], ready: (page) => page.getByText('Called within 5 minutes').first() },
  {
    id: 'connect-ad-results', as: 'admin', path: '/dashboard/settings/integrations/lead-sources', size: [1280, 900], ready: (page) => page.getByRole('link', { name: 'B.Tech search ads' }).first(),
    steps: async (page) => {
      await page.getByRole('link', { name: 'B.Tech search ads' }).first().click();
      await page.getByRole('heading', { level: 1, name: 'B.Tech search ads' }).waitFor();
      await page.getByRole('tab', { name: 'Results', exact: true }).click();
      await page.getByText('What counts').waitFor();
      await page.waitForFunction(() => !/Loading/.test(document.querySelector('main').innerText));
    },
  },
];
