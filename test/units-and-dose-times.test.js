// Units and dose times (council round 5): readings charted in one unit when caregivers use °F and
// °C, a dose recorded offline under instructions that have since changed unit, the 24-hour total
// when doses are in two units, a dose time far from the time it was entered on, and an "after the
// last dose" medicine resuming after a hold.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, household } from './helpers.js';
import { zonedToUtc } from '../src/shared/time.js';
import { computeToday } from '../src/shared/engine.js';
import { convertUnit, chartPoints } from '../src/shared/units.js';

const MIN = 60000;
const LA = 'America/Los_Angeles';
const at = (d, hh, mm) => zonedToUtc({ y: 2026, m: 6, d, hh, mm }, LA);
const daily8 = { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['08:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } };

describe('reading charts in one unit', () => {
  test('°F and °C, lb and kg, mg/dL and mmol/L convert; other pairs do not', () => {
    assert.ok(Math.abs(convertUnit(99.8, '°F', '°C') - 37.667) < 0.01);
    assert.ok(Math.abs(convertUnit(37.7, '°C', '°F') - 99.86) < 0.01);
    assert.ok(Math.abs(convertUnit(150, 'lb', 'kg') - 68.04) < 0.01);
    assert.ok(Math.abs(convertUnit(5.5, 'mmol/L', 'mg/dL') - 99.09) < 0.1);
    assert.equal(convertUnit(70, 'kg', '°C'), null);
    assert.equal(convertUnit(5, 'cups', 'kg'), null);
    assert.equal(convertUnit(5, 'cups', 'cups'), 5);
  });

  test('a switch from °F to °C is drawn in °C, not as a 62-degree drop', () => {
    const { unit, pts, converted, skipped } = chartPoints([
      { at: 1, value: 99.8, unit: '°F' },
      { at: 2, value: 100.4, unit: '°F' },
      { at: 3, value: 37.7, unit: '°C' },
    ], '°F');
    assert.equal(unit, '°C');
    assert.equal(converted, 2);
    assert.equal(skipped, 0);
    assert.ok(pts.every((p) => p.value > 37 && p.value < 38.5), JSON.stringify(pts));
  });

  test('entries without a unit count as the default unit, and ones that can’t convert are left off', () => {
    const { unit, pts, skipped } = chartPoints([
      { at: 1, value: 150 },
      { at: 2, value: 12, unit: 'stone' },
      { at: 3, value: 149, unit: 'lb' },
    ], 'lb');
    assert.equal(unit, 'lb');
    assert.equal(skipped, 1);
    assert.deepEqual(pts.map((p) => p.value), [150, 149]);
  });
});

describe('a unit change while a phone was offline', () => {
  let t, h, med, oldOrder;
  before(async () => {
    t = await startTestApp({ start: at(1, 9, 0) });
    h = await household(t);
    const r = await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine oral solution', order: { type: 'prn', unit: 'mL', doseAmount: 0.5, minIntervalMinutes: 60, maxAmount24h: 3 } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    med = r.data.id;
    oldOrder = (await h.admin.get('/api/state')).data.medicines.find((m) => m.id === med).orders[0].id;
  });
  after(() => t.close());

  test('a dose read as 0.5 mL stays 0.5 mL after the medicine changed to mg, and is flagged', async () => {
    t.set(at(1, 10, 0));
    const ch = await h.admin.post(`/api/medicines/${med}/orders`, { order: { type: 'prn', unit: 'mg', doseAmount: 10, minIntervalMinutes: 60, maxAmount24h: 60 }, changeNote: 'Nurse: dose in mg now' });
    assert.equal(ch.status, 200, JSON.stringify(ch.data));
    t.set(at(1, 10, 30));
    const d = await h.sam.post('/api/doses', { id: 'offline-unit-1', medicineId: med, orderId: oldOrder, amount: 0.5, at: at(1, 10, 5), offline: true, deviceAt: at(1, 10, 5) });
    assert.equal(d.status, 200, JSON.stringify(d.data));
    assert.equal(d.data.conflict, true);
    const row = t.app.db.get("SELECT order_id, issues FROM doses WHERE id = 'offline-unit-1'");
    assert.equal(row.order_id, oldOrder, 'kept under the mL instructions it was read against');
    assert.ok(JSON.parse(row.issues).some((i) => i.code === 'unitChanged'));
  });

  test('the next mg dose can’t be added to a 24-hour total that holds a mL dose without a reason', async () => {
    t.set(at(1, 12, 0));
    const r = await h.admin.post('/api/doses', { medicineId: med, amount: 10 });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.ok(r.data.issues.some((i) => i.code === 'mixedUnits'));
    assert.ok(!r.data.issues.some((i) => i.code === 'prnMaxAmount'), '0.5 mL is not counted as 0.5 mg');
    const ok = await h.admin.post('/api/doses', { medicineId: med, amount: 10, overrideReason: 'Nurse checked the earlier dose' });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
  });

  test('Today doesn’t add the mL dose to the mg total or show “can give”', async () => {
    t.set(at(1, 15, 0));
    const p = computeToday((await h.admin.get('/api/state')).data, t.now()).prn.find((x) => x.med.id === med);
    assert.equal(p.allowedNow, false);
    assert.ok(p.reasons.includes('mixedUnits'), JSON.stringify(p.reasons));
    assert.equal(p.amount24h, 10, 'only the mg dose is counted');
  });

  test('editing only the note keeps the dose in mL under its own instructions', async () => {
    const e = await h.sam.patch('/api/doses/offline-unit-1', { note: 'Checked with Ana', reason: 'Added a note' });
    assert.equal(e.status, 200, JSON.stringify(e.data));
    assert.equal(t.app.db.get("SELECT order_id FROM doses WHERE id = 'offline-unit-1'").order_id, oldOrder);
  });

  test('correcting its time keeps it in mL too, and flags it', async () => {
    const e = await h.admin.patch('/api/doses/offline-unit-1', { at: at(1, 10, 10), reason: 'Sam said ten past' });
    assert.equal(e.status, 200, JSON.stringify(e.data));
    const row = t.app.db.get("SELECT order_id, conflict, issues FROM doses WHERE id = 'offline-unit-1'");
    assert.equal(row.order_id, oldOrder);
    assert.ok(JSON.parse(row.issues).some((i) => i.code === 'unitChanged'));
  });
});

describe('checking a possible double dose', () => {
  let t, h, med;
  before(async () => {
    t = await startTestApp({ start: at(2, 9, 0) });
    h = await household(t);
    med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: { type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 240 } })).data.id;
    assert.equal((await h.admin.post('/api/doses', { id: 'ana-dose-1', medicineId: med, amount: 1 })).status, 200);
    t.set(at(2, 9, 30));
    const d = await h.sam.post('/api/doses', { id: 'sam-offline-1', medicineId: med, amount: 1, at: at(2, 9, 5), offline: true, deviceAt: at(2, 9, 5) });
    assert.equal(d.data.conflict, true, JSON.stringify(d.data));
  });
  after(() => t.close());

  test('the caregiver whose entry raised the flag can’t clear it; someone else can, once', async () => {
    assert.equal((await h.sam.post('/api/doses/sam-offline-1/resolve-conflict', { note: 'It was fine' })).status, 403);
    assert.equal((await h.sam.post('/api/doses/ana-dose-1/resolve-conflict', { note: 'Nothing to check' })).status, 409, 'not flagged');
    assert.equal((await h.admin.post('/api/doses/sam-offline-1/resolve-conflict', { note: 'Only one given; Sam’s entry is a duplicate' })).status, 200);
    assert.equal((await h.admin.post('/api/doses/sam-offline-1/resolve-conflict', { note: 'Again' })).status, 409, 'already checked');
  });
});

describe('dose times far from the time given', () => {
  let t, h, med;
  before(async () => {
    t = await startTestApp({ start: at(3, 6, 0) });
    h = await household(t);
    med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8, effectiveFrom: at(1, 0, 0) })).data.id;
  });
  after(() => t.close());

  test('online, a time more than 12 hours from the dose time is refused', async () => {
    t.set(at(3, 21, 0));
    const r = await h.sam.post('/api/doses', { medicineId: med, slotKey: '2026-06-03T08:00', amount: 1, at: at(3, 20, 30) });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.ok(r.data.issues.some((i) => i.code === 'slotMismatch'));
  });

  test('offline, yesterday’s dose entered on today’s card is kept without a dose time, so today stays open', async () => {
    t.set(at(4, 8, 10));
    const r = await h.sam.post('/api/doses', { id: 'offline-far-1', medicineId: med, slotKey: '2026-06-04T08:00', amount: 1, at: at(3, 19, 0), offline: true, deviceAt: at(3, 19, 0) });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const row = t.app.db.get("SELECT slot_key, issues FROM doses WHERE id = 'offline-far-1'");
    assert.equal(row.slot_key, null);
    assert.ok(JSON.parse(row.issues).some((i) => i.code === 'slotMismatch'));
    const today = computeToday((await h.admin.get('/api/state')).data, t.now());
    const slot = today.scheduled.find((o) => o.med.id === med && o.key === '2026-06-04T08:00');
    assert.ok(slot && slot.state !== 'done', JSON.stringify(slot?.state));
  });
});

describe('"after the last dose" across an instruction change', () => {
  test('an unrecorded dose under the old instructions stays missed after a dose under the new ones', async () => {
    const t = await startTestApp({ start: at(3, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', {
        personId: h.person.id, name: 'Haloperidol',
        order: { type: 'scheduled', unit: 'mL', doseAmount: 0.5, schedule: { kind: 'interval', everyMinutes: 240, firstDueAt: at(3, 8, 0), endAt: null, anchor: 'lastDose' } },
      })).data.id;
      t.set(at(3, 8, 0));
      const first = computeToday((await h.admin.get('/api/state')).data, t.now()).scheduled.find((o) => o.med.id === med);
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, slotKey: first.key, amount: 0.5 })).status, 200);
      // Nobody records noon. At 1 pm the nurse moves it to set times.
      t.set(at(3, 13, 0));
      assert.equal((await h.admin.post(`/api/medicines/${med}/orders`, { order: { type: 'scheduled', unit: 'mL', doseAmount: 0.5, schedule: { kind: 'times', times: ['16:00', '22:00'], weekdays: null, everyNDays: 1, startDate: '2026-06-03' } }, changeNote: 'Nurse: set times' })).status, 200);
      t.set(at(3, 16, 0));
      assert.equal((await h.sam.post('/api/doses', { medicineId: med, slotKey: '2026-06-03T16:00', amount: 0.5 })).status, 200);
      t.set(at(3, 16, 30));
      const today = computeToday((await h.admin.get('/api/state')).data, t.now());
      const noon = today.scheduled.find((o) => o.med.id === med && Math.abs(o.at - at(3, 12, 0)) < MIN);
      assert.ok(noon, JSON.stringify(today.scheduled.filter((o) => o.med.id === med).map((o) => [o.key, o.state])));
      assert.equal(noon.state, 'missed');
    } finally {
      await t.close();
    }
  });
});

describe('"after the last dose" and holds', () => {
  let t, h;
  before(async () => {
    t = await startTestApp({ start: at(1, 7, 0) });
    h = await household(t);
  });
  after(() => t.close());

  test('a dose that came due during a hold comes due when the medicine is resumed', async () => {
    const med = (await h.admin.post('/api/medicines', {
      personId: h.person.id, name: 'Haloperidol',
      order: { type: 'scheduled', unit: 'mL', doseAmount: 0.5, schedule: { kind: 'interval', everyMinutes: 240, firstDueAt: at(1, 8, 0), endAt: null, anchor: 'lastDose' } },
    })).data.id;
    t.set(at(1, 8, 0));
    const first = computeToday((await h.admin.get('/api/state')).data, t.now()).scheduled.find((o) => o.med.id === med);
    assert.equal((await h.sam.post('/api/doses', { medicineId: med, slotKey: first.key, amount: 0.5 })).status, 200);
    t.set(at(1, 9, 0));
    assert.equal((await h.sam.post(`/api/medicines/${med}/hold`, { hold: true, reason: 'Nurse said hold' })).status, 200);
    t.set(at(1, 14, 0)); // the 12:00 dose fell in the hold
    assert.equal((await h.sam.post(`/api/medicines/${med}/hold`, { hold: false, reason: 'Nurse said resume' })).status, 200);
    t.set(at(1, 14, 5));
    const open = computeToday((await h.admin.get('/api/state')).data, t.now()).scheduled.filter((o) => o.med.id === med && o.state !== 'done' && o.state !== 'held');
    assert.equal(open.length, 1, JSON.stringify(open.map((o) => [o.key, o.state])));
    assert.ok(Math.abs(open[0].at - at(1, 14, 0)) < 2 * MIN, 'due at the moment it was resumed');
  });
});

describe('round 7: strength changes, extra doses, claims and edits', () => {
  let t, h;
  before(async () => {
    t = await startTestApp({ start: at(5, 7, 0) });
    h = await household(t);
  });
  after(() => t.close());

  test('a dose recorded offline under the old bottle strength keeps it, and is flagged', async () => {
    const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine solution', order: { type: 'prn', unit: 'mL', strengthAmount: 20, strengthUnit: 'mg', doseAmount: 0.5, minIntervalMinutes: 60 } })).data.id;
    const oldOrder = (await h.admin.get('/api/state')).data.medicines.find((m) => m.id === med).orders[0].id;
    t.set(at(5, 8, 0));
    assert.equal((await h.admin.post(`/api/medicines/${med}/orders`, { order: { type: 'prn', unit: 'mL', strengthAmount: 100, strengthUnit: 'mg', doseAmount: 0.1, minIntervalMinutes: 60 }, changeNote: 'Concentrated bottle now' })).status, 200);
    t.set(at(5, 8, 30));
    const d = await h.sam.post('/api/doses', { id: 'old-strength-1', medicineId: med, orderId: oldOrder, amount: 0.5, at: at(5, 8, 10), offline: true, deviceAt: at(5, 8, 10) });
    assert.equal(d.status, 200, JSON.stringify(d.data));
    assert.equal(d.data.conflict, true);
    const row = t.app.db.get("SELECT order_id, issues FROM doses WHERE id = 'old-strength-1'");
    assert.equal(row.order_id, oldOrder, '0.5 mL of the 20 mg/mL bottle, not of the 100 mg/mL one');
    assert.ok(JSON.parse(row.issues).some((i) => i.code === 'strengthChanged'));
  });

  test('an extra dose doesn’t hide an unrecorded "after the last dose" time', async () => {
    t.set(at(6, 6, 0));
    const med = (await h.admin.post('/api/medicines', {
      personId: h.person.id, name: 'Haloperidol',
      order: { type: 'scheduled', unit: 'mL', doseAmount: 0.5, schedule: { kind: 'interval', everyMinutes: 240, firstDueAt: at(6, 8, 0), endAt: null, anchor: 'lastDose' } },
    })).data.id;
    t.set(at(6, 13, 0)); // 8 am never recorded; an extra dose now
    assert.equal((await h.sam.post('/api/doses', { medicineId: med, amount: 0.5, overrideReason: 'Nurse said give one now' })).status, 200);
    t.set(at(6, 13, 5));
    const today = computeToday((await h.admin.get('/api/state')).data, t.now());
    const eight = today.scheduled.find((o) => o.med.id === med && o.at === at(6, 8, 0));
    assert.ok(eight, JSON.stringify(today.scheduled.filter((o) => o.med.id === med).map((o) => [o.key, o.state])));
    assert.equal(eight.state, 'missed');
    assert.ok(today.scheduled.some((o) => o.med.id === med && o.at === at(6, 17, 0)), 'next one 4 h after the extra dose');
  });

  test('a check-only claim request leaves the claim and the other phones alone; a named claim keeps its name', async () => {
    t.set(at(7, 9, 0));
    const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: { type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 240 } })).data.id;
    const c = await h.sam.post('/api/claims', { medicineId: med, id: 'sam-claim-0001' });
    assert.equal(c.data.claim.id, 'sam-claim-0001');
    const v = t.app.db.get('SELECT version FROM households').version;
    const again = await h.sam.post('/api/claims', { medicineId: med, checkOnly: true });
    assert.equal(again.status, 200);
    assert.equal(again.data.claim, null);
    assert.equal(t.app.db.get("SELECT resolved_at FROM claims WHERE id = 'sam-claim-0001'").resolved_at, null, 'still live');
    assert.equal(t.app.db.get('SELECT version FROM households').version, v, 'nothing changed for the others');
    assert.equal((await h.sam.post('/api/claims/sam-claim-0001/release', { outcome: 'cancelled' })).status, 200);
  });

  test('a correction that resends the same amount and time is a note-only edit', async () => {
    t.set(at(7, 14, 0));
    const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: { type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 60 } })).data.id;
    assert.equal((await h.sam.post('/api/doses', { id: 'senna-dose-a', medicineId: med, amount: 1 })).status, 200);
    t.set(at(7, 14, 20));
    assert.equal((await h.sam.post('/api/doses', { id: 'senna-dose-b', medicineId: med, amount: 1, overrideReason: 'Nurse said OK' })).status, 409, 'too soon');
    const row = t.app.db.get("SELECT amount, at FROM doses WHERE id = 'senna-dose-a'");
    const e = await h.sam.patch('/api/doses/senna-dose-a', { amount: row.amount, at: row.at, note: 'With water', reason: 'Added a note' });
    assert.equal(e.status, 200, JSON.stringify(e.data));
    assert.equal(t.app.db.get("SELECT conflict FROM doses WHERE id = 'senna-dose-a'").conflict, 0);
    assert.equal(t.app.db.get("SELECT note FROM doses WHERE id = 'senna-dose-a'").note, 'With water');
  });
});
