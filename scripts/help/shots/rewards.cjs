module.exports = [
  { id: 'rewards-my-points', as: 'counsellor', path: '/dashboard/my-points', size: [1280, 760], ready: (page) => page.getByText('Your balance') },
  { id: 'rewards-leaderboard', as: 'counsellor', path: '/dashboard/leaderboard', size: [1280, 560], ready: (page) => page.getByText('Demo Counsellor 1').first() },
  { id: 'rewards-payouts', as: 'admin', path: '/dashboard/payouts', size: [1280, 520], ready: (page) => page.getByRole('button', { name: 'Approve', exact: true }).first() },
  { id: 'rewards-partner-payouts', as: 'partner', path: '/dashboard/payouts', ready: (page) => page.getByText('Commission ledger') },
];
