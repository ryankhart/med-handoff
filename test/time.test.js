import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zonedToUtc, partsInZone, offsetAt, startOfLocalDay } from '../src/shared/time.js';

const LA = 'America/Los_Angeles';

test('normal time converts both ways', () => {
  const t = zonedToUtc({ y: 2026, m: 6, d: 1, hh: 8, mm: 0 }, LA);
  assert.equal(new Date(t).toISOString(), '2026-06-01T15:00:00.000Z');
  const p = partsInZone(t, LA);
  assert.deepEqual([p.y, p.m, p.d, p.hh, p.mm], [2026, 6, 1, 8, 0]);
});

test('spring-forward gap moves forward', () => {
  // 2026-03-08 02:30 does not exist in LA.
  const t = zonedToUtc({ y: 2026, m: 3, d: 8, hh: 2, mm: 30 }, LA);
  assert.equal(new Date(t).toISOString(), '2026-03-08T10:30:00.000Z'); // 3:30 PDT
});

test('fall-back overlap picks earlier instant', () => {
  // 2026-11-01 01:30 happens twice in LA.
  const t = zonedToUtc({ y: 2026, m: 11, d: 1, hh: 1, mm: 30 }, LA);
  assert.equal(new Date(t).toISOString(), '2026-11-01T08:30:00.000Z'); // 1:30 PDT
});

test('offsets', () => {
  assert.equal(offsetAt(Date.UTC(2026, 0, 1), LA), -8 * 3600000);
  assert.equal(offsetAt(Date.UTC(2026, 6, 1), LA), -7 * 3600000);
  assert.equal(offsetAt(Date.UTC(2026, 6, 1), 'Asia/Kolkata'), 5.5 * 3600000);
});

test('start of local day', () => {
  const t = startOfLocalDay(Date.UTC(2026, 5, 1, 20), LA);
  assert.equal(new Date(t).toISOString(), '2026-06-01T07:00:00.000Z');
});
