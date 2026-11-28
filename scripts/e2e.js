// Browser end-to-end check and screenshots.
// Starts the app in-process with demo data, drives two caregivers in Chrome (puppeteer-core),
// checks live sync and console errors, and saves phone-size screenshots.
// Run: node scripts/e2e.js [--screens docs/council/screens] [--keep]

import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { createApp } from '../src/server/app.js';
import { seedDemo } from './demo-data.js';

const args = process.argv.slice(2);
const screensDir = args.includes('--screens') ? resolve(args[args.indexOf('--screens') + 1]) : null;
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const dataDir = mkdtempSync(join(tmpdir(), 'mh-e2e-'));
const app = createApp({ dataDir, noBackups: true, appVersion: 'e2e', sourceUrl: 'https://example.org/source', log: () => {}, vapid: { publicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U', privateKey: 'x', subject: 'mailto:t@example.com' } }, { pushTransport: async () => ({ statusCode: 201 }) });
const server = createServer((req, res) => app.handle(req, res));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const demo = await seedDemo(base, app);

let serverClosed = false;
const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--no-default-browser-check'] });
async function phone(token, { dark = false } = {}) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }]);
  await page.setCookie({ name: 'mh_session', value: token, url: base });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/favicon|Failed to load resource.*(401|403|404|ERR_INTERNET_DISCONNECTED)/.test(m.text()) && errors.push(m.text()));
  return { page, errors, ctx };
}
const settle = (page) => page.waitForNetworkIdle({ idleTime: 400, timeout: 8000 }).catch(() => {});
async function shot(page, name) {
  if (!screensDir) return;
  await new Promise((r) => setTimeout(r, 300)); // let the sheet animation finish
  mkdirSync(screensDir, { recursive: true });
  await page.screenshot({ path: join(screensDir, `${name}.png`), fullPage: false });
}
async function shotFull(page, name) {
  if (!screensDir) return;
  mkdirSync(screensDir, { recursive: true });
  await page.screenshot({ path: join(screensDir, `${name}.png`), fullPage: true });
}

try {
  const ana = await phone(demo.tokens.ana);
  const sam = await phone(demo.tokens.sam);
  await ana.page.goto(`${base}/#today`);
  await sam.page.goto(`${base}/#today`);
  await settle(ana.page);
  await settle(sam.page);
  await ana.page.waitForSelector('.dose-card', { timeout: 8000 });
  check(true, 'Today renders for Ana');
  const text = await ana.page.$eval('main', (m) => m.innerText);
  check(/As needed/i.test(text) && /Morphine/.test(text), 'Today shows as-needed morphine');
  check(/Needs attention/i.test(text), 'Today shows open items');
  await shot(ana.page, 'today-light');
  await shotFull(ana.page, 'today-light-full');

  // Sam gives morphine; Ana's phone should update via SSE.
  const giveButtons = await sam.page.$$('button');
  let clicked = false;
  for (const b of giveButtons) {
    const label = await b.evaluate((n) => n.closest('.card')?.innerText.includes('Morphine') && n.innerText.trim());
    if (label === 'Give') { await b.click(); clicked = true; break; }
  }
  check(clicked, 'Sam opens Give for morphine');
  await sam.page.waitForSelector('.sheet', { timeout: 5000 });
  await settle(sam.page);
  await shot(sam.page, 'give-sheet');
  // Ana should see "Sam is giving this now" (claim) shortly.
  const sawClaim = await ana.page.waitForFunction(() => document.querySelector('main').innerText.includes('Sam is giving this now'), { timeout: 5000 }).then(() => true).catch(() => false);
  check(sawClaim, 'Ana sees Sam’s claim live');
  // Pick pain 5 and confirm.
  await sam.page.evaluate(() => [...document.querySelectorAll('.scores button')].find((b) => b.innerText === '5')?.click());
  const confirm = await sam.page.evaluateHandle(() => [...document.querySelectorAll('.sheet button')].find((b) => /^Give /.test(b.innerText)));
  const t0 = Date.now();
  await confirm.click();
  await sam.page.waitForFunction(() => !document.querySelector('.sheet'), { timeout: 5000 });
  const synced = await ana.page.waitForFunction(() => /3 of 8 in last 24 h/.test(document.querySelector('main').innerText), { timeout: 4000 }).then(() => true).catch(() => false);
  check(synced, `Ana’s phone shows Sam’s dose within ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await settle(ana.page);
  await shot(ana.page, 'today-after-dose');

  // Too-early second dose by Ana shows a blocking warning.
  await ana.page.evaluate(() => [...document.querySelectorAll('.card')].find((c) => c.innerText.includes('Morphine') && c.querySelector('button.btn.big'))?.querySelector('button.btn.big')?.click());
  await ana.page.waitForSelector('.sheet', { timeout: 5000 });
  await settle(ana.page);
  const warn = await ana.page.$eval('.sheet', (s) => s.innerText);
  check(/Too soon/.test(warn) && /Reason for going ahead/.test(warn), 'Early dose shows “Too soon” and asks for a reason');
  await shot(ana.page, 'give-too-soon');
  await ana.page.keyboard.press('Escape');
  await settle(ana.page);
  const anaLive = app.db.get("SELECT COUNT(*) n FROM claims c JOIN members m ON m.id = c.member_id WHERE m.name = 'Ana' AND c.resolved_at IS NULL").n;
  check(anaLive === 0, 'Closing Give with Escape releases the claim');

  // The phone's Back button (history back) closes the sheet, stays on Today, and releases the claim.
  const hashBefore = await ana.page.evaluate(() => location.hash);
  await ana.page.evaluate(() => [...document.querySelectorAll('.card')].find((c) => c.innerText.includes('Morphine') && c.querySelector('button.btn.big'))?.querySelector('button.btn.big')?.click());
  await ana.page.waitForSelector('.sheet', { timeout: 5000 });
  await settle(ana.page);
  const claimedBeforeBack = app.db.get("SELECT COUNT(*) n FROM claims c JOIN members m ON m.id = c.member_id WHERE m.name = 'Ana' AND c.resolved_at IS NULL").n;
  await ana.page.evaluate(() => history.back());
  await settle(ana.page);
  let backReleased = false;
  for (let i = 0; i < 30 && !backReleased; i++) { backReleased = app.db.get("SELECT COUNT(*) n FROM claims c JOIN members m ON m.id = c.member_id WHERE m.name = 'Ana' AND c.resolved_at IS NULL").n === 0; if (!backReleased) await new Promise((r) => setTimeout(r, 100)); }
  const afterBack = await ana.page.evaluate(() => ({ sheet: !!document.querySelector('.sheet'), hash: location.hash }));
  check(claimedBeforeBack > 0 && backReleased && !afterBack.sheet && afterBack.hash === hashBefore, 'Back closes Give, stays on the same screen and releases the claim');

  // Ana opens Give, then Sam opens it and waits. When Ana closes hers, Sam's sheet gets a claim of its
  // own before it lets Sam go ahead (two people who were both waiting can't both give unclaimed).
  const openMorphine = (p) => p.evaluate(() => [...document.querySelectorAll('.card')].find((c) => c.innerText.includes('Morphine') && c.querySelector('button.btn.big'))?.querySelector('button.btn.big')?.click());
  await openMorphine(ana.page);
  await ana.page.waitForSelector('.sheet', { timeout: 5000 });
  await settle(ana.page);
  await openMorphine(sam.page);
  await sam.page.waitForSelector('.sheet', { timeout: 5000 });
  const samWaits = await sam.page.waitForFunction(() => /Ana is giving this|Ana started giving/i.test(document.querySelector('.sheet')?.innerText || ''), { timeout: 5000 }).then(() => true).catch(() => false);
  await ana.page.keyboard.press('Escape');
  const samClaimLive = () => app.db.get("SELECT COUNT(*) n FROM claims c JOIN members m ON m.id = c.member_id WHERE m.name = 'Sam' AND c.resolved_at IS NULL AND c.expires_at > ?", Date.now()).n;
  let samClaimed = false;
  for (let i = 0; i < 50 && !samClaimed; i++) { samClaimed = samClaimLive() > 0; if (!samClaimed) await new Promise((r) => setTimeout(r, 100)); }
  check(samWaits && samClaimed, 'A caregiver who waited gets their own claim once the other closes Give');
  await sam.page.keyboard.press('Escape');
  await settle(sam.page);
  await settle(ana.page);

  // Offline: Sam goes offline and sees the offline banner and "record a dose already given".
  await sam.page.setOfflineMode(true);
  await sam.page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await new Promise((r) => setTimeout(r, 300));
  const offText = await sam.page.$eval('body', (b) => b.innerText);
  check(/Not connected since/.test(offText), 'Offline banner shows');
  await sam.page.evaluate(() => [...document.querySelectorAll('.card')].find((c) => c.innerText.includes('Lorazepam') && c.querySelector('button.btn.big'))?.querySelector('button.btn.big')?.click());
  const offSheet = await sam.page.waitForSelector('.sheet', { timeout: 3000 }).then(() => sam.page.$eval('.sheet', (s) => s.innerText)).catch(() => '');
  check(/Record dose already given|someone else may already have given/i.test(offSheet), 'Offline Give becomes “record a dose already given”');
  await shot(sam.page, 'give-offline');
  await sam.page.waitForFunction(() => [...document.querySelectorAll('.sheet button')].some((b) => /Record dose already given/.test(b.innerText) && !b.disabled), { timeout: 5000 }).catch(() => {});
  const confirmOff = await sam.page.evaluateHandle(() => [...document.querySelectorAll('.sheet button')].find((b) => /Record dose already given/.test(b.innerText)));
  if (confirmOff.asElement()) await confirmOff.click();
  await sam.page.setOfflineMode(false);
  await sam.page.evaluate(() => window.dispatchEvent(new Event('online')));
  // Wait for Sam's queue to empty (the replay itself), then for Ana's phone to show it.
  await sam.page.waitForFunction(() => !JSON.parse(localStorage.getItem('mh.queue') || '[]').length, { timeout: 15000 }).catch(() => {});
  const replayed = await ana.page.waitForFunction(() => /2 in last 24 h|1 mg of 3 mg|1\.5 mg of 3 mg/.test(document.querySelector('main').innerText), { timeout: 8000 }).then(() => true).catch(() => false);
  check(replayed, 'Offline entry replays after reconnecting');
  if (!replayed) console.log('  queue on Sam:', await sam.page.evaluate(() => localStorage.getItem('mh.queue')), '\n  confirm button found:', !!confirmOff.asElement());

  // Instructions change while Sam has Give open: the sheet must make Sam read the new ones.
  await settle(sam.page);
  await sam.page.evaluate(() => [...document.querySelectorAll('.card')].find((c) => c.innerText.includes('Morphine') && c.querySelector('button.btn.big'))?.querySelector('button.btn.big')?.click());
  await sam.page.waitForSelector('.sheet', { timeout: 5000 });
  await settle(sam.page);
  const asAna = (method, path, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-med-handoff': '1', cookie: `mh_session=${demo.tokens.ana}` }, body: body && JSON.stringify(body) }).then((r) => r.json());
  const st = await asAna('GET', '/api/state');
  const morphine = st.medicines.find((m) => m.name.startsWith('Morphine'));
  const cur = morphine.orders.at(-1);
  await asAna('POST', `/api/medicines/${morphine.id}/orders`, { order: { ...cur, instructions: 'NEW: give under the tongue, then a sip of water.' }, changeNote: 'Hospice nurse changed how to give it' });
  const changedSeen = await sam.page.waitForFunction(() => /different from the ones you read/.test(document.querySelector('.sheet')?.innerText || ''), { timeout: 5000 }).then(() => true).catch(() => false);
  const lockedOut = await sam.page.evaluate(() => [...document.querySelectorAll('.sheet button')].find((b) => /^Give |Record/.test(b.innerText))?.disabled);
  check(changedSeen && lockedOut === true, 'Give sheet stops Sam when the instructions change while it is open');
  await shot(sam.page, 'give-order-changed');
  await sam.page.evaluate(() => [...document.querySelectorAll('.sheet button')].find((b) => /I’ve read them/.test(b.innerText))?.click());
  const cleared = await sam.page.waitForFunction(() => !/different from the ones you read/.test(document.querySelector('.sheet')?.innerText || '') && /NEW: give under the tongue/.test(document.querySelector('.sheet')?.innerText || ''), { timeout: 3000 }).then(() => true).catch(() => false);
  check(cleared, 'After “I’ve read them” the new instructions are shown');
  // Focus stays inside the open sheet.
  for (let i = 0; i < 25; i++) await sam.page.keyboard.press('Tab');
  check(await sam.page.evaluate(() => !!document.activeElement?.closest('.sheet')), 'Keyboard focus stays inside the open sheet');
  await sam.page.keyboard.press('Escape');
  await settle(sam.page);

  // The network drops during an online "Give … now": the dose is saved on the phone with the time it
  // was given, shows as "waiting to send", and keeps that time when it reaches the server later.
  await sam.page.evaluate(() => [...document.querySelectorAll('.dose-card')].find((c) => c.innerText.includes('Acetaminophen'))?.querySelector('button.btn.big')?.click());
  await sam.page.waitForSelector('.sheet', { timeout: 5000 });
  await settle(sam.page);
  await sam.page.setRequestInterception(true);
  const dropDoses = (req) => (req.method() === 'POST' && req.url().endsWith('/api/doses') ? req.abort('internetdisconnected') : req.continue());
  sam.page.on('request', dropDoses);
  await sam.page.waitForFunction(() => [...document.querySelectorAll('.sheet button')].some((b) => /^Give /.test(b.innerText) && !b.disabled), { timeout: 5000 }).catch(() => {});
  const tapped = Date.now();
  await sam.page.evaluate(() => [...document.querySelectorAll('.sheet button')].find((b) => /^Give /.test(b.innerText))?.click());
  await sam.page.waitForFunction(() => !document.querySelector('.sheet'), { timeout: 20000 }).catch(() => {});
  const queued = await sam.page.evaluate(() => JSON.parse(localStorage.getItem('mh.queue') || '[]').find((x) => x.path === '/api/doses'));
  const pendingShown = await sam.page.waitForFunction(() => /waiting to send/.test(document.querySelector('main')?.innerText || ''), { timeout: 3000 }).then(() => true).catch(() => false);
  check(!!queued && Math.abs(queued.body.at - tapped) < 5000 && pendingShown, 'A dose whose save fails mid-way keeps its time and shows as “waiting to send”');
  await new Promise((r) => setTimeout(r, 2500));
  sam.page.off('request', dropDoses);
  await sam.page.setRequestInterception(false);
  await sam.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await sam.page.waitForFunction(() => !JSON.parse(localStorage.getItem('mh.queue') || '[]').length, { timeout: 8000 }).catch(() => {});
  const stored = queued && app.db.get('SELECT at FROM doses WHERE id = ?', queued.body.id);
  check(!!stored && Math.abs(stored.at - tapped) < 5000, `…and reaches the server with the time it was given${stored ? ` (off by ${Math.round((stored.at - tapped) / 1000)} s)` : ''}`);

  // The server answers the "is anyone else giving this?" check with an error: Give stays off until
  // a retry gets an answer.
  await sam.page.setRequestInterception(true);
  const failClaims = (req) => (req.method() === 'POST' && req.url().endsWith('/api/claims') ? req.respond({ status: 503, contentType: 'application/json', body: '{"error":"busy"}' }) : req.continue());
  sam.page.on('request', failClaims);
  await sam.page.evaluate(() => [...document.querySelectorAll('.dose-card')].find((c) => c.innerText.includes('Morphine'))?.querySelector('button.btn.big')?.click());
  await sam.page.waitForSelector('.sheet', { timeout: 5000 });
  const failedShown = await sam.page.waitForFunction(() => /Couldn’t check with the server/.test(document.querySelector('.sheet').innerText) && /Couldn’t check whether someone else/.test(document.querySelector('.sheet').innerText), { timeout: 5000 }).then(() => true).catch(() => false);
  await shot(sam.page, 'give-claim-failed');
  sam.page.off('request', failClaims);
  await sam.page.setRequestInterception(false);
  await sam.page.evaluate(() => [...document.querySelectorAll('.sheet button')].find((b) => b.innerText.trim() === 'Try again')?.click());
  const retried = await sam.page.waitForFunction(() => !/Couldn’t check/.test(document.querySelector('.sheet')?.innerText || ''), { timeout: 5000 }).then(() => true).catch(() => false);
  check(failedShown && retried, 'A failed claim check keeps Give off until “Try again” gets an answer');
  // The browser logs the 503 this check caused on purpose; it isn't an app error.
  for (let i = sam.errors.length - 1; i >= 0; i--) if (/status of 503/.test(sam.errors[i])) sam.errors.splice(i, 1);
  await sam.page.keyboard.press('Escape');
  await settle(sam.page);

  // Temperatures in °F, then °C: the chart is drawn in °C and says so; the list keeps each entry as recorded.
  const people = (await asAna('GET', '/api/state')).people;
  for (const [value, unit, ago] of [[99.8, '°F', 90], [37.7, '°C', 30]]) await asAna('POST', '/api/readings', { id: `e2e-temp-${unit === '°F' ? 'f' : 'c'}-reading`, personId: people[0].id, type: 'temperature', value, unit, at: Date.now() - ago * 60000, atSource: 'typed' });
  await ana.page.goto(`${base}/#readings`);
  await settle(ana.page);
  const readingsText = await ana.page.evaluate(() => document.body.innerText);
  check(/Chart in °C; \d+ earlier entr(y|ies) converted/.test(readingsText) && /99\.8 °F/.test(readingsText) && /37\.7 °C/.test(readingsText), 'A temperature chart with °F and °C entries is drawn in one unit and labeled');

  // Other screens (screenshots + no errors).
  for (const [hash, name] of [['#meds', 'meds'], ['#log', 'log'], ['#more', 'more'], ['#members', 'members'], ['#readings', 'readings'], ['#notifications', 'notifications'], ['#settings', 'settings'], ['#team', 'team'], ['#reports', 'reports'], ['#pickup', 'pickup'], ['#bedside', 'bedside']]) {
    await ana.page.goto(`${base}/${hash}`);
    await settle(ana.page);
    await shot(ana.page, name);
    if (name === 'more') check(await ana.page.evaluate(() => document.querySelector('a[href="https://example.org/source"]')?.innerText === 'source code'), 'More links to the source code the server names');
  }
  // Medicine editor.
  await ana.page.goto(`${base}/#meds`);
  await settle(ana.page);
  await ana.page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.innerText === 'Add')?.click());
  await ana.page.waitForSelector('.sheet', { timeout: 3000 }).catch(() => {});
  await shot(ana.page, 'med-editor');

  // Caregiver records a nurse's phone change; the admin gets a "check this change" item.
  await sam.page.goto(`${base}/#meds`);
  await settle(sam.page);
  await sam.page.evaluate(() => [...document.querySelectorAll('.card')].find((c) => c.innerText.includes('Senna'))?.querySelector('button')?.click());
  await sam.page.waitForSelector('.sheet', { timeout: 3000 }).catch(() => {});
  const nurseSheet = await sam.page.$eval('.sheet', (s) => s.innerText).catch(() => '');
  check(/Who ordered it\?/.test(nurseSheet) && /First dose under the new instructions/.test(nurseSheet), 'Caregiver can record a nurse’s change and sees the next-dose preview');
  await shot(sam.page, 'nurse-change');
  await sam.page.evaluate(() => {
    const set = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
    const inputs = [...document.querySelectorAll('.sheet input[type=text]')];
    set(inputs.find((i) => i.placeholder?.includes('Nurse Jordan')), 'Nurse Jordan');
    set(inputs.find((i) => !i.placeholder), 'Moved evening dose to 9 pm');
  });
  await sam.page.evaluate(() => [...document.querySelectorAll('.sheet button')].find((b) => b.innerText === 'Save')?.click());
  await sam.page.waitForFunction(() => !document.querySelector('.sheet'), { timeout: 5000 }).catch(() => {});
  await ana.page.goto(`${base}/#today`);
  await settle(ana.page);
  const review = await ana.page.waitForFunction(() => document.querySelector('main').innerText.includes('Check this change'), { timeout: 5000 }).then(() => true).catch(() => false);
  check(review, 'Admin is asked to check the caregiver’s change');

  // Switching a medicine with recorded doses to another unit: the editor says what will happen.
  const withDoses = app.db.get("SELECT m.name FROM medicines m WHERE m.status = 'active' AND EXISTS (SELECT 1 FROM doses d WHERE d.medicine_id = m.id AND d.deleted_at IS NULL) ORDER BY m.sort LIMIT 1")?.name;
  await ana.page.goto(`${base}/#meds`);
  await settle(ana.page);
  await ana.page.evaluate((n) => [...document.querySelectorAll('.card')].find((c) => c.innerText.includes(n))?.querySelector('button')?.click(), withDoses);
  await ana.page.waitForSelector('.sheet', { timeout: 3000 }).catch(() => {});
  await ana.page.evaluate(() => [...document.querySelectorAll('.sheet button')].find((b) => b.innerText.startsWith('Change dose or schedule'))?.click());
  await ana.page.evaluate(() => [...document.querySelectorAll('.sheet button')].find((b) => b.innerText.startsWith('Switch to another unit'))?.click());
  await ana.page.evaluate(() => {
    const sel = [...document.querySelectorAll('.sheet select')].find((s) => !s.disabled && [...s.options].some((o) => o.value === 'mg'));
    const other = [...sel.options].map((o) => o.value).find((v) => v !== sel.value);
    sel.value = other;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const switchNote = await ana.page.waitForFunction(() => /Saving stops .* and adds it again in/.test(document.querySelector('.sheet')?.innerText || ''), { timeout: 3000 }).then(() => true).catch(() => false);
  check(Boolean(withDoses) && switchNote, `Admin can switch ${withDoses ?? 'a medicine'} to another unit and is told what happens`);
  await ana.page.evaluate(() => document.querySelector('.sheet .card.warn')?.scrollIntoView({ block: 'center' }));
  await shot(ana.page, 'switch-unit');
  await ana.page.keyboard.press('Escape');

  // Bedside mode keeps running when someone leaves the bedside screen, and says so on every screen.
  await ana.page.goto(`${base}/#bedside`);
  await settle(ana.page);
  await ana.page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /Start bedside mode/.test(b.innerText))?.click());
  await ana.page.waitForFunction(() => /Stop/.test(document.querySelector('main').innerText), { timeout: 5000 }).catch(() => {});
  await ana.page.goto(`${base}/#log`);
  await settle(ana.page);
  const strip = await ana.page.waitForFunction(() => /Bedside alarm is on|I’m on it/.test(document.body.innerText), { timeout: 5000 }).then(() => true).catch(() => false);
  await shot(ana.page, 'bedside-strip-on-log');
  check(strip, 'Bedside alarm keeps running on other screens and says so');
  await ana.page.goto(`${base}/#bedside`);
  await settle(ana.page);
  await ana.page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Stop')?.click());
  await ana.page.goto(`${base}/#today`);
  await settle(ana.page);
  check(!/Bedside alarm is on/.test(await ana.page.evaluate(() => document.body.innerText)), 'Only Stop ends bedside mode');

  // Dark theme and night theme.
  const anaDark = await phone(demo.tokens.ana, { dark: true });
  await anaDark.page.goto(`${base}/#today`);
  await settle(anaDark.page);
  await anaDark.page.waitForSelector('.dose-card', { timeout: 8000 });
  await shot(anaDark.page, 'today-dark');
  await anaDark.page.evaluate(() => { localStorage.setItem('mh.pref.theme', '"night"'); localStorage.setItem('mh.pref.size', '"large"'); });
  await anaDark.page.reload();
  await settle(anaDark.page);
  await anaDark.page.waitForSelector('.dose-card', { timeout: 8000 });
  await shot(anaDark.page, 'today-night-large');

  // Report page.
  const rep = await ana.ctx.newPage();
  await rep.setViewport({ width: 900, height: 1200 });
  await rep.goto(`${base}/report?personId=${demo.personId}`);
  await shot(rep, 'report');

  // Welcome screen (signed out).
  const anon = await browser.createBrowserContext();
  const ap = await anon.newPage();
  await ap.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true });
  await ap.goto(`${base}/`);
  await settle(ap);
  await shot(ap, 'welcome');

  for (const [who, p] of [['Ana', ana], ['Sam', sam], ['Ana dark', anaDark]]) check(p.errors.length === 0, `${who}: no console errors${p.errors.length ? ` (${p.errors.slice(0, 3).join(' | ')})` : ''}`);

  // Cold launch with the server gone: the cached app shell and last state must still open.
  await sam.page.goto(`${base}/#today`);
  await settle(sam.page);
  await sam.page.evaluate(() => navigator.serviceWorker?.ready);
  await sam.page.reload(); // make sure the worker controls the page and has cached the shell
  await settle(sam.page);
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  serverClosed = true;
  const cold = await sam.ctx.newPage();
  await cold.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const coldErrors = [];
  cold.on('pageerror', (e) => coldErrors.push(e.message));
  await cold.goto(`${base}/#today`).catch(() => {});
  const coldOk = await cold.waitForSelector('.dose-card', { timeout: 8000 }).then(() => true).catch(() => false);
  const coldText = await cold.$eval('body', (b) => b.innerText).catch(() => '');
  check(coldOk && /Not connected|offline|hasn’t updated/i.test(coldText) && coldErrors.length === 0, `Offline cold launch opens the saved Today screen${coldErrors.length ? ` (${coldErrors[0]})` : ''}`);
  await shot(cold, 'offline-cold-launch');
} catch (e) {
  failures.push(e.stack || e.message);
  console.error(e);
} finally {
  await browser.close();
  if (!args.includes('--keep')) {
    server.closeAllConnections?.();
    if (!serverClosed) server.close();
    app.stop();
    rmSync(dataDir, { recursive: true, force: true });
  } else {
    console.log(`kept running at ${base} (Ana token ${demo.tokens.ana.slice(0, 6)}…)`);
  }
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nall checks passed');
if (!args.includes('--keep')) process.exit(failures.length ? 1 : 0);
