// Council round 10: daily limits across a change of strength or unit (converted through the
// strength), one live entry across a chain of unit switches, a dose given early just before a switch,
// the report and Today around a switch, doses that fell while care was paused, per-phone reminder
// retries, re-registered phones and queued messages after a privacy change.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, household } from './helpers.js';
import { zonedToUtc } from '../src/shared/time.js';
import { computeToday } from '../src/shared/engine.js';

const MIN = 60000;
const HOUR = 60 * MIN;
const LA = 'America/Los_Angeles';
const at = (d, hh, mm) => zonedToUtc({ y: 2026, m: 6, d, hh, mm }, LA);
const daily8 = { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['08:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } };
const switchTo = (h, id, order, extra = {}) => h.admin.post(`/api/medicines/${id}/replace`, { order, changeNote: 'Pharmacy changed it', numbersChecked: true, ...extra });
const stateOf = async (h) => (await h.admin.get('/api/state')).data;
const sub = (name) => ({ subscription: { endpoint: `https://push.example/${name}`, keys: { p256dh: 'k', auth: 'a' } } });

describe('daily limits across a change of strength', () => {
  test('a stronger bottle’s doses count at their strength under a weaker one (same unit)', async () => {
    const t = await startTestApp({ start: at(1, 8, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine solution', order: { type: 'prn', unit: 'mL', strengthAmount: 20, strengthUnit: 'mg', doseAmount: 1.5, minIntervalMinutes: 60 } })).data.id;
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 1.5 })).status, 200); // 30 mg
      t.advance(10 * MIN);
      assert.equal((await h.admin.post(`/api/medicines/${med}/orders`, { order: { type: 'prn', unit: 'mL', strengthAmount: 2, strengthUnit: 'mg', doseAmount: 5, minIntervalMinutes: 60, maxAmount24h: 30 }, changeNote: 'Nurse: 2 mg/mL solution now' })).status, 200);
      // The 1.5 mL of 20 mg/mL is 15 mL of the new 2 mg/mL: 15 + 5 + 5 + 5 = 30 mL fits, a fourth doesn't.
      for (let i = 1; i <= 3; i++) {
        t.set(at(1, 8, 0) + i * HOUR);
        const r = await h.sam.post('/api/doses', { medicineId: med, amount: 5 });
        assert.equal(r.status, 200, `dose ${i}: ${JSON.stringify(r.data)}`);
      }
      t.set(at(1, 12, 0));
      const card = computeToday(await stateOf(h), t.now()).prn.find((p) => p.med.id === med);
      assert.equal(card.allowedNow, false);
      const fourth = await h.sam.post('/api/doses', { medicineId: med, amount: 5 });
      assert.equal(fourth.status, 409);
      assert.ok(fourth.data.issues.some((i) => i.code === 'prnMaxAmount'), JSON.stringify(fourth.data.issues));
    } finally {
      await t.close();
    }
  });

  test('tablets switched to a liquid convert through mg instead of blocking every dose', async () => {
    const t = await startTestApp({ start: at(2, 8, 0) });
    try {
      const h = await household(t);
      const tabs = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: { type: 'prn', unit: 'tablet', strengthAmount: 15, strengthUnit: 'mg', doseAmount: 1, minIntervalMinutes: 60 } })).data.id;
      assert.equal((await h.sam.post('/api/doses', { medicineId: tabs, amount: 1 })).status, 200); // 15 mg = 0.75 mL of 20 mg/mL
      t.advance(10 * MIN);
      const liquid = (await switchTo(h, tabs, { type: 'prn', unit: 'mL', strengthAmount: 20, strengthUnit: 'mg', doseAmount: 1, minIntervalMinutes: 60, maxAmount24h: 3 })).data.id;
      t.set(at(2, 9, 30));
      const a = await h.sam.post('/api/doses', { medicineId: liquid, amount: 1 });
      assert.equal(a.status, 200, JSON.stringify(a.data));
      t.set(at(2, 11, 0));
      const b = await h.sam.post('/api/doses', { medicineId: liquid, amount: 1 });
      assert.equal(b.status, 200, `0.75 + 1 + 1 = 2.75 mL fits in 3: ${JSON.stringify(b.data)}`);
      t.set(at(2, 12, 30));
      const c = await h.sam.post('/api/doses', { medicineId: liquid, amount: 1 });
      assert.equal(c.status, 409);
      assert.ok(c.data.issues.some((i) => i.code === 'prnMaxAmount') && !c.data.issues.some((i) => i.code === 'mixedUnits'), JSON.stringify(c.data.issues));
    } finally {
      await t.close();
    }
  });
});

describe('a chain of unit switches', () => {
  test('only one entry can be live: restarting the old one, then the new one, is refused', async () => {
    const t = await startTestApp({ start: at(3, 9, 0) });
    try {
      const h = await household(t);
      const tabs = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Haloperidol', order: { type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 60 } })).data.id;
      const liquid = (await switchTo(h, tabs, { type: 'prn', unit: 'mL', doseAmount: 0.5, minIntervalMinutes: 60 })).data.id;
      assert.equal((await h.admin.patch(`/api/medicines/${liquid}`, { status: 'discontinued', reason: 'Back to tablets' })).status, 200);
      assert.equal((await h.admin.patch(`/api/medicines/${tabs}`, { status: 'active', reason: 'Back to tablets' })).status, 200, 'the only live one now');
      const both = await h.admin.patch(`/api/medicines/${liquid}`, { status: 'active', reason: 'Liquid again' });
      assert.equal(both.status, 400);
    } finally {
      await t.close();
    }
  });
});

describe('a dose given early just before a switch', () => {
  test('is recorded for its dose time, and the new entry counts it', async () => {
    const t = await startTestApp({ start: at(4, 6, 0) });
    try {
      const h = await household(t);
      const old = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna syrup', order: { ...daily8, unit: 'mL', doseAmount: 5 } })).data.id;
      t.set(at(4, 7, 35));
      const c = await h.sam.post('/api/claims', { medicineId: old, slotKey: '2026-06-04T08:00', id: 'sam-early-claim' });
      assert.ok(c.data.claim);
      t.set(at(4, 7, 50));
      const next = (await switchTo(h, old, { ...daily8, doseAmount: 1 })).data.id;
      t.set(at(4, 7, 52));
      const d = await h.sam.post('/api/doses', { medicineId: old, slotKey: '2026-06-04T08:00', amount: 5, claimId: 'sam-early-claim', at: at(4, 7, 36), overrideReason: 'Correcting the record. Gave the syrup at 7:36' });
      assert.equal(d.status, 200, JSON.stringify(d.data));
      assert.equal(t.app.db.get("SELECT slot_key FROM doses WHERE claim_id = 'sam-early-claim' OR (medicine_id = ? AND slot_key IS NOT NULL)", old).slot_key, '2026-06-04T08:00');
      t.set(at(4, 8, 30));
      const list = computeToday(await stateOf(h), t.now()).scheduled.filter((o) => o.med.id === next && o.at === at(4, 8, 0));
      assert.ok(list.every((o) => o.state === 'done'), JSON.stringify(list.map((o) => o.state)));
      const report = await h.admin.get(`/report?personId=${h.person.id}&from=2026-06-04&to=2026-06-04`);
      assert.ok(!/8:00\s*AM not recorded/.test(report.raw ?? report.data), 'the report doesn’t call 8:00 not recorded');
    } finally {
      await t.close();
    }
  });

  test('a time missed before the switch still shows as “Missed?” on Today and in the report', async () => {
    const t = await startTestApp({ start: at(5, 6, 0) });
    try {
      const h = await household(t);
      const old = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna syrup', order: { ...daily8, unit: 'mL', doseAmount: 5 } })).data.id;
      t.set(at(5, 12, 0)); // nobody recorded 8:00
      assert.equal((await switchTo(h, old, { ...daily8, doseAmount: 1 })).status, 200);
      t.set(at(5, 12, 5));
      const missed = computeToday(await stateOf(h), t.now()).scheduled.find((o) => o.med.id === old && o.at === at(5, 8, 0));
      assert.equal(missed?.state, 'missed');
      const report = await h.admin.get(`/report?personId=${h.person.id}&from=2026-06-05&to=2026-06-05`);
      assert.match(report.raw ?? report.data, /not recorded/);
    } finally {
      await t.close();
    }
  });
});

describe('care paused for a hospital stay', () => {
  test('a dose time that fell in the pause doesn’t come due when care resumes', async () => {
    const t = await startTestApp({ start: at(6, 6, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: daily8 })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(6, 7, 0));
      assert.equal((await h.admin.patch(`/api/people/${h.person.id}`, { status: 'paused' })).status, 200);
      t.set(at(6, 8, 10));
      assert.equal((await h.admin.patch(`/api/people/${h.person.id}`, { status: 'active' })).status, 200);
      t.set(at(6, 8, 12));
      const eight = computeToday(await stateOf(h), t.now()).scheduled.find((o) => o.med.id === med && o.at === at(6, 8, 0));
      assert.equal(eight?.state, 'held');
      t.pushes.length = 0;
      await t.app.scheduler.tick(t.now());
      assert.ok(!t.pushes.some((p) => p.msg.type === 'reminder'), 'nothing rings for it');
    } finally {
      await t.close();
    }
  });
});

describe('reminders by phone', () => {
  test('a failed phone is retried even when the same person’s tablet got it', async () => {
    const t = await startTestApp({ start: at(7, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: daily8 })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam-tablet'));
      await h.sam.post('/api/push/subscribe', sub('sam-phone'));
      await h.sam.post('/api/shifts/start');
      t.set(at(7, 8, 1));
      t.setPushFailing('sam-phone');
      await t.app.scheduler.tick(t.now());
      const occ = `${med}|2026-06-07T08:00`;
      assert.ok(t.pushes.some((p) => p.endpoint.includes('sam-tablet') && p.msg.occurrenceId === occ));
      t.setPushFailing(false);
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.ok(t.pushes.some((p) => p.endpoint.includes('sam-phone') && p.msg.occurrenceId === occ), 'the phone got it on the retry');
    } finally {
      await t.close();
    }
  });

  test('a phone registering again keeps its id', async () => {
    const t = await startTestApp({ start: at(7, 7, 0) });
    try {
      const h = await household(t);
      await h.sam.post('/api/push/subscribe', sub('sam'));
      const first = t.app.db.get("SELECT id FROM push_subscriptions WHERE endpoint = 'https://push.example/sam'").id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      assert.equal(t.app.db.get("SELECT id FROM push_subscriptions WHERE endpoint = 'https://push.example/sam'").id, first);
    } finally {
      await t.close();
    }
  });

  test('a queued “done” written before “Nothing personal” was chosen goes out without names', async () => {
    const t = await startTestApp({ start: at(8, 7, 0) });
    try {
      const h = await household(t);
      await h.admin.patch('/api/household', { settings: { lockScreen: 'full' } });
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: daily8 })).data.id;
      await h.sam.post('/api/push/subscribe', sub('sam'));
      await h.sam.post('/api/shifts/start');
      t.set(at(8, 8, 1));
      await t.app.scheduler.tick(t.now());
      t.setPushFailing('sam');
      assert.equal((await h.admin.post('/api/doses', { medicineId: med, slotKey: '2026-06-08T08:00', amount: 1 })).status, 200);
      for (let i = 0; i < 50 && !t.app.db.get("SELECT 1 FROM pending_pushes WHERE subs != '[]'"); i++) await new Promise((r) => setTimeout(r, 20));
      await h.admin.patch('/api/household', { settings: { lockScreen: 'none' } });
      t.setPushFailing(false);
      t.pushes.length = 0;
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      const done = t.pushes.find((p) => p.msg.type === 'resolved');
      assert.ok(done, 'sent');
      assert.ok(!/Ana|Lorazepam|Mom/.test(JSON.stringify(done.msg)), JSON.stringify(done.msg));
    } finally {
      await t.close();
    }
  });
});
