const dialog = (page) => page.getByRole('dialog').last();
const button = (page, name) => page.getByRole('button', { name, exact: true });

module.exports = [
  { id: 'my-work-my-day', as: 'counsellor', path: '/dashboard', size: [1280, 900], ready: (page) => page.getByText('Follow-ups due').first() },
  {
    id: 'my-work-dashboards', as: 'admin', path: '/dashboard?view=dashboards', size: [1280, 900], ready: (page) => button(page, 'Customize'),
    mark: (page) => [button(page, 'Customize')],
  },
  {
    id: 'my-work-widget-new', as: 'admin', path: '/dashboard?view=dashboards', size: [1280, 1000], ready: (page) => button(page, 'Customize'),
    steps: async (page) => {
      await button(page, 'Customize').click();
      await button(page, 'Add widget').first().click();
      await dialog(page).getByLabel('Title', { exact: true }).fill('Won this month');
    }, clip: dialog,
  },
  {
    id: 'my-work-tasks', as: 'counsellor', path: '/dashboard/tasks', ready: (page) => page.getByRole('table').first(),
    mark: (page) => [button(page, 'Add task'), page.getByRole('radio', { name: /^Overdue/ }), page.getByRole('radio', { name: 'Calendar' })],
  },
  {
    id: 'my-work-task-new', as: 'counsellor', path: '/dashboard/tasks', size: [1280, 900],
    steps: async (page) => {
      await button(page, 'Add task').first().click();
      await dialog(page).getByPlaceholder('What needs doing?').fill('Call about the fee for the MBA');
      await dialog(page).getByRole('button', { name: 'Tomorrow' }).click();
    }, clip: dialog,
  },
  { id: 'my-work-queues', as: 'manager', path: '/dashboard/tasks/queues', ready: (page) => page.getByText(/queued/).first(),
    steps: async (page, { pick }) => { await pick(page, page.getByRole('combobox', { name: 'Team queue' }), /Admissions/); await button(page, 'Claim').first().waitFor(); },
    mark: (page) => [page.getByRole('combobox', { name: 'Team queue' }), button(page, 'Claim')],
  },
  { id: 'my-work-activities', as: 'counsellor', path: '/dashboard/activities', ready: (page) => page.getByRole('table').first(), mark: (page) => [button(page, 'Log activity')] },
  {
    id: 'my-work-activity-new', as: 'counsellor', path: '/dashboard/activities', size: [1280, 1000],
    steps: async (page, { pick }) => {
      await button(page, 'Log activity').first().click();
      await dialog(page).getByLabel(/^Activity Type/).click();
      await page.getByRole('option', { name: 'Campus visit' }).click();
      await dialog(page).getByLabel(/^Notes/).fill('Came with a parent. Liked the campus, asked about the hostel.');
    }, clip: dialog,
  },
  { id: 'my-work-approvals', as: 'admin', path: '/dashboard/approvals', size: [1280, 520], ready: (page) => page.getByText('waiting for you') },
  { id: 'my-work-ai-requests', as: 'admin', path: '/dashboard/ai-requests', size: [1280, 520], ready: (page) => page.getByText('Change the owner of').first() },
  {
    id: 'my-work-ai-request', as: 'admin', path: '/dashboard/ai-requests', size: [1280, 900],
    steps: async (page) => { await page.locator('main').getByText('Change the owner of').first().click(); await dialog(page).getByRole('table').waitFor(); }, clip: dialog,
  },
  { id: 'my-work-notifications', as: 'admin', path: '/dashboard/notifications', size: [1280, 520], ready: (page) => page.getByText('Mark all as read') },
  { id: 'my-work-notification-choices', as: 'counsellor', path: '/dashboard/account/notifications', size: [1280, 560], ready: (page) => page.getByText('Notes that mention me') },
];
