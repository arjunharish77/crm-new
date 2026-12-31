/* eslint-disable @typescript-eslint/no-require-imports -- Standalone browser runner. */
// Takes the help centre's pictures from the made-up workspace (scripts/help/demo.ts).
//
//   node scripts/help/shots.cjs                      every picture
//   node scripts/help/shots.cjs sales                the pictures of one section
//   node scripts/help/shots.cjs leads-list new-lead  just these
//   node scripts/help/shots.cjs --list               their names
//   node scripts/help/shots.cjs --prune              removes pictures no list names any more
//
// Pictures are described in scripts/help/shots/<section>.cjs, one entry each:
//   {
//     id: 'leads-list',                       // used in the article: ![What it shows](leads-list)
//     as: 'counsellor',                       // admin | manager | senior | counsellor | third (has a new lead to call) | partner | nobody (signed out)
//     path: '/dashboard/leads',               // or (find) => `/dashboard/leads/${find.leadId}`
//     ready: (page) => page.getByRole(…),     // wait until this shows (optional)
//     steps: async (page, tools) => {…},      // open a window, fill something in; never save (optional)
//     mark: (page) => [page.getByRole(…)],    // what to draw a red box around, numbered when more than one (optional)
//     clip: (page) => page.getByRole('dialog'), // only this part of the screen (optional)
//     chat: true,                             // keep the floating chat button in the picture (optional)
//     size: [1280, 800],                      // the window's size (optional); phone: [390, 780]
//   }
//
// A picture is refused when a real-looking name, phone number or email, or the product's own name, can be seen
// (owner, 27 Dec 2026). Environment: CRM_HELP_BASE_URL (default http://localhost:3191), CRM_PLAYWRIGHT_MODULE and
// CRM_CHROMIUM_PATH as in scripts/ui-lib.cjs, CRM_HELP_STATE_DIR for the saved sign-ins.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.CRM_UI_BASE_URL = process.env.CRM_HELP_BASE_URL || 'http://localhost:3191';
process.env.CRM_UI_TIMEOUT_MS = process.env.CRM_UI_TIMEOUT_MS || '900000';
const { chromium, BASE, settle, openSection, pick } = require('../ui-lib.cjs');
const sharp = require('sharp');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.join(ROOT, 'public', 'help');
const INDEX = path.join(ROOT, 'src', 'help', 'shots.json');
const STATES = process.env.CRM_HELP_STATE_DIR || path.join(os.tmpdir(), 'crm-help-sign-ins');
const PASSWORD = 'Demo-Pictures#2026'; // only the made-up workspace on this computer has it (demo-names.ts)
const PEOPLE = { admin: 'demo.admin', manager: 'demo.manager', senior: 'demo.counsellor1', counsellor: 'demo.counsellor2', third: 'demo.counsellor3', partner: 'demo.partner' };
const AT_ONCE = Number(process.env.CRM_HELP_AT_ONCE) || 3;

// The product's own name and logo may be seen where they are part of the CRM, never in something typed in (owner, 27 Dec 2026).
const FORBIDDEN = /unnati(?!fy)|smoke|edubridge|shiksha|collegedunia|sneha|ananya|priya|rahul menon|vikram|arjun/i;
const PHONES = /(?:\+?91[\s-]?)?\b[6-9]\d{4}[\s-]?\d{5}\b/g;
const EMAILS = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

function load() {
  const folder = path.join(__dirname, 'shots');
  const all = fs.readdirSync(folder).filter((file) => file.endsWith('.cjs')).sort()
    .flatMap((file) => require(path.join(folder, file)).map((shot) => ({ ...shot, section: file.slice(0, -4) })));
  const seen = new Set();
  for (const shot of all) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(shot.id)) throw new Error(`"${shot.id}": use small letters, numbers and dashes.`);
    if (seen.has(shot.id)) throw new Error(`Two pictures are called "${shot.id}".`);
    seen.add(shot.id);
  }
  return all;
}

// Several runs can go on at once (one per section), so the index is read and written under a lock.
async function changeIndex(change) {
  const lock = `${INDEX}.lock`;
  for (let tries = 0; ; tries++) {
    try { fs.mkdirSync(lock); break; } catch { if (tries > 200) throw new Error(`${lock} stays locked`); await new Promise((resolve) => setTimeout(resolve, 50)); }
  }
  try {
    const next = change(JSON.parse(fs.readFileSync(INDEX, 'utf8')));
    fs.writeFileSync(INDEX, `${JSON.stringify(Object.fromEntries(Object.entries(next).sort(([a], [b]) => a.localeCompare(b))), null, 1)}\n`);
  } finally { fs.rmdirSync(lock); }
}

async function stateOf(browser, who) {
  if (who === 'nobody') return undefined;
  const file = path.join(STATES, `${new URL(BASE).port}-${who}.json`);
  if (fs.existsSync(file)) {
    const context = await browser.newContext({ storageState: file });
    const me = await context.request.get(`${BASE}/api/auth/me`);
    await context.close();
    if (me.ok()) return file;
  }
  const context = await browser.newContext();
  const answer = await context.request.post(`${BASE}/api/auth/login`, { data: { email: `${PEOPLE[who]}@example.com`, password: PASSWORD } });
  if (!answer.ok()) throw new Error(`Sign-in as ${who} answered ${answer.status()}: ${(await answer.text()).slice(0, 200)}`);
  fs.mkdirSync(STATES, { recursive: true });
  await context.storageState({ path: file });
  await context.close();
  return file;
}

// Everything a reader could see or a page could say about a control.
const visibleText = (page) => page.evaluate(() => {
  const seen = [document.title, document.body.innerText];
  const typed = [];
  for (const el of document.querySelectorAll('input, textarea, img, svg[aria-label], [aria-label], [placeholder]')) {
    if (!el.getClientRects().length) continue;
    if (el.value && !el.readOnly && !el.disabled) typed.push(String(el.value));
    seen.push(el.value ?? '', el.getAttribute('alt') ?? '', el.getAttribute('aria-label') ?? '', el.getAttribute('placeholder') ?? '', el.tagName === 'IMG' ? el.src : '');
  }
  return { text: seen.map(String).join('\n'), typed: typed.join('\n') };
});

// Readers know the CRM by its own address, not by this computer's.
function showRealAddress(base) {
  const real = (text) => text.split(base).join('https://app.unnatify.com').split(base.replace(/^https?:\/\//, '')).join('app.unnatify.com');
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) { const next = real(node.data); if (next !== node.data) node.data = next; }
  for (const el of document.querySelectorAll('input, textarea')) { const next = real(el.value); if (next !== el.value) el.value = next; }
}

function problemsIn({ text, typed }) {
  const problems = [];
  // The title of the browser tab isn't in the picture.
  const words = text.split('\n').slice(1).join('\n');
  if (/unnatify/i.test(typed)) problems.push('has the product\'s name typed into a field');
  const name = words.match(FORBIDDEN);
  if (name) problems.push(`shows "${words.slice(Math.max(0, name.index - 30), name.index + 40).replace(/\s+/g, ' ')}"`);
  if (/localhost|127\.0\.0\.1:/.test(words)) problems.push('shows an address of this computer');
  const phone = (words.match(PHONES) || []).find((value) => !/^123456[78]/.test(value.replace(/\D/g, '').slice(-10)));
  if (phone) problems.push(`shows the phone number ${phone}`);
  const email = (words.match(EMAILS) || []).find((value) => value !== 'name@company.com' && !/@(?:[\w-]+\.)*example(?:\.com)?$/i.test(value));
  if (email) problems.push(`shows the email ${email}`);
  return problems;
}

async function drawMarks(page, locators, numbered) {
  const boxes = [];
  for (const locator of locators) {
    const box = await locator.first().boundingBox({ timeout: 8000 });
    if (!box) throw new Error('something to mark is not on the screen');
    boxes.push(box);
  }
  await page.evaluate(({ boxes, numbered }) => {
    const layer = document.createElement('div');
    layer.id = 'help-marks';
    layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none';
    // Inside an open <dialog> or a window the layer must still be on top.
    document.body.append(layer);
    boxes.forEach((box, index) => {
      const frame = document.createElement('div');
      frame.style.cssText = `position:absolute;left:${box.x - 4}px;top:${box.y - 4}px;width:${box.width + 8}px;height:${box.height + 8}px;border:2.5px solid #e11d48;border-radius:9px`;
      layer.append(frame);
      if (!numbered) return;
      const badge = document.createElement('div');
      badge.textContent = String(index + 1);
      badge.style.cssText = `position:absolute;left:${Math.max(2, box.x - 14)}px;top:${Math.max(2, box.y - 15)}px;width:22px;height:22px;border-radius:11px;background:#e11d48;color:#fff;font:600 13px/22px system-ui;text-align:center`;
      layer.append(badge);
    });
  }, { boxes, numbered });
  return boxes;
}

async function take(browser, find, shot) {
  const [width, height] = shot.size || [1280, 800];
  const context = await browser.newContext({
    storageState: await stateOf(browser, shot.as || 'admin'), viewport: { width, height }, deviceScaleFactor: 2, colorScheme: 'light', reducedMotion: 'reduce', locale: 'en-IN', timezoneId: 'Asia/Kolkata',
    ...(width < 600 ? { hasTouch: true, isMobile: true } : {}),
  });
  context.setDefaultTimeout(15000);
  // A dev server that ran out of memory starts itself again, and then tells every page to load again, over and over.
  await context.routeWebSocket(/_next\/hmr/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => { if (!String(message).includes('"type":"restart"')) socket.send(message); });
  });
  const page = await context.newPage();
  try {
    const address = typeof shot.path === 'function' ? await shot.path(find) : shot.path;
    await page.goto(BASE + address, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
    if (shot.ready) await shot.ready(page).first().waitFor();
    if (shot.steps) await shot.steps(page, { openSection, pick, find });
    // Placeholders for content that is still loading must be gone.
    await page.waitForFunction(() => ![...document.querySelectorAll('[data-slot=skeleton], .animate-pulse')].some((el) => el.getClientRects().length), null, { timeout: 8000 }).catch(() => {});
    await settle(page);
    await page.waitForTimeout(250);
    // The floating chat button covers what is behind it; it stays only where it is the subject (chat: true).
    if (!shot.chat) await page.addStyleTag({ content: 'button.fixed.rounded-full.bg-primary{visibility:hidden!important}' });
    // A notice that pops up by chance covers part of the picture.
    await page.addStyleTag({ content: '[data-sonner-toaster]{visibility:hidden!important}nextjs-portal{display:none!important}' });
    await page.evaluate(showRealAddress, BASE);
    const problems = problemsIn(await visibleText(page));
    if (problems.length) throw new Error(problems.join('; '));
    let clip, marks = 0;
    if (shot.clip) {
      const box = await shot.clip(page).first().boundingBox();
      if (!box) throw new Error('the part to show is not on the screen');
      const pad = 14, x = Math.max(0, box.x - pad), y = Math.max(0, box.y - pad);
      clip = { x, y, width: Math.min(width, box.x + box.width + pad) - x, height: Math.min(height, box.y + box.height + pad) - y };
      // Nothing below the last word or control: leave the empty space out.
      const end = await page.evaluate(({ x, y, width, height }) => {
        let last = 0;
        for (const el of document.querySelectorAll('main *, [role=dialog] *, [role=alertdialog] *, [role=menu] *, [role=listbox] *')) {
          if (!el.matches('button, input, textarea, select, img, svg, canvas') && ![...el.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim())) continue;
          const r = el.getBoundingClientRect();
          if (r.width && r.height && getComputedStyle(el).visibility !== 'hidden' && r.left < x + width && r.right > x && r.top < y + height && r.top >= y) last = Math.max(last, r.bottom);
        }
        return last;
      }, clip);
      if (end) clip.height = Math.max(20, Math.min(clip.height, end + 24 - y));
      if (clip.width < 40 || clip.height < 20) throw new Error('the part to show is outside the window; scroll to it or use a larger size');
    }
    if (shot.mark) {
      const marked = shot.mark(page);
      marks = marked.length;
      const boxes = await drawMarks(page, marked, marks > 1);
      const area = clip || { x: 0, y: 0, width, height };
      const outside = boxes.findIndex((box) => box.x + box.width / 2 < area.x || box.y + box.height / 2 < area.y || box.x + box.width / 2 > area.x + area.width || box.y + box.height / 2 > area.y + area.height);
      if (outside >= 0) throw new Error(`mark ${outside + 1} is outside the picture`);
    }
    const png = await page.screenshot({ clip, caret: 'hide' });
    const { data, info } = await sharp(png).webp({ quality: 78, effort: 5 }).toBuffer({ resolveWithObject: true });
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, `${shot.id}.webp`), data);
    return { width: info.width, height: info.height, version: crypto.createHash('sha256').update(data).digest('hex').slice(0, 8), ...(marks > 1 ? { marks } : {}), size: data.length };
  } catch (error) {
    const seen = path.join(os.tmpdir(), `help-failed-${shot.id}.png`);
    await page.screenshot({ path: seen }).catch(() => {});
    error.message = `${error.message.split('\n').slice(0, 4).join(' ')} (what it saw: ${seen})`;
    throw error;
  } finally { await context.close(); }
}

// Addresses that need a record: the newest one of each kind in the made-up workspace.
async function finder(browser) {
  const context = await browser.newContext({ storageState: await stateOf(browser, 'admin') });
  const cache = new Map();
  return {
    /** The first link on a list page whose address starts with `prefix`, for example first('/dashboard/lists', '/dashboard/lists/'). */
    first: async (list, prefix) => {
      const key = `${list} ${prefix}`;
      if (!cache.has(key)) cache.set(key, (async () => {
        const page = await context.newPage();
        try {
          await page.goto(BASE + list, { waitUntil: 'domcontentloaded' });
          const link = page.locator(`main a[href^="${prefix}"]`).first();
          await link.waitFor({ timeout: 15000 });
          return await link.getAttribute('href');
        } finally { await page.close(); }
      })());
      return cache.get(key);
    },
    /** The answer of a GET address of the CRM, read as the admin. */
    get: async (address) => {
      const answer = await context.request.get(BASE + address);
      if (!answer.ok()) throw new Error(`${address} answered ${answer.status()}`);
      return answer.json();
    },
  };
}

async function main() {
  const words = process.argv.slice(2);
  const all = load();
  if (words.includes('--list')) { for (const shot of all) console.log(`${shot.section.padEnd(12)} ${shot.id}`); return 0; }
  if (words.includes('--prune')) {
    const known = new Set(all.map((shot) => shot.id));
    for (const file of fs.readdirSync(OUT)) if (file.endsWith('.webp') && !known.has(file.slice(0, -5))) { fs.unlinkSync(path.join(OUT, file)); console.log(`removed ${file}`); }
    await changeIndex((index) => Object.fromEntries(Object.entries(index).filter(([id]) => known.has(id))));
    return 0;
  }
  const unknown = words.filter((word) => !all.some((shot) => shot.id === word || shot.section === word));
  if (unknown.length) throw new Error(`No picture or section called ${unknown.join(', ')}.`);
  const wanted = words.length ? all.filter((shot) => words.includes(shot.id) || words.includes(shot.section)) : all;
  const browser = await chromium.launch();
  const taken = {}, failed = [];
  try {
    for (const who of new Set(['admin', ...wanted.map((shot) => shot.as || 'admin')])) await stateOf(browser, who);
    const find = await finder(browser);
    const queue = [...wanted];
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
      for (let shot = queue.shift(); shot; shot = queue.shift()) {
        try {
          const { size, ...entry } = await take(browser, find, shot);
          taken[shot.id] = entry;
          console.log(`ok   ${shot.id} (${Math.round(entry.width / 2)}×${Math.round(entry.height / 2)}, ${Math.round(size / 1024)} KB)`);
        } catch (error) { failed.push(shot.id); console.log(`FAIL ${shot.id}: ${error.message}`); }
      }
    }));
  } finally { await browser.close(); }
  await changeIndex((index) => ({ ...index, ...taken }));
  console.log(`${Object.keys(taken).length} taken, ${failed.length} failed${failed.length ? `: ${failed.join(' ')}` : ''}`);
  return failed.length ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => { console.error(error); process.exit(1); });
