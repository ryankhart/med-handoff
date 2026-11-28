// Council round 11 findings: "after the last dose" schedules and routines that must never stop
// coming due (after a care pause, a week unrecorded, an ignored routine), a dose due at a switch to
// another unit, the old entry's "Missed?" card, a restarted old entry's limits, the amount offered
// after a dose change, hourly schedules, the report around midnight, queued "done" messages after
// an undo, reminder retries during a snooze, and a switch that would leave stock untracked.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, household } from './helpers.js';
import { zonedToUtc } from '../src/shared/time.js';
import { computeToday, checkDose, scheduleSpacingMin } from '../src/shared/engine.js';
import { redactPath } from '../src/server/app.js';
import { connect } from 'node:net';

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const LA = 'America/Los_Angeles';
const at = (d, hh, mm) => zonedToUtc({ y: 2026, m: 6, d, hh, mm }, LA);
const daily8 = { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['08:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } };
const afterLast = (minutes, firstDueAt, extra = {}) => ({ type: 'scheduled', unit: 'mg', doseAmount: 5, ...extra, schedule: { kind: 'interval', everyMinutes: minutes, firstDueAt, endAt: null, anchor: 'lastDose' } });
const switchTo = (h, id, order, extra = {}) => h.admin.post(`/api/medicines/${id}/replace`, { order, changeNote: 'Pharmacy changed it', numbersChecked: true, ...extra });
const stateOf = async (h) => (await h.admin.get('/api/state')).data;
const sub = (name) => ({ subscription: { endpoint: `https://push.example/${name}`, keys: { p256dh: 'k', auth: 'a' } } });
const occsOf = (today, id) => today.scheduled.filter((o) => o.med.id === id);

describe('"after the last dose" never stops coming due', () => {
  test('a time that fell in a care pause comes due when care resumes', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: afterLast(240, at(1, 8, 0)), effectiveFrom: at(1, 0, 0) })).data.id;
      t.set(at(1, 8, 0));
      const key = occsOf(computeToday(await stateOf(h), t.now()), med)[0].key;
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, slotKey: key, amount: 5 })).status, 200);
      t.set(at(1, 9, 0));
      assert.equal((await h.admin.patch(`/api/people/${h.person.id}`, { status: 'paused' })).status, 200);
      t.set(at(1, 14, 0));
      assert.equal((await h.admin.patch(`/api/people/${h.person.id}`, { status: 'active' })).status, 200);
      t.set(at(1, 14, 5));
      const occs = occsOf(computeToday(await stateOf(h), t.now()), med);
      const next = occs.find((o) => o.state !== 'done');
      assert.ok(next, JSON.stringify(occs.map((o) => [o.at, o.state])));
      assert.equal(next.at, at(1, 14, 0), 'due at the moment care resumed');
      assert.equal(next.state, 'due');
    } finally {
      await t.close();
    }
  });

  test('while care is paused, its times say "care paused", not "held"', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8 })).data.id;
      await h.admin.patch(`/api/people/${h.person.id}`, { status: 'paused' });
      t.set(at(1, 8, 5));
      assert.equal(occsOf(computeToday(await stateOf(h), t.now()), med)[0].state, 'paused');
    } finally {
      await t.close();
    }
  });

  test('a 72-hour patch nobody recorded for over a week is still on Today', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Fentanyl patch', order: afterLast(72 * 60, at(1, 8, 0), { unit: 'patch', doseAmount: 1 }), effectiveFrom: at(1, 0, 0) })).data.id;
      t.set(at(1, 8, 0));
      const key = occsOf(computeToday(await stateOf(h), t.now()), med)[0].key;
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, slotKey: key, amount: 1 })).status, 200);
      t.set(at(13, 9, 0)); // due on the 4th, nothing recorded since
      const today = computeToday(await stateOf(h), t.now());
      const pending = occsOf(today, med).find((o) => o.state !== 'done');
      assert.equal(pending?.at, at(4, 8, 0));
      assert.ok(today.openItems.some((i) => i.kind === 'missed' && i.occ.med.id === med), 'still asks "Missed?"');
      // And it can still be recorded.
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, slotKey: pending.key, amount: 1, overrideReason: 'Nurse said OK' })).status, 200);
    } finally {
      await t.close();
    }
  });

  test('an ignored routine keeps its "Not done" card, and a paused one comes due after care resumes', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const r = (await h.admin.post('/api/routines', { personId: h.person.id, label: 'Turn and reposition', schedule: { kind: 'interval', everyMinutes: 120, firstDueAt: at(1, 9, 0), endAt: null, anchor: 'lastDose' } })).data.id;
      t.set(at(2, 15, 0)); // 30 hours after it was due
      let today = computeToday(await stateOf(h), t.now());
      assert.ok(today.openItems.some((i) => i.kind === 'routineMissed' && i.occ.routineId === r), 'still "Not done" after 24 h');
      const key = today.routines.find((x) => x.routineId === r).key;
      assert.equal((await h.sam.post('/api/routine-events', { routineId: r, slotKey: key, status: 'done' })).status, 200);
      t.set(at(2, 16, 0));
      await h.admin.patch(`/api/people/${h.person.id}`, { status: 'paused' });
      t.set(at(2, 20, 0));
      await h.admin.patch(`/api/people/${h.person.id}`, { status: 'active' });
      t.set(at(2, 20, 5));
      today = computeToday(await stateOf(h), t.now());
      const next = today.routines.find((x) => x.routineId === r && x.state !== 'done');
      assert.equal(next?.at, at(2, 20, 0));
      assert.equal(next.state, 'due');
    } finally {
      await t.close();
    }
  });

  test('changing "after the last dose" instructions while a dose is due leaves one card, not two', async () => {
    const t = await startTestApp({ start: at(1, 3, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Haloperidol', order: afterLast(240, at(1, 4, 0), { unit: 'mL', doseAmount: 0.5 }), effectiveFrom: at(1, 0, 0) })).data.id;
      t.set(at(1, 4, 0));
      const key = occsOf(computeToday(await stateOf(h), t.now()), med)[0].key;
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, slotKey: key, amount: 0.5 })).status, 200);
      t.set(at(1, 8, 20));
      assert.equal((await h.admin.post(`/api/medicines/${med}/orders`, { order: afterLast(240, at(1, 4, 0), { unit: 'mL', doseAmount: 1 }), changeNote: 'Nurse increased it' })).status, 200);
      t.set(at(1, 8, 25));
      const open = occsOf(computeToday(await stateOf(h), t.now()), med).filter((o) => o.state !== 'done');
      assert.equal(open.length, 1, JSON.stringify(open.map((o) => [o.key, o.at])));
      assert.equal(open[0].order.doseAmount, 1);
    } finally {
      await t.close();
    }
  });
});

describe('switching to another unit while a dose is due', () => {
  test('the dose due at the switch moves to the new entry and is never a false "Missed?"', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const tabs = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8 })).data.id;
      t.set(at(1, 8, 5));
      const r = await switchTo(h, tabs, { ...daily8, unit: 'mL', doseAmount: 5 });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.equal(r.data.movedDose, at(1, 8, 0));
      const liquid = r.data.id;
      t.set(at(1, 8, 10));
      let today = computeToday(await stateOf(h), t.now());
      const due = occsOf(today, liquid).find((o) => o.at === at(1, 8, 0));
      assert.ok(due && due.state === 'due', 'the 8:00 dose is due on the new entry');
      assert.equal(occsOf(today, tabs).length, 0, 'nothing for 8:00 on the old one');
      assert.equal((await h.sam.post('/api/doses', { medicineId: liquid, slotKey: due.key, amount: 5 })).status, 200);
      t.set(at(1, 10, 30));
      today = computeToday(await stateOf(h), t.now());
      assert.ok(!today.openItems.some((i) => i.kind === 'missed'), JSON.stringify(today.openItems.map((i) => i.id)));
      // A second dose on the new entry now is the same dose time: refused as already recorded.
      const again = await h.admin.post('/api/doses', { medicineId: liquid, slotKey: due.key, amount: 5 });
      assert.equal(again.status, 409);
      const report = (await h.admin.get(`/report?personId=${h.person.id}&from=2026-06-01&to=2026-06-01`)).data;
      assert.doesNotMatch(report, /8:00\s*AM not recorded/);
    } finally {
      await t.close();
    }
  });

  test('"Not given" on the old entry’s "Missed?" card saves', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const tabs = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8 })).data.id;
      t.set(at(1, 10, 30)); // the 8:00 dose was missed before the switch
      const liquid = (await switchTo(h, tabs, { ...daily8, unit: 'mL', doseAmount: 5 })).data.id;
      t.set(at(1, 10, 40));
      const missed = computeToday(await stateOf(h), t.now()).openItems.find((i) => i.kind === 'missed');
      assert.equal(missed?.occ.med.id, tabs);
      const r = await h.sam.post('/api/doses', { medicineId: tabs, slotKey: missed.occ.key, status: 'notGiven', note: 'Asleep' });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.ok(!computeToday(await stateOf(h), t.now()).openItems.some((i) => i.kind === 'missed'));
      assert.ok(liquid);
    } finally {
      await t.close();
    }
  });

  test('a restarted old entry sees the doses given on the entry that replaced it', async () => {
    const t = await startTestApp({ start: at(1, 8, 0) });
    try {
      const h = await household(t);
      const tabs = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: { type: 'prn', unit: 'tablet', strengthAmount: 15, strengthUnit: 'mg', doseAmount: 1, minIntervalMinutes: 60 } })).data.id;
      const liquid = (await switchTo(h, tabs, { type: 'prn', unit: 'mL', strengthAmount: 20, strengthUnit: 'mg', doseAmount: 0.75, minIntervalMinutes: 60 })).data.id;
      t.set(at(1, 9, 0));
      assert.equal((await h.sam.post('/api/doses', { medicineId: liquid, amount: 0.75 })).status, 200);
      assert.equal((await h.admin.patch(`/api/medicines/${liquid}`, { status: 'discontinued', reason: 'Liquid was wrong' })).status, 200);
      assert.equal((await h.admin.patch(`/api/medicines/${tabs}`, { status: 'active', reason: 'Back to tablets' })).status, 200);
      t.set(at(1, 9, 1));
      const card = computeToday(await stateOf(h), t.now()).prn.find((p) => p.med.id === tabs);
      assert.equal(card.allowedNow, false, 'not "Can give now" a minute later');
      const r = await h.admin.post('/api/doses', { medicineId: tabs, amount: 1 });
      assert.equal(r.status, 409);
      assert.ok(r.data.issues.some((i) => i.code === 'prnInterval'), JSON.stringify(r.data.issues));
    } finally {
      await t.close();
    }
  });

  test('a claim on the new entry shows on the old one', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const tabs = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8 })).data.id;
      t.set(at(1, 10, 30));
      const liquid = (await switchTo(h, tabs, { ...daily8, unit: 'mL', doseAmount: 5 })).data.id;
      assert.equal((await h.sam.post('/api/claims', { medicineId: liquid })).status, 200);
      const s = await stateOf(h);
      const issues = checkDose({ state: s, medicineId: tabs, slotKey: '2026-06-01T08:00', status: 'given', amount: 1, at: at(1, 8, 30), now: t.now(), memberId: s.me.id, memberRole: 'admin' });
      assert.ok(issues.some((i) => i.code === 'claimedByOther'), JSON.stringify(issues));
    } finally {
      await t.close();
    }
  });

  test('a switch with a low-stock level needs the count on hand, and warns at once if low', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const tabs = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8, stockQty: 20, stockLow: 5 })).data.id;
      const blank = await switchTo(h, tabs, { ...daily8, unit: 'mL', doseAmount: 5 }, { stockLow: 50 });
      assert.equal(blank.status, 400);
      assert.match(blank.data.error, /on hand/);
      const ok = await switchTo(h, tabs, { ...daily8, unit: 'mL', doseAmount: 5 }, { stockLow: 50, stockQty: 0 });
      assert.equal(ok.status, 200, JSON.stringify(ok.data));
      assert.ok((await stateOf(h)).pickup.some((p) => p.medicineId === ok.data.id && !p.doneAt), 'on the pickup list');
    } finally {
      await t.close();
    }
  });
});

describe('the amount offered after a dose change', () => {
  test('a dose not yet given shows the new dose; giving the old one needs written approval', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const order = { type: 'scheduled', unit: 'mg', doseAmount: 30, schedule: daily8.schedule };
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine ER', order })).data.id;
      t.set(at(1, 8, 10));
      assert.equal((await h.admin.post(`/api/medicines/${med}/orders`, { order: { ...order, doseAmount: 20 }, changeNote: 'Nurse lowered it' })).status, 200);
      t.set(at(1, 8, 15));
      const s = await stateOf(h);
      const card = occsOf(computeToday(s, t.now()), med).find((o) => o.at === at(1, 8, 0));
      assert.equal(card.order.doseAmount, 20);
      assert.equal(card.changedFrom.doseAmount, 30);
      const old = await h.sam.post('/api/doses', { medicineId: med, slotKey: card.key, amount: 30, overrideReason: 'Nurse said OK' });
      assert.equal(old.status, 409, 'one preset tap is not enough for the old dose');
      assert.ok(old.data.issues.some((i) => i.code === 'oldDose' && i.strong));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, slotKey: card.key, amount: 20 })).status, 200);
    } finally {
      await t.close();
    }
  });
});

describe('hourly schedules', () => {
  test('each on-time hourly dose is not "too soon" after the last one', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const order = { type: 'scheduled', unit: 'mL', doseAmount: 0.5, schedule: { kind: 'interval', everyMinutes: 60, firstDueAt: at(1, 8, 0), endAt: null, anchor: 'fixed' } };
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Glycopyrrolate', order, effectiveFrom: at(1, 0, 0) })).data.id;
      t.set(at(1, 8, 5));
      const first = occsOf(computeToday(await stateOf(h), t.now()), med).find((o) => o.at === at(1, 8, 0));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, slotKey: first.key, amount: 0.5 })).status, 200);
      t.set(at(1, 9, 0));
      const second = occsOf(computeToday(await stateOf(h), t.now()), med).find((o) => o.at === at(1, 9, 0));
      const r = await h.sam.post('/api/doses', { medicineId: med, slotKey: second.key, amount: 0.5 });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      // An extra dose (no dose time) 10 minutes later is still caught.
      t.set(at(1, 9, 10));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 0.5 })).status, 409);
    } finally {
      await t.close();
    }
  });

  test('schedule spacing', () => {
    assert.equal(scheduleSpacingMin({ kind: 'interval', everyMinutes: 60 }), 60);
    assert.equal(scheduleSpacingMin({ kind: 'times', times: ['08:00', '20:00'] }), 720);
    assert.equal(scheduleSpacingMin({ kind: 'times', times: ['22:00', '06:00', '14:00'] }), 480);
    assert.equal(scheduleSpacingMin({ kind: 'times', times: ['08:00'], everyNDays: 2 }), 2880);
  });
});

describe('the nurse report around midnight', () => {
  test('a midnight dose given at 11:50 pm the day before is not "not recorded"; one just due is not flagged yet', async () => {
    const t = await startTestApp({ start: at(1, 20, 0) });
    try {
      const h = await household(t);
      const order = { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['00:00', '12:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } };
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Haloperidol', order, effectiveFrom: at(1, 0, 0) })).data.id;
      t.set(at(1, 23, 50));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, slotKey: '2026-06-02T00:00', amount: 1 })).status, 200);
      t.set(at(2, 12, 1));
      const html = (await h.admin.get(`/report?personId=${h.person.id}&from=2026-06-02&to=2026-06-02`)).data;
      assert.doesNotMatch(html, /12:00\s*AM not recorded/);
      assert.doesNotMatch(html, /12:00\s*PM not recorded/, 'due a minute ago: not missed yet');
      assert.match(html, /12:00 AM and 12:00 PM/, 'schedule times in the same style as the rest');
    } finally {
      await t.close();
    }
  });

  test('an "after the last dose" time counts from the last dose of either entry, as on Today', async () => {
    const t = await startTestApp({ start: at(2, 7, 0) });
    try {
      const h = await household(t);
      assert.equal((await h.admin.patch('/api/household', { settings: { overdueAfterMin: 5, missedAfterMin: 15 } })).status, 200);
      const old = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: afterLast(60, at(2, 9, 0)) })).data.id;
      t.set(at(2, 8, 58));
      const r = await switchTo(h, old, afterLast(60, at(2, 9, 0), { unit: 'mL', doseAmount: 0.25, strengthAmount: 20, strengthUnit: 'mg' }));
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const liquid = r.data.id;
      t.set(at(2, 9, 6));
      const due = occsOf(computeToday(await stateOf(h), t.now()), liquid).find((o) => o.state === 'due' || o.state === 'overdue');
      assert.ok(due, 'a dose time is open on the new entry');
      assert.equal((await h.sam.post('/api/doses', { medicineId: liquid, slotKey: due.key, amount: 0.25 })).status, 200);
      // A phone that was offline sends a dose on the old entry from 9:36.
      t.set(at(2, 9, 40));
      const off = await h.admin.post('/api/doses', { id: 'offline-old-entry', medicineId: old, amount: 5, at: at(2, 9, 36), offline: true, deviceAt: at(2, 9, 36), overrideReason: 'Gave it before the phone synced' });
      assert.equal(off.status, 200, JSON.stringify(off.data));
      t.set(at(2, 10, 25));
      const next = occsOf(computeToday(await stateOf(h), t.now()), liquid).find((o) => o.at > at(2, 9, 6) && o.state !== 'done');
      assert.equal(next?.at, at(2, 10, 36), 'Today counts from the 9:36 dose');
      const html = (await h.admin.get(`/report?personId=${h.person.id}&from=2026-06-02&to=2026-06-02`)).data;
      assert.doesNotMatch(html, /10:06\s*AM not recorded/);
    } finally {
      await t.close();
    }
  });

  test('a dose time Today calls missed (the next one has come) is "not recorded" on the report too', async () => {
    const t = await startTestApp({ start: at(2, 8, 0) });
    try {
      const h = await household(t);
      const order = { type: 'scheduled', unit: 'mg', doseAmount: 0.2, schedule: { kind: 'interval', everyMinutes: 30, firstDueAt: at(2, 9, 0), endAt: null, anchor: 'fixed' } };
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Glycopyrrolate', order })).data.id;
      t.set(at(2, 9, 45));
      const first = occsOf(computeToday(await stateOf(h), t.now()), med).find((o) => o.at === at(2, 9, 0));
      assert.equal(first?.state, 'missed');
      const html = (await h.admin.get(`/report?personId=${h.person.id}&from=2026-06-02&to=2026-06-02`)).data;
      assert.match(html, /9:00\s*AM not recorded/);
      assert.doesNotMatch(html, /9:30\s*AM not recorded/, 'the 9:30 dose is only overdue');
    } finally {
      await t.close();
    }
  });
});

describe('queued messages and retries', () => {
  test('undoing a dose recorded on the old entry drops the queued "given" for the new entry’s reminder', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const tabs = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8 })).data.id;
      await h.admin.post('/api/push/subscribe', sub('ana'));
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 7, 55));
      const claim = (await h.sam.post('/api/claims', { medicineId: tabs, slotKey: '2026-06-01T08:00' })).data.claim;
      t.set(at(1, 7, 58));
      const liquid = (await switchTo(h, tabs, { ...daily8, unit: 'mL', doseAmount: 5 })).data.id;
      t.set(at(1, 8, 1));
      await t.app.scheduler.tick(t.now());
      assert.ok(t.pushes.some((p) => p.msg.tag === `${liquid}|2026-06-01T08:00` && p.msg.type === 'reminder'), 'the new entry’s reminder went out');
      t.setPushFailing(true);
      const d = await h.sam.post('/api/doses', { medicineId: tabs, slotKey: '2026-06-01T08:00', amount: 1, claimId: claim.id, overrideReason: 'Gave it as before' });
      assert.equal(d.status, 200, JSON.stringify(d.data));
      await new Promise((r) => setTimeout(r, 50));
      assert.equal((await h.sam.post(`/api/doses/${d.data.dose.id}/delete`, { reason: 'Recorded by mistake' })).status, 200);
      t.setPushFailing(false);
      t.pushes.length = 0;
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.ok(!t.pushes.some((p) => p.msg.type === 'resolved' && /✓/.test(p.msg.body || '')), JSON.stringify(t.pushes.map((p) => p.msg)));
    } finally {
      await t.close();
    }
  });

  test('a replacement held up by a push outage never closes the newer reminder', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      await h.admin.patch('/api/household', { settings: { lockScreen: 'full' } });
      const order = (amount) => ({ type: 'scheduled', unit: 'mg', doseAmount: amount, schedule: daily8.schedule });
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine ER', order: order(30) })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 1));
      await t.app.scheduler.tick(t.now());
      t.setPushFailing(true);
      t.set(at(1, 8, 5));
      assert.equal((await h.admin.post(`/api/medicines/${med}/orders`, { order: order(20), changeNote: 'Nurse lowered it' })).status, 200);
      await new Promise((r) => setTimeout(r, 50));
      t.setPushFailing(false);
      t.pushes.length = 0;
      for (let i = 0; i < 3; i++) {
        t.advance(MIN);
        await t.app.scheduler.tick(t.now());
      }
      const tag = `${med}|2026-06-01T08:00`;
      const forTag = t.pushes.filter((p) => p.msg.tag === tag);
      assert.ok(forTag.some((p) => p.msg.type === 'reminder' && /20 mg/.test(p.msg.body)), JSON.stringify(forTag.map((p) => p.msg)));
      assert.equal(forTag.at(-1).msg.type, 'reminder', JSON.stringify(forTag.map((p) => [p.msg.type, p.msg.title])));
    } finally {
      await t.close();
    }
  });

  test('an instruction change is titled as one on the phones', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const order = (amount) => ({ type: 'scheduled', unit: 'mg', doseAmount: amount, schedule: daily8.schedule });
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine ER', order: order(30) })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 1));
      await t.app.scheduler.tick(t.now());
      t.pushes.length = 0;
      assert.equal((await h.admin.post(`/api/medicines/${med}/orders`, { order: order(20), changeNote: 'Nurse lowered it' })).status, 200);
      await new Promise((r) => setTimeout(r, 50));
      const resolved = t.pushes.find((p) => p.msg.type === 'resolved');
      assert.equal(resolved?.msg.title, 'Instructions changed');
    } finally {
      await t.close();
    }
  });

  for (const partly of [false, true]) {
    test(`new instructions saved while a reminder is on its way replace it once it has gone${partly ? ' (one phone failed)' : ''}`, async () => {
      const t = await startTestApp({ start: at(1, 7, 0) });
      try {
        const h = await household(t);
        const order = (amount) => ({ type: 'scheduled', unit: 'mg', doseAmount: amount, schedule: daily8.schedule });
        const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine ER', order: order(30) })).data.id;
        await h.sam.post('/api/push/subscribe', sub('sam'));
        await h.admin.post('/api/push/subscribe', sub('admin'));
        await h.admin.patch('/api/household', { settings: { lockScreen: 'full' } });
        if (partly) t.setPushFailing('admin');
        let changedIt = false;
        t.hooks.onPush = async (s, msg) => {
          if (msg.type !== 'reminder' || changedIt) return;
          changedIt = true;
          const changed = await h.admin.post(`/api/medicines/${med}/orders`, { order: order(20), changeNote: 'Nurse lowered it' });
          if (changed.status !== 200) throw new Error(JSON.stringify(changed.data));
        };
        t.set(at(1, 8, 0));
        await t.app.scheduler.tick(t.now());
        assert.ok(changedIt);
        await new Promise((r) => setTimeout(r, 50));
        const forSam = t.pushes.filter((p) => p.endpoint.endsWith('/sam'));
        assert.equal(forSam.at(-1).msg.title, 'Instructions changed', JSON.stringify(forSam.map((p) => [p.msg.type, p.msg.title, p.msg.body])));
        // The phone that missed it isn't sent the 30 mg reminder later; the next one says 20 mg.
        t.setPushFailing(false);
        t.hooks.onPush = null;
        const mark = t.pushes.length;
        t.advance(MIN);
        await t.app.scheduler.tick(t.now());
        const later = t.pushes.slice(mark).filter((p) => p.msg.type === 'reminder');
        assert.ok(later.length && later.every((p) => /20 mg/.test(p.msg.body)), JSON.stringify(later.map((p) => [p.endpoint, p.msg.body])));
      } finally {
        await t.close();
      }
    });
  }

  for (const what of ['new instructions', 'a rescheduled care task']) {
    test(`${what} during a retry to a phone that missed the reminder: that phone gets the replacement`, async () => {
      const t = await startTestApp({ start: at(1, 7, 0) });
      try {
        const h = await household(t);
        await h.sam.post('/api/push/subscribe', sub('sam'));
        await h.admin.post('/api/push/subscribe', sub('admin'));
        let change;
        if (what === 'new instructions') {
          const order = (amount) => ({ type: 'scheduled', unit: 'mg', doseAmount: amount, schedule: daily8.schedule });
          const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine ER', order: order(30) })).data.id;
          change = () => h.admin.post(`/api/medicines/${med}/orders`, { order: order(20), changeNote: 'Nurse lowered it' });
        } else {
          const schedule = { kind: 'interval', everyMinutes: 240, firstDueAt: at(1, 8, 0), endAt: null, anchor: 'lastDose' };
          const id = (await h.admin.post('/api/routines', { personId: h.person.id, label: 'Reposition', schedule })).data.id;
          change = () => h.admin.patch(`/api/routines/${id}`, { schedule: { ...schedule, firstDueAt: at(1, 12, 0) } });
        }
        // Sam's phone misses the 8:00 reminder; Ana's gets it.
        t.setPushFailing('sam');
        t.set(at(1, 8, 0));
        await t.app.scheduler.tick(t.now());
        const tag = t.pushes.find((p) => p.msg.type === 'reminder').msg.tag;
        // On the retry a minute later, the change is saved while it is on its way to Sam.
        t.setPushFailing(false);
        let changedIt = false;
        t.hooks.onPush = async (s, msg) => {
          if (changedIt || msg.type !== 'reminder' || !s.endpoint.endsWith('/sam')) return;
          changedIt = true;
          const r = await change();
          if (r.status !== 200) throw new Error(JSON.stringify(r.data));
        };
        t.advance(MIN);
        await t.app.scheduler.tick(t.now());
        assert.ok(changedIt);
        await new Promise((r) => setTimeout(r, 50));
        const forSam = t.pushes.filter((p) => p.endpoint.endsWith('/sam') && p.msg.tag === tag);
        assert.equal(forSam.at(-1).msg.type, 'resolved', JSON.stringify(forSam.map((p) => [p.msg.type, p.msg.title])));
      } finally {
        await t.close();
      }
    });
  }

  test('a stock entry saved twice counts once', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine liquid', order: { type: 'prn', unit: 'mL', doseAmount: 0.5, minIntervalMinutes: 60 }, stockQty: 5 })).data.id;
      const entry = { id: 'refill-entry-0001', medicineId: med, kind: 'refill', qty: 30, note: '' };
      assert.equal((await h.sam.post('/api/stock', entry)).status, 200);
      const again = await h.sam.post('/api/stock', entry);
      assert.equal(again.status, 200);
      assert.equal(again.data.duplicate, true);
      assert.equal(t.app.db.get('SELECT stock_qty FROM medicines WHERE id = ?', med).stock_qty, 35);
      assert.equal(t.app.db.get("SELECT COUNT(*) n FROM stock_events WHERE medicine_id = ? AND reason = 'refill'", med).n, 1);
    } finally {
      await t.close();
    }
  });

  test('a phone retry skips someone who snoozed the reminder meanwhile', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8 })).data.id;
      await h.admin.post('/api/push/subscribe', sub('ana'));
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.admin.post('/api/shifts/start');
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 1));
      t.setPushFailing('sam');
      await t.app.scheduler.tick(t.now());
      assert.equal((await h.sam.post('/api/snooze', { occurrenceId: `${med}|2026-06-01T08:00` })).status, 200);
      t.setPushFailing(false);
      t.pushes.length = 0;
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.ok(!t.pushes.some((p) => p.endpoint.includes('sam') && p.msg.type === 'reminder'), JSON.stringify(t.pushes.map((p) => [p.endpoint, p.msg.title])));
    } finally {
      await t.close();
    }
  });

  test('error logs never carry a share link’s secret', () => {
    assert.equal(redactPath('/share/abc123DEF'), '/share/[token]');
    assert.equal(redactPath('Error at /share/xyz?x=1'), 'Error at /share/[token]?x=1');
    assert.equal(redactPath('/api/doses'), '/api/doses');
  });
});

describe('routines', () => {
  test('a routine at set times can be added, and changed to every few hours', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const r = await h.admin.post('/api/routines', { personId: h.person.id, label: 'Mouth care', schedule: { kind: 'times', times: ['08:00', '20:00'], weekdays: null, everyNDays: 1, startDate: '2026-06-01', endDate: null } });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      t.set(at(1, 8, 5));
      assert.equal(computeToday(await stateOf(h), t.now()).routines.find((x) => x.routineId === r.data.id && x.at === at(1, 8, 0))?.state, 'due');
      assert.equal((await h.admin.patch(`/api/routines/${r.data.id}`, { readingType: 'temperature', schedule: { kind: 'interval', everyMinutes: 240, firstDueAt: at(1, 9, 0), endAt: null, anchor: 'lastDose' } })).status, 200);
      const s = await stateOf(h);
      const routine = s.routines.find((x) => x.id === r.data.id);
      assert.equal(routine.readingType, 'temperature');
      assert.equal(routine.schedule.kind, 'interval');
    } finally {
      await t.close();
    }
  });
});

// Council round 12.
describe('reminders and instruction changes', () => {
  test('a reminder sent while the instructions change never carries the old dose', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      await h.admin.patch('/api/household', { settings: { lockScreen: 'full' } });
      const order = (amount) => ({ type: 'scheduled', unit: 'mg', doseAmount: amount, schedule: daily8.schedule });
      const first = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: { ...daily8 } })).data.id;
      const morphine = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine ER', order: order(30) })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 1));
      // While the first reminder is on its way, the nurse lowers the morphine.
      t.hooks.onPush = async (s, msg) => {
        if (msg.type === 'reminder' && msg.occurrenceId?.startsWith(first)) {
          t.hooks.onPush = null;
          assert.equal((await h.admin.post(`/api/medicines/${morphine}/orders`, { order: order(20), changeNote: 'Nurse lowered it' })).status, 200);
        }
      };
      await t.app.scheduler.tick(t.now());
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(!t.pushes.some((p) => p.msg.type === 'reminder' && /30 mg/.test(p.msg.body)), JSON.stringify(t.pushes.map((p) => p.msg.body)));
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.ok(t.pushes.some((p) => p.msg.type === 'reminder' && /Morphine ER 20 mg/.test(p.msg.body)), JSON.stringify(t.pushes.map((p) => p.msg.body)));
    } finally {
      await t.close();
    }
  });

  test('a reminder already on a phone is replaced when the instructions change, then sent again with the new dose', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      await h.admin.patch('/api/household', { settings: { lockScreen: 'full' } });
      const order = (amount) => ({ type: 'scheduled', unit: 'mg', doseAmount: amount, schedule: daily8.schedule });
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine ER', order: order(30) })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 1));
      await t.app.scheduler.tick(t.now());
      assert.ok(t.pushes.some((p) => /30 mg/.test(p.msg.body || '')));
      t.pushes.length = 0;
      t.set(at(1, 8, 5));
      assert.equal((await h.admin.post(`/api/medicines/${med}/orders`, { order: order(20), changeNote: 'Nurse lowered it' })).status, 200);
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(t.pushes.some((p) => p.msg.type === 'resolved' && p.msg.tag === `${med}|2026-06-01T08:00`), 'old wording taken off');
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.ok(t.pushes.some((p) => p.msg.type === 'reminder' && /20 mg/.test(p.msg.body)), JSON.stringify(t.pushes.map((p) => p.msg.body)));
    } finally {
      await t.close();
    }
  });

  test('new instructions sent with an admin edit replace the reminder too', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      await h.admin.patch('/api/household', { settings: { lockScreen: 'full' } });
      const order = (amount) => ({ type: 'scheduled', unit: 'mg', doseAmount: amount, schedule: daily8.schedule });
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine ER', order: order(30) })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 1));
      await t.app.scheduler.tick(t.now());
      assert.ok(t.pushes.some((p) => /30 mg/.test(p.msg.body || '')));
      t.pushes.length = 0;
      t.set(at(1, 8, 5));
      const r = await h.admin.patch(`/api/medicines/${med}`, { name: 'Morphine ER', order: order(20), changeNote: 'Nurse lowered it' });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      await new Promise((res) => setTimeout(res, 50));
      assert.ok(t.pushes.some((p) => p.msg.type === 'resolved' && p.msg.tag === `${med}|2026-06-01T08:00`), 'old wording taken off');
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.ok(t.pushes.some((p) => p.msg.type === 'reminder' && /20 mg/.test(p.msg.body)), JSON.stringify(t.pushes.map((p) => p.msg.body)));
    } finally {
      await t.close();
    }
  });
});

describe('a dose time opened again', () => {
  test('removing the entry replaces the phones’ “Done” and the reminder rings again, even after every stage rang', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: daily8 })).data.id;
      await h.admin.post('/api/push/subscribe', sub('ana'));
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      // All three stages ring (due, overdue, escalated).
      for (const m of [1, 31, 61]) {
        t.set(at(1, 8, m));
        await t.app.scheduler.tick(t.now());
      }
      const d = await h.sam.post('/api/doses', { medicineId: med, slotKey: '2026-06-01T08:00', amount: 1 });
      assert.equal(d.status, 200, JSON.stringify(d.data));
      await new Promise((r) => setTimeout(r, 50));
      t.pushes.length = 0;
      assert.equal((await h.sam.post(`/api/doses/${d.data.dose.id}/delete`, { reason: 'Recorded on the wrong medicine' })).status, 200);
      await new Promise((r) => setTimeout(r, 50));
      const tag = `${med}|2026-06-01T08:00`;
      assert.ok(t.pushes.some((p) => p.msg.tag === tag && p.msg.type === 'resolved' && p.msg.title === 'Not recorded'), JSON.stringify(t.pushes.map((p) => p.msg)));
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.equal(t.pushes.filter((p) => p.msg.tag === tag).at(-1)?.msg.type, 'reminder', JSON.stringify(t.pushes.map((p) => [p.msg.type, p.msg.title])));
    } finally {
      await t.close();
    }
  });
});

describe('a dose time opened again on a medicine switched to another unit', () => {
  test('snoozing the new entry’s reminder after the dose was recorded on the old entry says it is recorded', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const tabs = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8 })).data.id;
      t.set(at(1, 7, 55));
      const claim = (await h.sam.post('/api/claims', { medicineId: tabs, slotKey: '2026-06-01T08:00' })).data.claim;
      t.set(at(1, 7, 58));
      const liquid = (await switchTo(h, tabs, { ...daily8, unit: 'mL', doseAmount: 5 })).data.id;
      t.set(at(1, 8, 1));
      const d = await h.sam.post('/api/doses', { medicineId: tabs, slotKey: '2026-06-01T08:00', amount: 1, claimId: claim.id, overrideReason: 'Gave it as before' });
      assert.equal(d.status, 200, JSON.stringify(d.data));
      const s = await h.admin.post('/api/snooze', { occurrenceId: `${liquid}|2026-06-01T08:00`, minutes: 10 });
      assert.equal(s.status, 200);
      assert.equal(s.data.resolved, true, JSON.stringify(s.data));
      assert.match(s.data.text, /Sam already recorded it/);
    } finally {
      await t.close();
    }
  });

  test('removing the dose recorded on the old entry reopens the new entry’s reminder too', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const tabs = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8 })).data.id;
      await h.admin.post('/api/push/subscribe', sub('ana'));
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 7, 55));
      const claim = (await h.sam.post('/api/claims', { medicineId: tabs, slotKey: '2026-06-01T08:00' })).data.claim;
      t.set(at(1, 7, 58));
      const liquid = (await switchTo(h, tabs, { ...daily8, unit: 'mL', doseAmount: 5 })).data.id;
      t.set(at(1, 8, 1));
      await t.app.scheduler.tick(t.now());
      const tag = `${liquid}|2026-06-01T08:00`;
      assert.ok(t.pushes.some((p) => p.msg.tag === tag && p.msg.type === 'reminder'));
      const d = await h.sam.post('/api/doses', { medicineId: tabs, slotKey: '2026-06-01T08:00', amount: 1, claimId: claim.id, overrideReason: 'Gave it as before' });
      assert.equal(d.status, 200, JSON.stringify(d.data));
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(t.pushes.filter((p) => p.msg.tag === tag).at(-1)?.msg.type, 'resolved');
      t.pushes.length = 0;
      assert.equal((await h.sam.post(`/api/doses/${d.data.dose.id}/delete`, { reason: 'Recorded on the wrong entry' })).status, 200);
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(t.pushes.some((p) => p.msg.tag === tag && p.msg.title === 'Not recorded'), JSON.stringify(t.pushes.map((p) => p.msg)));
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.equal(t.pushes.filter((p) => p.msg.tag === tag).at(-1)?.msg.type, 'reminder', JSON.stringify(t.pushes.map((p) => [p.msg.tag, p.msg.type, p.msg.title])));
    } finally {
      await t.close();
    }
  });
});

describe('a dose recorded on one entry of a medicine switched twice', () => {
  test('replaces the newest entry’s reminder, sent or still on its way', async () => {
    for (const inFlight of [false, true]) {
      const t = await startTestApp({ start: at(1, 7, 0) });
      try {
        const h = await household(t);
        const tabs = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8 })).data.id;
        await h.sam.post('/api/push/subscribe', sub('sam'));
        await h.sam.post('/api/shifts/start');
        t.set(at(1, 7, 55));
        const claim = (await h.sam.post('/api/claims', { medicineId: tabs, slotKey: '2026-06-01T08:00' })).data.claim;
        t.set(at(1, 7, 57));
        const liquid = (await switchTo(h, tabs, { ...daily8, unit: 'mL', doseAmount: 5 })).data.id;
        t.set(at(1, 7, 58));
        const mg = (await switchTo(h, liquid, { ...daily8, unit: 'mg', doseAmount: 10 })).data.id;
        const tag = `${mg}|2026-06-01T08:00`;
        const record = () => h.sam.post('/api/doses', { medicineId: tabs, slotKey: '2026-06-01T08:00', amount: 1, claimId: claim.id, overrideReason: 'Gave the tablet already poured' });
        t.set(at(1, 8, 1));
        let saved = null;
        if (inFlight) {
          t.hooks.onPush = async (s, msg) => {
            if (msg.type === 'reminder' && msg.tag === tag) { t.hooks.onPush = null; saved = await record(); }
          };
        }
        await t.app.scheduler.tick(t.now());
        if (!inFlight) saved = await record();
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(saved?.status, 200, JSON.stringify(saved?.data));
        const forTag = t.pushes.filter((p) => p.msg.tag === tag);
        assert.equal(forTag[0]?.msg.type, 'reminder', `${inFlight}: the newest entry rang`);
        assert.equal(forTag.at(-1)?.msg.type, 'resolved', `${inFlight}: ${JSON.stringify(forTag.map((p) => [p.msg.type, p.msg.title]))}`);
      } finally {
        await t.close();
      }
    }
  });
});

describe('pausing care while reminders are on their way', () => {
  test('a check-in on its way when care is paused is replaced', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: { type: 'prn', unit: 'mg', doseAmount: 5, minIntervalMinutes: 60, followup: { minutes: 30, text: 'Is the pain better?' } } })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 0));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).status, 200);
      t.set(at(1, 8, 31));
      let rang = false;
      t.hooks.onPush = async (s, msg) => {
        if (msg.type === 'followup') {
          rang = true;
          t.hooks.onPush = null;
          assert.equal((await h.admin.patch(`/api/people/${h.person.id}`, { status: 'paused' })).status, 200);
        }
      };
      await t.app.scheduler.tick(t.now());
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(rang, 'the check-in was on its way');
      const tagOf = t.pushes.find((p) => p.msg.type === 'followup').msg.tag;
      assert.equal(t.pushes.filter((p) => p.msg.tag === tagOf).at(-1)?.msg.type, 'resolved', JSON.stringify(t.pushes.map((p) => [p.msg.tag, p.msg.type])));
    } finally {
      await t.close();
    }
  });

  test('the reminder being sent is replaced, the next one isn’t sent, and routines are replaced too', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const a = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8 })).data.id;
      const b = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lactulose', order: daily8 })).data.id;
      const routine = (await h.admin.post('/api/routines', { personId: h.person.id, label: 'Turn and reposition', schedule: { kind: 'times', times: ['07:30'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 7, 31));
      await t.app.scheduler.tick(t.now());
      const rtag = `${routine}|2026-06-01T07:30`;
      assert.ok(t.pushes.some((p) => p.msg.tag === rtag && p.msg.type === 'reminder'), 'the routine rang');
      t.set(at(1, 8, 1));
      let first = null;
      t.hooks.onPush = async (s, msg) => {
        if (msg.type === 'reminder' && !first) {
          first = msg.tag;
          t.hooks.onPush = null;
          assert.equal((await h.admin.patch(`/api/people/${h.person.id}`, { status: 'paused' })).status, 200);
        }
      };
      await t.app.scheduler.tick(t.now());
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(first, 'one reminder was on its way');
      const other = first.startsWith(a) ? b : a;
      assert.ok(!t.pushes.some((p) => p.msg.type === 'reminder' && p.msg.tag?.startsWith(other)), 'the second medicine didn’t ring');
      assert.equal(t.pushes.filter((p) => p.msg.tag === first).at(-1)?.msg.type, 'resolved', 'the one on its way was replaced');
      assert.equal(t.pushes.filter((p) => p.msg.tag === rtag).at(-1)?.msg.type, 'resolved', 'the routine’s reminder was replaced');
    } finally {
      await t.close();
    }
  });
});

describe('a medicine taken out of a shared-ingredient group', () => {
  test('its earlier doses still count toward the group’s 24-hour total', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const g = (await h.admin.post('/api/ingredient-groups', { name: 'Acetaminophen', unit: 'mg', maxAmount24h: 3000 })).data.id;
      const tabs = { type: 'prn', unit: 'tablet', doseAmount: 2, minIntervalMinutes: 60, strengthAmount: 500, strengthUnit: 'mg' };
      const a = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Tylenol', ingredientGroupId: g, order: tabs })).data.id;
      const b = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Percocet', ingredientGroupId: g, order: tabs })).data.id;
      for (let i = 0; i < 3; i++) {
        t.set(at(1, 8 + i, 0));
        assert.equal((await h.sam.post('/api/doses', { medicineId: a, amount: 2 })).status, 200, `dose ${i}`);
      }
      // The pharmacy sends a formulation without acetaminophen: the admin takes Tylenol out of the group.
      t.set(at(1, 10, 30));
      assert.equal((await h.admin.patch(`/api/medicines/${a}`, { ingredientGroupId: null })).status, 200);
      const more = await h.sam.post('/api/doses', { medicineId: b, amount: 2 });
      assert.equal(more.status, 409, JSON.stringify(more.data));
      assert.ok(more.data.issues.some((i) => i.code === 'groupMax'), JSON.stringify(more.data.issues));
    } finally {
      await t.close();
    }
  });
});

describe('restarting an older entry of a switched medicine', () => {
  test('"every 10 days after the last dose" counts from the newer entry’s dose', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const tenDays = 10 * 24 * 60;
      const patchOrder = afterLast(tenDays, at(1, 8, 0));
      const old = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Fentanyl patch', order: patchOrder })).data.id;
      t.set(at(1, 8, 5));
      const first = occsOf(computeToday(await stateOf(h), t.now()), old).find((o) => o.state === 'due' || o.state === 'overdue');
      assert.equal((await h.sam.post('/api/doses', { medicineId: old, slotKey: first.key, amount: 5 })).status, 200);
      t.set(at(1, 12, 0));
      const next = (await switchTo(h, old, { ...patchOrder, unit: 'mcg', doseAmount: 25 })).data.id;
      t.set(at(2, 8, 0));
      const d2 = await h.sam.post('/api/doses', { medicineId: next, amount: 25, overrideReason: 'Patch fell off, nurse said replace it' });
      assert.equal(d2.status, 200, JSON.stringify(d2.data));
      // June 11: the admin stops the newer entry and restarts the original one.
      t.set(at(11, 9, 0));
      assert.equal((await h.admin.patch(`/api/medicines/${next}`, { status: 'discontinued', reason: 'Back to the old patches' })).status, 200);
      const r = await h.admin.patch(`/api/medicines/${old}`, { status: 'active', reason: 'Back to the old patches' });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const occs = occsOf(computeToday(await stateOf(h), t.now()), old);
      assert.ok(!occs.some((o) => o.at < at(12, 8, 0) && o.state !== "done"), JSON.stringify(occs.map((o) => [new Date(o.at).toISOString(), o.state])));
    } finally {
      await t.close();
    }
  });
});

describe('long gaps and old doses', () => {
  test('a 14-day minimum gap still holds after the dose leaves the recent window', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Zoledronic acid', order: { type: 'prn', unit: 'mg', doseAmount: 4, minIntervalMinutes: 14 * 24 * 60 } })).data.id;
      t.set(at(1, 8, 0));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 4 })).status, 200);
      t.set(at(10, 8, 0));
      const card = computeToday(await stateOf(h), t.now()).prn.find((p) => p.med.id === med);
      assert.equal(card.allowedNow, false, 'not allowed on the phone');
      const again = await h.sam.post('/api/doses', { medicineId: med, amount: 4 });
      assert.equal(again.status, 409, JSON.stringify(again.data));
    } finally {
      await t.close();
    }
  });

  test('a dose entered for a time the medicine was still in a group counts toward that group', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const g = (await h.admin.post('/api/ingredient-groups', { name: 'Acetaminophen', unit: 'mg', maxAmount24h: 1000 })).data.id;
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Tylenol', ingredientGroupId: g, order: { type: 'prn', unit: 'tablet', doseAmount: 2, minIntervalMinutes: 30, strengthAmount: 500, strengthUnit: 'mg' } })).data.id;
      t.set(at(1, 8, 0));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 2 })).status, 200);
      t.set(at(1, 10, 0));
      assert.equal((await h.admin.patch(`/api/medicines/${med}`, { ingredientGroupId: null })).status, 200);
      const late = await h.sam.post('/api/doses', { medicineId: med, amount: 2, at: at(1, 9, 0) });
      assert.equal(late.status, 409, JSON.stringify(late.data));
      assert.ok(late.data.issues.some((i) => i.code === 'groupMax'), JSON.stringify(late.data.issues));
    } finally {
      await t.close();
    }
  });
});

describe('reminders for dose times opened again or check-ins answered', () => {
  test('a dose time opened again hours later rings again', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8 })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 1));
      await t.app.scheduler.tick(t.now());
      const d = await h.sam.post('/api/doses', { medicineId: med, slotKey: '2026-06-01T08:00', amount: 1 });
      assert.equal(d.status, 200);
      t.set(at(1, 11, 0));
      await t.app.scheduler.tick(t.now());
      assert.equal((await h.admin.post(`/api/doses/${d.data.dose.id}/delete`, { reason: 'Recorded on the wrong medicine' })).status, 200);
      await new Promise((r) => setTimeout(r, 50));
      t.pushes.length = 0;
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      const tag = `${med}|2026-06-01T08:00`;
      assert.equal(t.pushes.filter((p) => p.msg.tag === tag).at(-1)?.msg.type, 'reminder', JSON.stringify(t.pushes.map((p) => [p.msg.tag, p.msg.type])));
    } finally {
      await t.close();
    }
  });

  test('a check-in answered with a reading, or closed, is taken off the phones', async () => {
    for (const how of ['reading', 'dismiss']) {
      const t = await startTestApp({ start: at(1, 7, 0) });
      try {
        const h = await household(t);
        const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: { type: 'prn', unit: 'mg', doseAmount: 5, minIntervalMinutes: 60, followup: { minutes: 30, text: 'Pain now?', readingType: 'pain' } } })).data.id;
        await h.sam.post('/api/push/subscribe', sub('sam'));
        await h.sam.post('/api/shifts/start');
        t.set(at(1, 8, 0));
        assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).status, 200);
        t.set(at(1, 8, 31));
        await t.app.scheduler.tick(t.now());
        const f = t.pushes.find((p) => p.msg.type === 'followup');
        assert.ok(f, 'the check-in rang');
        const fid = f.msg.tag.slice('followup:'.length);
        const r = how === 'reading'
          ? await h.admin.post('/api/readings', { id: 'r-check-in-1', personId: h.person.id, type: 'pain', value: 2, followupId: fid })
          : await h.admin.post(`/api/followups/${fid}/dismiss`, {});
        assert.equal(r.status, 200, JSON.stringify(r.data));
        await new Promise((res) => setTimeout(res, 50));
        assert.equal(t.pushes.filter((p) => p.msg.tag === f.msg.tag).at(-1)?.msg.type, 'resolved', how);
      } finally {
        await t.close();
      }
    }
  });
});

describe('switching the unit of a held medicine', () => {
  test('its dose times during the hold stay withheld on the new entry after it is resumed', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const order = { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['09:45'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } };
      const tabs = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Haloperidol', order })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 9, 0));
      assert.equal((await h.sam.post(`/api/medicines/${tabs}/hold`, { hold: true, reason: 'Nurse said hold while sleepy' })).status, 200);
      t.set(at(1, 9, 30));
      const r = await switchTo(h, tabs, { ...order, unit: 'mL', doseAmount: 0.5 });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const liquid = r.data.id;
      t.set(at(1, 10, 30));
      assert.equal((await h.sam.post(`/api/medicines/${liquid}/hold`, { hold: false, reason: 'Nurse said resume' })).status, 200);
      t.pushes.length = 0;
      t.set(at(1, 10, 31));
      await t.app.scheduler.tick(t.now());
      assert.ok(!t.pushes.some((p) => p.msg.type === 'reminder'), JSON.stringify(t.pushes.map((p) => p.msg.body)));
      t.set(at(1, 13, 0));
      const today = computeToday(await stateOf(h), t.now());
      assert.ok(!today.openItems.some((i) => i.kind === 'missed'), JSON.stringify(today.openItems.map((i) => i.id)));
    } finally {
      await t.close();
    }
  });

  test('the stopped entry’s “running low” item is ticked off', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const tabs = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8, stockQty: 1, stockLow: 2 })).data.id;
      assert.ok(t.app.db.get('SELECT 1 FROM pickup_items WHERE medicine_id = ? AND done_at IS NULL', tabs));
      t.set(at(1, 9, 0));
      assert.equal((await switchTo(h, tabs, { ...daily8, unit: 'mL', doseAmount: 5 }, { stockQty: 200, stockLow: 20 })).status, 200);
      assert.ok(!t.app.db.get('SELECT 1 FROM pickup_items WHERE medicine_id = ? AND done_at IS NULL', tabs));
    } finally {
      await t.close();
    }
  });
});

describe('removing the reading that completed a care task', () => {
  test('opens the task again and its reminder comes back', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const routine = (await h.admin.post('/api/routines', { personId: h.person.id, label: 'Temperature', readingType: 'temperature', schedule: { kind: 'times', times: ['09:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 9, 1));
      await t.app.scheduler.tick(t.now());
      const rd = await h.sam.post('/api/readings', { id: 'temp-1', personId: h.person.id, type: 'temperature', value: 37.1, routineId: routine, slotKey: '2026-06-01T09:00' });
      assert.equal(rd.status, 200, JSON.stringify(rd.data));
      let item = computeToday(await stateOf(h), t.now()).routines.find((x) => x.routineId === routine);
      assert.equal(item.state, 'done');
      t.set(at(1, 9, 10));
      assert.equal((await h.sam.post(`/api/readings/${rd.data.id}/delete`, {})).status, 200);
      await new Promise((r) => setTimeout(r, 50));
      item = computeToday(await stateOf(h), t.now()).routines.find((x) => x.routineId === routine);
      assert.notEqual(item.state, 'done');
      t.pushes.length = 0;
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.equal(t.pushes.filter((p) => p.msg.tag === `${routine}|2026-06-01T09:00`).at(-1)?.msg.type, 'reminder', JSON.stringify(t.pushes.map((p) => [p.msg.tag, p.msg.type])));
      // A new reading completes it again.
      assert.equal((await h.sam.post('/api/readings', { id: 'temp-2', personId: h.person.id, type: 'temperature', value: 37.0, routineId: routine, slotKey: '2026-06-01T09:00' })).status, 200);
      item = computeToday(await stateOf(h), t.now()).routines.find((x) => x.routineId === routine);
      assert.equal(item.state, 'done');
    } finally {
      await t.close();
    }
  });
});

describe('readings that close tasks and check-ins', () => {
  const temp = { kind: 'times', times: ['09:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' };
  test('a removed reading is not in the Log history', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const rd = (await h.sam.post('/api/readings', { personId: h.person.id, type: 'temperature', value: 41.1 })).data.id;
      assert.equal((await h.sam.post(`/api/readings/${rd}/delete`, {})).status, 200);
      const hist = (await h.admin.get(`/api/history?before=${t.now() + MIN}&days=7`)).data;
      assert.ok(!hist.readings.some((x) => x.id === rd));
    } finally {
      await t.close();
    }
  });

  test('yesterday’s reading can’t complete today’s task; one taken for it can', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const routine = (await h.admin.post('/api/routines', { personId: h.person.id, label: 'Temperature', readingType: 'temperature', schedule: temp })).data.id;
      t.set(at(2, 9, 5));
      const old = await h.sam.post('/api/readings', { personId: h.person.id, type: 'temperature', value: 37.0, at: at(1, 9, 5), routineId: routine, slotKey: '2026-06-02T09:00' });
      assert.equal(old.status, 400, JSON.stringify(old.data));
      let item = computeToday(await stateOf(h), t.now()).routines.find((x) => x.id === `${routine}|2026-06-02T09:00`);
      assert.notEqual(item?.state, 'done');
      assert.equal((await h.sam.post('/api/readings', { personId: h.person.id, type: 'temperature', value: 37.0, routineId: routine, slotKey: '2026-06-02T09:00' })).status, 200);
      item = computeToday(await stateOf(h), t.now()).routines.find((x) => x.id === `${routine}|2026-06-02T09:00`);
      assert.equal(item?.state, 'done');
    } finally {
      await t.close();
    }
  });

  test('removing a check-in’s answer opens the check-in again and it rings again', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: { type: 'prn', unit: 'mg', doseAmount: 5, minIntervalMinutes: 60, followup: { minutes: 30, text: 'Is the pain easing?', readingType: 'pain' } } })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 0));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).status, 200);
      t.set(at(1, 8, 31));
      await t.app.scheduler.tick(t.now());
      const f = (await stateOf(h)).followups.find((x) => !x.doneAt);
      const rd = await h.sam.post('/api/readings', { personId: h.person.id, type: 'pain', value: 9, followupId: f.id });
      assert.equal(rd.status, 200, JSON.stringify(rd.data));
      assert.ok((await stateOf(h)).followups.find((x) => x.id === f.id).doneAt);
      t.set(at(1, 9, 30));
      assert.equal((await h.sam.post(`/api/readings/${rd.data.id}/delete`, {})).status, 200);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal((await stateOf(h)).followups.find((x) => x.id === f.id).doneAt, null);
      t.pushes.length = 0;
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.equal(t.pushes.filter((p) => p.msg.tag === `followup:${f.id}`).at(-1)?.msg.type, 'followup', JSON.stringify(t.pushes.map((p) => [p.msg.tag, p.msg.type])));
    } finally {
      await t.close();
    }
  });
});

describe('readings after a correction', () => {
  const temp = { kind: 'times', times: ['09:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' };
  const morphine = { type: 'prn', unit: 'mg', doseAmount: 5, minIntervalMinutes: 60, followup: { minutes: 30, text: 'Is the pain easing?', readingType: 'pain' } };

  test('moving a dose after its check-in’s answer opens the check-in again and it rings again', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: morphine })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 0));
      const dose = (await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).data.dose;
      t.set(at(1, 8, 31));
      await t.app.scheduler.tick(t.now());
      const f = (await stateOf(h)).followups.find((x) => !x.doneAt);
      assert.equal((await h.sam.post('/api/readings', { personId: h.person.id, type: 'pain', value: 3, followupId: f.id })).status, 200);
      t.set(at(1, 8, 50));
      const e = await h.admin.patch(`/api/doses/${dose.id}`, { at: at(1, 8, 45), reason: 'Actually given at 8:45' });
      assert.equal(e.status, 200, JSON.stringify(e.data));
      const after = (await stateOf(h)).followups.find((x) => x.id === f.id);
      assert.equal(after.doneAt, null);
      assert.equal(after.dueAt, at(1, 9, 15));
      t.pushes.length = 0;
      t.set(at(1, 9, 16));
      await t.app.scheduler.tick(t.now());
      assert.equal(t.pushes.filter((p) => p.msg.tag === `followup:${f.id}`).at(-1)?.msg.type, 'followup', JSON.stringify(t.pushes.map((p) => [p.msg.tag, p.msg.type])));
    } finally {
      await t.close();
    }
  });

  test('removing the before-dose pain reading removes the score from the dose too', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: morphine })).data.id;
      t.set(at(1, 8, 0));
      const dose = (await h.sam.post('/api/doses', { medicineId: med, amount: 5, painBefore: 9 })).data.dose;
      const rd = (await stateOf(h)).readings.find((x) => x.doseId === dose.id && x.type === 'pain');
      assert.equal(rd?.value, 9);
      t.set(at(1, 8, 5));
      assert.equal((await h.sam.post(`/api/readings/${rd.id}/delete`, {})).status, 200);
      assert.equal((await stateOf(h)).doses.find((x) => x.id === dose.id).painBefore, null);
      const revs = (await h.admin.get(`/api/doses/${dose.id}/revisions`)).data;
      assert.equal(revs.length, 1);
      assert.equal(revs[0].before.painBefore, 9);
    } finally {
      await t.close();
    }
  });

  test('a check-in marked Done before the corrected dose time opens again', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const plain = { ...morphine, followup: { minutes: 30, text: 'Is the pain easing?' } };
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: plain })).data.id;
      t.set(at(1, 8, 0));
      const dose = (await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).data.dose;
      t.set(at(1, 8, 31));
      const f = (await stateOf(h)).followups.find((x) => !x.doneAt);
      assert.equal((await h.sam.post(`/api/followups/${f.id}/done`, {})).status, 200);
      t.set(at(1, 8, 50));
      assert.equal((await h.admin.patch(`/api/doses/${dose.id}`, { at: at(1, 8, 45), reason: 'Actually given at 8:45' })).status, 200);
      const after = (await stateOf(h)).followups.find((x) => x.id === f.id);
      assert.equal(after.doneAt, null);
      assert.equal(after.dueAt, at(1, 9, 15));
    } finally {
      await t.close();
    }
  });

  test('after two corrections the check-in is due 30 minutes after the last dose time', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: morphine })).data.id;
      t.set(at(1, 8, 0));
      const dose = (await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).data.dose;
      t.set(at(1, 9, 0));
      const f = (await stateOf(h)).followups.find((x) => !x.doneAt);
      assert.equal((await h.sam.post('/api/readings', { personId: h.person.id, type: 'pain', value: 3, followupId: f.id })).status, 200);
      t.set(at(1, 9, 40));
      assert.equal((await h.admin.patch(`/api/doses/${dose.id}`, { at: at(1, 8, 30), reason: 'Given at 8:30' })).status, 200);
      assert.ok((await stateOf(h)).followups.find((x) => x.id === f.id).doneAt);
      assert.equal((await h.admin.patch(`/api/doses/${dose.id}`, { at: at(1, 9, 30), reason: 'No, at 9:30' })).status, 200);
      const after = (await stateOf(h)).followups.find((x) => x.id === f.id);
      assert.equal(after.doneAt, null);
      assert.equal(after.dueAt, at(1, 10, 0));
    } finally {
      await t.close();
    }
  });

  test('a pain score from a dose queued offline is a reading; removing it clears the dose’s score', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: morphine })).data.id;
      t.set(at(1, 8, 20));
      const b = await h.sam.post('/api/doses', { id: 'offline-pain-1', medicineId: med, amount: 5, at: at(1, 8, 0), offline: true, deviceAt: at(1, 8, 0), painBefore: 9 });
      assert.equal(b.status, 200, JSON.stringify(b.data));
      assert.equal((await h.sam.post('/api/doses', { id: 'offline-pain-1', medicineId: med, amount: 5, at: at(1, 8, 0), offline: true, deviceAt: at(1, 8, 0), painBefore: 9 })).status, 200);
      const pains = (await stateOf(h)).readings.filter((x) => x.doseId === 'offline-pain-1');
      assert.equal(pains.length, 1);
      t.set(at(1, 8, 30));
      assert.equal((await h.admin.patch('/api/doses/offline-pain-1', { at: at(1, 7, 50), reason: 'Given at 7:50' })).status, 200);
      assert.equal((await h.sam.post(`/api/readings/${pains[0].id}/delete`, {})).status, 200);
      assert.equal((await stateOf(h)).doses.find((x) => x.id === 'offline-pain-1').painBefore, null);
    } finally {
      await t.close();
    }
  });

  test('an open check-in that already rang rings again at its corrected time', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: morphine })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 0));
      const dose = (await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).data.dose;
      t.set(at(1, 8, 31));
      await t.app.scheduler.tick(t.now());
      const f = (await stateOf(h)).followups.find((x) => !x.doneAt);
      assert.ok(t.pushes.some((p) => p.msg.tag === `followup:${f.id}` && p.msg.type === 'followup'));
      t.set(at(1, 8, 50));
      assert.equal((await h.admin.patch(`/api/doses/${dose.id}`, { at: at(1, 8, 45), reason: 'Actually given at 8:45' })).status, 200);
      await new Promise((r) => setTimeout(r, 50));
      t.pushes.length = 0;
      t.set(at(1, 9, 10));
      await t.app.scheduler.tick(t.now());
      assert.ok(!t.pushes.some((p) => p.msg.tag === `followup:${f.id}` && p.msg.type === 'followup'), 'not before its new time');
      t.set(at(1, 9, 16));
      await t.app.scheduler.tick(t.now());
      assert.equal(t.pushes.filter((p) => p.msg.tag === `followup:${f.id}`).at(-1)?.msg.type, 'followup', JSON.stringify(t.pushes.map((p) => [p.msg.tag, p.msg.type])));
    } finally {
      await t.close();
    }
  });

  test('an older reading uploaded late doesn’t replace a newer answer', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: morphine })).data.id;
      t.set(at(1, 8, 0));
      const dose = (await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).data.dose;
      t.set(at(1, 8, 45));
      const f = (await stateOf(h)).followups.find((x) => !x.doneAt);
      assert.equal((await h.admin.post('/api/readings', { personId: h.person.id, type: 'pain', value: 2, followupId: f.id })).status, 200);
      t.set(at(1, 8, 55));
      const late = await h.sam.post('/api/readings', { personId: h.person.id, type: 'pain', value: 6, followupId: f.id, at: at(1, 8, 35), atSource: 'typed', offline: true });
      assert.equal(late.status, 200, JSON.stringify(late.data));
      assert.equal((await h.admin.patch(`/api/doses/${dose.id}`, { at: at(1, 8, 40), reason: 'Given at 8:40' })).status, 200);
      const after = (await stateOf(h)).followups.find((x) => x.id === f.id);
      assert.ok(after.doneAt, 'the 8:45 answer still counts');
    } finally {
      await t.close();
    }
  });

  test('a check-in send on its way while the dose is corrected doesn’t use up the corrected reminder', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: morphine })).data.id;
      // Another reminder due in the same tick: the correction lands while it is being sent, after
      // the tick read the check-in's 8:30 due time.
      await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: { ...daily8, schedule: { ...daily8.schedule, times: ['08:30'] } } });
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 0));
      const dose = (await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).data.dose;
      t.set(at(1, 8, 31));
      let corrected = null;
      t.hooks.onPush = async (s, msg) => {
        if (corrected || msg.type !== 'reminder') return;
        corrected = h.admin.patch(`/api/doses/${dose.id}`, { at: at(1, 8, 31), reason: 'Given at 8:31' });
        assert.equal((await corrected).status, 200);
      };
      await t.app.scheduler.tick(t.now());
      t.hooks.onPush = null;
      await corrected;
      await new Promise((r) => setTimeout(r, 50));
      const f = (await stateOf(h)).followups.find((x) => !x.doneAt);
      assert.equal(f.dueAt, at(1, 9, 1));
      t.pushes.length = 0;
      t.set(at(1, 9, 2));
      await t.app.scheduler.tick(t.now());
      assert.equal(t.pushes.filter((p) => p.msg.tag === `followup:${f.id}`).at(-1)?.msg.type, 'followup', JSON.stringify(t.pushes.map((p) => [p.msg.tag, p.msg.type])));
    } finally {
      await t.close();
    }
  });

  test('a reading saved after someone skipped the task completes it, and the skip is audited', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const routine = (await h.admin.post('/api/routines', { personId: h.person.id, label: 'Temperature', readingType: 'temperature', schedule: temp })).data.id;
      t.set(at(1, 9, 5));
      const slot = { routineId: routine, slotKey: '2026-06-01T09:00' };
      assert.equal((await h.sam.post('/api/routine-events', { ...slot, status: 'skipped' })).status, 200);
      const rd = await h.admin.post('/api/readings', { personId: h.person.id, type: 'temperature', value: 37.4, ...slot });
      assert.equal(rd.status, 200, JSON.stringify(rd.data));
      const item = computeToday(await stateOf(h), t.now()).routines.find((x) => x.id === `${routine}|2026-06-01T09:00`);
      assert.equal(item?.state, 'done');
      const audit = t.app.db.all("SELECT * FROM audit_log WHERE action = 'routine.doneAfterSkip'");
      assert.equal(audit.length, 1);
    } finally {
      await t.close();
    }
  });

  for (const [name, samOnShift] of [['nobody is on shift', false], ['the one on shift can’t be reached', true]]) {
    test(`a check-in reaches the others when ${name}`, async () => {
      const t = await startTestApp({ start: at(1, 7, 0) });
      try {
        const h = await household(t);
        const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: morphine })).data.id;
        await h.admin.post('/api/push/subscribe', sub('admin'));
        if (samOnShift) await h.sam.post('/api/shifts/start');
        t.set(at(1, 8, 0));
        assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).status, 200);
        t.set(at(1, 8, 31));
        await t.app.scheduler.tick(t.now());
        assert.ok(t.pushes.some((p) => p.endpoint.endsWith('/admin') && p.msg.type === 'followup'), JSON.stringify(t.pushes.map((p) => [p.endpoint, p.msg.type])));
      } finally {
        await t.close();
      }
    });
  }

  test('a check-in whose only phone has expired goes to the others on the next tick', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: morphine })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.admin.post('/api/push/subscribe', sub('admin'));
      const ana = (await stateOf(h)).members.find((m) => m.role === 'admin');
      assert.equal((await h.admin.patch(`/api/members/${ana.id}`, { alwaysNotify: false })).status, 200);
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 0));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).status, 200);
      // Sam's phone subscription expires for good just before the check-in (the push service says 410).
      t.app.db.run("UPDATE push_subscriptions SET endpoint = 'https://push.example/sam-gone' WHERE endpoint = 'https://push.example/sam'");
      t.set(at(1, 8, 31));
      await t.app.scheduler.tick(t.now());
      assert.ok(!t.pushes.some((p) => p.msg.type === 'followup'), 'first try reached nobody');
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.ok(t.pushes.some((p) => p.endpoint.endsWith('/admin') && p.msg.type === 'followup'), JSON.stringify(t.pushes.map((p) => [p.endpoint, p.msg.type])));
    } finally {
      await t.close();
    }
  });

  // Sam alone on shift, Ana with "always notify me", and Lee, a third caregiver.
  async function withLee(t, h) {
    const invite = await h.admin.post('/api/invites', { role: 'caregiver' });
    const lee = t.client();
    assert.equal((await lee.post('/api/join', { code: invite.data.code, name: 'Lee', deviceName: 'Lee phone' })).status, 200);
    const pending = (await stateOf(h)).pending.find((m) => m.name === 'Lee');
    assert.equal((await h.admin.post(`/api/members/${pending.id}/approve`)).status, 200);
    await h.sam.post('/api/push/subscribe', sub('sam'));
    await h.admin.post('/api/push/subscribe', sub('admin'));
    await lee.post('/api/push/subscribe', sub('lee'));
    await h.sam.post('/api/shifts/start');
    return lee;
  }
  const expireSamsPhone = (t) => t.app.db.run("UPDATE push_subscriptions SET endpoint = 'https://push.example/sam-gone' WHERE endpoint = 'https://push.example/sam'");
  const sentTo = (t, type) => t.pushes.filter((p) => p.msg.type === type).map((p) => p.endpoint.slice(p.endpoint.lastIndexOf('/') + 1)).sort();

  test('a reminder reaches the others when the on-shift phone has expired but an always-notify phone got it', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      assert.equal((await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8 })).status, 200);
      await withLee(t, h);
      expireSamsPhone(t);
      t.set(at(1, 8, 0));
      await t.app.scheduler.tick(t.now());
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.deepEqual(sentTo(t, 'reminder'), ['admin', 'lee']);
    } finally {
      await t.close();
    }
  });

  test('a check-in reaches the others when the on-shift phone has expired but an always-notify phone got it', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: morphine })).data.id;
      await withLee(t, h);
      t.set(at(1, 8, 0));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).status, 200);
      expireSamsPhone(t);
      t.set(at(1, 8, 31));
      await t.app.scheduler.tick(t.now());
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.deepEqual(sentTo(t, 'followup'), ['admin', 'lee']);
    } finally {
      await t.close();
    }
  });

  for (const [name, act, text] of [
    ['removed', (h, id) => h.sam.post(`/api/doses/${id}/delete`, { reason: 'Logged by mistake' }), /removed/],
    ['corrected to not given', (h, id) => h.sam.patch(`/api/doses/${id}`, { status: 'notGiven', reason: 'She spat it out' }), /isn’t recorded as given/],
  ]) {
    test(`a check-in already on the phones is taken off when its dose is ${name}`, async () => {
      const t = await startTestApp({ start: at(1, 7, 0) });
      try {
        const h = await household(t);
        const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: morphine })).data.id;
        await h.sam.post('/api/push/subscribe', sub('sam'));
        await h.admin.post('/api/push/subscribe', sub('admin'));
        t.set(at(1, 8, 0));
        const dose = (await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).data.dose;
        t.set(at(1, 8, 31));
        await t.app.scheduler.tick(t.now());
        assert.deepEqual(sentTo(t, 'followup'), ['admin', 'sam']);
        const tag = t.pushes.find((p) => p.msg.type === 'followup').msg.tag;
        t.advance(MIN);
        assert.equal((await act(h, dose.id)).status, 200);
        await new Promise((r) => setTimeout(r, 50));
        for (const phone of ['admin', 'sam']) {
          const last = t.pushes.filter((p) => p.endpoint.endsWith(`/${phone}`) && p.msg.tag === tag).at(-1);
          assert.equal(last.msg.type, 'resolved', phone);
          assert.match(last.msg.body, text);
        }
      } finally {
        await t.close();
      }
    });
  }

  test('a check-in already on the phones is taken off when a newer dose replaces it', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: morphine })).data.id;
      await h.admin.post('/api/push/subscribe', sub('admin'));
      t.set(at(1, 8, 0));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).status, 200);
      t.set(at(1, 8, 31));
      await t.app.scheduler.tick(t.now());
      const tag = t.pushes.find((p) => p.msg.type === 'followup').msg.tag;
      t.set(at(1, 9, 5));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).status, 200);
      await new Promise((r) => setTimeout(r, 50));
      const last = t.pushes.filter((p) => p.msg.tag === tag).at(-1);
      assert.equal(last.msg.type, 'resolved');
      assert.match(last.msg.body, /newer dose/);
    } finally {
      await t.close();
    }
  });

  test('an older dose arriving late from an offline phone leaves the newest dose’s check-in open', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const often = { ...morphine, minIntervalMinutes: 10 };
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: often })).data.id;
      t.set(at(1, 9, 30));
      const newest = (await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).data.dose;
      t.set(at(1, 9, 35));
      const late = await h.admin.post('/api/doses', { medicineId: med, amount: 5, at: at(1, 9, 15), offline: true, atSource: 'manual' });
      assert.equal(late.status, 200, JSON.stringify(late.data));
      const open = t.app.db.all('SELECT dose_id FROM followups WHERE dismissed_at IS NULL AND done_at IS NULL');
      assert.deepEqual(open.map((f) => f.dose_id), [newest.id]);
    } finally {
      await t.close();
    }
  });

  test('a dose corrected to an earlier time than another gives its open check-in up to the newer one', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const often = { ...morphine, minIntervalMinutes: 10 };
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: often })).data.id;
      t.set(at(1, 9, 0));
      const first = (await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).data.dose;
      t.set(at(1, 9, 20));
      const second = (await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).data.dose;
      // The second one was really given at 8:40, before the first.
      assert.equal((await h.sam.patch(`/api/doses/${second.id}`, { at: at(1, 8, 40), reason: 'Given at 8:40 really' })).status, 200);
      const open = t.app.db.all('SELECT dose_id FROM followups WHERE dismissed_at IS NULL AND done_at IS NULL');
      assert.deepEqual(open.map((f) => f.dose_id), [first.id]);
    } finally {
      await t.close();
    }
  });

  test('removing the newer dose opens the older dose’s check-in again and rings it', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      await h.admin.post('/api/push/subscribe', sub('admin'));
      const often = { ...morphine, minIntervalMinutes: 10 };
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: often })).data.id;
      t.set(at(1, 9, 0));
      const first = (await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).data.dose;
      t.set(at(1, 9, 20));
      const second = (await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).data.dose;
      t.set(at(1, 9, 25));
      assert.equal((await h.sam.post(`/api/doses/${second.id}/delete`, { reason: 'Logged twice' })).status, 200);
      const open = t.app.db.all('SELECT id, dose_id FROM followups WHERE dismissed_at IS NULL AND done_at IS NULL');
      assert.deepEqual(open.map((f) => f.dose_id), [first.id]);
      t.set(at(1, 9, 31));
      await t.app.scheduler.tick(t.now());
      assert.ok(t.pushes.some((p) => p.msg.type === 'followup' && p.msg.tag === `followup:${open[0].id}`));
    } finally {
      await t.close();
    }
  });

  for (const [name, firstTo, expectDue] of [
    ['later than the newer dose', at(1, 9, 35), at(1, 10, 5)],
    ['earlier, then the newer dose is removed', at(1, 8, 50), at(1, 9, 20)],
  ]) {
    test(`a check-in that gave way moves with its dose when that dose is corrected ${name}`, async () => {
      const t = await startTestApp({ start: at(1, 7, 0) });
      try {
        const h = await household(t);
        const often = { ...morphine, minIntervalMinutes: 10 };
        const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: often })).data.id;
        t.set(at(1, 9, 0));
        const first = (await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).data.dose;
        t.set(at(1, 9, 20));
        const second = (await h.sam.post('/api/doses', { medicineId: med, amount: 5 })).data.dose;
        t.set(at(1, 9, 40));
        const fixed = await h.sam.patch(`/api/doses/${first.id}`, { at: firstTo, reason: 'Wrong time entered' });
        assert.equal(fixed.status, 200, JSON.stringify(fixed.data));
        if (firstTo < at(1, 9, 20)) assert.equal((await h.sam.post(`/api/doses/${second.id}/delete`, { reason: 'Logged twice' })).status, 200);
        const open = t.app.db.all('SELECT dose_id, due_at FROM followups WHERE dismissed_at IS NULL AND done_at IS NULL').map((f) => ({ ...f }));
        assert.deepEqual(open, [{ dose_id: first.id, due_at: expectDue }]);
      } finally {
        await t.close();
      }
    });
  }

  for (const partly of [false, true]) {
    test(`a care task changed while its reminder is on its way gets that reminder replaced${partly ? ' (one phone failed)' : ''}`, async () => {
      const t = await startTestApp({ start: at(1, 8, 0) });
      try {
        const h = await household(t);
        await h.admin.post('/api/push/subscribe', sub('admin'));
        await h.sam.post('/api/push/subscribe', sub('sam'));
        const schedule = { kind: 'interval', everyMinutes: 120, firstDueAt: at(1, 9, 0), endAt: null, anchor: 'lastDose' };
        const id = (await h.admin.post('/api/routines', { personId: h.person.id, label: 'Reposition', schedule })).data.id;
        t.set(at(1, 9, 0));
        assert.equal((await h.admin.post('/api/routine-events', { routineId: id, slotKey: 'after:start', status: 'done' })).status, 200);
        if (partly) t.setPushFailing('sam');
        let changedIt = false;
        t.hooks.onPush = async (s, msg) => {
          if (msg.type !== 'reminder' || changedIt) return;
          changedIt = true;
          assert.equal((await h.admin.patch(`/api/routines/${id}`, { schedule: { ...schedule, everyMinutes: 240 } })).status, 200);
        };
        t.set(at(1, 11, 0));
        await t.app.scheduler.tick(t.now());
        assert.ok(changedIt);
        await new Promise((r) => setTimeout(r, 50));
        const tag = t.pushes.find((p) => p.msg.type === 'reminder').msg.tag;
        const last = t.pushes.filter((p) => p.endpoint.endsWith('/admin') && p.msg.tag === tag).at(-1);
        assert.equal(last.msg.title, 'Schedule changed');
        // Sam's phone comes back: it isn't sent the old 11:00 reminder; both ring at 13:00.
        t.setPushFailing(false);
        const mark = t.pushes.length;
        for (let m = 1; m < 120; m += 10) { t.set(at(1, 11, 0) + m * MIN); await t.app.scheduler.tick(t.now()); }
        assert.ok(!t.pushes.slice(mark).some((p) => p.msg.type === 'reminder'), JSON.stringify(t.pushes.slice(mark).map((p) => [p.endpoint, p.msg.type, p.msg.title])));
        const mark13 = t.pushes.length;
        t.set(at(1, 13, 0));
        await t.app.scheduler.tick(t.now());
        assert.deepEqual(t.pushes.slice(mark13).filter((p) => p.msg.type === 'reminder' && p.msg.title === 'Due now').map((p) => p.endpoint.slice(p.endpoint.lastIndexOf('/') + 1)).sort(), ['admin', 'sam']);
      } finally {
        await t.close();
      }
    });
  }

  for (const [name, change, title] of [
    ['its interval is lengthened', (s) => ({ schedule: { ...s, everyMinutes: 180 } }), 'Schedule changed'],
    ['it is paused', () => ({ status: 'paused' }), 'Paused'],
  ]) {
    test(`a care task's reminder on the phones is replaced when ${name}`, async () => {
      const t = await startTestApp({ start: at(1, 9, 0) });
      try {
        const h = await household(t);
        await h.admin.post('/api/push/subscribe', sub('admin'));
        const schedule = { kind: 'interval', everyMinutes: 120, firstDueAt: at(1, 10, 0), endAt: null, anchor: 'lastDose' };
        const id = (await h.admin.post('/api/routines', { personId: h.person.id, label: 'Reposition', schedule })).data.id;
        t.set(at(1, 10, 0));
        assert.equal((await h.admin.post('/api/routine-events', { routineId: id, slotKey: 'after:start', status: 'done' })).status, 200);
        t.set(at(1, 12, 0));
        await t.app.scheduler.tick(t.now());
        const reminder = t.pushes.find((p) => p.msg.type === 'reminder');
        assert.ok(reminder, 'rang at noon');
        t.advance(MIN);
        assert.equal((await h.admin.patch(`/api/routines/${id}`, change(schedule))).status, 200);
        await new Promise((r) => setTimeout(r, 50));
        const last = t.pushes.filter((p) => p.msg.tag === reminder.msg.tag).at(-1);
        assert.equal(last.msg.type, 'resolved');
        assert.equal(last.msg.title, title);
        if (title === 'Schedule changed') {
          // Due again at 13:00 (three hours after 10:00): it rings then.
          t.set(at(1, 13, 0));
          await t.app.scheduler.tick(t.now());
          const after = t.pushes.filter((p) => p.msg.tag === reminder.msg.tag).at(-1);
          assert.equal(after.msg.type, 'reminder');
          assert.equal(after.msg.title, 'Due now');
        }
      } finally {
        await t.close();
      }
    });
  }

  for (const what of ['new instructions', 'a rescheduled care task']) {
    test(`${what} while a reminder goes to the others after the on-shift phone expired: they get the replacement`, async () => {
      const t = await startTestApp({ start: at(1, 7, 0) });
      try {
        const h = await household(t);
        let change;
        if (what === 'new instructions') {
          const order = (amount) => ({ type: 'scheduled', unit: 'mg', doseAmount: amount, schedule: daily8.schedule });
          const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine ER', order: order(30) })).data.id;
          change = () => h.admin.post(`/api/medicines/${med}/orders`, { order: order(20), changeNote: 'Nurse lowered it' });
        } else {
          const schedule = { kind: 'interval', everyMinutes: 240, firstDueAt: at(1, 8, 0), endAt: null, anchor: 'lastDose' };
          const id = (await h.admin.post('/api/routines', { personId: h.person.id, label: 'Reposition', schedule })).data.id;
          change = () => h.admin.patch(`/api/routines/${id}`, { schedule: { ...schedule, firstDueAt: at(1, 12, 0) } });
        }
        await withLee(t, h);
        expireSamsPhone(t);
        let changedIt = false;
        t.hooks.onPush = async (s, msg) => {
          if (changedIt || msg.type !== 'reminder' || !s.endpoint.endsWith('/lee')) return;
          changedIt = true;
          const r = await change();
          if (r.status !== 200) throw new Error(JSON.stringify(r.data));
        };
        t.set(at(1, 8, 0));
        await t.app.scheduler.tick(t.now());
        assert.ok(changedIt, 'went to Lee');
        await new Promise((r) => setTimeout(r, 50));
        const tag = t.pushes.find((p) => p.msg.type === 'reminder').msg.tag;
        for (const phone of ['admin', 'lee']) {
          const mine = t.pushes.filter((p) => p.endpoint.endsWith(`/${phone}`) && p.msg.tag === tag);
          assert.equal(mine.at(-1).msg.type, 'resolved', `${phone}: ${JSON.stringify(mine.map((p) => [p.msg.type, p.msg.title]))}`);
        }
      } finally {
        await t.close();
      }
    });
  }

  test('a reading taken before an interval task came due can’t complete it after someone else did', async () => {
    const t = await startTestApp({ start: at(1, 6, 0) });
    try {
      const h = await household(t);
      const schedule = { kind: 'interval', everyMinutes: 240, firstDueAt: at(1, 9, 0), endAt: null, anchor: 'lastDose' };
      const routine = (await h.admin.post('/api/routines', { personId: h.person.id, label: 'Temperature', readingType: 'temperature', schedule })).data.id;
      t.set(at(1, 9, 5));
      const early = { personId: h.person.id, type: 'temperature', value: 37.0, at: at(1, 7, 0), routineId: routine, slotKey: 'after:start' };
      assert.equal((await h.sam.post('/api/readings', early)).status, 400);
      assert.equal((await h.admin.post('/api/routine-events', { routineId: routine, slotKey: 'after:start', status: 'done' })).status, 200);
      const late = await h.sam.post('/api/readings', early);
      assert.equal(late.status, 400, JSON.stringify(late.data));
    } finally {
      await t.close();
    }
  });

  test('two readings for one task: removing the first leaves the task done by the second', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const routine = (await h.admin.post('/api/routines', { personId: h.person.id, label: 'Temperature', readingType: 'temperature', schedule: temp })).data.id;
      t.set(at(1, 9, 5));
      const slot = { routineId: routine, slotKey: '2026-06-01T09:00' };
      const first = (await h.sam.post('/api/readings', { personId: h.person.id, type: 'temperature', value: 39.9, ...slot })).data.id;
      assert.equal((await h.admin.post('/api/readings', { personId: h.person.id, type: 'temperature', value: 37.1, ...slot })).status, 200);
      assert.equal((await h.sam.post(`/api/readings/${first}/delete`, {})).status, 200);
      const item = computeToday(await stateOf(h), t.now()).routines.find((x) => x.id === `${routine}|2026-06-01T09:00`);
      assert.equal(item?.state, 'done');
    } finally {
      await t.close();
    }
  });
});

describe('a malformed request', () => {
  test('gets a 400 and the server keeps answering', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const port = new URL(t.base).port;
      const raw = await new Promise((resolve, reject) => {
        const sock = connect(Number(port), '127.0.0.1', () => sock.write('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
        let out = '';
        sock.on('data', (c) => { out += c; });
        sock.on('end', () => resolve(out));
        sock.on('error', reject);
      });
      assert.match(raw, /^HTTP\/1\.1 400/);
      const after = await fetch(`${t.base}/api/config`);
      assert.equal(after.status, 200);
    } finally {
      await t.close();
    }
  });
});

describe('old entries a long schedule depends on', () => {
  const day = (n, hh = 8, mm = 0) => at(1, hh, mm) + n * DAY;
  test('a skip that left the recent window still moves "every 10 days after the last dose"', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Fentanyl patch', order: afterLast(10 * 24 * 60, day(0)) })).data.id;
      t.set(day(0, 8, 5));
      let open = occsOf(computeToday(await stateOf(h), t.now()), med).find((o) => o.state === 'due' || o.state === 'overdue');
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, slotKey: open.key, amount: 5 })).status, 200);
      t.set(day(10, 8, 10));
      open = occsOf(computeToday(await stateOf(h), t.now()), med).find((o) => o.state === 'due' || o.state === 'overdue');
      assert.ok(open, 'day 10 is due');
      const skip = await h.sam.post('/api/doses', { medicineId: med, slotKey: open.key, status: 'skipped', note: 'Skin too irritated' });
      assert.equal(skip.status, 200, JSON.stringify(skip.data));
      t.set(day(19, 9, 0));
      const occs = occsOf(computeToday(await stateOf(h), t.now()), med);
      assert.ok(!occs.some((o) => o.state === 'missed' || o.state === 'overdue'), JSON.stringify(occs.map((o) => [new Date(o.at).toISOString(), o.state])));
    } finally {
      await t.close();
    }
  });

  test('a dose entered for an old time is checked against a 14-day gap either side', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Zoledronic acid', order: { type: 'prn', unit: 'mg', doseAmount: 4, minIntervalMinutes: 14 * 24 * 60 } })).data.id;
      t.set(day(0));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 4 })).status, 200);
      t.set(day(32));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 4 })).status, 200);
      t.set(day(34));
      const old = await h.admin.post('/api/doses', { medicineId: med, amount: 4, at: day(10) });
      assert.equal(old.status, 409, JSON.stringify(old.data));
    } finally {
      await t.close();
    }
  });
});

describe('the pickup list follows the stock', () => {
  test('a count below the warning level adds the medicine; a partial refill keeps it; a full one ticks it off', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8, stockQty: 10, stockLow: 5 })).data.id;
      const openRows = () => t.app.db.all('SELECT * FROM pickup_items WHERE medicine_id = ? AND done_at IS NULL', med);
      assert.equal(openRows().length, 0);
      assert.equal((await h.sam.post('/api/stock', { medicineId: med, kind: 'count', qty: 2 })).status, 200);
      assert.equal(openRows().length, 1, 'counted 2 of a warning level of 5');
      const tick = await h.sam.patch(`/api/pickup/${openRows()[0].id}`, { done: true });
      assert.equal(tick.status, 409, 'can’t be ticked off while still low');
      assert.equal(openRows().length, 1);
      assert.equal((await h.sam.post('/api/stock', { medicineId: med, kind: 'refill', qty: 2 })).status, 200);
      assert.equal(openRows().length, 1, 'still 4: stays on the list');
      assert.equal((await h.sam.post('/api/stock', { medicineId: med, kind: 'refill', qty: 30 })).status, 200);
      assert.equal(openRows().length, 0);
      // A medicine added already low is on the list at once.
      const low = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lactulose', order: daily8, stockQty: 1, stockLow: 3 })).data.id;
      assert.ok(t.app.db.get('SELECT 1 FROM pickup_items WHERE medicine_id = ? AND done_at IS NULL', low));
    } finally {
      await t.close();
    }
  });
});

describe('correcting a dose kept under an older strength', () => {
  test('the corrected amount counts at the strength it was given in', async () => {
    const t = await startTestApp({ start: at(1, 8, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Oxycodone solution', order: { type: 'prn', unit: 'mL', strengthAmount: 20, strengthUnit: 'mg', doseAmount: 0.5, minIntervalMinutes: 30 } })).data.id;
      const oldOrder = (await stateOf(h)).medicines.find((m) => m.id === med).orders.at(-1).id;
      t.advance(10 * MIN);
      assert.equal((await h.admin.post(`/api/medicines/${med}/orders`, { order: { type: 'prn', unit: 'mL', strengthAmount: 10, strengthUnit: 'mg', doseAmount: 1, minIntervalMinutes: 30, maxAmount24h: 3 }, changeNote: 'Nurse: 10 mg/mL now' })).status, 200);
      // A phone that was offline gives 0.5 mL of the old 20 mg/mL bottle (1 mL of the new one).
      t.advance(5 * MIN);
      const off = await h.sam.post('/api/doses', { id: 'offline-old-strength', medicineId: med, amount: 0.5, at: t.now() - MIN, offline: true, deviceAt: t.now() - MIN, orderId: oldOrder });
      assert.equal(off.status, 200, JSON.stringify(off.data));
      for (let i = 1; i <= 2; i++) {
        t.advance(HOUR);
        const r = await h.sam.post('/api/doses', { medicineId: med, amount: 1 });
        assert.equal(r.status, 200, `dose ${i}: ${JSON.stringify(r.data)}`);
      }
      // Corrected to 1 mL of 20 mg/mL: that is 2 mL of the new bottle, so 2 + 1 + 1 = 4 mL is over 3.
      t.advance(10 * MIN);
      const fix = await h.admin.patch(`/api/doses/offline-old-strength`, { amount: 1, reason: 'It was a full 1 mL' });
      const issues = fix.status === 200 ? fix.data.issues || [] : fix.data.issues || [];
      assert.ok(issues.some((i) => i.code === 'prnMaxAmount'), `${fix.status} ${JSON.stringify(fix.data)}`);
      if (fix.status === 200) assert.equal(fix.data.conflict, true);
    } finally {
      await t.close();
    }
  });
});

describe('the nurse report keeps old missed doses', () => {
  test('a later dose doesn’t erase an "after the last dose" time missed in an older range', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Patch', order: afterLast(96 * 60, at(1, 8, 0), { unit: 'patch', doseAmount: 1 }), effectiveFrom: at(1, 0, 0) })).data.id;
      t.set(at(1, 8, 0));
      const key = occsOf(computeToday(await stateOf(h), t.now()), med)[0].key;
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, slotKey: key, amount: 1 })).status, 200);
      t.set(at(6, 12, 0));
      const report = async () => (await h.admin.get(`/report?personId=${h.person.id}&from=2026-06-05&to=2026-06-05`)).data;
      assert.match(await report(), /8:00\s*AM not recorded/);
      t.set(at(9, 9, 0));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 1, overrideReason: 'Nurse said OK' })).status, 200);
      assert.match(await report(), /8:00\s*AM not recorded/, 'still there after a later dose');
    } finally {
      await t.close();
    }
  });
});
