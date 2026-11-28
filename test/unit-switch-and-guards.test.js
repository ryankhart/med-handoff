// Council round 9: a medicine switched to another unit keeps the old one's timing (next dose time,
// a dose time already given, someone mid-give, daily limits), can't be restarted twice over; old
// dose corrections see the doses around them; small doses need a reason; a reminder re-sent to a
// phone while the dose was being recorded is replaced by "Done"; "Nothing personal" hides names.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, household } from './helpers.js';
import { zonedToUtc } from '../src/shared/time.js';
import { computeToday, checkDose } from '../src/shared/engine.js';

const MIN = 60000;
const LA = 'America/Los_Angeles';
const at = (d, hh, mm) => zonedToUtc({ y: 2026, m: 6, d, hh, mm }, LA);
const daily8 = { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['08:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } };
const switchTo = (h, id, order, extra = {}) => h.admin.post(`/api/medicines/${id}/replace`, { order, changeNote: 'Pharmacy changed it', numbersChecked: true, ...extra });
const stateOf = async (h) => (await h.admin.get('/api/state')).data;
const show = (list) => JSON.stringify(list.map((o) => [o.key, o.state, new Date(o.at).toISOString()]));

describe('a medicine switched to another unit', () => {
  test('"every 4 h after the last dose" counts from the old one’s dose', async () => {
    const t = await startTestApp({ start: at(2, 3, 0) });
    try {
      const h = await household(t);
      const old = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Haloperidol', order: { type: 'scheduled', unit: 'mL', doseAmount: 0.5, schedule: { kind: 'interval', everyMinutes: 240, firstDueAt: at(2, 3, 30), endAt: null, anchor: 'lastDose' } } })).data.id;
      t.set(at(2, 3, 30));
      const first = computeToday(await stateOf(h), t.now()).scheduled.find((o) => o.med.id === old);
      assert.equal((await h.sam.post('/api/doses', { medicineId: old, slotKey: first.key, amount: 0.5 })).status, 200);
      t.set(at(2, 4, 55));
      const r = await switchTo(h, old, { type: 'scheduled', unit: 'mg', doseAmount: 1, schedule: { kind: 'interval', everyMinutes: 240, firstDueAt: null, endAt: null, anchor: 'lastDose' } });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      t.set(at(2, 5, 0));
      const list = computeToday(await stateOf(h), t.now()).scheduled.filter((o) => o.med.id === r.data.id);
      assert.ok(list.length > 0 && list.every((o) => o.state === 'upcoming'), show(list));
      assert.ok(Math.abs(list[0].at - at(2, 7, 30)) < MIN, `next at 7:30, 4 h after the 3:30 dose: ${show(list)}`);
    } finally {
      await t.close();
    }
  });

  test('a dose time the old one already gave stays done, and can’t be given again', async () => {
    const t = await startTestApp({ start: at(3, 6, 0) });
    try {
      const h = await household(t);
      const liquid = { type: 'scheduled', unit: 'mL', doseAmount: 5, schedule: daily8.schedule };
      const old = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna syrup', order: liquid })).data.id;
      t.set(at(3, 7, 35)); // given early, for 8:00
      const d = await h.sam.post('/api/doses', { medicineId: old, slotKey: '2026-06-03T08:00', amount: 5, overrideReason: 'Nurse said OK' });
      assert.equal(d.status, 200, JSON.stringify(d.data));
      t.set(at(3, 7, 50));
      const r = await switchTo(h, old, { ...daily8, unit: 'tablet', doseAmount: 1 });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      t.set(at(3, 8, 40));
      const list = computeToday(await stateOf(h), t.now()).scheduled.filter((o) => o.med.id === r.data.id);
      const eight = list.find((o) => o.at === at(3, 8, 0));
      assert.ok(!eight || eight.state === 'done', show(list));
      const again = await h.sam.post('/api/doses', { medicineId: r.data.id, slotKey: '2026-06-03T08:00', amount: 1 });
      assert.notEqual(again.status, 200);
    } finally {
      await t.close();
    }
  });

  test('someone mid-give on the old one shows on the new one; their own save on the old one needs a reason', async () => {
    const t = await startTestApp({ start: at(4, 9, 0) });
    try {
      const h = await household(t);
      const old = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine oral solution', order: { type: 'prn', unit: 'mL', doseAmount: 0.5, minIntervalMinutes: 60 } })).data.id;
      const c = await h.sam.post('/api/claims', { medicineId: old, id: 'sam-old-claim-1' });
      assert.ok(c.data.claim);
      t.advance(MIN); // the switch comes a minute after Sam started
      const r = await switchTo(h, old, { type: 'prn', unit: 'mg', doseAmount: 10, minIntervalMinutes: 60 });
      assert.equal(r.status, 200);
      const ana = await h.admin.post('/api/claims', { medicineId: r.data.id });
      assert.ok(ana.data.heldBy, 'Sam is shown as giving it');
      assert.equal(ana.data.claim, null);
      const st = await stateOf(h);
      const issues = checkDose({ state: st, medicineId: r.data.id, status: 'given', amount: 10, at: t.now(), now: t.now(), memberId: h.members.find((m) => m.name === 'Ana').id });
      assert.ok(issues.some((i) => i.code === 'claimedByOther'), JSON.stringify(issues));
      const plain = await h.sam.post('/api/doses', { medicineId: old, amount: 0.5, claimId: 'sam-old-claim-1' });
      assert.equal(plain.status, 409, 'needs a reason');
      const ok = await h.sam.post('/api/doses', { medicineId: old, amount: 0.5, claimId: 'sam-old-claim-1', overrideReason: 'Correcting the record. Gave the liquid before the switch' });
      assert.equal(ok.status, 200, JSON.stringify(ok.data));
      const other = await h.admin.post('/api/doses', { medicineId: old, amount: 0.5, overrideReason: 'Nurse said OK' });
      assert.equal(other.status, 409, 'anyone else records it on the new one');
    } finally {
      await t.close();
    }
  });

  test('the daily limit adds the old doses through the strength instead of blocking every dose', async () => {
    const t = await startTestApp({ start: at(5, 9, 0) });
    try {
      const h = await household(t);
      const old = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Oxycodone solution', order: { type: 'prn', unit: 'mL', strengthAmount: 20, strengthUnit: 'mg', doseAmount: 0.5, minIntervalMinutes: 60, maxAmount24h: 2 } })).data.id;
      assert.equal((await h.sam.post('/api/doses', { medicineId: old, amount: 0.5 })).status, 200); // 10 mg
      const r = await switchTo(h, old, { type: 'prn', unit: 'mg', doseAmount: 10, minIntervalMinutes: 60, maxAmount24h: 25 });
      assert.equal(r.status, 200);
      t.set(at(5, 10, 30));
      const first = await h.sam.post('/api/doses', { medicineId: r.data.id, amount: 10 });
      assert.equal(first.status, 200, `10 + 10 mg is within 25 mg: ${JSON.stringify(first.data)}`);
      t.set(at(5, 12, 0));
      const second = await h.sam.post('/api/doses', { medicineId: r.data.id, amount: 10 });
      assert.equal(second.status, 409);
      assert.ok(second.data.issues.some((i) => i.code === 'prnMaxAmount'), JSON.stringify(second.data.issues));
      assert.ok(!second.data.issues.some((i) => i.code === 'mixedUnits'));
    } finally {
      await t.close();
    }
  });

  test('switched twice, the first one can’t be restarted next to the newest', async () => {
    const t = await startTestApp({ start: at(6, 9, 0) });
    try {
      const h = await household(t);
      const tabs = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Haloperidol', order: { type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 60 }, stockQty: 10 })).data.id;
      const liquid = (await switchTo(h, tabs, { type: 'prn', unit: 'mL', doseAmount: 0.5, minIntervalMinutes: 60 }, { stockQty: 30 })).data.id;
      assert.equal(t.app.db.get('SELECT stock_qty FROM medicines WHERE id = ?', liquid).stock_qty, 30, 'starting count in mL');
      const mg = (await switchTo(h, liquid, { type: 'prn', unit: 'mg', doseAmount: 1, minIntervalMinutes: 60 })).data.id;
      assert.ok(mg);
      const restart = await h.admin.patch(`/api/medicines/${tabs}`, { status: 'active', reason: 'Back to tablets' });
      assert.equal(restart.status, 400);
      assert.match(restart.data.error, /Haloperidol/);
    } finally {
      await t.close();
    }
  });
});

describe('correcting an old dose', () => {
  test('is checked against the doses around its time, not only the last eight days', async () => {
    const t = await startTestApp({ start: at(1, 8, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: { type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 240 } })).data.id;
      t.set(at(1, 9, 0));
      assert.equal((await h.admin.post('/api/doses', { medicineId: med, amount: 1 })).status, 200);
      t.set(at(1, 15, 0));
      assert.equal((await h.admin.post('/api/doses', { id: 'old-dose-later', medicineId: med, amount: 1 })).status, 200);
      t.set(at(11, 12, 0)); // ten days later an admin corrects the 3 pm one to 9:10
      const e = await h.admin.patch('/api/doses/old-dose-later', { amount: 1, at: at(1, 9, 10), reason: 'Paper log says 9:10' });
      assert.equal(e.status, 200, JSON.stringify(e.data));
      assert.equal(t.app.db.get("SELECT conflict FROM doses WHERE id = 'old-dose-later'").conflict, 1, 'flagged: 10 minutes after another dose');
    } finally {
      await t.close();
    }
  });
});

describe('a dose below the usual range', () => {
  test('needs a reason, like one above it', async () => {
    const t = await startTestApp({ start: at(1, 9, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine oral solution', order: { type: 'prn', unit: 'mL', doseMin: 0.25, doseMax: 0.5, minIntervalMinutes: 60 } })).data.id;
      const slip = await h.sam.post('/api/doses', { medicineId: med, amount: 0.05 });
      assert.equal(slip.status, 409);
      assert.ok(slip.data.issues.some((i) => i.code === 'belowRange' && i.severity === 'block'));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 0.05, overrideReason: 'Nurse said OK. Only a small dose tonight' })).status, 200);
    } finally {
      await t.close();
    }
  });
});

describe('a reminder re-sent while the dose was being recorded', () => {
  test('is replaced by “Done” on the phone it just reached', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: daily8 })).data.id;
      await h.admin.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/ana', keys: { p256dh: 'k', auth: 'a' } } });
      await h.sam.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sam', keys: { p256dh: 'k', auth: 'a' } } });
      await h.admin.post('/api/shifts/start');
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 1));
      t.setPushFailing('sam');
      await t.app.scheduler.tick(t.now());
      const occ = `${med}|2026-06-01T08:00`;
      assert.ok(t.pushes.some((p) => p.endpoint.includes('ana') && p.msg.occurrenceId === occ), 'Ana got it');
      t.setPushFailing(false);
      t.pushes.length = 0;
      // While the retry to Sam is on its way, Ana records the dose.
      t.hooks.onPush = async (sub, msg) => {
        if (sub.endpoint.includes('sam') && msg.type === 'reminder') {
          t.hooks.onPush = null;
          await h.admin.post('/api/doses', { medicineId: med, slotKey: '2026-06-01T08:00', amount: 1 });
        }
      };
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      for (let i = 0; i < 50 && !t.pushes.some((p) => p.endpoint.includes('sam') && p.msg.type === 'resolved'); i++) await new Promise((r) => setTimeout(r, 20));
      assert.ok(t.pushes.some((p) => p.endpoint.includes('sam') && p.msg.type === 'reminder'), 'the retry reached Sam');
      assert.ok(t.pushes.some((p) => p.endpoint.includes('sam') && p.msg.type === 'resolved' && p.msg.tag === occ), 'and then “Done” replaced it');
    } finally {
      await t.close();
    }
  });
});

describe('“Nothing personal” on the lock screen', () => {
  test('“Done” and Snooze messages don’t name who recorded the dose', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      await h.admin.patch('/api/household', { settings: { lockScreen: 'none' } });
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: daily8 })).data.id;
      await h.sam.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sam', keys: { p256dh: 'k', auth: 'a' } } });
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 1));
      await t.app.scheduler.tick(t.now());
      assert.equal((await h.admin.post('/api/doses', { medicineId: med, slotKey: '2026-06-01T08:00', amount: 1 })).status, 200);
      for (let i = 0; i < 50 && !t.pushes.some((p) => p.msg.type === 'resolved'); i++) await new Promise((r) => setTimeout(r, 20));
      const done = t.pushes.find((p) => p.msg.type === 'resolved');
      assert.ok(done && !/Ana|Lorazepam|Mom/.test(JSON.stringify(done.msg)), JSON.stringify(done?.msg));
      const s = await h.sam.post('/api/snooze', { occurrenceId: `${med}|2026-06-01T08:00` });
      assert.equal(s.data.resolved, true);
      assert.ok(!/Ana/.test(s.data.text), s.data.text);
    } finally {
      await t.close();
    }
  });
});
