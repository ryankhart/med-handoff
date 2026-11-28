// Time-zone helpers built on Intl only. All instants are UTC epoch milliseconds.
// Wall-clock values are plain objects {y, m (1-12), d, hh, mm}.

const fmtCache = new Map();
function formatter(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
      weekday: 'short',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try { formatter(tz); return true; } catch { return false; }
}

/** Wall-clock parts of an instant in a zone. */
export function partsInZone(ms, tz) {
  const out = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) {
    if (p.type === 'weekday') out.dow = WEEKDAYS[p.value];
    else if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return { y: out.year, m: out.month, d: out.day, hh: out.hour, mm: out.minute, ss: out.second, dow: out.dow };
}

/** Offset of the zone from UTC at an instant, in ms (e.g. -8h for PST). */
export function offsetAt(ms, tz) {
  const p = partsInZone(ms, tz);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Every instant with this wall-clock time: two in the fall-back hour (1:30 happens twice), else one. */
export function zonedInstants({ y, m, d, hh = 0, mm = 0 }, tz) {
  const naive = Date.UTC(y, m - 1, d, hh, mm);
  return [...new Set([offsetAt(naive - 86400000, tz), offsetAt(naive + 86400000, tz), offsetAt(naive, tz)])]
    .map((o) => naive - o)
    .filter((t) => {
      const p = partsInZone(t, tz);
      return p.y === y && p.m === m && p.d === d && p.hh === hh && p.mm === mm;
    })
    .sort((a, b) => a - b);
}

/**
 * Convert a wall-clock time in a zone to an instant.
 * Nonexistent times (spring-forward gap) move forward by the gap length (2:30 -> 3:30).
 * Ambiguous times (fall-back overlap) resolve to the earlier instant.
 */
export function zonedToUtc({ y, m, d, hh = 0, mm = 0 }, tz) {
  const naive = Date.UTC(y, m - 1, d, hh, mm);
  // Candidate offsets: the offsets 1 day either side cover every real transition.
  const o1 = offsetAt(naive - 86400000, tz);
  const o2 = offsetAt(naive + 86400000, tz);
  const candidates = [...new Set([o1, o2, offsetAt(naive, tz)])]
    .map((o) => naive - o)
    .filter((t) => {
      const p = partsInZone(t, tz);
      return p.y === y && p.m === m && p.d === d && p.hh === hh && p.mm === mm;
    })
    .sort((a, b) => a - b);
  if (candidates.length) return candidates[0];
  // In a gap: use the offset in force before the transition, which lands after it
  // (2:30 PST-equivalent = 3:30 PDT).
  return naive - o1;
}

export function addDays({ y, m, d }, n) {
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

export function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Whole days from date a to date b (calendar days, ignoring time). */
export function dayDiff(a, b) {
  return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86400000);
}

export function dowOf({ y, m, d }) {
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** "YYYY-MM-DD" helpers. */
export function parseDate(s) {
  const mt = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
  if (!mt) return null;
  return { y: +mt[1], m: +mt[2], d: +mt[3] };
}
export function formatDate({ y, m, d }) {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
export function parseHm(s) {
  const mt = /^(\d{1,2}):(\d{2})$/.exec(s || '');
  if (!mt) return null;
  const hh = +mt[1], mm = +mt[2];
  if (hh > 23 || mm > 59) return null;
  return { hh, mm };
}

/** Start of the local day containing ms, as an instant. */
export function startOfLocalDay(ms, tz) {
  const p = partsInZone(ms, tz);
  return zonedToUtc({ y: p.y, m: p.m, d: p.d, hh: 0, mm: 0 }, tz);
}
