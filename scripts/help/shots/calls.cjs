const main = (page) => page.locator('main > *').last();
const script = (page) => page.getByRole('heading', { name: 'Call Script' }).locator('xpath=ancestor::*[@data-slot="card"][1]');
const dialog = (page) => page.getByRole('dialog').last();
const activeCampaign = async (find) => (await find.get('/api/call-campaigns')).find((item) => item.status === 'ACTIVE' && item.name.startsWith('New enquiries'));
const liveBot = async (find) => (await find.get('/api/voice-bots')).find((item) => item.status === 'LIVE');
const openMyLead = async (page) => {
  await page.locator('main a[href^="/dashboard/leads/"]').first().click();
  await page.waitForURL(/\/dashboard\/leads\/.+/);
  await page.getByRole('button', { name: 'Call', exact: true }).first().waitFor();
};
// A lead with a recorded call among its latest activities.
const recordedLead = async (find) => {
  const leads = await find.get('/api/leads?limit=100');
  for (const { id } of leads.data ?? leads.items ?? leads) {
    const feed = await find.get(`/api/records/lead/${id}/feed?kind=all`);
    if (feed.items.slice(0, 4).some((item) => item.recording)) return `/dashboard/leads/${id}`;
  }
  throw new Error('No lead with a recorded call: run addRecordings (demo-extras.ts).');
};
const speaker = (page) => page.getByRole('button', { name: 'Play recording' }).first();

module.exports = [
  { id: 'calls-center', as: 'counsellor', path: '/dashboard/call-center', ready: (page) => page.getByRole('heading', { name: 'My campaigns' }) },
  {
    id: 'calls-team', as: 'admin', path: '/dashboard/call-center', size: [1280, 1330], ready: (page) => page.getByRole('heading', { name: 'Agent availability' }),
    clip: (page) => page.locator('section[aria-labelledby="call-center-team"]'),
  },
  {
    id: 'calls-availability', as: 'counsellor', path: '/dashboard/call-center',
    steps: async (page) => { await page.getByRole('button', { name: /^Taking calls/ }).click(); await page.getByRole('menu').waitFor(); },
    clip: (page) => page.getByRole('menu'),
  },
  {
    id: 'calls-lead-call', as: 'counsellor', path: '/dashboard/leads', steps: openMyLead,
    clip: (page) => page.locator('main aside section').first(), mark: (page) => [page.getByRole('button', { name: 'Call', exact: true })],
  },
  { id: 'calls-script', as: 'counsellor', path: '/dashboard/leads', size: [1280, 1500], steps: openMyLead, clip: script },
  {
    id: 'calls-recording-button', as: 'admin', path: recordedLead, ready: speaker,
    clip: (page) => speaker(page).locator('xpath=ancestor::li[1]'), mark: (page) => [speaker(page)],
  },
  {
    id: 'calls-recording', as: 'admin', path: recordedLead, ready: speaker,
    steps: async (page) => {
      await speaker(page).click();
      const box = page.getByRole('dialog', { name: 'Call recording' });
      await box.getByRole('button', { name: 'Pause', exact: true }).click();
      await box.getByRole('slider').fill('40');
    }, clip: dialog,
  },
  {
    id: 'calls-confirm', as: 'counsellor', path: '/dashboard/leads',
    steps: async (page) => { await openMyLead(page); await page.getByRole('button', { name: 'Call', exact: true }).first().click(); await page.getByText('Do you want to initiate a call').waitFor(); },
    clip: (page) => page.getByRole('alertdialog').or(page.getByRole('dialog')),
  },
  {
    id: 'calls-outcome-window', as: 'counsellor', path: '/dashboard/call-center',
    steps: async (page, { pick }) => {
      await page.getByRole('button', { name: /^Disposition for/ }).first().click();
      await page.getByLabel(/^Outcome/).click();
      await page.getByRole('option', { name: 'Interested', exact: true }).click();
      await page.getByLabel(/^Sub-outcome/).waitFor();
    },
    clip: dialog,
  },
  {
    id: 'calls-campaign', as: 'counsellor', path: async (find) => `/dashboard/call-center/campaigns/${(await activeCampaign(find)).id}`,
    ready: (page) => page.getByRole('button', { name: 'Get next call' }), size: [1000, 700], clip: main,
  },
  { id: 'calls-bots', as: 'admin', path: '/dashboard/voice-bots?tab=bots', ready: (page) => page.getByText('Admissions assistant'), clip: main },
  { id: 'calls-bot-overview', as: 'admin', path: '/dashboard/voice-bots', size: [1280, 860], ready: (page) => page.getByText('Calls placed').first(), clip: main },
  {
    id: 'calls-bot-new', as: 'admin', path: '/dashboard/voice-bots?tab=bots',
    steps: async (page) => {
      await page.getByRole('button', { name: 'Create bot' }).click();
      const box = page.getByRole('dialog');
      await box.getByLabel(/^Name/).fill('Admission follow-up');
    }, clip: dialog,
  },
  {
    id: 'calls-bot-calling', as: 'admin', path: async (find) => `/dashboard/voice-bots/${(await liveBot(find)).id}?tab=calling`,
    ready: (page) => page.getByText('Calling hours').first(), clip: main,
  },
  {
    id: 'calls-bot-calls', as: 'admin', path: async (find) => `/dashboard/voice-bots/${(await liveBot(find)).id}?tab=calls`,
    ready: (page) => page.getByText('Counselling booked'), clip: main,
  },
  {
    id: 'calls-bot-start', as: 'admin', path: '/dashboard/leads',
    steps: async (page) => {
      await openMyLead(page);
      await page.getByRole('button', { name: /more/i }).first().click();
      await page.getByRole('menuitem', { name: 'Call with voice bot' }).click();
      await page.getByRole('button', { name: 'Start the call' }).waitFor();
    }, clip: dialog,
  },
];
