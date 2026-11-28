// Medicines, their instructions (orders) and household settings: shared-ingredient groups, new
// medicines and their first dose times on Today, limits that can't be met, units that can't change
// after doses are recorded, caregiver holds, caregiver order changes with admin review, archiving a
// person, and Settings values that can't be turned off. One offline clock check sits in the
// archiving story because that story needs the check-in its dose leaves open.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, household } from './helpers.js';
import { zonedToUtc } from '../src/shared/time.js';
import { computeToday } from '../src/shared/engine.js';

const MIN = 60000;
const H = 3600000;
const LA = 'America/Los_Angeles';
const at = (d, hh, mm) => zonedToUtc({ y: 2026, m: 6, d, hh, mm }, LA);
const daily8 = { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['08:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } };

describe('shared-ingredient groups', () => {
  let t;
  let h;
  let mom;
  before(async () => {
    t = await startTestApp();
    h = await household(t);
    mom = h.person;
  });
  after(() => t.close());

  test('a medicine in a shared-ingredient group must say how much ingredient each unit holds', async () => {
    const g = await h.admin.post('/api/ingredient-groups', { name: 'Acetaminophen', unit: 'mg', maxAmount24h: 3000 });
    const bad = await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Liquid Tylenol', ingredientGroupId: g.data.id, order: { type: 'prn', unit: 'mL', doseAmount: 10, minIntervalMinutes: 240 } });
    assert.equal(bad.status, 400);
    const good = await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Tylenol', ingredientGroupId: g.data.id, order: { type: 'prn', unit: 'tablet', doseAmount: 2, minIntervalMinutes: 240, strengthAmount: 500, strengthUnit: 'mg' } });
    assert.equal(good.status, 200, JSON.stringify(good.data));
  });

  test('shared-ingredient totals count only the same person', async () => {
    const dad = await h.admin.post('/api/people', { name: 'Dad' });
    const g = await h.admin.post('/api/ingredient-groups', { name: 'Ibuprofen', unit: 'mg', maxAmount24h: 1200 });
    const mk = (personId, name) => h.admin.post('/api/medicines', { personId, name, ingredientGroupId: g.data.id, order: { type: 'prn', unit: 'tablet', doseAmount: 2, minIntervalMinutes: 60, strengthAmount: 200, strengthUnit: 'mg' } });
    const mom = (await mk(h.person.id, 'Advil (Mom)')).data.id;
    const his = (await mk(dad.data.id, 'Advil (Dad)')).data.id;
    t.advance(H);
    for (let i = 0; i < 3; i++) {
      const r = await h.admin.post('/api/doses', { id: `r1-grp-${i}`, medicineId: mom, amount: 2, at: t.now() - (3 - i) * 61 * MIN });
      assert.equal(r.status, 200, JSON.stringify(r.data));
    }
    // Mom is at 1200 mg; Dad has had nothing, so his dose is fine.
    const st = (await h.admin.get('/api/state')).data;
    const today = computeToday(st, t.now());
    assert.equal(today.prn.find((p) => p.med.id === his).allowedNow, true);
    assert.equal(today.prn.find((p) => p.med.id === mom).allowedNow, false);
  });

  test('a shared-ingredient limit cannot be emptied', async () => {
    const g = await h.admin.post('/api/ingredient-groups', { name: 'Acetaminophen', unit: 'mg', maxAmount24h: 3000 });
    assert.equal((await h.admin.patch(`/api/ingredient-groups/${g.data.id}`, { maxAmount24h: '' })).status, 400);
  });

  test('moving a medicine into a shared-ingredient group saves the group and its conversion together', async () => {
    t.set(at(3, 9, 0));
    const g = (await h.admin.post('/api/ingredient-groups', { name: 'Acetaminophen', unit: 'mg', maxAmount24h: 3000 })).data.id;
    const med = (await h.admin.post('/api/medicines', { personId: mom.id, name: 'Tylenol', order: { type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 240 } })).data.id;
    const bad = await h.admin.patch(`/api/medicines/${med}`, { ingredientGroupId: g, order: { type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 240 }, changeNote: 'Track acetaminophen' });
    assert.equal(bad.status, 400, 'no conversion: refused');
    assert.equal(t.app.db.get('SELECT ingredient_group_id g FROM medicines WHERE id = ?', med).g, null, 'and the group was not saved alone');
    const good = await h.admin.patch(`/api/medicines/${med}`, { ingredientGroupId: g, order: { type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 240, ingredientPerUnit: 500 }, changeNote: 'Track acetaminophen' });
    assert.equal(good.status, 200, JSON.stringify(good.data));
    const st = (await h.admin.get('/api/state')).data.medicines.find((m) => m.id === med);
    assert.equal(st.ingredientGroupId, g);
    assert.equal(st.orders.at(-1).ingredientPerUnit, 500);
  });
});

describe('new medicines, their dose times and settings', () => {
  let t;
  let h;
  let mom;
  before(async () => {
    t = await startTestApp({ start: at(1, 6, 0) });
    h = await household(t);
    mom = h.person;
  });
  after(() => t.close());

  test('an "every 6 hours" medicine with no first time starts when it is added, not at midnight', async () => {
    t.set(at(1, 10, 0));
    const r = await h.admin.post('/api/medicines', {
      personId: h.person.id, name: 'Dexamethasone',
      order: { type: 'scheduled', unit: 'mg', doseAmount: 4, schedule: { kind: 'interval', everyMinutes: 360, firstDueAt: null, endAt: null } },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const st = (await h.admin.get('/api/state')).data;
    const today = computeToday(st, t.now());
    const occs = today.scheduled.filter((o) => o.med.id === r.data.id);
    assert.ok(occs.length, 'a dose is scheduled');
    assert.ok(occs.every((o) => o.at >= at(1, 10, 0) - MIN), 'nothing before it was added');
    assert.ok(!today.openItems.some((i) => i.kind === 'missed' && i.occ.med.id === r.data.id));
  });

  test('a medicine added in the afternoon does not show this morning as missed', async () => {
    t.set(at(2, 15, 0));
    const r = await h.admin.post('/api/medicines', {
      personId: h.person.id, name: 'Senna',
      order: { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['08:00', '20:00'], weekdays: null, everyNDays: 1, startDate: '2026-06-02' } },
    });
    const st = (await h.admin.get('/api/state')).data;
    const today = computeToday(st, t.now());
    assert.ok(!today.openItems.some((i) => i.kind === 'missed' && i.occ.med.id === r.data.id));
    assert.ok(today.scheduled.some((o) => o.med.id === r.data.id && o.key === '2026-06-02T20:00'));
  });

  test('“every 10 days after the last dose” still comes due when the last dose is older than the recent history', async () => {
    t.set(at(4, 9, 0));
    const med = (await h.admin.post('/api/medicines', {
      personId: mom.id, name: 'Fentanyl patch',
      order: { type: 'scheduled', unit: 'patch', doseAmount: 1, schedule: { kind: 'interval', everyMinutes: 240 * 60, firstDueAt: at(4, 10, 0), endAt: null, anchor: 'lastDose' } },
      effectiveFrom: at(4, 0, 0),
    })).data.id;
    t.set(at(4, 10, 0));
    const slot = computeToday((await h.admin.get('/api/state')).data, t.now()).scheduled.find((o) => o.med.id === med);
    assert.equal((await h.sam.post('/api/doses', { medicineId: med, slotKey: slot.key, amount: 1 })).status, 200);
    t.set(at(14, 9, 50)); // ten days later; the dose is outside the 8 days of history sent to phones
    const today = computeToday((await h.admin.get('/api/state')).data, t.now());
    const next = today.scheduled.find((o) => o.med.id === med);
    assert.ok(next, 'the next patch change is on Today');
    assert.equal(next.at, at(14, 10, 0));
  });

  test('a daily limit smaller than one dose is refused', async () => {
    const r = await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Oxycodone', order: { type: 'prn', unit: 'mg', doseAmount: 10, minIntervalMinutes: 240, maxAmount24h: 5 } });
    assert.equal(r.status, 400, JSON.stringify(r.data));
  });

  test('the double-dose gap for scheduled medicines can’t be turned off in Settings', async () => {
    const r = await h.admin.patch('/api/household', { settings: { recentGapMin: 0 } });
    assert.equal(r.status, 400);
  });
});

describe('units and holds', () => {
  let t;
  let h;
  before(async () => {
    t = await startTestApp({ start: at(2, 8, 5) });
    h = await household(t);
    // Senna with one recorded dose, and an as-needed Lorazepam.
    const senna = await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8, effectiveFrom: at(1, 0, 0) });
    const given = await h.sam.post('/api/doses', { medicineId: senna.data.id, slotKey: '2026-06-02T08:00', amount: 1 });
    assert.equal(given.status, 200, JSON.stringify(given.data));
    await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: { type: 'prn', unit: 'mg', doseAmount: 0.5, minIntervalMinutes: 240 } });
  });
  after(() => t.close());

  test('the unit cannot change once doses are recorded', async () => {
    const st = (await h.admin.get('/api/state')).data;
    const senna = st.medicines.find((m) => m.name === 'Senna');
    const r = await h.admin.post(`/api/medicines/${senna.id}/orders`, { order: { ...daily8, unit: 'mL' }, changeNote: 'Switch to liquid' });
    assert.equal(r.status, 400);
    assert.match(r.data.error, /recorded in tablet/);
  });

  test('a caregiver can put a medicine on hold with a reason, but not stop it', async () => {
    const st = (await h.sam.get('/api/state')).data;
    const med = st.medicines.find((m) => m.name === 'Lorazepam');
    assert.equal((await h.sam.post(`/api/medicines/${med.id}/hold`, { hold: true, reason: '' })).status, 400);
    assert.equal((await h.sam.post(`/api/medicines/${med.id}/hold`, { hold: true, reason: 'Nurse said hold while sleepy' })).status, 200);
    assert.equal((await h.sam.get('/api/state')).data.medicines.find((m) => m.id === med.id).status, 'held');
    assert.equal((await h.sam.patch(`/api/medicines/${med.id}`, { status: 'discontinued', reason: 'x' })).status, 403);
    assert.equal((await h.sam.post(`/api/medicines/${med.id}/hold`, { hold: false, reason: 'Nurse said resume' })).status, 200);
  });
});

// One story: the tests run in order, and the last one archives the person.
describe('caregiver order changes and archiving a person', () => {
  let t;
  let h;
  let prn;
  before(async () => {
    t = await startTestApp();
    h = await household(t);
    const m = await h.admin.post('/api/medicines', {
      personId: h.person.id, name: 'Morphine', effectiveFrom: t.now() - 2 * 86400000,
      order: { type: 'prn', unit: 'mL', doseMin: 0.25, doseMax: 0.5, minIntervalMinutes: 120, followup: { minutes: 45, text: 'Pain now?', readingType: 'pain' } },
    });
    prn = m.data.id;
  });
  after(() => t.close());

  test('a caregiver can record a nurse’s phone change, which an admin then checks', async () => {
    const order = { type: 'prn', unit: 'mL', doseMin: 0.5, doseMax: 0.5, minIntervalMinutes: 60 };
    const missing = await h.sam.post(`/api/medicines/${prn}/orders`, { order, changeNote: 'Nurse increased it' });
    assert.equal(missing.status, 400, 'caregiver must say who ordered it and how');
    const ok = await h.sam.post(`/api/medicines/${prn}/orders`, { order, changeNote: 'Nurse increased it', orderedBy: 'Nurse Jordan', orderedHow: 'phone' });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    let st = (await h.admin.get('/api/state')).data;
    const cur = st.medicines.find((m) => m.id === prn).orders.at(-1);
    assert.equal(cur.needsReview, true);
    assert.equal(cur.orderedBy, 'Nurse Jordan');
    // It takes effect at once: a 60-minute gap is now the rule.
    assert.equal(cur.minIntervalMinutes, 60);
    const { computeToday } = await import('../src/shared/engine.js');
    assert.ok(computeToday(st, t.now()).openItems.some((i) => i.kind === 'orderReview'), 'admin sees a review item');
    const samState = (await h.sam.get('/api/state')).data;
    assert.ok(!computeToday(samState, t.now()).openItems.some((i) => i.kind === 'orderReview'), 'caregivers do not');
    assert.equal((await h.sam.post(`/api/orders/${cur.id}/review`)).status, 403);
    assert.equal((await h.admin.post(`/api/orders/${cur.id}/review`)).status, 200);
    st = (await h.admin.get('/api/state')).data;
    assert.equal(st.medicines.find((m) => m.id === prn).orders.at(-1).needsReview, false);
  });

  test('caregivers cannot backdate an order change by more than 2 hours', async () => {
    const order = { type: 'prn', unit: 'mL', doseMin: 0.5, doseMax: 0.5, minIntervalMinutes: 60 };
    const r = await h.sam.post(`/api/medicines/${prn}/orders`, { order, changeNote: 'Late entry', orderedBy: 'Nurse', orderedHow: 'phone', effectiveFrom: t.now() - 3 * H });
    assert.equal(r.status, 400);
  });

  // An offline check, kept here because its dose (recorded under the first instructions, which ask
  // for a check-in) leaves the open check-in that the archiving test below closes.
  test('an offline entry from a phone whose clock is 10 minutes fast is moved onto server time', async () => {
    const sam2 = t.client();
    sam2.setCookie(h.sam.cookie);
    const fast = 10 * MIN;
    const res = await fetch(t.base + '/api/doses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-med-handoff': '1', 'x-device-time': String(t.now() + fast), cookie: h.sam.cookie },
      body: JSON.stringify({ id: 'offline-clock-1', medicineId: prn, amount: 0.5, at: t.now() + fast - 20 * MIN, offline: true, overrideReason: '' }),
    });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    assert.equal(data.dose.at, t.now() - 20 * MIN);
    assert.ok(data.dose.issues.some((i) => i.code === 'clockCorrected'));
  });

  test('archiving a person closes their check-ins and claims', async () => {
    t.advance(3 * H);
    const d = await h.admin.post('/api/doses', { medicineId: prn, amount: 0.5, at: t.now() });
    assert.equal(d.status, 200, JSON.stringify(d.data));
    await h.sam.post('/api/claims', { medicineId: prn });
    let st = (await h.admin.get('/api/state')).data;
    assert.ok(st.followups.some((f) => !f.dismissedAt && !f.doneAt));
    assert.equal((await h.admin.patch(`/api/people/${h.person.id}`, { status: 'archived' })).status, 200);
    st = (await h.admin.get('/api/state')).data;
    assert.ok(!st.followups.some((f) => !f.dismissedAt && !f.doneAt), 'no open check-ins');
    assert.ok(!st.claims.some((c) => !c.resolvedAt), 'no open claims');
  });
});
