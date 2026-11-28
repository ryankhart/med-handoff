// Schedule engine: turns a schedule definition into due times (occurrences).
// Pure functions, shared by server and browser.
//
// Schedule shapes (all fields validated by validateSchedule):
//   { kind: 'times',    times: ['08:00','20:00'], weekdays: null | [0..6], everyNDays: 1,
//                       startDate: 'YYYY-MM-DD', endDate: null | 'YYYY-MM-DD' }
//   { kind: 'monthly',  times: ['09:00'], monthDays: [1, 15, 31], startDate, endDate }
//                       (a day past the end of a short month falls on its last day)
//   { kind: 'interval', everyMinutes: 240, firstDueAt: <ms>, endAt: null | <ms>,
//                       anchor: 'fixed' | 'lastDose' }
//                       'fixed'    -> firstDueAt + k * every (elapsed time, not wall clock)
//                       'lastDose' -> one occurrence at lastGiven + every (or firstDueAt if never given)
//
// Every occurrence has a stable `key` identifying its slot. For wall-clock kinds the key is
// the local date and time ("2026-03-08T02:30"), so a dose logged against a slot stays matched
// even when DST moves the instant. For fixed intervals the key is the step number.

import { parseDate, parseHm, formatDate, addDays, dayDiff, dowOf, daysInMonth, zonedToUtc, partsInZone } from './time.js';

// A guard against runaway lists, well above the longest report (3 months of a dose every 15 minutes
// is 8,928). Callers that must be complete check against it (reports).
export const MAX_OCCURRENCES = 20000;

export function validateSchedule(s) {
  const errors = [];
  if (!s || typeof s !== 'object') return ['Schedule missing'];
  if (s.kind === 'times' || s.kind === 'monthly') {
    if (!Array.isArray(s.times) || s.times.length === 0) errors.push('Add at least one time');
    else if (s.times.some((t) => !parseHm(t))) errors.push('Times must look like 08:00');
    else if (new Set(s.times).size !== s.times.length) errors.push('Times must not repeat');
    if (!parseDate(s.startDate)) errors.push('Start date is required');
    if (s.endDate != null && !parseDate(s.endDate)) errors.push('End date is invalid');
    if (s.endDate && parseDate(s.startDate) && s.endDate < s.startDate) errors.push('End date is before start date');
    if (s.kind === 'times') {
      if (s.weekdays != null && (!Array.isArray(s.weekdays) || s.weekdays.length === 0 || s.weekdays.some((d) => !Number.isInteger(d) || d < 0 || d > 6))) errors.push('Pick at least one weekday');
      const n = s.everyNDays ?? 1;
      if (!Number.isInteger(n) || n < 1 || n > 365) errors.push('Repeat every 1–365 days');
      if (n > 1 && s.weekdays != null) errors.push('Use either weekdays or every N days, not both');
    } else {
      if (!Array.isArray(s.monthDays) || s.monthDays.length === 0 || s.monthDays.some((d) => !Number.isInteger(d) || d < 1 || d > 31)) errors.push('Pick days of the month (1–31)');
    }
  } else if (s.kind === 'interval') {
    if (!Number.isInteger(s.everyMinutes) || s.everyMinutes < 15 || s.everyMinutes > 60 * 24 * 31) errors.push('Interval must be between 15 minutes and 31 days');
    if (!Number.isFinite(s.firstDueAt)) errors.push('First dose time is required');
    if (s.endAt != null && !Number.isFinite(s.endAt)) errors.push('End time is invalid');
    if (s.anchor && s.anchor !== 'fixed' && s.anchor !== 'lastDose') errors.push('Unknown interval anchor');
  } else {
    errors.push('Unknown schedule type');
  }
  return errors;
}

function slotKey(date, hm) {
  return `${formatDate(date)}T${hm}`;
}

function dayMatches(s, date, start) {
  if (s.kind === 'monthly') {
    const dim = daysInMonth(date.y, date.m);
    return s.monthDays.some((md) => Math.min(md, dim) === date.d);
  }
  if (s.weekdays) return s.weekdays.includes(dowOf(date));
  const n = s.everyNDays ?? 1;
  return dayDiff(start, date) % n === 0;
}

/**
 * Occurrences with from <= at < to, sorted by time.
 * @param {object} s schedule
 * @param {number} from ms
 * @param {number} to ms
 * @param {string} tz IANA zone of the household
 * @param {{lastGivenAt?: number|null}} ctx needed for anchor 'lastDose'
 */
export function occurrences(s, from, to, tz, ctx = {}) {
  if (to <= from) return [];
  if (s.kind === 'interval') return intervalOccurrences(s, from, to, ctx);

  const start = parseDate(s.startDate);
  const end = s.endDate ? parseDate(s.endDate) : null;
  const times = [...s.times].sort();
  // Walk local dates from (from - 1 day) to (to + 1 day) to cover zone offsets.
  const fp = partsInZone(from, tz);
  const tp = partsInZone(to, tz);
  let date = addDays({ y: fp.y, m: fp.m, d: fp.d }, -1);
  const last = addDays({ y: tp.y, m: tp.m, d: tp.d }, 1);
  if (dayDiff(date, start) > 0) date = start;
  const out = [];
  while (dayDiff(date, last) >= 0) {
    if (end && dayDiff(end, date) > 0) break;
    if (dayDiff(start, date) >= 0 && dayMatches(s, date, start)) {
      for (const hm of times) {
        const { hh, mm } = parseHm(hm);
        const at = zonedToUtc({ ...date, hh, mm }, tz);
        if (at >= from && at < to) out.push({ at, key: slotKey(date, hm) });
      }
    }
    if (out.length > MAX_OCCURRENCES) break;
    date = addDays(date, 1);
  }
  out.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1));
  // Two local times can map to one instant at a DST gap (02:30 -> 03:30 alongside 03:30).
  // Keep both slots: they are distinct doses the household asked for.
  return out;
}

function intervalOccurrences(s, from, to, ctx) {
  const step = s.everyMinutes * 60000;
  const endAt = s.endAt ?? Infinity;
  if (s.anchor === 'lastDose') {
    let at = ctx.lastGivenAt != null ? Math.max(ctx.lastGivenAt + step, s.firstDueAt) : s.firstDueAt;
    if (ctx.notBefore != null) at = Math.max(at, ctx.notBefore);
    if (at >= from && at < to && at <= endAt) return [{ at, key: `after:${ctx.lastGivenAt ?? 'start'}` }];
    return [];
  }
  const out = [];
  let k = Math.max(0, Math.ceil((from - s.firstDueAt) / step));
  for (; out.length <= MAX_OCCURRENCES; k++) {
    const at = s.firstDueAt + k * step;
    if (at >= to || at > endAt) break;
    if (at >= from) out.push({ at, key: `step:${k}` });
  }
  return out;
}

/** Next occurrence at or after `from`, searching up to `horizonDays` ahead. */
export function nextOccurrence(s, from, tz, ctx = {}, horizonDays = 400) {
  let windowStart = from;
  const step = 7 * 86400000;
  const limit = from + horizonDays * 86400000;
  while (windowStart < limit) {
    const list = occurrences(s, windowStart, Math.min(windowStart + step, limit), tz, ctx);
    if (list.length) return list[0];
    windowStart += step;
  }
  return null;
}

/** Human summary, e.g. "Every day at 8:00 am and 8:00 pm". */
export function describeSchedule(s, fmtTime = (hm) => hm) {
  const times = (s.times || []).slice().sort().map(fmtTime);
  const list = joinList(times);
  if (s.kind === 'times') {
    if (s.weekdays) {
      const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      const days = s.weekdays.length === 7 ? 'Every day' : joinList([...s.weekdays].sort().map((d) => names[d]));
      return `${days} at ${list}`;
    }
    const n = s.everyNDays ?? 1;
    return `${n === 1 ? 'Every day' : `Every ${n} days`} at ${list}`;
  }
  if (s.kind === 'monthly') {
    const days = [...s.monthDays].sort((a, b) => a - b).map(ordinal);
    return `Monthly on the ${joinList(days)} at ${list}`;
  }
  if (s.kind === 'interval') {
    const every = humanMinutes(s.everyMinutes);
    return s.anchor === 'lastDose' ? `Every ${every} after the last dose` : `Every ${every}`;
  }
  return '';
}

export function humanMinutes(min) {
  if (min % 1440 === 0) return min === 1440 ? 'day' : `${min / 1440} days`;
  if (min % 60 === 0) return min === 60 ? 'hour' : `${min / 60} hours`;
  if (min > 60) return `${Math.floor(min / 60)} h ${min % 60} min`;
  return `${min} minutes`;
}

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function joinList(a) {
  if (a.length <= 1) return a.join('');
  return `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`;
}
