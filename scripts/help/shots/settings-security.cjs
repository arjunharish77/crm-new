const security = '/dashboard/settings/security';
const dialog = (page) => page.getByRole('dialog').last();
const content = (page) => page.locator('[data-slot="settings-content"]');

module.exports = [
  { id: 'settings-audit-log', path: `${security}/audit-log`, ready: (page) => page.getByRole('row').nth(1), clip: content },
  { id: 'settings-sign-ins', path: `${security}/sign-in-activity`, size: [1280, 1000], ready: (page) => page.getByText('Lockouts').first(),
    steps: async (page) => { await page.getByRole('button', { name: 'Signed in', exact: true }).or(page.getByRole('radio', { name: 'Signed in', exact: true })).or(page.getByRole('tab', { name: 'Signed in', exact: true })).first().click(); await page.getByRole('row').nth(1).waitFor(); }, clip: content },
  { id: 'settings-held-contact', path: `${security}/held-contact`, size: [1680, 800], ready: (page) => page.getByRole('row').nth(1), clip: content },
  { id: 'settings-export-activity', path: `${security}/export-activity`, size: [1440, 900], ready: (page) => page.getByText('Rows exported').first(), clip: content },
  {
    id: 'settings-privacy-request', path: `${security}/privacy-requests`,
    steps: async (page) => { await page.getByRole('button', { name: 'New request' }).first().click(); await dialog(page).getByLabel('Contact email').waitFor(); }, clip: dialog,
  },
  {
    id: 'settings-privacy-found', path: `${security}/privacy-requests`,
    steps: async (page) => {
      await page.getByRole('button', { name: 'New request' }).first().click();
      await dialog(page).getByLabel('Contact email').fill('demo.student2@example.com');
      await dialog(page).getByText('Delete their data').click();
      await dialog(page).getByRole('button', { name: 'Find leads' }).click();
      await dialog(page).getByRole('row').nth(1).waitFor();
    },
    clip: dialog,
  },
  {
    id: 'settings-export-rule', path: `${security}/export-rules`,
    steps: async (page) => { await page.getByRole('button', { name: 'Add field' }).first().click(); await dialog(page).getByLabel('Field key').fill('email'); }, clip: dialog,
  },
  { id: 'settings-networks', path: `${security}/networks`, ready: (page) => page.getByText('Only allow sign-in from approved networks'), clip: content },
];
