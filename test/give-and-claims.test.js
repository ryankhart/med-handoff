// Giving a dose: claims that stop two caregivers giving at once, idempotent saves, too-soon and
// above-range checks, scheduled dose times that can be recorded only once, instructions that change
// while the Give sheet is open, unconfirmed doses, dose corrections, and skipped or "Not given" doses.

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

// One long story: each test builds on the doses recorded by the ones before it, and the last one
// checks that the report and CSV show them.
describe('giving doses', () => {
  let t, h, med, prn;
  before(async () => {
    t = await startTestApp({ start: zonedToUtc({ y: 2026, m: 6, d: 1, hh: 7, mm: 0 }, LA) });
    h = await household(t);
    let r = await h.admin.post('/api/medicines', {
      personId: h.person.id, name: 'Morphine oral solution', form: 'liquid', stockQty: 30, stockLow: 5, controlled: true,
      order: { type: 'prn', unit: 'mL', strengthAmount: 20, strengthUnit: 'mg', doseMin: 0.25, doseMax: 0.5, minIntervalMinutes: 120, maxDoses24h: 6, followup: { minutes: 45, text: 'Pain now?', readingType: 'pain' } },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    prn = r.data.id;
    r = await h.admin.post('/api/medicines', {
      personId: h.person.id, name: 'Senna', form: 'tablet',
      order: { type: 'scheduled', unit: 'tablet', doseAmount: 2, schedule: { kind: 'times', times: ['08:00', '20:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    med = r.data.id;
  });
  after(() => t.close());

  test('claim blocks a second caregiver', async () => {
    const a = await h.admin.post('/api/claims', { medicineId: prn });
    assert.ok(a.data.claim);
    const s = await h.sam.post('/api/claims', { medicineId: prn });
    assert.equal(s.data.claim, null);
    assert.equal(s.data.heldBy.memberId, h.state.me.id);
    // Sam tries to record anyway without override: refused.
    const d = await h.sam.post('/api/doses', { medicineId: prn, amount: 0.25, at: t.now() });
    assert.equal(d.status, 409);
    assert.ok(d.data.issues.some((i) => i.code === 'claimedByOther'));
    // Ana gives it.
    const g = await h.admin.post('/api/doses', { id: 'dose-ana-1', medicineId: prn, amount: 0.25, at: t.now(), claimId: a.data.claim.id, painBefore: 6 });
    assert.equal(g.status, 200, JSON.stringify(g.data));
  });

  test('idempotent replay returns the same dose', async () => {
    const g = await h.admin.post('/api/doses', { id: 'dose-ana-1', medicineId: prn, amount: 0.25, at: t.now() });
    assert.equal(g.data.duplicate, true);
  });

  test('too-early PRN dose needs an override reason', async () => {
    t.advance(30 * MIN);
    const d = await h.sam.post('/api/doses', { medicineId: prn, amount: 0.25, at: t.now() });
    assert.equal(d.status, 409);
    assert.ok(d.data.issues.some((i) => i.code === 'prnInterval'));
    const o = await h.sam.post('/api/doses', { medicineId: prn, amount: 0.25, at: t.now(), overrideReason: 'Nurse said OK by phone' });
    assert.equal(o.status, 200);
  });

  test('stock decrements and follow-up is created', async () => {
    const st = (await h.admin.get('/api/state')).data;
    const m = st.medicines.find((x) => x.id === prn);
    assert.equal(m.stockQty, 29.5);
    assert.equal(st.followups.length, 2);
    // The newer dose's check-in replaces the older one, so only one is open.
    assert.equal(st.followups.filter((f) => !f.doneAt && !f.dismissedAt).length, 1);
  });

  test('scheduled slot can only be recorded once', async () => {
    t.set(zonedToUtc({ y: 2026, m: 6, d: 1, hh: 8, mm: 2 }, LA));
    const a = await h.admin.post('/api/doses', { medicineId: med, slotKey: '2026-06-01T08:00', amount: 2, at: t.now() });
    assert.equal(a.status, 200, JSON.stringify(a.data));
    const b = await h.sam.post('/api/doses', { medicineId: med, slotKey: '2026-06-01T08:00', amount: 2, at: t.now() });
    assert.equal(b.status, 409);
    assert.ok(b.data.issues.some((i) => i.code === 'slotDone'));
  });

  test('offline replay keeps the dose and flags a conflict', async () => {
    const b = await h.sam.post('/api/doses', { id: 'offline-sam-1', medicineId: med, slotKey: '2026-06-01T08:00', amount: 2, at: t.now() - MIN, offline: true, deviceAt: t.now() - MIN });
    assert.equal(b.status, 200, JSON.stringify(b.data));
    assert.equal(b.data.conflict, true);
    assert.equal(b.data.dose.slotKey, null);
    const st = (await h.admin.get('/api/state')).data;
    assert.ok(st.doses.find((d) => d.id === 'offline-sam-1').conflict);
    const r = await h.admin.post('/api/doses/offline-sam-1/resolve-conflict', { note: 'Sam confirmed only one dose given; entry was a duplicate' });
    assert.equal(r.status, 200);
  });

  test('above-range amount is blocked', async () => {
    t.advance(3 * H);
    const d = await h.sam.post('/api/doses', { medicineId: prn, amount: 2, at: t.now() });
    assert.equal(d.status, 409);
    assert.ok(d.data.issues.some((i) => i.code === 'aboveRange'));
  });

  test('order change creates a new version and old doses keep theirs', async () => {
    const r = await h.admin.post(`/api/medicines/${med}/orders`, { order: { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['20:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } }, changeNote: 'Nurse reduced dose' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const st = (await h.admin.get('/api/state')).data;
    const m = st.medicines.find((x) => x.id === med);
    assert.equal(m.orders.length, 2);
    const d = st.doses.find((x) => x.medicineId === med && x.slotKey === '2026-06-01T08:00');
    assert.equal(d.orderId, m.orders[0].id);
  });

  test('caregiver cannot edit someone else’s dose; admin can, with revision', async () => {
    const st = (await h.admin.get('/api/state')).data;
    const anaDose = st.doses.find((x) => x.id === 'dose-ana-1');
    const s = await h.sam.patch(`/api/doses/${anaDose.id}`, { amount: 0.5, reason: 'typo' });
    assert.equal(s.status, 403);
    const a = await h.admin.patch(`/api/doses/${anaDose.id}`, { amount: 0.5, reason: 'Entered wrong amount' });
    assert.equal(a.status, 200);
    assert.equal(a.data.revision, 2);
    const revs = await h.admin.get(`/api/doses/${anaDose.id}/revisions`);
    assert.equal(revs.data.length, 1);
    assert.equal(revs.data[0].before.amount, 0.25);
  });

  test('report and CSV render', async () => {
    const rep = await h.admin.get(`/report?personId=${h.person.id}&from=2026-05-31&to=2026-06-01`);
    assert.equal(rep.status, 200);
    assert.match(rep.data, /Morphine oral solution/);
    assert.match(rep.data, /Nurse said OK by phone/);
    const csv = await h.admin.get(`/api/export.csv?personId=${h.person.id}&from=2026-05-31&to=2026-06-01`);
    assert.equal(csv.status, 200);
    assert.match(csv.data, /possible-overlap/);
  });
});

describe('instructions changing while giving, and dose corrections', () => {
  let t;
  let h;
  let prn;
  before(async () => {
    t = await startTestApp();
    h = await household(t);
    const m = await h.admin.post('/api/medicines', {
      personId: h.person.id, name: 'Morphine', effectiveFrom: t.now() - 2 * 86400000,
      order: { type: 'prn', unit: 'mL', doseMin: 0.5, doseMax: 0.5, minIntervalMinutes: 60, strengthAmount: 20, strengthUnit: 'mg' },
    });
    prn = m.data.id;
  });
  after(() => t.close());

  test('a dose confirmed against old instructions is refused until the new ones are read', async () => {
    const c = await h.sam.post('/api/claims', { medicineId: prn });
    const oldOrder = (await h.sam.get('/api/state')).data.medicines.find((m) => m.id === prn).orders.at(-1).id;
    // Ana changes the concentration while Sam has the sheet open.
    t.advance(MIN);
    const ch = await h.admin.post(`/api/medicines/${prn}/orders`, { order: { type: 'prn', unit: 'mL', doseMin: 0.5, doseMax: 0.5, minIntervalMinutes: 60, strengthAmount: 100, strengthUnit: 'mg' }, changeNote: 'Stronger bottle' });
    assert.equal(ch.status, 200, JSON.stringify(ch.data));
    t.advance(MIN);
    const r = await h.sam.post('/api/doses', { id: 'r1-order-1', medicineId: prn, amount: 0.5, at: t.now(), claimId: c.data.claim.id, orderId: oldOrder });
    assert.equal(r.status, 409);
    assert.ok(r.data.issues.some((i) => i.code === 'orderChanged'));
    // Even without the order id, the claim made against the old version is void.
    const r2 = await h.sam.post('/api/doses', { id: 'r1-order-2', medicineId: prn, amount: 0.5, at: t.now(), claimId: c.data.claim.id });
    assert.equal(r2.status, 409);
    // A fresh claim against the version now shown works.
    const c2 = await h.sam.post('/api/claims', { medicineId: prn });
    const ok = await h.sam.post('/api/doses', { id: 'r1-order-3', medicineId: prn, amount: 0.5, at: t.now(), claimId: c2.data.claim.id, orderId: r.data.orderId });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.dose.orderId, r.data.orderId);
  });

  test('an unconfirmed dose blocks the next one until it is reconciled, and "Record it" closes that claim', async () => {
    t.advance(3 * H);
    const c = await h.admin.post('/api/claims', { medicineId: prn });
    t.advance(15 * MIN); // Ana's phone died; the claim expired without a dose.
    const blocked = await h.sam.post('/api/doses', { id: 'r1-unconf-1', medicineId: prn, amount: 0.5, at: t.now() });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.data));
    assert.ok(blocked.data.issues.some((i) => i.code === 'unconfirmedClaim'));
    // Sam records the dose Ana gave, at the time she started it.
    const rec = await h.sam.post('/api/doses', { id: 'r1-unconf-2', medicineId: prn, amount: 0.5, at: c.data.claim.createdAt, resolvesClaimId: c.data.claim.id });
    assert.equal(rec.status, 200, JSON.stringify(rec.data));
    const claim = t.app.db.get('SELECT * FROM claims WHERE id = ?', c.data.claim.id);
    assert.equal(claim.outcome, 'recorded');
    assert.ok(claim.resolved_at);
    assert.match(rec.data.dose.note, /Started by Ana/);
  });

  test('corrections are checked like new doses', async () => {
    t.advance(3 * H);
    const d = await h.sam.post('/api/doses', { id: 'r1-edit-1', medicineId: prn, amount: 0.5, at: t.now() });
    assert.equal(d.status, 200, JSON.stringify(d.data));
    assert.equal((await h.sam.patch('/api/doses/r1-edit-1', { amount: 0, reason: 'typo fix' })).status, 400);
    assert.equal((await h.sam.patch('/api/doses/r1-edit-1', { amount: -1, reason: 'typo fix' })).status, 400);
    // Moving it onto the earlier dose makes it too soon: flagged as a conflict, not silently accepted.
    const moved = await h.admin.patch('/api/doses/r1-edit-1', { at: t.now() - 3 * H + 10 * MIN, reason: 'Wrong time entered' });
    assert.equal(moved.status, 200, JSON.stringify(moved.data));
    const row = t.app.db.get('SELECT conflict FROM doses WHERE id = ?', 'r1-edit-1');
    assert.equal(row.conflict, 1);
  });

  test('a nurse’s order change keeps showing that someone started giving the dose', async () => {
    t.set(at(2, 10, 0));
    const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: { type: 'prn', unit: 'mL', doseAmount: 0.5, minIntervalMinutes: 60 } })).data.id;
    const c = await h.admin.post('/api/claims', { medicineId: med });
    assert.ok(c.data.claim, 'Ana started giving');
    t.advance(MIN);
    const ch = await h.sam.post(`/api/medicines/${med}/orders`, { order: { type: 'prn', unit: 'mL', doseAmount: 0.25, minIntervalMinutes: 60 }, changeNote: 'Nurse lowered dose', orderedBy: 'Nurse Jo', orderedHow: 'phone' });
    assert.equal(ch.status, 200, JSON.stringify(ch.data));
    const mine = await h.sam.post('/api/claims', { medicineId: med });
    assert.equal(mine.data.claim, null, 'Sam can’t start: Ana is still giving it');
    assert.equal(mine.data.heldBy?.claimId, c.data.claim.id);
    // Ana's save names the old claim: refused until she reads the new instructions.
    const r = await h.admin.post('/api/doses', { id: 'r4-order', medicineId: med, amount: 0.5, claimId: c.data.claim.id });
    assert.equal(r.status, 409);
  });

  test('correcting a dose to ten times the usual amount needs a written reason, as on Give', async () => {
    t.set(at(24, 9, 0));
    const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Oxycodone', order: { type: 'prn', unit: 'mL', doseAmount: 0.5, minIntervalMinutes: 60 } })).data.id;
    const d = await h.admin.post('/api/doses', { id: 'r4-edit-big', medicineId: med, amount: 0.5 });
    assert.equal(d.status, 200, JSON.stringify(d.data));
    const slip = await h.admin.patch('/api/doses/r4-edit-big', { amount: 5, reason: 'fix' });
    assert.equal(slip.status, 409);
    assert.equal(t.app.db.get("SELECT amount FROM doses WHERE id = 'r4-edit-big'").amount, 0.5);
    const ok = await h.admin.patch('/api/doses/r4-edit-big', { amount: 5, reason: 'Hospice nurse Jo confirmed 5 mL by phone' });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
  });
});

describe('skips, claims and dose times', () => {
  let t;
  let h;
  let prn;
  before(async () => {
    t = await startTestApp({ start: at(1, 6, 0) });
    h = await household(t);
    prn = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: { type: 'prn', unit: 'mL', doseAmount: 0.5, minIntervalMinutes: 120 } })).data.id;
  });
  after(() => t.close());

  test('skipping an "every 4 hours after the last dose" medicine keeps it coming due', async () => {
    const r = await h.admin.post('/api/medicines', {
      personId: h.person.id, name: 'Haloperidol',
      order: { type: 'scheduled', unit: 'mL', doseAmount: 0.5, schedule: { kind: 'interval', everyMinutes: 240, firstDueAt: at(1, 8, 0), endAt: null, anchor: 'lastDose' } },
    });
    const med = r.data.id;
    t.set(at(1, 8, 5));
    let st = (await h.admin.get('/api/state')).data;
    const first = computeToday(st, t.now()).scheduled.find((o) => o.med.id === med);
    assert.ok(first, 'first dose is due');
    const skip = await h.sam.post('/api/doses', { medicineId: med, slotKey: first.key, status: 'refused', note: 'Asleep' });
    assert.equal(skip.status, 200, JSON.stringify(skip.data));
    t.set(at(1, 12, 10));
    st = (await h.admin.get('/api/state')).data;
    const next = computeToday(st, t.now()).scheduled.filter((o) => o.med.id === med && o.state !== 'done');
    assert.equal(next.length, 1, 'a new dose comes due 4 h after the refusal');
    assert.ok(Math.abs(next[0].at - (at(1, 8, 5) + 4 * H)) < 2 * MIN);
  });

  test('a claim closed by a skipped dose says skipped, not given', async () => {
    t.advance(3 * 60 * MIN);
    const c = await h.sam.post('/api/claims', { medicineId: prn });
    assert.equal(c.status, 200, JSON.stringify(c.data));
    const r = await h.sam.post('/api/doses', { medicineId: prn, status: 'refused', claimId: c.data.claim?.id ?? c.data.id });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const row = t.app.db.get("SELECT outcome FROM claims WHERE medicine_id = ? AND outcome IS NOT NULL ORDER BY resolved_at DESC LIMIT 1", prn);
    assert.equal(row.outcome, 'refused');
  });

  test('changing the instructions keeps an expired, unconfirmed claim open', async () => {
    const m = await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Morphine', order: { type: 'prn', unit: 'mg', doseAmount: 5, minIntervalMinutes: 60 } });
    const c = await h.sam.post('/api/claims', { medicineId: m.data.id });
    assert.equal(c.status, 200, JSON.stringify(c.data));
    t.advance(30 * MIN); // the claim has expired; nobody said whether it was given
    const o = await h.admin.post(`/api/medicines/${m.data.id}/orders`, { order: { type: 'prn', unit: 'mg', doseAmount: 2.5, minIntervalMinutes: 60 }, changeNote: 'Nurse lowered dose' });
    assert.equal(o.status, 200, JSON.stringify(o.data));
    const claim = t.app.db.get('SELECT * FROM claims WHERE medicine_id = ?', m.data.id);
    assert.equal(claim.resolved_at, null, 'still asks "did you give it?"');
  });

  test('a dose time that no longer exists in the instructions is refused online', async () => {
    t.set(at(2, 8, 5));
    const m = await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8, effectiveFrom: at(1, 0, 0) });
    const bad = await h.sam.post('/api/doses', { medicineId: m.data.id, slotKey: '2026-06-02T09:00', amount: 1 });
    assert.equal(bad.status, 409, JSON.stringify(bad.data));
    assert.ok(JSON.stringify(bad.data).includes('slotGone'));
    const ok = await h.sam.post('/api/doses', { medicineId: m.data.id, slotKey: '2026-06-02T08:00', amount: 1 });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
  });

  test('“Not given” for an old dose time clears it even after the medicine became as-needed', async () => {
    t.set(at(22, 6, 0));
    const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: daily8 })).data.id;
    t.set(at(22, 12, 0));
    assert.equal((await h.admin.post(`/api/medicines/${med}/orders`, { order: { type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 240 }, changeNote: 'Now as needed' })).status, 200);
    const key = '2026-06-22T08:00';
    const before = computeToday((await h.admin.get('/api/state')).data, t.now());
    assert.ok(before.openItems.some((i) => i.kind === 'missed' && i.occ.id === `${med}|${key}`), 'the 8:00 dose shows as Missed?');
    const r = await h.sam.post('/api/doses', { id: 'r4-notgiven', medicineId: med, slotKey: key, status: 'notGiven', note: 'Asleep' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(t.app.db.get("SELECT slot_key FROM doses WHERE id = 'r4-notgiven'").slot_key, key);
    const afterwards = computeToday((await h.admin.get('/api/state')).data, t.now());
    assert.ok(!afterwards.openItems.some((i) => i.kind === 'missed' && i.occ.id === `${med}|${key}`));
  });
});

describe('early and extra doses, and moved dose times', () => {
  let t, h;
  before(async () => {
    t = await startTestApp({ start: at(5, 6, 0) });
    h = await household(t);
  });
  after(() => t.close());

  test('the 8 pm dose given early at 6:30 pm is recorded for 8 pm, so 8 pm doesn’t ring', async () => {
    const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Haloperidol', order: { ...daily8, schedule: { ...daily8.schedule, times: ['20:00'] } } })).data.id;
    t.set(at(5, 18, 30));
    const r = await h.sam.post('/api/doses', { id: 'early-dose-1', medicineId: med, slotKey: '2026-06-05T20:00', amount: 1 });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(JSON.parse(t.app.db.get("SELECT issues FROM doses WHERE id = 'early-dose-1'").issues).some((i) => i.code === 'early'), 'kept on the record as early');
    t.set(at(5, 20, 1));
    t.pushes.length = 0;
    await t.app.scheduler.tick(t.now());
    assert.ok(!t.pushes.some((p) => p.msg.occurrenceId === `${med}|2026-06-05T20:00`));
    // An extra dose with no dose time a few minutes later is a likely duplicate: written words needed.
    t.set(at(5, 20, 5));
    const extra = await h.admin.post('/api/doses', { id: 'extra-dose-1', medicineId: med, amount: 1, at: at(5, 18, 35), overrideReason: 'Nurse said OK' });
    assert.equal(extra.status, 409, JSON.stringify(extra.data));
  });

  test('correcting a dose from 8 am to 8 pm opens the 8 am dose time again', async () => {
    t.set(at(6, 6, 0));
    const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: daily8 })).data.id;
    t.set(at(6, 8, 0));
    assert.equal((await h.admin.post('/api/doses', { id: 'moved-dose-1', medicineId: med, slotKey: '2026-06-06T08:00', amount: 1 })).status, 200);
    t.set(at(6, 20, 30));
    const e = await h.admin.patch('/api/doses/moved-dose-1', { at: at(6, 20, 0), reason: 'Picked the wrong half of the day' });
    assert.equal(e.status, 200, JSON.stringify(e.data));
    assert.equal(t.app.db.get("SELECT slot_key FROM doses WHERE id = 'moved-dose-1'").slot_key, null);
    const today = computeToday((await h.admin.get('/api/state')).data, t.now());
    assert.ok(today.openItems.some((i) => i.kind === 'missed' && i.occ.id === `${med}|2026-06-06T08:00`), '8 am now shows Missed?');
  });

  test('stopping a medicine and changing its instructions can’t be done in one request', async () => {
    const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lactulose', order: { type: 'prn', unit: 'mL', doseAmount: 15, minIntervalMinutes: 240 } })).data.id;
    const r = await h.admin.patch(`/api/medicines/${med}`, { status: 'discontinued', order: { type: 'prn', unit: 'mL', doseAmount: 10, minIntervalMinutes: 240 }, changeNote: 'Lower' });
    assert.equal(r.status, 400);
    const st = (await h.admin.get('/api/state')).data.medicines.find((m) => m.id === med);
    assert.equal(st.status, 'active');
    assert.equal(st.orders.length, 1);
  });

  test('a malformed cookie on the host name doesn’t break the app', async () => {
    const res = await fetch(`${t.base}/api/state`, { headers: { cookie: `junk=%E0; ${h.admin.cookie}` } });
    assert.equal(res.status, 200);
    const bad = await fetch(`${t.base}/api/medicines/%E0/hold`, { method: 'POST', headers: { 'x-med-handoff': '1', 'content-type': 'application/json', cookie: h.admin.cookie }, body: '{}' });
    assert.equal(bad.status, 400);
  });
});

