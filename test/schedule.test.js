import { test } from 'node:test';
import assert from 'node:assert/strict';
import { occurrences, validateSchedule, nextOccurrence, describeSchedule } from '../src/shared/schedule.js';
import { zonedToUtc } from '../src/shared/time.js';

const LA = 'America/Los_Angeles';
const at = (y, m, d, hh, mm = 0) => zonedToUtc({ y, m, d, hh, mm }, LA);
const iso = (list) => list.map((o) => new Date(o.at).toISOString());

test('daily times across one day', () => {
  const s = { kind: 'times', times: ['20:00', '08:00'], weekdays: null, everyNDays: 1, startDate: '2026-06-01', endDate: null };
  assert.deepEqual(validateSchedule(s), []);
  const list = occurrences(s, at(2026, 6, 1, 0), at(2026, 6, 2, 0), LA);
  assert.deepEqual(list.map((o) => o.key), ['2026-06-01T08:00', '2026-06-01T20:00']);
  assert.deepEqual(iso(list), ['2026-06-01T15:00:00.000Z', '2026-06-02T03:00:00.000Z']);
});

test('start and end dates are inclusive', () => {
  const s = { kind: 'times', times: ['09:00'], weekdays: null, everyNDays: 1, startDate: '2026-06-03', endDate: '2026-06-05' };
  const list = occurrences(s, at(2026, 6, 1, 0), at(2026, 6, 10, 0), LA);
  assert.deepEqual(list.map((o) => o.key), ['2026-06-03T09:00', '2026-06-04T09:00', '2026-06-05T09:00']);
});

test('weekdays filter', () => {
  // 2026-06-01 is a Monday.
  const s = { kind: 'times', times: ['09:00'], weekdays: [1, 3, 5], everyNDays: 1, startDate: '2026-06-01', endDate: null };
  const list = occurrences(s, at(2026, 6, 1, 0), at(2026, 6, 8, 0), LA);
  assert.deepEqual(list.map((o) => o.key), ['2026-06-01T09:00', '2026-06-03T09:00', '2026-06-05T09:00']);
});

test('every N days counts from the start date', () => {
  const s = { kind: 'times', times: ['09:00'], weekdays: null, everyNDays: 3, startDate: '2026-06-01', endDate: null };
  const list = occurrences(s, at(2026, 6, 2, 0), at(2026, 6, 12, 0), LA);
  assert.deepEqual(list.map((o) => o.key), ['2026-06-04T09:00', '2026-06-07T09:00', '2026-06-10T09:00']);
});

test('monthly clamps to the last day of short months', () => {
  const s = { kind: 'monthly', times: ['09:00'], monthDays: [31], startDate: '2026-01-01', endDate: null };
  const list = occurrences(s, at(2026, 1, 1, 0), at(2026, 5, 1, 0), LA);
  assert.deepEqual(list.map((o) => o.key), ['2026-01-31T09:00', '2026-02-28T09:00', '2026-03-31T09:00', '2026-04-30T09:00']);
});

test('monthly with two days that clamp to the same day yields one dose', () => {
  const s = { kind: 'monthly', times: ['09:00'], monthDays: [30, 31], startDate: '2026-02-01', endDate: null };
  const list = occurrences(s, at(2026, 2, 1, 0), at(2026, 3, 1, 0), LA);
  assert.deepEqual(list.map((o) => o.key), ['2026-02-28T09:00']);
});

test('spring forward: 02:30 dose happens at 03:30 and keeps its slot key', () => {
  const s = { kind: 'times', times: ['02:30', '08:00'], weekdays: null, everyNDays: 1, startDate: '2026-03-01', endDate: null };
  const list = occurrences(s, at(2026, 3, 8, 0), at(2026, 3, 9, 0), LA);
  assert.deepEqual(list.map((o) => o.key), ['2026-03-08T02:30', '2026-03-08T08:00']);
  assert.deepEqual(iso(list), ['2026-03-08T10:30:00.000Z', '2026-03-08T15:00:00.000Z']);
});

test('fall back: 01:30 dose happens once', () => {
  const s = { kind: 'times', times: ['01:30'], weekdays: null, everyNDays: 1, startDate: '2026-10-01', endDate: null };
  const list = occurrences(s, at(2026, 11, 1, 0), at(2026, 11, 2, 0), LA);
  assert.equal(list.length, 1);
  assert.equal(list[0].key, '2026-11-01T01:30');
});

test('fixed interval is elapsed time across DST', () => {
  const s = { kind: 'interval', everyMinutes: 240, firstDueAt: at(2026, 3, 7, 22), endAt: null, anchor: 'fixed' };
  const list = occurrences(s, at(2026, 3, 7, 21), at(2026, 3, 8, 12), LA);
  // 22:00 PST, then +4h elapsed = 03:00 PDT (wall clock jumped), 07:00, 11:00.
  assert.deepEqual(iso(list), ['2026-03-08T06:00:00.000Z', '2026-03-08T10:00:00.000Z', '2026-03-08T14:00:00.000Z', '2026-03-08T18:00:00.000Z']);
  assert.deepEqual(list.map((o) => o.key), ['step:0', 'step:1', 'step:2', 'step:3']);
});

test('fixed interval respects end time', () => {
  const s = { kind: 'interval', everyMinutes: 60, firstDueAt: 0, endAt: 2 * 3600000, anchor: 'fixed' };
  assert.equal(occurrences(s, 0, 10 * 3600000, LA).length, 3);
});

test('interval after last dose', () => {
  const s = { kind: 'interval', everyMinutes: 360, firstDueAt: 1000, endAt: null, anchor: 'lastDose' };
  assert.deepEqual(occurrences(s, 0, 1e9, LA, {}).map((o) => o.at), [1000]);
  const last = 5 * 3600000;
  assert.deepEqual(occurrences(s, 0, 1e9, LA, { lastGivenAt: last }).map((o) => o.at), [last + 6 * 3600000]);
});

test('nextOccurrence finds a monthly dose weeks ahead', () => {
  const s = { kind: 'monthly', times: ['09:00'], monthDays: [15], startDate: '2026-01-01', endDate: null };
  const n = nextOccurrence(s, at(2026, 6, 16, 0), LA);
  assert.equal(n.key, '2026-07-15T09:00');
});

test('validation catches bad input', () => {
  assert.ok(validateSchedule({ kind: 'times', times: [], startDate: '2026-01-01' }).length);
  assert.ok(validateSchedule({ kind: 'times', times: ['25:00'], startDate: '2026-01-01' }).length);
  assert.ok(validateSchedule({ kind: 'times', times: ['08:00'], startDate: '2026-02-01', endDate: '2026-01-01' }).length);
  assert.ok(validateSchedule({ kind: 'interval', everyMinutes: 5, firstDueAt: 0 }).length);
  assert.ok(validateSchedule({ kind: 'nope' }).length);
});

test('describe', () => {
  assert.equal(describeSchedule({ kind: 'times', times: ['20:00', '08:00'], weekdays: null, everyNDays: 1 }), 'Every day at 08:00 and 20:00');
  assert.equal(describeSchedule({ kind: 'interval', everyMinutes: 240, anchor: 'fixed' }), 'Every 4 hours');
  assert.equal(describeSchedule({ kind: 'monthly', times: ['09:00'], monthDays: [1, 15] }), 'Monthly on the 1st and 15th at 09:00');
});
