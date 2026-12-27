/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TARGETS = '/dashboard/settings/rewards/targets';
const numbersFile = () => {
  const file = path.join(os.tmpdir(), 'target-numbers.csv');
  fs.writeFileSync(file, 'email,target,period,number\ndemo.counsellor1@example.com,Calls connected,every month,70\nDemo.Counsellor2@example.com,Calls connected,every month,55\ndemo.counsellor3@example.com,Fees won,2027-01,"60,00,000"\ndemo.counsellor9@example.com,Calls connected,every month,50\n');
  return file;
};
const dialog = (page) => page.getByRole('dialog').last();
const button = (page, name) => page.getByRole('button', { name, exact: true });

module.exports = [
  {
    id: 'settings-insights-note', as: 'admin', path: '/dashboard/settings/analytics/annotations',
    steps: async (page) => {
      await button(page, 'Add note').first().click();
      await dialog(page).getByLabel(/^What happened/).fill('MBA campaign started');
      await dialog(page).getByLabel('Date', { exact: true }).fill('2026-12-15');
    }, clip: dialog,
  },
  { id: 'settings-insights-catalog', as: 'admin', path: '/dashboard/settings/analytics/data-catalog', size: [1280, 760], ready: (page) => page.getByText('Last changed').first() },
  { id: 'settings-insights-payout-rules', as: 'admin', path: '/dashboard/settings/rewards/payout-cycles', size: [1280, 640], ready: (page) => page.getByText('Payout period').first() },
  { id: 'settings-insights-commission', as: 'admin', path: '/dashboard/settings/rewards/commission-rules', size: [1280, 640], ready: (page) => page.getByRole('table').first() },
  {
    id: 'settings-insights-commission-new', as: 'admin', path: '/dashboard/settings/rewards/commission-rules', size: [1280, 1000],
    steps: async (page) => {
      await button(page, 'Add rule').first().click();
      await dialog(page).getByLabel('Name', { exact: true }).fill('10% for our main partner');
      await dialog(page).getByLabel(/^Percentage/).fill('10');
      await dialog(page).getByLabel('Priority', { exact: true }).fill('10');
    }, clip: dialog,
  },
  { id: 'settings-insights-points', as: 'admin', path: '/dashboard/settings/rewards/gamification', size: [1280, 640], ready: (page) => page.getByRole('table').first() },
  {
    id: 'settings-insights-points-new', as: 'admin', path: '/dashboard/settings/rewards/gamification', size: [1280, 1000],
    steps: async (page) => { await button(page, 'Add rule').first().click(); await dialog(page).getByLabel('Name', { exact: true }).fill('Campus visit logged'); }, clip: dialog,
  },
  { id: 'settings-targets', as: 'admin', path: TARGETS, size: [1280, 560], ready: (page) => page.getByRole('link', { name: 'Fees won', exact: true }) },
  {
    id: 'settings-target-new', as: 'admin', path: TARGETS, size: [1280, 900],
    steps: async (page) => {
      await button(page, 'Add target').first().click();
      await dialog(page).getByLabel(/^Name/).fill('Calls made');
      await dialog(page).getByLabel('What it counts').click();
      await page.getByRole('option', { name: 'Calls made', exact: true }).click();
      await button(dialog(page), 'Preview').click();
      await dialog(page).getByText('Newest records').waitFor();
    }, clip: dialog,
  },
  {
    id: 'settings-target-numbers', as: 'admin', path: TARGETS, size: [1280, 760],
    steps: async (page) => { await page.getByRole('link', { name: 'Numbers of Calls connected' }).click(); await page.getByLabel('Number for Demo Counsellor 1').waitFor(); await page.getByRole('radio', { name: 'Month', exact: true }).click(); await page.getByText('From this month on').waitFor(); },
  },
  {
    id: 'settings-target-import', as: 'admin', path: TARGETS, size: [1280, 900],
    steps: async (page) => { await button(page, 'Import numbers').click(); await dialog(page).locator('input[type=file]').setInputFiles(numbersFile()); await dialog(page).getByText(/ready\./).waitFor(); }, clip: dialog,
  },
];
