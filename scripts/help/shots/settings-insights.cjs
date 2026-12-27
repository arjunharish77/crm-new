const dialog = (page) => page.getByRole('dialog').last();
const button = (page, name) => page.getByRole('button', { name, exact: true });

module.exports = [
  {
    id: 'settings-insights-note', as: 'admin', path: '/dashboard/settings/analytics/annotations',
    steps: async (page) => {
      await button(page, 'Add note').first().click();
      await dialog(page).getByLabel(/^What happened/).fill('MBA campaign started');
      await dialog(page).getByLabel('Date', { exact: true }).fill('2026-12-15');
    }, clip: dialog,
  },
  { id: 'settings-insights-catalog', as: 'admin', path: '/dashboard/settings/analytics/data-catalog', size: [1280, 760], ready: (page) => page.getByText('Last changed').first() },
  { id: 'settings-insights-payout-rules', as: 'admin', path: '/dashboard/settings/rewards/payout-cycles', size: [1280, 640], ready: (page) => page.getByText('Payout period').first() },
  { id: 'settings-insights-commission', as: 'admin', path: '/dashboard/settings/rewards/commission-rules', size: [1280, 640], ready: (page) => page.getByRole('table').first() },
  {
    id: 'settings-insights-commission-new', as: 'admin', path: '/dashboard/settings/rewards/commission-rules', size: [1280, 1000],
    steps: async (page) => {
      await button(page, 'Add rule').first().click();
      await dialog(page).getByLabel('Name', { exact: true }).fill('10% for our main partner');
      await dialog(page).getByLabel(/^Percentage/).fill('10');
      await dialog(page).getByLabel('Priority', { exact: true }).fill('10');
    }, clip: dialog,
  },
  { id: 'settings-insights-points', as: 'admin', path: '/dashboard/settings/rewards/gamification', size: [1280, 640], ready: (page) => page.getByRole('table').first() },
  {
    id: 'settings-insights-points-new', as: 'admin', path: '/dashboard/settings/rewards/gamification', size: [1280, 1000],
    steps: async (page) => { await button(page, 'Add rule').first().click(); await dialog(page).getByLabel('Name', { exact: true }).fill('Campus visit logged'); }, clip: dialog,
  },
];
