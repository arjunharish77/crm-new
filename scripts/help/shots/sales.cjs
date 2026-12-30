/* eslint-disable @typescript-eslint/no-require-imports */
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const dialog = (page) => page.getByRole('dialog').last();
const button = (page, name) => page.getByRole('button', { name, exact: true });
const open = (list, name) => async (page) => {
  await page.locator('main').getByRole('link', { name, exact: true }).first().click();
  await page.waitForURL(new RegExp(`${list}/[0-9a-f-]{20,}`));
  await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
};
const openLead = async (page, name = 'Demo Student 1') => { await open('/dashboard/leads', name)(page); await page.getByRole('tab', { name: 'Activity', exact: true }).waitFor(); await page.getByText('Prefers a call after 6 pm').waitFor(); };
const openDeal = async (page) => { await page.locator('main a[href^="/dashboard/opportunities/"]').first().click(); await page.waitForURL(/opportunities\/[0-9a-f-]{20,}/); await page.getByRole('tab', { name: 'Activity', exact: true }).waitFor(); await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {}); };
const more = async (page) => { await button(page, 'More actions').click(); await page.getByRole('menu').waitFor(); };
const loaded = async (page) => { await page.getByRole('heading', { name: 'Document checklist' }).waitFor(); for (const words of ['Loading checklist…', 'Loading eligibility…']) await page.getByText(words).waitFor({ state: 'hidden' }); };
const changeStage = (page) => page.locator('main section, main [data-slot=card]').filter({ has: page.getByRole('heading', { name: 'Change stage' }) }).last();
const openApplication = async (page) => { await page.getByRole('link', { name: 'APP-2026-000015' }).click(); await loaded(page); await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {}); };
const tickLeads = async (page, count = 3) => {
  await page.getByRole('link', { name: 'Demo Student 2', exact: true }).waitFor();
  for (let index = 0; index < count; index++) await page.getByRole('checkbox', { name: 'Select row' }).nth(index).click();
  await page.getByText(`${count} selected`).waitFor();
};
const applicationsFile = () => {
  const file = path.join(os.tmpdir(), 'applications 2026.csv');
  fs.writeFileSync(file, [
    'email,program,university,stage,intake,number,created,study mode',
    'demo.student1@example.com,MBA,University 3,Fee paid,Aug 2026,OLD-1042,2026-06-30,Full time',
    'demo.student2@example.com,MBA,University 3,Under review,Jan 2027,OLD-1043,2026-11-12,Online',
    'demo.student3@example.com,B.Tech CSE,University 2,,Aug 2026,,,Full time',
    'demo.student4@example.com,MBA,,,,,,',
  ].join('\n'));
  return file;
};
const LEADS = '/dashboard/leads';
const row = (name) => (page) => page.getByRole('link', { name, exact: true });
// The import window needs a file; this one holds made-up people only and is never sent on to the last step.
const sampleFile = () => {
  const file = path.join(os.tmpdir(), 'enquiries.csv');
  fs.writeFileSync(file, 'Name,Phone,Email,Source,City\nDemo Student 401,1234567890,demo.student401@example.com,Education fair,Pune\nDemo Student 402,1234567891,demo.student402@example.com,Education fair,Delhi\n');
  return file;
};

module.exports = [
  {
    id: 'sales-leads', as: 'counsellor', path: LEADS, ready: row('Demo Student 2'),
    mark: (page) => [page.getByPlaceholder('Search name, email, phone, company'), page.getByRole('radio', { name: /^All/ }).locator('xpath=..'), button(page, 'Filters'), button(page, 'Choose columns'), button(page, 'Create lead')],
  },
  {
    id: 'sales-leads-filters', as: 'manager', path: LEADS, size: [1280, 560], ready: row('Demo Student 2'),
    steps: async (page) => {
      await button(page, 'Filters').click(); await dialog(page).getByText('Match all of these').first().waitFor();
      await dialog(page).getByRole('combobox').nth(1).click(); await page.getByRole('option', { name: 'Status', exact: true }).click();
      await dialog(page).getByText('Select values').click(); await page.getByText('Qualified', { exact: true }).last().click(); await page.keyboard.press('Escape');
      await dialog(page).getByText(/^[1-9]\d* records? match/).waitFor();
    }, clip: dialog,
  },
  {
    id: 'sales-leads-columns', as: 'counsellor', path: LEADS, ready: row('Demo Student 2'),
    steps: async (page) => { await button(page, 'Choose columns').click(); await page.locator('[role=menu], [role=dialog]').last().waitFor(); }, clip: (page) => page.locator('[role=menu], [role=dialog]').last(),
  },
  {
    id: 'sales-lead-new', as: 'counsellor', path: LEADS, size: [1280, 1000], ready: row('Demo Student 2'),
    steps: async (page) => { await button(page, 'Create lead').click(); await dialog(page).getByLabel(/^Lead Name/).waitFor(); }, clip: dialog,
  },
  {
    id: 'sales-lead-duplicate', as: 'counsellor', path: LEADS, size: [1280, 1000], ready: row('Demo Student 2'),
    steps: async (page) => {
      await button(page, 'Create lead').click();
      await dialog(page).getByLabel(/^Lead Name/).fill('Demo Student 1');
      await dialog(page).getByLabel(/^Email/).fill('demo.student1@example.com');
      await dialog(page).getByText(/already/).first().waitFor();
    }, clip: dialog,
  },
  {
    id: 'sales-lead-page', as: 'counsellor', path: LEADS, steps: (page) => openLead(page),
    mark: (page) => [page.getByRole('combobox', { name: 'Status for Demo Student 1' }), button(page, 'Add'), button(page, 'More actions'), page.locator('section', { has: page.locator('#lead-contact-heading') }).last(), page.getByRole('tablist').first()],
  },
  { id: 'sales-lead-more', as: 'admin', path: LEADS, steps: async (page) => { await openLead(page); await more(page); }, clip: (page) => page.getByRole('menu') },
  { id: 'sales-lead-add', as: 'admin', path: LEADS, steps: async (page) => { await openLead(page); await button(page, 'Add').click(); await page.getByRole('menu').waitFor(); }, clip: (page) => page.getByRole('menu') },
  {
    id: 'sales-lead-status', as: 'counsellor', path: LEADS,
    steps: async (page) => { await openLead(page); await page.getByRole('combobox', { name: 'Status for Demo Student 1' }).click(); await page.getByRole('listbox').waitFor(); }, clip: (page) => page.getByRole('listbox'),
  },
  {
    id: 'sales-lead-owner', as: 'manager', path: LEADS,
    steps: async (page) => { await openLead(page); await page.getByRole('button', { name: /Change owner$/ }).click(); await dialog(page).waitFor(); }, clip: dialog,
  },
  {
    id: 'sales-lead-contact-off', as: 'counsellor', path: LEADS, size: [1280, 1000],
    steps: async (page) => { await openLead(page); await button(page, 'Can be contacted').click(); await page.getByText('Do not Email').waitFor(); },
    clip: (page) => page.locator('section', { hasText: 'Do not Email' }).last(),
  },
  {
    id: 'sales-lead-share', as: 'admin', path: LEADS,
    steps: async (page) => { await openLead(page); await more(page); await page.getByRole('menuitem', { name: 'Share' }).click(); await dialog(page).waitFor(); }, clip: dialog,
  },
  {
    id: 'sales-note', as: 'counsellor', path: LEADS,
    steps: async (page) => {
      await openLead(page); await button(page, 'Add').click(); await page.getByRole('menuitem', { name: 'Note' }).click();
      await dialog(page).getByRole('textbox').first().fill('Mother will join the counselling call on Friday. Asked about the hostel fee.');
    }, clip: dialog,
  },
  {
    id: 'sales-activity', as: 'counsellor', path: LEADS, size: [1280, 1000],
    steps: async (page, { pick }) => {
      await openLead(page); await button(page, 'Add').click(); await page.getByRole('menuitem', { name: 'Other activity' }).click();
      await dialog(page).getByLabel('Activity Type *').click();
      await page.getByRole('option', { name: /campus visit/i }).first().click();
    }, clip: dialog,
  },
  { id: 'sales-bulk-bar', as: 'admin', path: LEADS, steps: (page) => tickLeads(page), mark: (page) => [page.getByRole('checkbox', { name: 'Select row' }).first(), page.locator('[data-slot=selection-bar], [role=region], [role=toolbar]').filter({ hasText: '3 selected' }).last()] },
  {
    id: 'sales-bulk-update', as: 'admin', path: LEADS,
    steps: async (page) => { await tickLeads(page); await button(page, 'Update a field').click(); await dialog(page).getByRole('combobox').first().click(); await page.getByRole('option', { name: 'Preferred intake' }).click(); await dialog(page).getByText('New value').first().waitFor(); }, clip: dialog,
  },
  {
    id: 'sales-merge', as: 'admin', path: LEADS,
    steps: async (page) => { await openLead(page); await more(page); await page.getByRole('menuitem', { name: 'Merge with another lead' }).click(); await dialog(page).getByText('The other lead').waitFor(); }, clip: dialog,
  },
  { id: 'sales-import', as: 'admin', path: '/dashboard/imports/new?module=LEAD', ready: (page) => page.getByText('Drag a CSV file here') },
  {
    id: 'sales-import-map', as: 'admin', path: '/dashboard/imports/new?module=LEAD', size: [1280, 900],
    steps: async (page) => {
      await page.locator('input[type=file]').setInputFiles(sampleFile());
      await button(page, 'Continue').click(); await page.getByText('Map columns to lead fields').waitFor();
    },
  },
  {
    id: 'sales-export', as: 'manager', path: LEADS, ready: row('Demo Student 2'),
    steps: async (page) => { await button(page, 'Export').click(); await button(page, 'Start export').waitFor(); }, clip: (page) => page.locator('[data-slot=export-box]'),
  },
  { id: 'sales-opportunities', as: 'counsellor', path: '/dashboard/opportunities', ready: (page) => page.locator('main a[href^="/dashboard/opportunities/"]') },
  {
    id: 'sales-board', as: 'admin', path: '/dashboard/opportunities?view=board', size: [1440, 800],
    steps: async (page) => { const board = page.getByRole('radio', { name: 'Board' }).or(page.getByRole('tab', { name: 'Board' })).or(button(page, 'Board')).first(); await board.click(); await page.waitForTimeout(1500); },
  },
  {
    id: 'sales-opportunity-new', as: 'counsellor', path: '/dashboard/opportunities', size: [1280, 1000],
    steps: async (page) => { await button(page, 'Create opportunity').click(); await dialog(page).getByText('Opportunity type').first().waitFor(); }, clip: dialog,
  },
  {
    id: 'sales-opportunity', as: 'counsellor', path: '/dashboard/opportunities?status=OPEN',
    steps: async (page) => { await page.getByRole('radio', { name: /^Open/ }).click(); await page.waitForTimeout(1200); await openDeal(page); },
    mark: (page) => [button(page, 'Enquiry'), page.getByRole('button', { name: /^Mark as/ }).first(), page.getByRole('button', { name: /^Mark as/ }).last(), page.getByRole('tab', { name: /^Stage history/ })],
  },
  {
    // The demo's one opportunity without an amount; the window is left without saving.
    id: 'sales-opportunity-stage-fields', as: 'counsellor', path: `/dashboard/opportunities?filters=${encodeURIComponent(JSON.stringify({ logic: 'AND', conditions: [{ id: 'amount', field: 'amount', operator: 'is_empty', value: '' }] }))}`,
    steps: async (page) => { await openDeal(page); await button(page, 'Offer issued').click(); await dialog(page).getByText('Expected close date').waitFor();
    }, clip: dialog,
  },
  {
    id: 'sales-opportunity-lost', as: 'counsellor', path: '/dashboard/opportunities',
    steps: async (page) => { await page.getByRole('radio', { name: /^Open/ }).click(); await page.waitForTimeout(1200); await openDeal(page); await button(page, 'Mark as Lost').click(); await dialog(page).waitFor(); }, clip: dialog,
  },
  { id: 'sales-applications', as: 'admin', path: '/dashboard/applications?q=Demo%20Student', ready: (page) => page.getByRole('link', { name: /^APP-/ }).first() },
  {
    id: 'sales-application-new', as: 'counsellor', path: '/dashboard/applications?q=Demo%20Student', size: [1280, 900],
    steps: async (page) => { await button(page, 'Create application').click(); await dialog(page).getByText('The application number is assigned when you save.').waitFor(); await dialog(page).getByText('Loading available choices…').waitFor({ state: 'hidden' }); }, clip: dialog,
  },
  {
    id: 'sales-applications-bulk', as: 'admin', path: '/dashboard/applications?q=Demo%20Student', size: [1280, 900],
    steps: async (page, { pick }) => {
      await page.getByRole('link', { name: /^APP-/ }).first().waitFor();
      for (const index of [0, 1, 2]) await page.getByRole('checkbox', { name: 'Select row' }).nth(index).click();
      await button(page, 'Change stage').click(); await dialog(page).waitFor();
      await pick(page, dialog(page).getByRole('combobox', { name: 'New stage' }), 'Under review');
      await dialog(page).getByRole('textbox', { name: 'Reason' }).fill('All documents are in');
    }, clip: dialog,
  },
  {
    id: 'sales-application-import', as: 'admin', path: '/dashboard/applications', size: [1280, 900],
    steps: async (page) => { await button(page, 'Import').click(); await dialog(page).locator('input[type=file]').setInputFiles(applicationsFile()); await dialog(page).getByText(/ready\./).waitFor(); }, clip: dialog,
  },
  {
    id: 'sales-application', as: 'admin', path: '/dashboard/applications?q=APP-2026-000015', size: [1280, 900],
    steps: async (page) => { await openApplication(page); },
  },
  {
    // An application of the program whose stage "Under review" asks for fields; the window is left without saving.
    id: 'sales-application-stage-fields', as: 'admin', path: '/dashboard/applications?q=APP-2026-000028', size: [1280, 1400],
    steps: async (page, { pick }) => {
      await page.getByRole('link', { name: 'APP-2026-000028' }).click();
      await loaded(page);
      const card = changeStage(page);
      await pick(page, card.getByRole('combobox').first(), 'Under review');
      await card.getByText('Interview score').waitFor();
    }, clip: (page) => changeStage(page),
  },
  {
    id: 'sales-application-documents', as: 'admin', path: '/dashboard/applications?q=APP-2026-000015', size: [1280, 1200],
    steps: async (page) => { await openApplication(page); }, clip: (page) => page.locator('main section, main [data-slot=card]').filter({ has: page.getByRole('heading', { name: 'Document checklist' }) }).last(),
  },
  {
    id: 'sales-application-stage', as: 'admin', path: '/dashboard/applications?q=APP-2026-000015', size: [1280, 1400],
    steps: async (page) => { await openApplication(page); }, clip: (page) => page.locator('main section, main [data-slot=card]').filter({ has: page.getByRole('heading', { name: 'Change stage' }) }).last(),
  },
  { id: 'sales-application-numbering', as: 'admin', path: '/dashboard/applications/numbering', size: [1280, 900], ready: (page) => page.getByText('Example with sequence 1') },
  { id: 'sales-lists', as: 'counsellor', path: '/dashboard/lists', size: [1280, 480], ready: (page) => page.getByRole('link', { name: /MBA 2026 shortlist/ }) },
  {
    id: 'sales-list-new', as: 'counsellor', path: '/dashboard/lists',
    steps: async (page) => { await button(page, 'New list').click(); await dialog(page).getByRole('textbox').first().fill('Walk-ins from Pune'); }, clip: dialog,
  },
  {
    id: 'sales-list', as: 'admin', path: '/dashboard/lists', size: [1280, 640],
    steps: async (page) => { await page.getByRole('link', { name: /MBA 2026 shortlist/ }).first().click(); await button(page, 'Add leads').waitFor(); await page.getByRole('link', { name: /^Demo Student/ }).first().waitFor(); },
    mark: (page) => [button(page, 'Add leads'), page.getByRole('button', { name: /^Remove Demo Student/ }).first()],
  },
  {
    id: 'sales-views', as: 'admin', path: '/dashboard/views',
    steps: async (page, { pick }) => { await pick(page, page.getByRole('combobox', { name: 'View', exact: true }), /Daily work/); await page.getByRole('tab', { name: /Open opportunities/ }).waitFor(); },
    mark: (page) => [page.getByRole('combobox', { name: 'View', exact: true }), page.getByRole('tablist').first(), button(page, 'New view')],
  },
  {
    id: 'sales-view-new', as: 'admin', path: '/dashboard/views', size: [1280, 1000], ready: (page) => page.getByRole('link', { name: 'Demo Student 1', exact: true }),
    steps: async (page) => { await button(page, 'New view').click(); await page.getByLabel(/^View name/).fill('My day');
      await dialog(page).getByLabel('Tab name').fill('New enquiries'); await dialog(page).getByRole('button', { name: 'Add tab' }).click();
      await dialog(page).getByLabel('Shows').click(); await page.getByRole('option', { name: 'Tasks', exact: true }).click(); await dialog(page).getByLabel('Tab name').fill('My tasks'); }, clip: dialog,
  },
];
