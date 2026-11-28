// Council round 8: editing or deleting the dose an interval counts from, instruction changes that
// keep a recorded first dose, edits made on stale instructions, queued "done" messages for a dose
// that was then deleted, Snooze on a dose already recorded, report episodes, the phone's merge of
// the server's findings, and a medicine switched to another unit.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, household } from './helpers.js';
import { zonedToUtc } from '../src/shared/time.js';
import { computeToday, mergeServerFindings } from '../src/shared/engine.js';

const MIN = 60000;
const LA = 'America/Los_Angeles';
const at = (d, hh, mm) => zonedToUtc({ y: 2026, m: 6, d, hh, mm }, LA);
const daily8 = { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['08:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } };
const every4hAfterLast = (first) => ({ type: 'scheduled', unit: 'mL', doseAmount: 0.5, schedule: { kind: 'interval', everyMinutes: 240, firstDueAt: first, endAt: null, anchor: 'lastDose' } });
const occurrences = async (t, h, med) => computeToday((await h.admin.get('/api/state')).data, t.now()).scheduled.filter((o) => o.med.id === med);
const show = (list) => JSON.stringify(list.map((o) => [o.key, o.state, new Date(o.at).toISOString()]));

describe('editing the dose an interval counts from', () => {
  test('moving its time or deleting it never invents a missed dose', async () => {
    const t = await startTestApp({ start: at(2, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Haloperidol', order: every4hAfterLast(at(2, 8, 0)) })).data.id;
      t.set(at(2, 8, 0));
      const first = (await occurrences(t, h, med))[0];
      const d = await h.sam.post('/api/doses', { id: 'anchor-dose-1', medicineId: med, slotKey: first.key, amount: 0.5 });
      assert.equal(d.status, 200, JSON.stringify(d.data));
      t.set(at(2, 9, 0));
      const e = await h.sam.patch('/api/doses/anchor-dose-1', { amount: 0.5, at: at(2, 8, 15), reason: 'Gave it at 8:15' });
      assert.equal(e.status, 200, JSON.stringify(e.data));
      let list = await occurrences(t, h, med);
      assert.equal(list.filter((o) => o.state === 'missed').length, 0, show(list));
      assert.ok(list.some((o) => o.state !== 'done' && Math.abs(o.at - at(2, 12, 15)) < MIN), `next one 4 h after 8:15: ${show(list)}`);
      // Deleted (it was recorded on the wrong medicine): only the 8:00 dose is open again.
      assert.equal((await h.sam.post('/api/doses/anchor-dose-1/delete', { reason: 'Wrong medicine' })).status, 200);
      list = await occurrences(t, h, med);
      const open = list.filter((o) => o.state !== 'done' && o.at <= t.now());
      assert.equal(open.length, 1, show(list));
      assert.equal(open[0].at, at(2, 8, 0));
    } finally {
      await t.close();
    }
  });
});

describe('an instruction change after the first dose', () => {
  test('keeps the recorded first dose done, and the new version’s first dose open', async () => {
    const t = await startTestApp({ start: at(3, 7, 0) });
    try {
      const h = await household(t);
      const fixed = (first, amount) => ({ type: 'scheduled', unit: 'mL', doseAmount: amount, schedule: { kind: 'interval', everyMinutes: 240, firstDueAt: first, endAt: null, anchor: 'fixed' } });
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Haloperidol', order: fixed(at(3, 8, 0), 0.5) })).data.id;
      t.set(at(3, 8, 0));
      const eight = (await occurrences(t, h, med)).find((o) => o.at === at(3, 8, 0));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, slotKey: eight.key, amount: 0.5 })).status, 200);
      // 9:00: the nurse moves it to every 4 hours from 10:00. Both versions have a "first" dose.
      t.set(at(3, 9, 0));
      const r = await h.admin.post(`/api/medicines/${med}/orders`, { order: fixed(at(3, 10, 0), 1), changeNote: 'Nurse: 1 mL from 10' });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      t.set(at(3, 10, 5));
      const list = await occurrences(t, h, med);
      assert.equal(list.find((o) => o.at === at(3, 8, 0))?.state, 'done', show(list));
      const ten = list.find((o) => o.at === at(3, 10, 0));
      assert.ok(ten && ten.state !== 'done', `the 10:00 dose isn’t taken as given: ${show(list)}`);
      assert.equal(new Set(list.map((o) => o.key)).size, list.length, `keys are unique: ${show(list)}`);
    } finally {
      await t.close();
    }
  });
});

describe('instructions changed while someone was editing', () => {
  test('the second change, made on the old version, is refused with what changed', async () => {
    const t = await startTestApp({ start: at(4, 9, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8 })).data.id;
      const base = (await h.admin.get('/api/state')).data.medicines.find((m) => m.id === med).orders.at(-1).id;
      const a = await h.sam.post(`/api/medicines/${med}/orders`, { order: { ...daily8, doseAmount: 2 }, changeNote: 'Nurse: two tablets', orderedBy: 'Nurse Jordan', orderedHow: 'phone', baseOrderId: base });
      assert.equal(a.status, 200, JSON.stringify(a.data));
      const b = await h.admin.patch(`/api/medicines/${med}`, { order: { ...daily8, schedule: { ...daily8.schedule, times: ['09:00'] } }, changeNote: 'Move to 9', baseOrderId: base });
      assert.equal(b.status, 409, JSON.stringify(b.data));
      assert.equal(b.data.code, 'orderChangedWhileEditing');
      assert.match(b.data.error, /two tablets/);
    } finally {
      await t.close();
    }
  });
});

describe('a queued “done” message for a dose that was then deleted', () => {
  test('is dropped instead of telling phones the dose was given', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: daily8 })).data.id;
      await h.sam.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sam', keys: { p256dh: 'k', auth: 'a' } } });
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 1));
      await t.app.scheduler.tick(t.now());
      t.setPushFailing('sam');
      const d = await h.admin.post('/api/doses', { id: 'queued-done-1', medicineId: med, slotKey: '2026-06-01T08:00', amount: 1 });
      assert.equal(d.status, 200);
      for (let i = 0; i < 50 && !t.app.db.get("SELECT 1 FROM pending_pushes WHERE subs != '[]'"); i++) await new Promise((r) => setTimeout(r, 20));
      assert.ok(t.app.db.get('SELECT 1 FROM pending_pushes'), 'kept for retry');
      assert.equal((await h.admin.post('/api/doses/queued-done-1/delete', { reason: 'Recorded on the wrong person' })).status, 200);
      assert.ok(!t.app.db.all('SELECT message FROM pending_pushes').some((p) => JSON.parse(p.message).title === 'Done'), 'the queued “done” is gone');
      t.setPushFailing(false);
      t.pushes.length = 0;
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.ok(!t.pushes.some((p) => p.msg.type === 'resolved' && p.msg.title === 'Done'), 'no “done” after the dose was deleted');
      assert.equal(t.pushes.filter((p) => p.msg.tag === `${med}|2026-06-01T08:00`).at(-1)?.msg.type, 'reminder', 'the reminder rings again');
    } finally {
      await t.close();
    }
  });
});

describe('Snooze on a dose someone already recorded', () => {
  test('says who recorded it instead of snoozing', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: daily8 })).data.id;
      t.set(at(1, 8, 5));
      assert.equal((await h.admin.post('/api/doses', { medicineId: med, slotKey: '2026-06-01T08:00', amount: 1 })).status, 200);
      const s = await h.sam.post('/api/snooze', { occurrenceId: `${med}|2026-06-01T08:00`, minutes: 10 });
      assert.equal(s.status, 200);
      assert.equal(s.data.resolved, true);
      assert.match(s.data.text, /Ana already recorded it \(given\)/);
      assert.equal(t.app.db.get('SELECT COUNT(*) n FROM snoozes').n, 0);
    } finally {
      await t.close();
    }
  });
});

describe('report episodes', () => {
  test('an episode of another person is refused, not printed under this person’s name', async () => {
    const t = await startTestApp({ start: at(1, 9, 0) });
    try {
      const h = await household(t);
      const dad = (await h.admin.post('/api/people', { name: 'Dad' })).data;
      const dadId = dad.id ?? dad.person?.id;
      assert.ok(dadId, JSON.stringify(dad));
      const ep = await h.admin.post('/api/episodes', { personId: dadId, title: 'Chest infection' });
      assert.equal(ep.status, 200, JSON.stringify(ep.data));
      const epId = ep.data.id ?? ep.data.episode?.id;
      const r = await h.admin.get(`/report?personId=${h.person.id}&episodeId=${epId}`);
      assert.equal(r.status, 400);
      const c = await h.admin.get(`/api/export.csv?personId=${h.person.id}&episodeId=${epId}`);
      assert.equal(c.status, 400);
      assert.equal((await h.admin.get(`/report?personId=${dadId}&episodeId=${epId}`)).status, 200);
    } finally {
      await t.close();
    }
  });
});

describe('merging the server’s findings on the phone', () => {
  const recent = { code: 'recentDose', severity: 'block', text: 'Sam gave 1 tablet at 8:00' };
  test('a timing finding for another time or amount than the one checked is dropped', () => {
    const checked = { at: 1000 * MIN, amount: 1 };
    assert.equal(mergeServerFindings([], [recent], { checked, at: 1000 * MIN + 2 * MIN, amount: 1 }).length, 1, 'same dose, two minutes later');
    assert.equal(mergeServerFindings([], [recent], { checked, at: 1000 * MIN - 60 * MIN, amount: 1 }).length, 0, 'an hour earlier: the phone checks it itself');
    assert.equal(mergeServerFindings([], [recent], { checked, at: 1000 * MIN, amount: 2 }).length, 0, 'another amount');
    assert.equal(mergeServerFindings([], [{ ...recent, fromSave: true }], { checked, at: 1000 * MIN - 60 * MIN, amount: 2 }).length, 1, 'found when saving: always kept');
  });
  test('“someone else is giving it” is kept only while that claim is live; nothing is repeated', () => {
    const other = { code: 'claimedByOther', severity: 'block', text: 'Sam started giving this' };
    assert.equal(mergeServerFindings([], [other]).length, 0);
    assert.equal(mergeServerFindings([], [other], { otherLive: true }).length, 1);
    const merged = mergeServerFindings([recent], [recent, { code: 'held', severity: 'block', text: 'On hold' }]);
    assert.deepEqual(merged.map((i) => i.code), ['recentDose', 'held']);
    assert.ok(merged.local.has('recentDose') && !merged.local.has('held'));
  });
});

describe('switching a medicine to another unit', () => {
  test('the new one starts now, linked to the old, and the old one’s last dose still counts', async () => {
    const t = await startTestApp({ start: at(8, 9, 0) });
    try {
      const h = await household(t);
      const prn = { type: 'prn', unit: 'mL', doseAmount: 0.5, minIntervalMinutes: 60, maxAmount24h: 3 };
      const old = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine oral solution', order: prn })).data.id;
      assert.equal((await h.sam.post('/api/doses', { medicineId: old, amount: 0.5 })).status, 200);
      t.set(at(8, 9, 10));
      const mg = { type: 'prn', unit: 'mg', doseAmount: 10, minIntervalMinutes: 60 };
      const refused = await h.admin.patch(`/api/medicines/${old}`, { order: mg, changeNote: 'Pharmacy sent tablets' });
      assert.equal(refused.status, 400);
      assert.equal(refused.data.code, 'unitLocked');
      const unchecked = await h.admin.post(`/api/medicines/${old}/replace`, { order: mg, changeNote: 'Pharmacy sent tablets' });
      assert.equal(unchecked.data.code, 'numbersNotChecked', 'the numbers must be confirmed in the new unit');
      const r = await h.admin.post(`/api/medicines/${old}/replace`, { order: mg, changeNote: 'Pharmacy sent tablets', numbersChecked: true });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const state = (await h.admin.get('/api/state')).data;
      const next = state.medicines.find((m) => m.id === r.data.id);
      assert.equal(next.replacesId, old);
      assert.equal(next.name, 'Morphine oral solution');
      assert.equal(state.medicines.find((m) => m.id === old).status, 'discontinued');
      // 9:20: 20 minutes after the mL dose. The mg one is too soon, on the card and when saving.
      t.set(at(8, 9, 20));
      const card = computeToday((await h.admin.get('/api/state')).data, t.now()).prn.find((p) => p.med.id === next.id);
      assert.equal(card.allowedNow, false);
      assert.equal(card.lastDose._unit, 'mL');
      const tooSoon = await h.sam.post('/api/doses', { medicineId: next.id, amount: 10 });
      assert.equal(tooSoon.status, 409, JSON.stringify(tooSoon.data));
      assert.ok(tooSoon.data.issues.some((i) => i.code === 'prnInterval'), JSON.stringify(tooSoon.data.issues));
      t.set(at(8, 10, 15));
      assert.equal((await h.sam.post('/api/doses', { medicineId: next.id, amount: 10 })).status, 200, 'an hour later it can be given');
      // The old one can't be restarted next to its replacement.
      const restart = await h.admin.patch(`/api/medicines/${old}`, { status: 'active', reason: 'Mistake' });
      assert.equal(restart.status, 400);
      assert.match(restart.data.error, /is given as/);
    } finally {
      await t.close();
    }
  });
});
