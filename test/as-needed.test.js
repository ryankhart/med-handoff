import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prnStatus, amountWarnings } from '../src/shared/as-needed.js';

const H = 3600000;
const g = (at, amount = 1) => ({ at, amount, status: 'given' });

test('no doses yet: allowed', () => {
  const s = prnStatus({ minIntervalMinutes: 240 }, [], 10 * H);
  assert.equal(s.allowedNow, true);
  assert.equal(s.nextAllowedAt, null);
});

test('minimum interval blocks until gap passes', () => {
  const s = prnStatus({ minIntervalMinutes: 240 }, [g(10 * H)], 12 * H);
  assert.equal(s.allowedNow, false);
  assert.equal(s.nextAllowedAt, 14 * H);
  assert.equal(s.reason, 'interval');
  assert.equal(prnStatus({ minIntervalMinutes: 240 }, [g(10 * H)], 14 * H).allowedNow, true);
});

test('skipped and refused doses do not count', () => {
  const s = prnStatus({ minIntervalMinutes: 240 }, [{ at: 10 * H, status: 'skipped' }, { at: 11 * H, status: 'refused' }], 12 * H);
  assert.equal(s.allowedNow, true);
});

test('max doses per rolling 24h', () => {
  const rules = { minIntervalMinutes: 60, maxDoses24h: 3 };
  const doses = [g(0), g(2 * H), g(4 * H)];
  const s = prnStatus(rules, doses, 6 * H);
  assert.equal(s.allowedNow, false);
  assert.equal(s.reason, 'maxDoses');
  assert.equal(s.nextAllowedAt, 24 * H); // first dose ages out
  assert.equal(s.remainingDoses24h, 0);
  assert.equal(prnStatus(rules, doses, 24 * H + 1).allowedNow, true);
});

test('max amount per rolling 24h with planned amount', () => {
  // Acetaminophen-style: 1000 mg doses, 3000 mg max.
  const rules = { minIntervalMinutes: 240, maxAmount24h: 3000, doseMin: 500, doseMax: 1000 };
  const doses = [g(0, 1000), g(5 * H, 1000), g(10 * H, 500)];
  const now = 15 * H;
  const s500 = prnStatus(rules, doses, now, 500);
  assert.equal(s500.allowedNow, true);
  assert.equal(s500.remainingAmount24h, 500);
  const s1000 = prnStatus(rules, doses, now, 1000);
  assert.equal(s1000.allowedNow, false);
  assert.equal(s1000.reason, 'maxAmount');
  assert.equal(s1000.nextAllowedAt, 24 * H);
});

test('later block wins when two rules block', () => {
  const rules = { minIntervalMinutes: 600, maxDoses24h: 2 };
  const doses = [g(0), g(20 * H)];
  const s = prnStatus(rules, doses, 21 * H);
  assert.deepEqual(s.reasons.sort(), ['interval', 'maxDoses']);
  assert.equal(s.nextAllowedAt, 30 * H);
});

test('future-dated doses are ignored', () => {
  const s = prnStatus({ minIntervalMinutes: 240 }, [g(20 * H)], 10 * H);
  assert.equal(s.allowedNow, true);
});

test('amount warnings', () => {
  const r = { doseMin: 0.25, doseMax: 0.5 };
  assert.deepEqual(amountWarnings(r, 0.25), []);
  assert.equal(amountWarnings(r, 1)[0].code, 'aboveRange');
  assert.equal(amountWarnings(r, 0.1)[0].code, 'belowRange');
  assert.equal(amountWarnings(r, 0)[0].code, 'nonPositive');
});
