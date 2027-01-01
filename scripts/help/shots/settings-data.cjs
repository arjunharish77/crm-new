const data = '/dashboard/settings/data';
const dialog = (page) => page.getByRole('dialog').last();
const content = (page) => page.locator('[data-slot="settings-content"]');

module.exports = [
  { id: 'settings-fields', path: `${data}/fields`, ready: (page) => page.getByText('Course of interest').first(), clip: content },
  { id: 'settings-application-fields', path: `${data}/fields?object=APPLICATION`, ready: (page) => page.getByText('Scholarship note').first(), clip: content },
  {
    id: 'settings-field-new', path: `${data}/fields`, ready: (page) => page.getByText('Course of interest').first(), size: [1280, 1000],
    steps: async (page, { pick }) => {
      await page.getByRole('button', { name: 'Add field' }).first().click();
      const box = dialog(page);
      await box.getByLabel('Name', { exact: true }).fill('Study mode');
      await pick(page, box.getByLabel('Type', { exact: true }), 'Dropdown');
      await box.getByLabel(/Options, one per line/).fill('Full time\nPart time\nOnline');
    }, clip: dialog,
  },
  {
    id: 'settings-field-rules', path: `${data}/fields`, ready: (page) => page.getByText('Class 12 %').first(), size: [1280, 1000],
    steps: async (page) => {
      await page.getByRole('button', { name: 'Edit Class 12 %' }).click();
      const box = dialog(page);
      await box.getByRole('tab', { name: 'Rules' }).click();
      await box.getByLabel('Smallest value').fill('0');
      await box.getByLabel('Largest value').fill('100');
    }, clip: dialog,
  },
  {
    id: 'settings-field-delete', path: `${data}/fields`, ready: (page) => page.getByText('Course of interest').first(), size: [1280, 1000],
    steps: async (page) => {
      await page.getByRole('button', { name: 'Delete Course of interest' }).click();
      await dialog(page).getByText('Still used in:').waitFor();
    }, clip: dialog,
  },
  { id: 'settings-sources', path: `${data}/sources`, ready: (page) => page.getByText('Meta Ads', { exact: true }).first(), clip: content },
  {
    id: 'settings-source-join', path: `${data}/sources`, ready: (page) => page.getByText('Meta Ads', { exact: true }).first(),
    steps: async (page, { pick }) => {
      await page.getByRole('button', { name: 'Actions for Meta Ads' }).click();
      await page.getByRole('menuitem', { name: 'Join to another source' }).click();
      await pick(page, dialog(page).getByLabel('Join to', { exact: true }), 'Meta lead ads');
      await dialog(page).getByText(/get the source/).waitFor();
    }, clip: dialog,
  },
  { id: 'settings-record-details', path: `${data}/record-details`, ready: (page) => page.getByText('Shown, in this order').first(), clip: content },
  { id: 'settings-lead-statuses', path: `${data}/lead-statuses`, ready: (page) => page.getByText('Counts as').first(), clip: content },
  {
    id: 'settings-report-limits', path: `${data}/lead-statuses`, size: [1280, 1100], ready: (page) => page.getByText('Counts as').first(),
    steps: async (page, { openSection }) => openSection(page, 'Report limits and working hours', 'Report limits and working hours'), clip: content,
  },
  { id: 'settings-opportunity-types', path: `${data}/opportunity-types`, size: [1440, 800], ready: (page) => page.getByRole('button', { name: /Stages/ }).first(), clip: content },
  {
    id: 'settings-stages', path: `${data}/opportunity-types`, ready: (page) => page.getByRole('button', { name: /Stages/ }).first(), size: [1280, 1000],
    steps: async (page) => { await page.getByRole('row', { name: /University 1/ }).getByRole('button', { name: /Stages/ }).click(); await dialog(page).getByRole('button', { name: 'Add stage' }).waitFor(); }, clip: dialog,
  },
  {
    id: 'settings-stage-rules', path: `${data}/opportunity-types`, ready: (page) => page.getByRole('button', { name: /Stages/ }).first(), size: [1280, 1000],
    steps: async (page) => {
      await page.getByRole('row', { name: /University 1/ }).getByRole('button', { name: /Stages/ }).click();
      await dialog(page).getByRole('button', { name: 'Edit Offer issued' }).click(); await page.getByLabel('Should move on within (days)').waitFor(); await page.waitForTimeout(600);
    }, clip: (page) => page.getByRole('dialog').last(),
  },
  { id: 'settings-activity-types', path: `${data}/activity-types`, size: [1280, 1000], ready: (page) => page.getByText('Logged').first(), clip: content },
  { id: 'settings-catalog', path: `${data}/catalog`, ready: (page) => page.getByRole('button', { name: 'Add university' }), clip: content },
  {
    id: 'settings-catalog-stage', path: `${data}/catalog`, size: [1280, 1000],
    steps: async (page) => {
      await page.getByText('University 1', { exact: true }).click(); await page.getByText('MBA', { exact: true }).first().click();
      await page.getByRole('tab', { name: /Stages/ }).click(); await page.getByRole('button', { name: /Edit.*Under review/ }).click();
      await dialog(page).getByText('Fields that must be filled in before entry').waitFor();
    }, clip: dialog,
  },
  {
    id: 'settings-duplicate-rule', path: `${data}/duplicates`,
    steps: async (page) => {
      await page.getByRole('button', { name: 'Add rule' }).first().click();
      const box = dialog(page);
      await box.getByLabel('Rule name').fill('Same phone number');
      await box.getByText('Phone', { exact: true }).click();
    }, clip: dialog,
  },
  {
    id: 'settings-merge-duplicates', path: `${data}/duplicates?tab=review`,
    ready: (page) => page.getByRole('button', { name: 'Compare and merge' }).first(), clip: content,
  },
  { id: 'settings-recycle-bin', path: `${data}/recycle-bin`, ready: (page) => page.getByRole('button', { name: /Restore/ }).first(), clip: content },
  { id: 'settings-phone-review', path: '/dashboard/settings/workspace/phone-review', ready: (page) => page.getByRole('table').first(), clip: content },
];
