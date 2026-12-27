module.exports = [
  { id: 'rewards-targets-day', as: 'counsellor', path: '/dashboard', size: [1280, 640], ready: (page) => page.getByRole('heading', { name: 'Targets', exact: true }) },
  { id: 'rewards-target', as: 'manager', path: '/dashboard', size: [1280, 640],
    steps: async (page) => { await page.getByRole('link', { name: /^Calls connected/ }).last().click(); await page.getByRole('heading', { name: 'People', exact: true }).waitFor(); } },
  { id: 'rewards-my-points', as: 'counsellor', path: '/dashboard/my-points', size: [1280, 760], ready: (page) => page.getByText('Your balance') },
  { id: 'rewards-leaderboard', as: 'counsellor', path: '/dashboard/leaderboard', size: [1280, 560], ready: (page) => page.getByText('Demo Counsellor 1').first() },
  { id: 'rewards-payouts', as: 'admin', path: '/dashboard/payouts', size: [1280, 520], ready: (page) => page.getByRole('button', { name: 'Approve', exact: true }).first() },
  { id: 'rewards-partner-payouts', as: 'partner', path: '/dashboard/payouts', ready: (page) => page.getByText('Commission ledger') },
];
