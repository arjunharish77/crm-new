const dialog = (page) => page.getByRole('dialog').last();
const button = (page, name) => page.getByRole('button', { name, exact: true });
const card = (page, name) => page.locator('main section, main [data-slot=card]').filter({ has: page.getByText(name, { exact: true }) }).last();
const openCase = async (page) => {
  await page.locator('main').getByRole('link', { name: /ID card copy rejected/ }).first().click();
  await page.getByLabel('Comment', { exact: true }).waitFor();
  await button(page, 'Accepted documents and formats').waitFor();
};

module.exports = [
  { id: 'service-cases', as: 'admin', path: '/dashboard/cases', ready: (page) => page.getByRole('link', { name: /Status of merit scholarship application/ }) },
  {
    id: 'service-case-new', as: 'counsellor', path: '/dashboard/cases', size: [1280, 1000],
    steps: async (page) => { await button(page, 'Create case').click(); await dialog(page).getByLabel(/^Subject/).fill('Fee receipt not received after payment'); }, clip: dialog,
  },
  { id: 'service-case', as: 'manager', path: '/dashboard/cases', size: [1280, 900], steps: openCase },
  { id: 'service-case-comments', as: 'manager', path: '/dashboard/cases', size: [1280, 1400], steps: async (page) => { await openCase(page); await page.getByLabel('Comment', { exact: true }).fill('Please upload a clear photo of both sides of your ID card.'); }, clip: (page) => card(page, 'Comments') },
  {
    id: 'service-case-email', as: 'manager', path: '/dashboard/cases', size: [1280, 1200],
    steps: async (page) => {
      await openCase(page);
      await page.getByLabel('Comment', { exact: true }).fill('Please upload a clear photo of both sides of your ID card.');
      await page.getByLabel('Internal note').click();
      await button(page, 'Email this answer').click();
      await dialog(page).getByText('Please upload a clear photo').waitFor();
    },
    clip: dialog,
  },
  { id: 'service-case-articles', as: 'manager', path: '/dashboard/cases', size: [1280, 1600], steps: async (page) => { await openCase(page); await button(page, 'Accepted documents and formats').click(); await page.getByText('Was this helpful?').waitFor(); }, clip: (page) => card(page, 'Suggested articles') },
  {
    id: 'service-case-reassign', as: 'manager', path: '/dashboard/cases',
    steps: async (page) => { await openCase(page); await button(page, 'Reassign').click(); await dialog(page).waitFor(); }, clip: dialog,
  },
  { id: 'service-articles-settings', as: 'admin', path: '/dashboard/settings/service/desk', size: [1700, 700], steps: async (page) => { await page.getByRole('tab', { name: 'Knowledge base' }).click(); await button(page, 'Add article').first().waitFor(); }, clip: (page) => page.locator('main') },
];
