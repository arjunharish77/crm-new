/* eslint-disable @typescript-eslint/no-require-imports -- Standalone browser runner. */
// Lead sources: the made-up agencies, Meta form and Google form of scripts/help/demo-sources.ts.
const dialog = (page) => page.getByRole('dialog').last();
const button = (page, name) => page.getByRole('button', { name, exact: true });
const SOURCES = '/dashboard/settings/integrations/lead-sources';
const RULES = '/dashboard/settings/integrations/capture-rules';

// What Meta and Google would answer. Nothing is asked of them.
const answers = async (page) => {
  await page.route('**/api/settings/lead-sources/connections/*/forms*', (route) => route.fulfill({ json: { forms: [
    { id: '2001', name: 'MBA enquiry form', isActive: true, questions: ['full_name', 'phone_number', 'email', 'city', 'which_course'] },
    { id: '2002', name: 'Campus visit form', isActive: true, questions: ['full_name', 'phone_number', 'city'] },
  ] } }));
  await page.route('**/api/settings/lead-sources/connections/*/campaigns*', (route) => route.fulfill({ json: { campaigns: [{ id: '77', name: 'June intake', amount: 14200 }, { id: '78', name: 'BBA intake', amount: 6100 }] } }));
};
const openSource = async (page, name, tab) => {
  await answers(page);
  await page.getByRole('link', { name }).first().click();
  await page.getByRole('heading', { level: 1, name }).waitFor();
  await page.getByRole('tab', { name: tab, exact: true }).click();
  await page.waitForFunction(() => !/Loading…/.test(document.querySelector('main').innerText));
};
const listed = (page) => page.getByRole('link', { name: 'Demo Agency 1' }).first();

// The page of an agency needs the link from its email, so its answer is made up here.
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const agencyLead = (n, state, more = {}) => ({
  id: `demo-${n}`, name: `Demo Student ${n}`, phone: `+9112345678${n}`, email: `demo.student${n}@example.com`, reference: null, row: n - 9, fileName: 'june-leads.xlsx', sentAt: minutesAgo(40 + n), state, reason: null, ...more,
});
const agencyPage = {
  workspace: 'Demo Institute', name: 'Demo Agency 1', isActive: true, person: { name: 'Demo Partner', email: 'demo.partner@example.com' },
  shows: [{ key: 'STATUS', label: 'Status of the lead' }, { key: 'CONTACTED', label: 'Whether somebody has been in touch' }, { key: 'ENROLLED', label: 'Whether it was won' }],
  template: ['Name', 'Phone', 'Email', 'Town'],
  uploads: [{ id: 'u1', fileName: 'june-leads.xlsx', status: 'DONE', total: 6, waiting: 0, made: 4, again: 1, refused: 1, by: 'Demo Partner', createdAt: minutesAgo(48), finishedAt: minutesAgo(46) }],
  leads: { next: null, rows: [
    agencyLead(11, 'NEW', { status: 'Interested', contacted: true, enrolled: false }),
    agencyLead(12, 'NEW', { status: 'New', contacted: false, enrolled: false }),
    agencyLead(13, 'KNOWN'),
    agencyLead(14, 'NEW', { status: 'Interested', contacted: true, enrolled: true }),
    agencyLead(15, 'REFUSED', { phone: null, email: null, reason: 'There is no phone number or email.' }),
    agencyLead(16, 'NEW', { status: 'New', contacted: false, enrolled: false }),
  ] },
};

module.exports = [
  {
    id: 'connect-source-new', as: 'admin', path: SOURCES, size: [1280, 900], ready: listed,
    steps: async (page) => {
      await button(page, 'Add source').first().click();
      await dialog(page).getByRole('radio', { name: /Agency/ }).click();
      await dialog(page).getByLabel('Name').fill('Demo Agency 3');
    }, clip: dialog,
  },
  { id: 'connect-source-fields', as: 'admin', path: SOURCES, size: [1280, 900], ready: listed, steps: (page) => openSource(page, 'Demo Agency 1', 'Fields') },
  {
    id: 'connect-meta-connection', as: 'admin', path: `${SOURCES}?tab=connections`, size: [1280, 900], ready: (page) => page.getByText('Demo Institute on Meta').first(),
    steps: async (page) => {
      await button(page, 'Add connection').first().click();
      await dialog(page).getByLabel('Name').fill('Admissions ads');
    }, clip: dialog,
  },
  { id: 'connect-google-setup', as: 'admin', path: SOURCES, size: [1280, 900], ready: listed, steps: (page) => openSource(page, 'B.Tech search ads', 'Setup') },
  { id: 'connect-agency-people', as: 'admin', path: SOURCES, size: [1280, 900], ready: listed, steps: (page) => openSource(page, 'Demo Agency 1', 'Agency page') },
  {
    id: 'connect-agency-page', as: 'nobody', path: '/agency/demo', size: [1180, 760],
    steps: async (page) => {
      await page.route('**/api/agency/demo*', (route) => route.fulfill({ json: agencyPage }));
      await page.reload();
      await page.getByRole('heading', { name: 'Your leads for Demo Institute' }).waitFor();
    },
  },
  { id: 'connect-source-costs', as: 'admin', path: SOURCES, size: [1280, 900], ready: listed, steps: (page) => openSource(page, 'MBA on Instagram', 'Costs') },
  { id: 'connect-capture-rules', as: 'admin', path: RULES, size: [1280, 900], ready: (page) => page.getByRole('heading', { name: 'Capture rules' }).first() },
];
