// The nurse report and the history list: dose times nobody recorded, times left out while a
// medicine was on hold, "after the last dose" times anchored on the day before, and the
// "Show earlier" button on the history list. (The report and CSV check for a day of giving doses
// stays with that story in give-and-claims.test.js.)

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, household } from './helpers.js';
import { zonedToUtc } from '../src/shared/time.js';
import { computeToday } from '../src/shared/engine.js';

const LA = 'America/Los_Angeles';
const at = (d, hh, mm) => zonedToUtc({ y: 2026, m: 6, d, hh, mm }, LA);
const daily8 = { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['08:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } };

describe('report: unrecorded and anchored dose times', () => {
  let t;
  let h;
  before(async () => {
    t = await startTestApp({ start: at(1, 6, 0) });
    h = await household(t);
    // Senna is added on the afternoon of 2 June, twice a day.
    t.set(at(2, 15, 0));
    await h.admin.post('/api/medicines', {
      personId: h.person.id, name: 'Senna',
      order: { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['08:00', '20:00'], weekdays: null, everyNDays: 1, startDate: '2026-06-02' } },
    });
  });
  after(() => t.close());

  test('the nurse report shows scheduled doses nobody recorded', async () => {
    t.set(at(3, 22, 30)); // after the 8 pm dose counts as missed
    const st = (await h.admin.get('/api/state')).data;
    const senna = st.medicines.find((m) => m.name === 'Senna');
    await h.sam.post('/api/doses', { medicineId: senna.id, slotKey: '2026-06-03T08:00', amount: 1, at: at(3, 8, 5) });
    const html = (await h.admin.get(`/report?personId=${h.person.id}&from=2026-06-03&to=2026-06-03`)).data;
    assert.match(html, /8:00\s*PM not recorded/);
    assert.doesNotMatch(html, /8:00\s*AM not recorded/);
  });

  test('the report keeps an "after the last dose" time anchored on a dose from the day before', async () => {
    const st = (await h.admin.get('/api/state')).data;
    const mom = st.people.find((p) => p.name === 'Mom');
    t.set(at(10, 21, 0));
    const med = (await h.admin.post('/api/medicines', {
      personId: mom.id, name: 'Lorazepam',
      order: { type: 'scheduled', unit: 'mg', doseAmount: 0.5, schedule: { kind: 'interval', everyMinutes: 240, firstDueAt: at(10, 22, 0), endAt: null, anchor: 'lastDose' } },
      effectiveFrom: at(10, 0, 0),
    })).data.id;
    t.set(at(10, 22, 0));
    const r = await h.sam.post('/api/doses', { medicineId: med, slotKey: computeToday((await h.admin.get('/api/state')).data, t.now()).scheduled.find((o) => o.med.id === med).key, amount: 0.5 });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    t.set(at(11, 12, 0));
    const html = (await h.admin.get(`/report?personId=${mom.id}&from=2026-06-11&to=2026-06-11`)).data;
    assert.match(html, /2:00\s*AM not recorded/);
  });
});

test('CSV keeps a pasted note with a carriage return in one cell', async () => {
  const t = await startTestApp({ start: at(1, 12, 0) });
  try {
    const h = await household(t);
    const text = 'Visitor arrived\rKeys on table';
    assert.equal((await h.admin.post('/api/notes', { personId: h.person.id, text })).status, 200);
    const csv = await h.admin.get('/api/export.csv?personId=' + h.person.id + '&from=2026-06-01&to=2026-06-01');
    assert.equal(csv.status, 200);
    assert.ok(csv.data.endsWith(',"' + text + '"\r\n'));
  } finally {
    await t.close();
  }
});

describe('report holds and history paging', () => {
  let t;
  let h;
  before(async () => {
    t = await startTestApp({ start: at(1, 6, 0) });
    h = await household(t);
  });
  after(() => t.close());

  test('the report leaves out times while a medicine was on hold, and still shows misses around it', async () => {
    const m = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Haloperidol', order: daily8, effectiveFrom: at(1, 0, 0) })).data.id;
    t.set(at(2, 7, 0));
    assert.equal((await h.sam.post(`/api/medicines/${m}/hold`, { hold: true, reason: 'Nurse said hold' })).status, 200);
    t.set(at(3, 7, 0));
    assert.equal((await h.sam.post(`/api/medicines/${m}/hold`, { hold: false, reason: 'Nurse said resume' })).status, 200);
    t.set(at(4, 12, 0));
    const html = (await h.admin.get(`/report?personId=${h.person.id}&from=2026-06-01&to=2026-06-03`)).data;
    const notRecorded = html.match(/8:00\s*AM not recorded/g) || [];
    assert.equal(notRecorded.length, 2, 'June 1 and June 3 are misses; June 2 was on hold');
    assert.match(html, /1 time on hold/);
  });

  test('a 3-month report of an hourly medicine lists every unrecorded time', async () => {
    const t2 = await startTestApp({ start: at(1, 0, 0) });
    try {
      const h2 = await household(t2);
      const hourly = { type: 'scheduled', unit: 'mg', doseAmount: 1, schedule: { kind: 'interval', everyMinutes: 60, firstDueAt: at(1, 0, 0), endAt: null, anchor: 'fixed' } };
      assert.equal((await h2.admin.post('/api/medicines', { personId: h2.person.id, name: 'Hourly', order: hourly })).status, 200);
      t2.set(at(1, 0, 0) + 92 * 24 * 3600000);
      const r = await h2.admin.get(`/report?personId=${h2.person.id}&from=2026-06-01&to=2026-08-29`);
      assert.equal(r.status, 200);
      const notRecorded = (r.data.match(/not recorded/g) || []).length;
      assert.ok(notRecorded >= 90 * 24, `${notRecorded} unrecorded times listed`);
    } finally {
      await t2.close();
    }
  });

  test('"Show earlier" stays when older weeks hold only notes', async () => {
    t.set(at(20, 12, 0));
    t.app.db.run("INSERT INTO notes (id, household_id, person_id, member_id, kind, text, at) SELECT 'old-note', household_id, NULL, id, 'note', 'Old', ? FROM members LIMIT 1", at(5, 12, 0));
    const r = await h.admin.get(`/api/history?before=${t.now()}&days=7`);
    assert.equal(r.status, 200);
    assert.equal(r.data.hasMore, true);
  });
});
