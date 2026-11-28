// Pure engine checks, with no server: dose wording, the "too soon" and shared-ingredient warnings,
// shared limits that can't be trusted, the repeated hour on fall-back night, and the strong warning
// for a much bigger dose that a preset reason alone can't clear.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { zonedToUtc, zonedInstants } from '../src/shared/time.js';
import { fmtAmount, checkDose, canSave, reasonDetail, computeToday, giveGate } from '../src/shared/engine.js';

const H = 3600000;
const LA = 'America/Los_Angeles';
const at = (d, hh, mm) => zonedToUtc({ y: 2026, m: 6, d, hh, mm }, LA);

describe('wording', () => {
  test('countable units are plural; measures are not', () => {
    assert.equal(fmtAmount(2, 'tablet'), '2 tablets');
    assert.equal(fmtAmount(1, 'tablet'), '1 tablet');
    assert.equal(fmtAmount(0.5, 'mL'), '0.5 mL');
    assert.equal(fmtAmount(2, 'patch'), '2 patches');
  });

  const base = (extra = {}) => {
    const order = { id: 'o1', type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 240, effectiveFrom: 0, effectiveTo: null, ...extra.order };
    return {
      household: { tz: LA, settings: {} },
      me: { id: 'm1' },
      members: [{ id: 'm1', name: 'Ana', status: 'active', role: 'admin' }],
      people: [{ id: 'p1', name: 'Mom', status: 'active' }],
      medicines: [{ id: 'med1', personId: 'p1', name: 'Acetaminophen', status: 'active', ingredientGroupId: extra.group ? 'g1' : null, orders: [order] }],
      ingredientGroups: extra.group ? [{ id: 'g1', name: 'Acetaminophen', unit: 'mg', maxAmount24h: 3000 }] : [],
      doses: extra.doses || [],
      claims: [], snoozes: [], followups: [], routines: [], routineEvents: [], readings: [], notes: [], shifts: [], pickup: [],
    };
  };

  test('"too soon" right after a dose says "just now", not "0 min"', () => {
    const now = at(1, 9, 0);
    const state = base({ doses: [{ id: 'd1', medicineId: 'med1', personId: 'p1', orderId: 'o1', status: 'given', amount: 1, at: now - 20000, memberId: 'm1' }] });
    const issues = checkDose({ state, medicineId: 'med1', status: 'given', amount: 1, at: now, now, memberId: 'm1', memberRole: 'admin', names: { m1: 'Ana' } });
    const soon = issues.find((i) => i.code === 'prnInterval');
    assert.ok(soon, JSON.stringify(issues));
    assert.match(soon.text, /just now/);
    assert.doesNotMatch(soon.text, /\b0 min/);
  });

  test('the shared-limit warning names the group and units', () => {
    const now = at(1, 9, 0);
    const issues = checkDose({ state: base({ group: true }), medicineId: 'med1', status: 'given', amount: 1, at: now, now, memberId: 'm1', memberRole: 'admin', names: { m1: 'Ana' } });
    const g = issues.find((i) => i.code === 'groupUnknown');
    assert.ok(g, JSON.stringify(issues));
    assert.equal(g.text, "Acetaminophen: this medicine's amount per tablet isn't set, so the daily mg limit can't be checked");
  });
});

describe('clock changes and untrusted shared limits', () => {
  test('1:30 on fall-back night is two instants, an hour apart', () => {
    const two = zonedInstants({ y: 2026, m: 11, d: 1, hh: 1, mm: 30 }, LA);
    assert.equal(two.length, 2);
    assert.equal(two[1] - two[0], H);
    assert.equal(zonedInstants({ y: 2026, m: 11, d: 2, hh: 1, mm: 30 }, LA).length, 1);
  });

  test('a shared limit is not trusted when an earlier dose has no ingredient amount', () => {
    const now = at(1, 12, 0);
    const old = { id: 'o-old', type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 60, effectiveFrom: 0, effectiveTo: now - 2 * H };
    const cur = { id: 'o-new', type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 60, ingredientPerUnit: 500, effectiveFrom: now - 2 * H, effectiveTo: null };
    const state = {
      household: { tz: LA, settings: {} }, me: { id: 'm1' },
      members: [{ id: 'm1', name: 'Ana', status: 'active', role: 'admin' }],
      people: [{ id: 'p1', name: 'Mom', status: 'active' }],
      medicines: [
        { id: 'tyl', personId: 'p1', name: 'Tylenol', status: 'active', ingredientGroupId: 'g1', orders: [old, cur] },
        { id: 'perc', personId: 'p1', name: 'Percocet', status: 'active', ingredientGroupId: 'g1', orders: [{ id: 'o-p', type: 'prn', unit: 'tablet', doseAmount: 1, minIntervalMinutes: 60, ingredientPerUnit: 325, effectiveFrom: 0, effectiveTo: null }] },
      ],
      ingredientGroups: [{ id: 'g1', name: 'Acetaminophen', unit: 'mg', maxAmount24h: 3000 }],
      doses: [{ id: 'd1', medicineId: 'tyl', personId: 'p1', orderId: 'o-old', status: 'given', amount: 6, at: now - 5 * H, memberId: 'm1' }],
      claims: [], snoozes: [], followups: [], routines: [], routineEvents: [], readings: [], notes: [], shifts: [], pickup: [],
    };
    const issues = checkDose({ state, medicineId: 'perc', status: 'given', amount: 1, at: now, now, memberId: 'm1', memberRole: 'admin', names: { m1: 'Ana' } });
    assert.ok(issues.some((i) => i.code === 'groupUnknown'), JSON.stringify(issues));
    const prn = computeToday(state, now).prn.find((p) => p.med.id === 'perc');
    assert.equal(prn.allowedNow, false);
    assert.equal(prn.nextAllowedAt, null);
  });
});

describe('strong warnings', () => {
  const state = (order) => ({
    household: { tz: LA, settings: {} }, me: { id: 'm1' },
    members: [{ id: 'm1', name: 'Ana', status: 'active', role: 'admin' }],
    people: [{ id: 'p1', name: 'Mom', status: 'active' }],
    medicines: [{ id: 'mor', personId: 'p1', name: 'Morphine', status: 'active', orders: [{ id: 'o1', effectiveFrom: 0, effectiveTo: null, ...order }] }],
    ingredientGroups: [], doses: [], claims: [], snoozes: [], followups: [], routines: [], routineEvents: [], readings: [], notes: [], shifts: [], pickup: [],
  });

  test('ten times the usual as-needed dose is a strong warning that a preset alone cannot clear', () => {
    const now = at(1, 12, 0);
    const issues = checkDose({ state: state({ type: 'prn', unit: 'mL', doseAmount: 0.5, minIntervalMinutes: 60 }), medicineId: 'mor', amount: 5, at: now, now, memberId: 'm1', memberRole: 'admin' });
    const big = issues.find((i) => i.code === 'muchMore');
    assert.ok(big?.strong, JSON.stringify(issues));
    assert.equal(canSave(issues, 'Nurse said OK'), false);
    assert.equal(canSave(issues, 'Nurse said OK. ok'), false);
    assert.equal(canSave(issues, 'Nurse said OK. Hospice nurse Jo approved 5 mL by phone'), true);
    assert.equal(reasonDetail('Breakthrough pain. Dr Lee said so'), 'Dr Lee said so');
  });

  test('the exact-dose check also covers as-needed medicines', () => {
    const now = at(1, 12, 0);
    const issues = checkDose({ state: state({ type: 'prn', unit: 'mL', doseAmount: 0.5, minIntervalMinutes: 60 }), medicineId: 'mor', amount: 0.75, at: now, now, memberId: 'm1', memberRole: 'admin' });
    assert.ok(issues.some((i) => i.code === 'aboveRange'));
    assert.ok(!issues.some((i) => i.code === 'muchMore'));
  });
});

describe('duplicates, early doses and the Give button', () => {
  const MIN = 60000;
  const mk = (order, doses = []) => ({
    household: { tz: LA, settings: {} }, me: { id: 'm1' },
    members: [{ id: 'm1', name: 'Ana', status: 'active', role: 'admin' }, { id: 'm2', name: 'Sam', status: 'active', role: 'caregiver' }],
    people: [{ id: 'p1', name: 'Mom', status: 'active' }],
    medicines: [{ id: 'x', personId: 'p1', name: 'Morphine', status: 'active', orders: [{ id: 'o1', effectiveFrom: 0, effectiveTo: null, ...order }] }],
    ingredientGroups: [], doses, claims: [], snoozes: [], followups: [], routines: [], routineEvents: [], readings: [], notes: [], shifts: [], pickup: [],
  });
  const dose = (minAgo, now, extra = {}) => ({ id: `d${minAgo}`, medicineId: 'x', personId: 'p1', orderId: 'o1', status: 'given', amount: 0.5, at: now - minAgo * MIN, memberId: 'm2', ...extra });

  test('an as-needed dose a minute after the last one needs written words, not a preset tap', () => {
    const now = at(1, 12, 0);
    const prn = { type: 'prn', unit: 'mL', doseAmount: 0.5, minIntervalMinutes: 120 };
    const issues = checkDose({ state: mk(prn, [dose(1, now)]), medicineId: 'x', amount: 0.5, at: now, now, memberId: 'm1', memberRole: 'admin' });
    const soon = issues.find((i) => i.code === 'prnInterval');
    assert.ok(soon?.strong, JSON.stringify(issues));
    assert.equal(canSave(issues, 'Breakthrough pain'), false);
    assert.equal(canSave(issues, 'Breakthrough pain. Nurse Jo said give another now'), true);
    // Past half the gap it is an ordinary "too soon": one preset is enough.
    const later = checkDose({ state: mk(prn, [dose(90, now)]), medicineId: 'x', amount: 0.5, at: now, now, memberId: 'm1', memberRole: 'admin' });
    assert.ok(later.some((i) => i.code === 'prnInterval' && !i.strong));
    assert.equal(canSave(later, 'Breakthrough pain'), true);
  });

  test('two scheduled doses with no dose time (extra doses) are compared with each other', () => {
    const now = at(1, 12, 0);
    const sched = { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['20:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } };
    const issues = checkDose({ state: mk(sched, [dose(5, now, { amount: 1, slotKey: null })]), medicineId: 'x', slotKey: null, amount: 1, at: now, now, memberId: 'm1', memberRole: 'admin' });
    const near = issues.find((i) => i.code === 'recentDose');
    assert.ok(near?.strong, JSON.stringify(issues));
  });

  test('giving a scheduled dose hours before its time says so', () => {
    const now = at(1, 18, 30);
    const sched = { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['20:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } };
    const issues = checkDose({ state: mk(sched), medicineId: 'x', slotKey: '2026-06-01T20:00', amount: 1, at: now, now, memberId: 'm1', memberRole: 'admin' });
    const early = issues.find((i) => i.code === 'early');
    assert.ok(early, JSON.stringify(issues));
    assert.match(early.text, /1 h 30 min|90 min|1\.5 h/);
    assert.equal(canSave(issues, ''), true, 'early is a warning, not a stop');
  });

  test('the Give button waits for the claim check, the instructions, the hour and the reason', () => {
    const base = { mode: 'online', claiming: false, claimFailed: false, orderMoved: false, needHour: false, status: 'given', amount: 0.5, reason: '' };
    assert.deepEqual(giveGate([], base).ok, true);
    assert.match(giveGate([], { ...base, claiming: true }).why, /Checking/);
    assert.match(giveGate([], { ...base, mode: 'checking' }).why, /Checking/);
    assert.match(giveGate([], { ...base, claimFailed: true }).why, /Couldn’t check/);
    assert.equal(giveGate([], { ...base, mode: 'offline', claimFailed: true }).ok, true, 'offline record-only path does not wait for a claim');
    assert.match(giveGate([], { ...base, orderMoved: true }).why, /new instructions/);
    assert.match(giveGate([], { ...base, needHour: true }).why, /two times/);
    assert.match(giveGate([], { ...base, amount: NaN }).why, /amount/);
    assert.equal(giveGate([], { ...base, status: 'skipped', amount: null }).ok, true);
    const block = [{ code: 'prnInterval', severity: 'block', text: 'Too soon' }];
    assert.match(giveGate(block, base).why, /Needs a reason/);
    assert.equal(giveGate(block, { ...base, reason: 'Breakthrough pain' }).ok, true);
    const strong = [{ code: 'muchMore', severity: 'block', strong: true, text: 'Big' }];
    assert.match(giveGate(strong, { ...base, reason: 'Nurse said OK' }).why, /written reason/);
    const err = [{ code: 'future', severity: 'error', text: 'Time is in the future' }];
    assert.equal(giveGate(err, { ...base, reason: 'anything at all here' }).why, 'Time is in the future');
  });
});

