const settings = '/dashboard/settings';
const dialog = (page) => page.getByRole('dialog').last();
const content = (page) => page.locator('[data-slot="settings-content"]');
const users = async (find) => { const list = await find.get('/api/users'); return Array.isArray(list) ? list : list.items || list.users || list.data; };

module.exports = [
  { id: 'settings-home', path: settings, ready: (page) => page.getByText('Users & access').first() },
  { id: 'settings-users', path: `${settings}/access/users`, size: [1440, 402], ready: (page) => page.getByRole('row', { name: /Demo Counsellor 1/ }).first(), clip: content },
  {
    id: 'settings-user-menu', path: `${settings}/access/users`, ready: (page) => page.getByRole('row', { name: /Demo Counsellor 1/ }).first(),
    steps: async (page) => { await page.getByRole('row', { name: /Demo Counsellor 1/ }).getByRole('button').last().click(); await page.getByRole('menuitem', { name: 'Hand over records' }).waitFor(); },
    clip: (page) => page.getByRole('menu'),
  },
  {
    id: 'settings-user-invite', path: `${settings}/access/users`, size: [1280, 1100],
    steps: async (page) => {
      await page.getByRole('button', { name: 'Invite user' }).click();
      const box = dialog(page);
      await box.getByLabel('Full name').fill('Demo Counsellor 9');
      await box.getByLabel('Email', { exact: true }).fill('counsellor9@example.com');
      await box.locator('input[placeholder]').evaluateAll((inputs) => inputs.forEach((input) => input.removeAttribute('placeholder')));
    }, clip: dialog,
  },
  { id: 'settings-teams', path: `${settings}/access/teams`, ready: (page) => page.getByRole('row').nth(1), clip: content },
  {
    id: 'settings-team-new', path: `${settings}/access/teams`, size: [1280, 1100],
    steps: async (page) => { await page.getByRole('button', { name: 'Create team' }).click(); await dialog(page).getByLabel('Team name').fill('Evening counsellors'); }, clip: dialog,
  },
  {
    id: 'settings-team-page', path: async (find) => { const list = await find.get('/api/teams'); return `${settings}/access/teams/${(list.items || list)[0].id}`; },
    ready: (page) => page.getByText('Conversion rate'), clip: content,
  },
  {
    id: 'settings-role-window', path: `${settings}/access/roles`, size: [1280, 1300],
    steps: async (page) => { await page.getByRole('row', { name: /^Counsellor/ }).getByRole('button', { name: /Edit/ }).click(); await dialog(page).getByLabel('Role name').waitFor(); }, clip: dialog,
  },
  {
    id: 'settings-template-window', path: `${settings}/access/roles?tab=templates`, size: [1280, 1100],
    steps: async (page) => {
      await page.getByRole('tab', { name: 'Permission templates' }).click();
      await page.getByRole('button', { name: 'Create template' }).first().click();
      await dialog(page).getByLabel('Template name').fill('Call centre: phone hidden');
    }, clip: dialog,
  },
  {
    id: 'settings-access-check', path: async (find) => `${settings}/access/review?user=${(await users(find)).find((item) => (item.fullName || item.name) === 'Demo Counsellor 1').id}`,
    ready: (page) => page.getByText('Decided by').first(), clip: content,
  },
  {
    id: 'settings-access-check-why', path: async (find) => `${settings}/access/review?user=${(await users(find)).find((item) => (item.fullName || item.name) === 'Demo Counsellor 1').id}`,
    ready: (page) => page.getByText('Decided by').first(),
    steps: async (page) => {
      await page.getByRole('tab', { name: 'Ask why' }).click();
      await page.getByLabel('Records owned by').click();
      await page.keyboard.type('Demo Counsellor 2', { delay: 20 });
      await page.getByRole('option', { name: /Demo Counsellor 2/ }).first().click();
      await page.getByText('Checking').waitFor({ state: 'detached' });
    }, clip: content,
  },
  {
    id: 'settings-sales-group-new', path: `${settings}/access/sales-groups`,
    steps: async (page) => { await page.getByRole('button', { name: 'Create group' }).first().click(); await dialog(page).getByLabel('Group name').fill('Hindi speakers'); }, clip: dialog,
  },
  { id: 'settings-partners', path: `${settings}/access/partners`, ready: (page) => page.getByText('Demo Partner Company').first(), clip: content },
  {
    id: 'settings-partner-new', path: `${settings}/access/partners`, size: [1280, 1000],
    steps: async (page) => { await page.getByRole('button', { name: 'Add partner' }).click(); await dialog(page).getByLabel('Contact name').waitFor(); }, clip: dialog,
  },
  { id: 'settings-branding', path: `${settings}/workspace/branding`, size: [1280, 1000], ready: (page) => page.getByText('Compact icon (optional)').first(), clip: content },
  { id: 'settings-modules', path: `${settings}/workspace/modules`, size: [1280, 1000], ready: (page) => page.getByRole('table').first(), clip: content },
  { id: 'settings-scim', path: `${settings}/access/provisioning`, ready: (page) => page.getByText('SCIM address').first(), clip: content },
  {
    id: 'settings-api-key-new', path: `${settings}/security/api-keys`, size: [1280, 1100],
    steps: async (page) => { await page.getByRole('button', { name: 'New API key' }).first().click(); await dialog(page).getByLabel('Name', { exact: true }).fill('Website enquiries'); }, clip: dialog,
  },
];
