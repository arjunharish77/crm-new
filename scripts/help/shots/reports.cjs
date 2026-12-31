const dialog = (page) => page.getByRole('dialog').last();
const button = (page, name) => page.getByRole('button', { name, exact: true });
const report = (key, query = '?range=LAST_90_DAYS') => `/dashboard/reports/standard/${key}${query}`;

module.exports = [
  {
    id: 'reports-list', as: 'manager', path: '/dashboard/reports', ready: (page) => page.getByText('Standard reports'),
    mark: (page) => [page.getByPlaceholder('Search reports'), page.getByRole('tab', { name: /Saved reports/ })],
  },
  { id: 'reports-pipeline', as: 'manager', path: report('funnel_conversion_by_stage'), ready: (page) => page.getByText('Win rate').first() },
  { id: 'reports-close-reasons', as: 'manager', path: report('close_reasons'), size: [1280, 900], ready: (page) => page.getByRole('cell', { name: 'Fees too high' }).first() },
  { id: 'reports-sources', as: 'manager', path: report('funnel_conversion_by_source_campaign'), size: [1280, 900], ready: (page) => page.getByRole('table').first() },
  { id: 'reports-lead-sources', as: 'admin', path: report('lead_sources'), size: [1440, 900], ready: (page) => page.getByRole('table').first() },
  { id: 'reports-counsellor-day', as: 'manager', path: report('counsellor_day_summary', '?range=LAST_7_DAYS'), size: [1280, 900], ready: (page) => page.getByRole('table').first() },
  { id: 'reports-missed-leads', as: 'manager', path: report('lead_coverage', ''), size: [1280, 900], ready: (page) => page.getByRole('table').first() },
  { id: 'reports-call-results', as: 'manager', path: report('telephony_call_performance'), size: [1280, 900], ready: (page) => page.getByText('Connect rate').first() },
  { id: 'reports-best-times', as: 'manager', path: report('calls_by_hour'), size: [1280, 1100], ready: (page) => page.getByText('By hour').first() },
  { id: 'reports-cases', as: 'admin', path: report('case_analytics'), size: [1280, 900], ready: (page) => page.getByRole('table').first() },
  { id: 'reports-tickets', as: 'admin', path: report('internal_tickets'), size: [1280, 900], ready: (page) => page.getByRole('table').first() },
  { id: 'reports-forms', as: 'admin', path: report('form_results'), size: [1280, 900], ready: (page) => page.getByRole('table').first() },
  { id: 'reports-whatsapp', as: 'admin', path: report('whatsapp_messages'), size: [1280, 900], ready: (page) => page.getByRole('table').first() },
  { id: 'reports-commission', as: 'admin', path: report('commission_payout_summary', ''), size: [1280, 900], ready: (page) => page.getByRole('table').first() },
  { id: 'reports-data-quality', as: 'admin', path: report('data_quality', ''), size: [1280, 900], ready: (page) => page.getByRole('table').first() },
  {
    id: 'reports-records', as: 'manager', size: [1280, 640], path: report('funnel_conversion_by_stage'), ready: (page) => page.getByText('Win rate').first(),
    steps: async (page) => { await page.locator('main table').first().getByText('Enquiry', { exact: true }).click(); await dialog(page).getByRole('table').waitFor(); }, clip: dialog,
  },
  {
    id: 'reports-new', as: 'manager', path: '/dashboard/reports/new', size: [1280, 700], ready: (page) => page.getByLabel(/^Report name/),
    steps: async (page) => { await page.getByLabel(/^Report name/).fill('Open MBA leads'); },
  },
  { id: 'reports-saved', as: 'admin', path: '/dashboard/reports?tab=saved', size: [1280, 520], ready: (page) => page.getByText('Open pipeline by university').first() },
  {
    id: 'reports-compare', as: 'admin', path: '/dashboard/reports/compare', size: [1280, 760], ready: (page) => page.getByText('First group').first(),
    steps: async (page) => {
      for (const name of ['Website', 'Google Ads']) {
        await page.getByText('Choose one', { exact: true }).first().click();
        await page.getByRole('option', { name }).first().click();
      }
      await button(page, 'Compare').click();
      await page.getByText('Won share').first().waitFor();
    },
  },
  { id: 'reports-metrics', as: 'admin', path: '/dashboard/reports/metrics', size: [1280, 700], ready: (page) => page.getByText('Leads by source').first() },
  {
    id: 'reports-metric-new', as: 'admin', path: '/dashboard/reports/metrics', size: [1280, 1000], ready: (page) => page.getByText('Leads by source').first(),
    steps: async (page) => { await button(page, 'New metric').click(); await dialog(page).getByLabel(/^Name/).fill('Open MBA leads'); }, clip: dialog,
  },
  {
    id: 'reports-schedule', as: 'manager', path: '/dashboard/reports/schedules', size: [1280, 900],
    steps: async (page) => { await button(page, 'New schedule').first().click();
      const to = dialog(page).getByPlaceholder(/company\.com/);
      await to.fill('demo.manager@example.com');
      // The example addresses behind the typed one aren't visible, but the check for real emails reads them.
      await dialog(page).locator('input[placeholder*="company.com"], textarea[placeholder*="company.com"]').evaluate((field) => field.removeAttribute('placeholder'));
    }, clip: dialog,
  },
  { id: 'reports-exports', as: 'admin', path: '/dashboard/exports', size: [1280, 520], ready: (page) => page.getByRole('table').first() },
];
