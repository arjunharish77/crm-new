const automation = '/dashboard/settings/automation';
const dialog = (page) => page.getByRole('dialog').last();
const content = (page) => page.locator('[data-slot="settings-content"]');

module.exports = [
  { id: 'settings-assignment-rules', path: `${automation}/assignment-rules`, ready: (page) => page.getByText('Everything else').first(), clip: content },
  {
    id: 'settings-assignment-who', path: `${automation}/assignment-rules`, ready: (page) => page.getByText('Everything else').first(), size: [1280, 640],
    steps: async (page) => {
      await page.getByRole('button', { name: /Edit Walk-ins/ }).click();
      await dialog(page).getByRole('tab', { name: 'Who gets it' }).click();
      await dialog(page).getByText('Assignment strategy').waitFor();
    }, clip: dialog,
  },
  { id: 'settings-lead-scoring', path: `${automation}/lead-scoring`, ready: (page) => page.getByRole('button', { name: 'Add rule' }).first(), clip: content },
  {
    id: 'settings-score-rule', path: `${automation}/lead-scoring`,
    steps: async (page) => { await page.getByRole('button', { name: 'Add rule' }).first().click(); await dialog(page).getByLabel('Rule name').fill('Came from a referral'); }, clip: dialog,
  },
  {
    id: 'settings-recommended-rule', path: `${automation}/recommended-actions`, size: [1280, 1000],
    steps: async (page) => { await page.getByRole('button', { name: 'Add rule' }).first().click(); await dialog(page).getByLabel('Rule name').fill('Call hot leads first'); }, clip: dialog,
  },
  {
    id: 'settings-playbook', path: `${automation}/task-playbooks`, size: [1280, 1100],
    steps: async (page) => { await page.getByRole('button', { name: 'Add playbook' }).first().click(); await dialog(page).getByLabel('Playbook name').fill('New application'); }, clip: dialog,
  },
  { id: 'settings-task-deadlines', path: `${automation}/service-levels`, ready: (page) => page.getByText('Urgent').first(), clip: content },
  { id: 'settings-service-desk', path: '/dashboard/settings/service/desk', ready: (page) => page.getByText('General Inquiry').first(), clip: content },
];
