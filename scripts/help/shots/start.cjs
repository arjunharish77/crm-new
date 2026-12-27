const accountMenu = async (page) => { await page.getByRole('button', { name: 'Account menu' }).click(); await page.getByRole('menuitem', { name: 'Log out' }).waitFor(); };
const search = (page) => page.getByRole('button', { name: 'Search or run a command' });

module.exports = [
  { id: 'sign-in', as: 'nobody', path: '/login?workspace=00000000-0000-4000-8000-00000000be1b', size: [900, 700], ready: (page) => page.getByRole('button', { name: 'Sign in' }) },
  {
    id: 'screen-parts', as: 'counsellor', path: '/dashboard',
    mark: (page) => [page.locator('aside, nav').first(), search(page), page.getByRole('button', { name: 'Create record' }), page.getByRole('button', { name: /^Help/ })],
  },
  {
    id: 'help-panel', as: 'counsellor', path: '/dashboard/leads', ready: (page) => page.getByRole('table').first(),
    steps: async (page) => { await page.getByRole('button', { name: 'Help', exact: true }).click(); await page.getByRole('heading', { name: 'About this screen' }).waitFor(); },
  },
  { id: 'account-menu', as: 'admin', path: '/dashboard', steps: accountMenu, clip: (page) => page.getByRole('menu') },
  {
    id: 'search-results', as: 'admin', path: '/dashboard',
    steps: async (page) => { await search(page).click(); await page.keyboard.type('Demo Student 12', { delay: 20 }); await page.getByRole('option', { name: /Demo Student 12/ }).first().waitFor(); },
    clip: (page) => page.getByRole('dialog'),
  },
  { id: 'account-profile', as: 'counsellor', path: '/dashboard/account', clip: (page) => page.locator('main') , size: [1280, 640] },
  { id: 'two-factor', as: 'counsellor', path: '/dashboard/account/security', steps: async (page, { openSection }) => openSection(page, 'Sign-in and security', 'Two-factor sign-in'), clip: (page) => page.locator('main') },
  { id: 'preferences', as: 'counsellor', path: '/dashboard/account/preferences', clip: (page) => page.locator('main') },
  { id: 'shortcuts', as: 'counsellor', path: '/dashboard', steps: async (page) => { await page.locator('body').press('Shift+?'); await page.getByRole('dialog').waitFor(); }, clip: (page) => page.getByRole('dialog') },
];
