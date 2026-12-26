/* eslint-disable @typescript-eslint/no-require-imports -- Standalone browser runner. */
// Shared setup for the browser checks (scripts/ui-*.cjs). Every check loads Playwright through
// this file, so all of them get the same rules:
//   - they only ever talk to a local address (anything else is refused before a browser starts);
//   - they end by themselves, with exit code 0 (passed) or 1 (failed or ran out of time);
//   - when the runner asks for it, the last page of a run is saved as a picture and a short
//     description, so a failure can be looked at afterwards.
//
// Settings (environment):
//   CRM_UI_BASE_URL          the CRM to check, default http://localhost:3000 (CRM_BASE_URL also read)
//   CRM_PLAYWRIGHT_MODULE    where Playwright is, when it is not installed in this project
//   CRM_CHROMIUM_PATH        the headless browser to use (Playwright's own when left out)
//   CRM_AUDIT_AUTH_STATE     a saved sign-in of a workspace admin (see `sign-in` below)
//   CRM_UI_EVIDENCE_DIR      folder for the last-page picture of each run (off when left out)
//   CRM_UI_TIMEOUT_MS        a run that takes longer fails, default 240000
//
// `node scripts/ui-lib.cjs sign-in <name> <folder>` signs in once with CRM_UI_EMAIL and
// CRM_UI_PASSWORD and saves the session as <folder>/state-<name>.json. A saved session that the
// CRM still accepts is kept, because sign-ins are rate limited.
const fs = require('node:fs');
const path = require('node:path');

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);
function assertLocal(address) {
  let host = null;
  try { host = new URL(address).hostname; } catch { /* reported below */ }
  if (!host || !LOCAL_HOSTS.has(host)) {
    console.error(`Refused: browser checks only run against localhost or 127.0.0.1, not "${address}".`);
    process.exit(1);
  }
  return address;
}

const BASE = assertLocal((process.env.CRM_UI_BASE_URL || process.env.CRM_BASE_URL || 'http://localhost:3000').replace(/\/+$/, ''));
const NAME = path.basename(process.argv[1] || 'ui', '.cjs');
const EVIDENCE_DIR = process.env.CRM_UI_EVIDENCE_DIR || '';

let playwright;
try {
  playwright = require(process.env.CRM_PLAYWRIGHT_MODULE || 'playwright');
} catch {
  console.error('Playwright was not found. Set CRM_PLAYWRIGHT_MODULE to its folder (see scripts/ui-smokes.sh).');
  process.exit(1);
}

// A check must never hang: stop it when it runs too long or leaves a rejected promise behind.
const limit = Number(process.env.CRM_UI_TIMEOUT_MS) || 240000;
setTimeout(() => { console.error(`${NAME}: no result after ${Math.round(limit / 1000)} s, stopped.`); process.exit(1); }, limit).unref();
process.on('unhandledRejection', (error) => { console.error(error); process.exit(1); });

// What a person would want to see of the page a run ended on.
async function describe(page) {
  return page.evaluate(() => {
    const root = [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].pop() || document.querySelector('main') || document.body;
    const name = (el) => (el.getAttribute('aria-label') || [...(el.labels || [])].map((label) => label.innerText).join() || el.innerText || el.placeholder || '').trim().replace(/\s+/g, ' ').slice(0, 50);
    return {
      url: location.pathname + location.search,
      text: root.innerText.slice(0, 1200),
      controls: [...root.querySelectorAll('button,a,input,textarea,select,[role=combobox],[role=tab]')].filter((el) => el.getClientRects().length).slice(0, 80).map((el) => `${el.getAttribute('role') || el.tagName.toLowerCase()}:${name(el)}`),
    };
  });
}

// Waits until windows and panels have finished sliding or fading in, so a measurement is not taken
// halfway through (endless animations such as spinners are ignored; gives up after two seconds).
async function settle(page) {
  await page.evaluate(() => Promise.race([
    Promise.all(document.getAnimations().filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => {}))),
    new Promise((resolve) => setTimeout(resolve, 2000)),
  ])).catch(() => {});
}

// Opens one section of a settings page. The sections are tabs on a wide page and a pick list on a
// narrow one; `label` is the name of the whole row ("Gamification"), `name` the section to open.
async function openSection(scope, label, name) {
  const tab = scope.getByRole('tab', { name, exact: true });
  const pick = scope.getByRole('combobox', { name: label, exact: true });
  await tab.or(pick).filter({ visible: true }).first().waitFor();
  if (await tab.isVisible()) await tab.click();
  else await pick.selectOption({ label: name });
}

// Answers one of the app's own questions (a window with a title and two buttons) and waits for it to go.
async function answerQuestion(page, title, button) {
  const box = page.getByRole('dialog', { name: title, exact: true }).or(page.getByRole('alertdialog', { name: title, exact: true }));
  await box.getByRole('button', { name: button, exact: true }).click();
  await box.waitFor({ state: 'hidden' });
}
// Before typed text is thrown away (Escape, a click outside, the close button) the app asks
// "Discard your unsaved changes?" in its own window, no longer in the browser's.
const UNSAVED_QUESTION = 'Discard your unsaved changes?';
const keepEditing = (page) => answerQuestion(page, UNSAVED_QUESTION, 'Keep editing');
const discardChanges = (page) => answerQuestion(page, UNSAVED_QUESTION, 'Discard');

// Chooses a value in one of the app's own pick lists (they are no longer browser <select> boxes):
// opens the list and clicks the option with that name.
async function pick(page, trigger, option) {
  await trigger.click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

async function saveEvidence(pages, errors) {
  if (!EVIDENCE_DIR) return;
  try {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const page = pages[pages.length - 1];
    if (!page) return;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${NAME}.png`), timeout: 5000 }).catch(() => {});
    const seen = await describe(page).catch((error) => ({ error: String(error) }));
    fs.writeFileSync(path.join(EVIDENCE_DIR, `${NAME}.json`), JSON.stringify({ ...seen, errors: [...new Set(errors)].slice(0, 10) }, null, 1));
  } catch { /* evidence is a help, never a reason to fail */ }
}

function watch(browser) {
  const errors = [];
  const listen = (page) => {
    page.on('pageerror', (error) => errors.push(`page error: ${String(error.message).slice(0, 300)}`));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text().slice(0, 300)); });
  };
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const context = await newContext(...args);
    context.on('page', listen);
    // A check that closes its own context still leaves its last page behind.
    const closeContext = context.close.bind(context);
    context.close = async (...closeArgs) => { await saveEvidence(context.pages(), errors); return closeContext(...closeArgs); };
    return context;
  };
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...args) => { const page = await newPage(...args); listen(page); return page; };
  const close = browser.close.bind(browser);
  browser.close = async (...args) => { await saveEvidence(browser.contexts().flatMap((context) => context.pages()), errors); return close(...args); };
  return browser;
}

const realLaunch = playwright.chromium.launch.bind(playwright.chromium);
const chromium = new Proxy(playwright.chromium, {
  get(target, key) {
    if (key === 'launch') {
      return async (options = {}) => watch(await realLaunch({ headless: true, ...options, executablePath: options.executablePath || process.env.CRM_CHROMIUM_PATH || undefined }));
    }
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

// Sign in through the API once and keep the session; a kept session the CRM still accepts is reused.
async function signIn(name, folder) {
  const email = process.env.CRM_UI_EMAIL, password = process.env.CRM_UI_PASSWORD;
  const file = path.join(folder, `state-${name}.json`);
  fs.mkdirSync(folder, { recursive: true });
  const browser = await realLaunch({ headless: true, executablePath: process.env.CRM_CHROMIUM_PATH || undefined });
  try {
    if (fs.existsSync(file)) {
      const context = await browser.newContext({ storageState: file });
      const me = await context.request.get(`${BASE}/api/auth/me`);
      await context.close();
      if (me.ok()) return file;
    }
    if (!email || !password) throw new Error('Set CRM_UI_EMAIL and CRM_UI_PASSWORD to sign in.');
    const context = await browser.newContext();
    const answer = await context.request.post(`${BASE}/api/auth/login`, { data: { email, password } });
    if (!answer.ok()) throw new Error(`Sign-in as ${email} answered ${answer.status()}: ${(await answer.text()).slice(0, 200)}`);
    await context.storageState({ path: file });
    await context.close();
    return file;
  } finally { await browser.close(); }
}

module.exports = { ...playwright, chromium, BASE, assertLocal, signIn, describe, settle, openSection, answerQuestion, keepEditing, discardChanges, pick };

if (require.main === module) {
  const [command, name, folder] = process.argv.slice(2);
  if (command !== 'sign-in' || !name || !folder) { console.error('Usage: node scripts/ui-lib.cjs sign-in <name> <folder>'); process.exit(1); }
  signIn(name, folder).then((file) => { console.log(file); process.exit(0); }, (error) => { console.error(error.message); process.exit(1); });
}
