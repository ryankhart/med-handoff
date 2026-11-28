// Readings recorded in different units (99.8 °F by one caregiver, 37.7 °C by the next) are drawn
// on one chart in a single unit, so a unit switch doesn't look like a fever breaking or a sudden
// weight loss. The entries themselves keep the unit they were recorded in.

const TO_BASE = {
  // base unit per group: °C, kg, mg/dL
  '°C': { group: 'temp', to: (v) => v, from: (v) => v },
  '°F': { group: 'temp', to: (v) => ((v - 32) * 5) / 9, from: (v) => (v * 9) / 5 + 32 },
  kg: { group: 'mass', to: (v) => v, from: (v) => v },
  lb: { group: 'mass', to: (v) => v * 0.45359237, from: (v) => v / 0.45359237 },
  'mg/dL': { group: 'glucose', to: (v) => v, from: (v) => v },
  'mmol/L': { group: 'glucose', to: (v) => v * 18.016, from: (v) => v / 18.016 },
};

/** Convert a value between two units; null when they can't be converted. */
export function convertUnit(value, from, to) {
  if (value == null || !Number.isFinite(value)) return null;
  if ((from || '') === (to || '')) return value;
  const a = TO_BASE[from], b = TO_BASE[to];
  if (!a || !b || a.group !== b.group) return null;
  return b.from(a.to(value));
}

/**
 * Pick one chart unit (the newest entry's) and convert every point to it. Entries without a unit
 * are taken to be in `defaultUnit`. Points that can't be converted are left off the chart and
 * counted in `skipped`. Returns { unit, pts, converted, skipped }.
 */
export function chartPoints(list, defaultUnit = '') {
  const withValue = list.filter((r) => r.value != null);
  const unitOf = (r) => r.unit || defaultUnit || '';
  const unit = withValue.length ? unitOf(withValue[withValue.length - 1]) : defaultUnit || '';
  let converted = 0, skipped = 0;
  const pts = [];
  for (const r of withValue) {
    const u = unitOf(r);
    const value = convertUnit(r.value, u, unit);
    const value2 = r.value2 == null ? null : convertUnit(r.value2, u, unit);
    if (value == null || (r.value2 != null && value2 == null)) { skipped++; continue; }
    if (u !== unit) converted++;
    pts.push({ ...r, value, value2, unit });
  }
  return { unit, pts, converted, skipped };
}
