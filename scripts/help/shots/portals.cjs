const dialog = (page) => page.getByRole('dialog').last();
const main = (page) => page.locator('main');
const button = (page, name) => page.getByRole('button', { name, exact: true });
const tab = (page, name) => page.getByRole('tab', { name });
const payments = '/dashboard/settings/service/portal-payments';
// The portal and the application the pictures show: no. 1006 is sent in, paid, with files and a question.
const portal = async (find, rest = '') => `/dashboard/portals/${(await find.get('/api/portals')).portals.find((item) => item.name === 'Admissions').id}${rest}`;
const submission = async (find) => {
  const id = (await portal(find)).split('/').pop();
  const { submissions } = await find.get(`/api/portals/submissions?portalId=${id}&q=1006`);
  return portal(find, `?tab=submissions&submission=${submissions.find((item) => item.number === 1006).id}`);
};
const at = (rest) => (find) => portal(find, rest);
const builder = { path: at('/design'), size: [1440, 860], ready: (page) => page.locator('[data-canvas-page]') };
const openTab = async (page, name) => { await dialog(page).getByRole('tab', { name }).click(); };
const openFee = async (page, name) => { await page.getByRole('button', { name, exact: true }).first().click(); await dialog(page).getByText('What happened', { exact: true }).waitFor(); };

module.exports = [
  { id: 'portals-list', path: '/dashboard/portals', ready: (page) => page.getByText('Student services').filter({ visible: true }).first(), mark: (page) => [button(page, 'New portal')] },
  {
    id: 'portal-new', path: '/dashboard/portals', size: [1280, 1000],
    steps: async (page) => { await button(page, 'New portal').click(); await dialog(page).getByLabel(/^Name/).fill('Scholarships'); }, clip: dialog,
  },
  { id: 'portal-page', path: at(''), size: [1280, 860], ready: (page) => page.getByRole('link', { name: 'apply.example.com' }) },
  // The builder
  { id: 'portal-builder', ...builder, mark: (page) => [page.getByRole('navigation', { name: 'Builder panels' }), page.getByRole('radiogroup', { name: 'What to work on' }), page.getByRole('radiogroup', { name: 'Screen size' }), button(page, 'Publish to live')] },
  { id: 'portal-builder-phone', ...builder, steps: async (page) => { await page.getByRole('radio', { name: 'Phone', exact: true }).click(); } },
  {
    id: 'portal-form', ...builder,
    steps: async (page) => {
      await page.getByRole('radiogroup', { name: 'What to work on' }).getByText('Forms', { exact: true }).click();
      await page.getByLabel('Form', { exact: true }).waitFor();
      await page.getByText('Date of birth').first().click();
    },
  },
  {
    id: 'portal-translations', ...builder,
    steps: async (page) => { await page.getByRole('radiogroup', { name: 'What to work on' }).getByText('Translations', { exact: true }).click(); await page.getByPlaceholder('Find words').waitFor(); },
  },
  {
    id: 'portal-publish', ...builder,
    steps: async (page) => { await button(page, 'Publish to live').click(); await dialog(page).getByLabel('Note').fill('First texts in Hindi'); }, clip: dialog,
  },
  // The portal's page
  { id: 'portal-versions', path: at('?tab=versions'), ready: (page) => page.getByText('Asks about work experience').first(), clip: main },
  { id: 'portal-testers', path: at('?tab=testers'), ready: (page) => page.getByText('demo.counsellor1@example.com').filter({ visible: true }).first(), clip: main },
  { id: 'portal-addresses', path: at('?tab=addresses'), size: [1280, 900], ready: (page) => page.getByText('admissions.example.com').first(), clip: main },
  { id: 'portal-sign-in', path: at('?tab=settings&section=sign-in'), size: [1280, 860], ready: (page) => page.getByText('How people sign in', { exact: true }), clip: main },
  { id: 'portal-privacy', path: at('?tab=settings&section=privacy'), size: [1280, 900], ready: (page) => page.getByText('Agreeing', { exact: true }), clip: main },
  { id: 'portal-stage-words', path: at('?tab=settings&section=stages'), size: [1280, 630], ready: (page) => page.getByText('Words for each stage', { exact: true }), clip: main },
  // What people sent
  { id: 'portal-submissions', as: 'manager', path: at('?tab=submissions'), ready: (page) => page.getByText('Opened again').first() },
  { id: 'portal-submission-files', as: 'manager', path: submission, size: [1280, 900], steps: async (page) => { await openTab(page, /^Files/); await button(dialog(page), 'Accept').first().waitFor(); }, clip: dialog },
  {
    id: 'portal-ask-change', as: 'manager', path: submission, size: [1280, 900],
    steps: async (page) => {
      await button(dialog(page), 'Ask for a change').click();
      await dialog(page).getByLabel('Education', { exact: true }).click();
      await dialog(page).getByLabel(/^What has to change/).fill('Please add the year of your Class 12 exam.');
    }, clip: dialog,
  },
  // Money
  { id: 'portal-fees', path: at('?tab=payments&pay=fees'), ready: (page) => page.getByText('First-year fee').first(), clip: main },
  {
    id: 'portal-fee-new', path: at('?tab=payments&pay=fees'), size: [1280, 1100], ready: (page) => page.getByText('First-year fee').first(),
    steps: async (page) => {
      await button(page, 'Add fee').click();
      const box = dialog(page);
      await box.getByLabel(/^Name/).first().fill('Hostel fee');
      await box.getByLabel(/^Amount/).first().fill('45000');
      await box.getByRole('switch', { name: 'Pay in instalments' }).click();
      await box.getByLabel('Instalment 1: amount').fill('25000');
      await box.getByLabel('Instalment 2: amount').fill('20000');
    }, clip: dialog,
  },
  { id: 'portal-charges', as: 'manager', path: at('?tab=payments'), ready: (page) => page.getByText('First-year fee: At admission').first(), clip: main },
  {
    id: 'portal-record-payment', as: 'manager', path: at('?tab=payments'), size: [1280, 900], ready: (page) => page.getByText('First-year fee: At admission').first(),
    steps: async (page, { pick }) => {
      await openFee(page, 'First-year fee: At admission');
      await button(dialog(page), 'Record a payment').click();
      const box = dialog(page);
      await box.getByLabel(/^Amount/).fill('30000');
      await pick(page, box.getByRole('combobox', { name: /^How it was paid/ }), 'Cheque');
      await box.getByLabel(/^Number of the cheque or transfer/).fill('004518');
    }, clip: dialog,
  },
  { id: 'portal-refunds', path: at('?tab=payments&pay=refunds'), ready: (page) => button(page, 'Approve'), clip: main, mark: (page) => [button(page, 'Approve'), button(page, 'Decline')] },
  { id: 'settings-portal-payments', path: payments, ready: (page) => page.getByText('Practice account').first(), clip: main },
  {
    id: 'settings-gateway-connect', path: payments, size: [1280, 900],
    steps: async (page) => { await button(page, 'Connect a gateway').first().click(); await dialog(page).getByText('Test account').first().waitFor(); }, clip: dialog,
  },
  { id: 'settings-portal-receipts', path: `${payments}?section=rules`, size: [1280, 1000], ready: (page) => page.getByText('Who approves').first(), clip: main },
  // Interviews
  { id: 'portal-interview-settings', path: at('?tab=settings&section=interviews'), size: [1280, 1190], ready: (page) => page.getByText('People can book an interview').first(), clip: main },
  { id: 'portal-interviews-list', as: 'manager', path: at('?tab=interviews'), ready: (page) => page.getByText('Every interviewer'), clip: main },
  { id: 'portal-interviewers', as: 'manager', path: at('?tab=interviews&show=times'), size: [1280, 1000], ready: (page) => button(page, 'Add interviewers'), clip: main },
  {
    id: 'portal-interview', as: 'manager', path: at('?tab=interviews&when=OPEN'), size: [1280, 900],
    steps: async (page) => { await page.locator('main tbody button').first().click(); await button(dialog(page), 'It was held').waitFor(); }, clip: dialog,
    mark: (page) => [button(dialog(page), 'It was held'), button(dialog(page), "They weren't there"), button(dialog(page), 'Change'), button(dialog(page), 'Cancel it')],
  },
  {
    id: 'portal-interview-change', as: 'manager', path: at('?tab=interviews'), size: [1280, 900],
    steps: async (page) => { await page.locator('main tbody button').first().click(); await button(dialog(page), 'Change').click(); await dialog(page).getByText('Meeting link').first().waitFor(); }, clip: dialog,
  },
  // What people hear and see
  { id: 'portal-news', path: at('?tab=settings&section=messages'), size: [1280, 1200], ready: (page) => page.getByText('What they hear, and how'), clip: main },
  {
    id: 'portal-news-template', path: at('?tab=settings&section=messages'), size: [1280, 1100],
    steps: async (page) => { await page.getByRole('button', { name: /^A document has to be sent again, WhatsApp/ }).click(); await dialog(page).getByText('Template', { exact: true }).first().waitFor(); }, clip: dialog,
  },
  {
    id: 'portal-shown-fields', path: at('?tab=settings&section=stages'), size: [1280, 1400], ready: (page) => page.getByText('Fields of the CRM they see'),
    clip: (page) => page.locator('section').filter({ hasText: 'Fields of the CRM they see' }).last(),
  },
  // Results, and work for somebody
  { id: 'portal-results', as: 'manager', path: at('?tab=results'), size: [1280, 1215], ready: (page) => page.getByText('Where people stop').first(), clip: main },
  {
    id: 'portal-fill-for', as: 'admin', path: at('?tab=submissions'), size: [1280, 900],
    steps: async (page) => { await button(page, 'For a person').click(); await page.getByRole('menuitem', { name: 'Fill in for somebody' }).click(); await dialog(page).getByText('Programme', { exact: true }).waitFor(); }, clip: dialog,
  },
  {
    id: 'portal-submission-more', as: 'admin', path: submission, size: [1280, 900],
    steps: async (page) => { await button(dialog(page), 'More').click(); await page.getByRole('menu').waitFor(); },
  },
  {
    id: 'portal-invite', as: 'admin', path: '/dashboard/leads', size: [1280, 900],
    steps: async (page, { pick }) => {
      await page.getByRole('link', { name: 'Demo Student 2', exact: true }).filter({ visible: true }).first().click();
      await page.getByRole('tab', { name: 'Activity', exact: true }).waitFor(); await button(page, 'More actions').click(); await page.getByRole('menuitem', { name: 'Send portal link' }).click();
      await dialog(page).getByText('Sent before').waitFor();
      const choice = dialog(page).getByRole('combobox', { name: 'Portal' });
      if (await choice.isVisible()) await pick(page, choice, 'Admissions');
      await dialog(page).getByLabel('SMS').waitFor();
    }, clip: dialog,
  },
  // Everything on one page, and a step that waits
  {
    id: 'portal-journey', ...builder, size: [1440, 1000],
    steps: async (page) => { await page.getByRole('navigation', { name: 'Builder panels' }).getByText('Pages', { exact: true }).click(); await page.getByRole('button', { name: /^Your application/ }).first().click(); await page.getByText('Before you can send it in').first().waitFor(); }, clip: (page) => page.locator('[data-canvas-page]').first(),
  },
  {
    id: 'portal-person-interview', ...builder, size: [1440, 1000],
    steps: async (page) => { await page.getByRole('navigation', { name: 'Builder panels' }).getByText('Pages', { exact: true }).click(); await page.getByRole('button', { name: /^Status/ }).first().click(); await page.getByText('Book this time').first().waitFor(); },
    clip: (page) => page.locator('[data-canvas-page] [data-node]').filter({ hasText: 'Book this time' }).last(),
  },
  {
    id: 'portal-step-opens', ...builder, size: [1440, 1000],
    steps: async (page) => {
      await page.getByRole('radiogroup', { name: 'What to work on' }).getByText('Forms', { exact: true }).click();
      await page.getByLabel('Form', { exact: true }).waitFor();
      await page.getByRole('button', { name: /^\d\s*Documents/ }).first().click(); await page.getByText('After these fees are paid').waitFor();
    },
  },
];
