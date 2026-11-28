// Offline entries and phone clocks: entries that arrive late keep the time they were tapped, a phone
// whose clock is fast or slow is moved onto the server clock (once, and never for typed times), and
// the phone's offline queue and app shell (public/lib/api.js run under a fake localStorage and fetch).
// Two more offline checks live with the stories they feed: the offline replay conflict in
// give-and-claims.test.js and the 10-minutes-fast phone in medicines-and-settings.test.js.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { startTestApp, household } from './helpers.js';
import { zonedToUtc } from '../src/shared/time.js';

const MIN = 60000;
const H = 3600000;
const LA = 'America/Los_Angeles';
const at = (d, hh, mm) => zonedToUtc({ y: 2026, m: 6, d, hh, mm }, LA);

describe('late offline entries', () => {
  let t;
  let h;
  let prn;
  before(async () => {
    t = await startTestApp({ start: at(1, 2, 0) });
    h = await household(t);
    prn = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: { type: 'prn', unit: 'mL', doseAmount: 0.5, minIntervalMinutes: 120 } })).data.id;
  });
  after(() => t.close());

  test('an offline entry that arrives late without a time is recorded when it was tapped', async () => {
    const tapped = t.now();
    t.advance(3.5 * 60 * MIN); // the phone reconnects at 5:30
    const r = await h.sam.post('/api/doses', { id: 'late-no-at', medicineId: prn, amount: 0.5, offline: true, deviceAt: tapped });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.dose.at, tapped);
  });
});

describe('server-stamped and typed times', () => {
  let t;
  let h;
  before(async () => {
    t = await startTestApp({ start: at(3, 21, 0) });
    h = await household(t);
  });
  after(() => t.close());

  test('a phone that says "now" gets the server’s time, and typed offline times are left alone', async () => {
    const st = (await h.admin.get('/api/state')).data;
    const prn = await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: { type: 'prn', unit: 'mg', doseAmount: 0.5, minIntervalMinutes: 240 } });
    // Sam's phone is 20 minutes slow; "now" sends no time.
    const res = await fetch(`${t.base}/api/doses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-med-handoff': '1', 'x-device-time': String(t.now() - 20 * MIN), cookie: h.sam.cookie },
      body: JSON.stringify({ id: 'r1m-now-1', medicineId: prn.data.id, amount: 0.5 }),
    });
    const out = await res.json();
    assert.equal(res.status, 200, JSON.stringify(out));
    assert.equal(out.dose.at, t.now());
    // Offline, a time Sam typed from the wall clock is not shifted by the phone's skew.
    t.advance(5 * H);
    const typed = at(4, 1, 30);
    const res2 = await fetch(`${t.base}/api/doses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-med-handoff': '1', 'x-device-time': String(t.now() - 20 * MIN), cookie: h.sam.cookie },
      body: JSON.stringify({ id: 'r1m-typed-1', medicineId: prn.data.id, amount: 0.5, at: typed, offline: true, atSource: 'typed' }),
    });
    const out2 = await res2.json();
    assert.equal(res2.status, 200, JSON.stringify(out2));
    assert.equal(out2.dose.at, typed);
    assert.ok(st);
  });
});

describe('clock skew correction', () => {
  let t;
  let h;
  let mom;
  before(async () => {
    t = await startTestApp({ start: at(1, 6, 0) });
    h = await household(t);
    mom = h.person;
  });
  after(() => t.close());

  test('an offline reading from a phone 20 minutes fast is moved onto the server clock', async () => {
    const mom = (await h.admin.get('/api/state')).data.people[0];
    t.set(at(1, 14, 0));
    h.sam.setSkew(20 * MIN);
    await h.sam.get('/api/state'); // the server measures the skew
    const tapped = t.now() - 10 * MIN + 20 * MIN; // tapped 10 minutes ago, by the phone's fast clock
    const r = await h.sam.post('/api/readings', { personId: mom.id, type: 'pain', value: 4, at: tapped, atSource: 'device', offline: true });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(t.app.db.get('SELECT at FROM readings WHERE id = ?', r.data.id).at, t.now() - 10 * MIN);
    // A time typed in by hand is left alone.
    const typed = await h.sam.post('/api/readings', { personId: mom.id, type: 'pain', value: 3, at: t.now() - 30 * MIN, atSource: 'typed', offline: true });
    assert.equal(t.app.db.get('SELECT at FROM readings WHERE id = ?', typed.data.id).at, t.now() - 30 * MIN);
    h.sam.setSkew(0);
    await h.sam.get('/api/state');
  });

  test('an offline time already on the server clock is not corrected a second time', async () => {
    const med = (await h.admin.post('/api/medicines', { personId: mom.id, name: 'Senna', order: { type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 60 } })).data.id;
    t.set(at(1, 14, 0));
    h.sam.setSkew(20 * MIN);
    await h.sam.get('/api/state');
    const given = t.now() - 10 * MIN;
    const a = await h.sam.post('/api/doses', { id: 'r4-skew-server', medicineId: med, amount: 1, at: given, atSource: 'server', offline: true, deviceAt: given + 20 * MIN });
    assert.equal(a.status, 200, JSON.stringify(a.data));
    assert.equal(t.app.db.get("SELECT at FROM doses WHERE id = 'r4-skew-server'").at, given);
    // A raw phone-clock time is still corrected.
    t.advance(2 * H);
    const raw = t.now() - 10 * MIN + 20 * MIN;
    const b = await h.sam.post('/api/doses', { id: 'r4-skew-device', medicineId: med, amount: 1, at: raw, atSource: 'device', offline: true, deviceAt: raw });
    assert.equal(b.status, 200, JSON.stringify(b.data));
    assert.equal(t.app.db.get("SELECT at FROM doses WHERE id = 'r4-skew-device'").at, t.now() - 10 * MIN);
    h.sam.setSkew(0);
    await h.sam.get('/api/state');
  });
});

// Runs last: the queue test swaps in a fake localStorage and fetch, which are put back afterwards.
describe('offline app shell', () => {
  const realFetch = globalThis.fetch;
  after(() => {
    globalThis.fetch = realFetch;
    delete globalThis.localStorage;
  });

  test('the service worker caches every module the app loads', () => {
    const sw = readFileSync('public/sw.js', 'utf8');
    const shell = JSON.parse(`[${sw.slice(sw.indexOf('const SHELL = [') + 15, sw.indexOf('];', sw.indexOf('const SHELL = ['))).replace(/'/g, '"').replace(/,\s*$/, '')}]`);
    const files = [
      ...readdirSync('public/lib').map((f) => `/lib/${f}`),
      ...readdirSync('public/views').map((f) => `/views/${f}`),
      ...readdirSync('src/shared').map((f) => `/shared/${f}`),
      '/app.js', '/styles.css', '/vendor/htm/standalone.module.js',
    ];
    for (const f of files) assert.ok(shell.includes(f), `${f} is missing from the offline cache`);
  });

  test('the queue keeps entries added while it sends, and stops re-sending refused ones', async () => {
    const mem = new Map();
    globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
    const sent = [];
    const api = await import('../public/lib/api.js');
    globalThis.fetch = async (path, opts) => {
      const body = JSON.parse(opts.body);
      sent.push(body.id);
      if (body.id === 'a') api.enqueue({ path: '/api/doses', body: { id: 'c' } }); // queued mid-flush
      if (body.id === 'b') return new Response(JSON.stringify({ error: 'nope' }), { status: 400, headers: { 'content-type': 'application/json' } });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    };
    assert.equal(api.enqueue({ path: '/api/doses', body: { id: 'a' } }), true);
    api.enqueue({ path: '/api/doses', body: { id: 'b' } });
    // A second call while one runs doesn't start a parallel run: it waits, then runs once more, which
    // sends the entry added mid-flush right away (not on the next timer).
    await Promise.all([api.flushQueue(), api.flushQueue()]);
    assert.deepEqual(sent, ['a', 'b', 'c'], 'each entry sent once; c in the follow-up pass');
    const q = api.queue();
    assert.deepEqual(q.map((x) => x.body.id), ['b']);
    assert.ok(q[0].rejected);
    await api.flushQueue();
    assert.deepEqual(sent, ['a', 'b', 'c'], 'the refused entry is not sent again');
    // A phone that can't store anything is told so.
    globalThis.localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
    assert.equal(api.enqueue({ path: '/api/doses', body: { id: 'd' } }), false);
  });
});
