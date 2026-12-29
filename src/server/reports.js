// Printable report (medication administration record + timeline) and CSV export.

import { map, loadMedicines, withPauses } from './store.js';
import { escapeHtml as e } from './http.js';
import { HttpError } from './http.js';
import { parseDate, zonedToUtc, partsInZone, formatDate, addDays, dayDiff } from '../shared/time.js';
import { fmtAmount, strengthText, medOccurrences, chainSlotTimes, chainOthers, chainDoses, handedOver, settingsOf, occurrenceState } from '../shared/engine.js';
import { describeSchedule, MAX_OCCURRENCES } from '../shared/schedule.js';

const DAY = 86400000;
const STATUS = { given: 'Given', skipped: 'Skipped', refused: 'Refused', notGiven: 'Not given' };
const READING_LABEL = { temperature: 'Temperature', pain: 'Pain', agitation: 'Agitation', breathing: 'Breathing', nausea: 'Nausea', pulse: 'Pulse', bp: 'Blood pressure', spo2: 'Oxygen', respRate: 'Breaths/min', glucose: 'Glucose', bowel: 'Bowel movement', sleep: 'Sleep', intake: 'Eating/drinking', weight: 'Weight', custom: 'Reading' };

function range(household, query, now) {
  const tz = household.tz;
  const today = partsInZone(now, tz);
  const toDate = parseDate(query.to) || { y: today.y, m: today.m, d: today.d };
  const fromDate = parseDate(query.from) || addDays(toDate, -6);
  if (dayDiff(fromDate, toDate) < 0) throw new HttpError(400, 'Start is after end');
  if (dayDiff(fromDate, toDate) > 92) throw new HttpError(400, 'Choose at most 3 months');
  return { fromDate, toDate, from: zonedToUtc({ ...fromDate, hh: 0, mm: 0 }, tz), to: zonedToUtc({ ...addDays(toDate, 1), hh: 0, mm: 0 }, tz) };
}

function load(db, householdId, query, now, guest = false) {
  const household = map.household(db.get('SELECT * FROM households WHERE id = ?', householdId));
  const [person] = withPauses(db, householdId, [map.person(db.get('SELECT * FROM people WHERE id = ? AND household_id = ?', query.personId, householdId))]);
  if (!person) throw new HttpError(404, 'Choose a person');
  let r = range(household, query, now);
  let episode = null;
  if (query.episodeId) {
    episode = map.episode(db.get('SELECT * FROM episodes WHERE id = ? AND household_id = ?', query.episodeId, householdId));
    // An episode of someone else would put one person's name over another's dates.
    if (!episode) throw new HttpError(404, 'That episode no longer exists. Choose another or use dates');
    if (episode.personId !== person.id) throw new HttpError(400, `That episode is for someone else, not ${person.name}. Choose one of ${person.name}’s episodes or use dates`);
    {
      const a = partsInZone(episode.startedAt, household.tz);
      const b = partsInZone(episode.endedAt ?? now, household.tz);
      r = range(household, { from: formatDate(a), to: formatDate(b) }, now);
    }
  }
  // A guest link shows what existed when it was shared, never records added later.
  if (guest && Number.isFinite(query.until)) r = { ...r, to: Math.min(r.to, query.until) };
  const members = new Map(db.all('SELECT * FROM members WHERE household_id = ?', householdId).map((m) => [m.id, map.member(m)]));
  const meds = loadMedicines(db, householdId).filter((m) => m.personId === person.id);
  const medIds = meds.map((m) => m.id);
  const ph = medIds.map(() => '?').join(',') || "''";
  return {
    household, person, episode, members, meds, ...r,
    doses: db.all(`SELECT * FROM doses WHERE person_id = ? AND at >= ? AND at < ? ORDER BY at`, person.id, r.from, r.to).map(map.dose),
    // "Every N hours after the last dose" times inside the range depend on doses just before it.
    priorDoses: db.all(`SELECT * FROM doses WHERE person_id = ? AND at >= ? AND at < ? AND deleted_at IS NULL ORDER BY at`, person.id, r.from - 3 * DAY, r.from).map(map.dose),
    // A dose time near the end of the range can be given just after it (the 11:30 pm dose at 12:10
    // am). Used only to tell that a dose time was dealt with, never listed. A guest link still sees
    // nothing recorded after it was shared.
    // An "after the last dose" time inside the range counts from the last dose before it, however
    // long before: each medicine's newest dose before the range, so a later dose can't move it.
    anchorDoses: medIds.map((id) => db.get('SELECT * FROM doses WHERE medicine_id = ? AND at < ? AND deleted_at IS NULL ORDER BY at DESC LIMIT 1', id, r.from - 3 * DAY)).filter(Boolean).map(map.dose),
    laterDoses: db.all(`SELECT * FROM doses WHERE person_id = ? AND at >= ? AND at < ? AND deleted_at IS NULL ORDER BY at`, person.id, r.to, guest && Number.isFinite(query.until) ? Math.min(r.to + DAY / 2, query.until) : r.to + DAY / 2).map(map.dose),
    readings: db.all('SELECT * FROM readings WHERE person_id = ? AND at >= ? AND at < ? AND deleted_at IS NULL ORDER BY at', person.id, r.from, r.to).map(map.reading),
    // Household-wide notes (e.g. handoff notes) can mention other people, so guests only get notes about this person.
    notes: db.all(`SELECT * FROM notes WHERE household_id = ? AND (person_id = ?${guest ? '' : ' OR person_id IS NULL'}) AND at >= ? AND at < ? AND deleted_at IS NULL ORDER BY at`, householdId, person.id, r.from, r.to).map(map.note),
    stock: db.all(`SELECT * FROM stock_events WHERE medicine_id IN (${ph}) AND at >= ? AND at < ? ORDER BY at`, ...medIds, r.from, r.to).map(map.stockEvent),
    revisions: db.all(`SELECT r.* FROM dose_revisions r JOIN doses d ON d.id = r.dose_id WHERE d.person_id = ? AND r.changed_at >= ? AND r.changed_at < ? ORDER BY r.changed_at`, person.id, r.from, r.to),
  };
}

const clock = (ms, tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
const dateLabel = (ms, tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(ms));
const full = (ms, tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));
// "20:00" as "8:00 PM", the same way the report writes every other time.
const hm12 = (hm) => { const [h, m] = hm.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
const initials = (name) => (name || '?').split(/\s+/).map((w) => w[0]).join('').slice(0, 3).toUpperCase();

function readingValue(r) {
  if (r.type === 'bp') return `${r.value}/${r.value2}`;
  if (r.value != null) return `${r.value}${r.unit ? ' ' + r.unit : ''}${['pain', 'agitation', 'nausea'].includes(r.type) ? '/10' : ''}`;
  return r.text || '';
}

export function renderReport(db, householdId, query, now, { guest = false, viewer = '', expiresAt = null } = {}) {
  const d = load(db, householdId, query, now, guest);
  const tz = d.household.tz;
  const who = (id) => d.members.get(id)?.name ?? 'Unknown';
  const days = [];
  for (let x = d.fromDate; dayDiff(x, d.toDate) >= 0; x = addDays(x, 1)) days.push(x);

  // Order list with changes in range.
  const medsHtml = d.meds.map((m) => {
    const versions = m.orders.filter((o) => o.effectiveFrom < d.to && (o.effectiveTo == null || o.effectiveTo > d.from));
    if (!versions.length && !d.doses.some((x) => x.medicineId === m.id)) return '';
    return `<tr><td><b>${e(m.name)}</b>${m.form ? `<br><span class="muted">${e(m.form)}</span>` : ''}${m.controlled ? '<br><span class="tag">Controlled</span>' : ''}${m.status !== 'active' ? `<br><span class="tag">${e(m.status)}</span>` : ''}</td><td>${versions.map((o) => `<div class="ver">${orderSummary(o)}<div class="muted">From ${e(full(o.effectiveFrom, tz))}${o.effectiveTo ? ` to ${e(full(o.effectiveTo, tz))}` : ''} · v${o.version}${o.changeNote ? ` · ${e(o.changeNote)}` : ''}${o.orderedBy ? ` · ordered by ${e(o.orderedBy)}${o.orderedHow ? ` (${e(o.orderedHow)})` : ''}` : ''} · entered by ${e(who(o.createdBy))}${o.needsReview ? ' · <b>not yet checked by an admin</b>' : ''}</div></div>`).join('')}</td></tr>`;
  }).join('');

  // MAR grid: rows = medicines, columns = days. Scheduled times nobody recorded are shown as
  // "not recorded", so a missed dose doesn't look the same as no dose being due.
  // Times that fell while the medicine was held or stopped weren't due, so they are left out (and
  // the day says "on hold"); times before a hold or after it was resumed still count.
  const settings = settingsOf(d.household);
  const offFor = (m) => {
    // Held or stopped, or the person's care paused.
    const p = [...(m.offPeriods || []), ...(d.person.pausedPeriods || [])].map((x) => ({ from: x.from, to: x.to ?? Infinity }));
    // No record of when it went off hold (older data): treat the whole range as off, as before.
    return m.status !== 'active' && !p.some((x) => x.to === Infinity) ? [...p, { from: -Infinity, to: Infinity }] : p;
  };
  const scheduledIn = (m) => {
    const off = offFor(m);
    // A dose time that moved to the entry that replaced this one (another unit) is listed there.
    // Read a little past the range: a dose time counts as missed once the next one has come (as on
    // Today), and the next one may fall just after the range ends.
    // As on Today: the doses of the medicine's other entries (switched to another unit) count for
    // "after the last dose" times, without being taken as this entry's dose times.
    const own = [...d.anchorDoses, ...d.priorDoses, ...d.doses, ...d.laterDoses].filter((x) => x.medicineId === m.id && !x.deletedAt);
    const others = chainOthers(lineageState, m).length ? chainDoses(chainState, m).filter((x) => !x.deletedAt).map((x) => ({ ...x, medicineId: m.id, slotKey: null })) : [];
    const raw = medOccurrences(m, d.from, Math.min(d.to + settings.missedAfterMin * 60000, now), tz, [...own, ...others]);
    // A list cut off at the guard would leave later days blank where "not recorded" belongs.
    if (raw.length >= MAX_OCCURRENCES) throw new HttpError(400, `${m.name} has too many dose times in this range to list them all. Choose a shorter range.`);
    const nextAt = new Map(raw.map((o, i) => [o.id, raw[i + 1]?.at ?? null]));
    const all = raw.filter((o) => o.at < d.to && !handedOver(lineageState, m, o)).map((o) => ({ ...o, nextAt: nextAt.get(o.id) }));
    const isOff = (o) => off.some((p) => o.at >= p.from && o.at < p.to);
    return { occs: all.filter((o) => !isOff(o)), held: all.filter(isOff) };
  };
  const lineageState = { household: d.household, medicines: d.meds, doses: [...d.priorDoses, ...d.doses, ...d.laterDoses], claims: [] };
  const chainState = { ...lineageState, doses: [...d.anchorDoses, ...lineageState.doses] };
  const preCache = new Map();
  const preTimes = (m) => {
    if (!chainOthers(lineageState, m).length) return new Map();
    if (!preCache.has(m.id)) preCache.set(m.id, chainSlotTimes(lineageState, m, tz));
    return preCache.get(m.id);
  };
  // "Not recorded" only once a dose time counts as missed, as on Today (not the 11:59 pm dose at
  // midnight): after the household's missed-after time, or sooner once the next dose time has come.
  const isMissed = (o) => occurrenceState(o, null, now, settings, o.nextAt).state === 'missed';
  const done = new Map();
  const doneFor = (m) => {
    if (!done.has(m.id)) done.set(m.id, new Set(lineageState.doses.filter((x) => x.medicineId === m.id && !x.deletedAt && x.slotKey).map((x) => x.slotKey)));
    return done.get(m.id);
  };
  const grid = d.meds.map((m) => ({ m, ...scheduledIn(m) })).filter(({ m, occs }) => occs.length || d.doses.some((x) => x.medicineId === m.id)).map(({ m, occs, held }) => {
    const cells = days.map((day) => {
      const start = zonedToUtc({ ...day, hh: 0, mm: 0 }, tz);
      const end = zonedToUtc({ ...addDays(day, 1), hh: 0, mm: 0 }, tz);
      const list = d.doses.filter((x) => x.medicineId === m.id && x.at >= start && x.at < end);
      // A dose time dealt with by a dose just before or after the range, or by another entry of the
      // medicine (another unit), isn't missing.
      const done = doneFor(m);
      const missing = occs.filter((o) => o.at >= start && o.at < end && !done.has(o.key) && !preTimes(m).has(o.at) && isMissed(o));
      const rows = [...list.map((x) => ({ at: x.at, x })), ...missing.map((o) => ({ at: o.at, miss: o }))].sort((a, b) => a.at - b.at);
      const heldToday = held.filter((o) => o.at >= start && o.at < end && !done.has(o.key)).length;
      return `<td>${heldToday ? `<div class="muted">${heldToday} time${heldToday > 1 ? 's' : ''} on hold</div>` : ''}${rows.map(({ x, miss, at }) => {
        if (miss) return `<div class="miss">${e(clock(at, tz))} not recorded</div>`;
        const o = m.orders.find((v) => v.id === x.orderId);
        const cls = x.deletedAt ? 'del' : x.status !== 'given' ? 'not' : x.conflict ? 'warn' : '';
        return `<div class="${cls}">${e(clock(x.at, tz))} ${x.status === 'given' ? e(fmtAmount(x.amount, o?.unit)) : e(STATUS[x.status])} <span class="init">${e(initials(who(x.memberId)))}</span>${x.overrideReason ? ' ⚠' : ''}</div>`;
      }).join('')}</td>`;
    }).join('');
    return `<tr><th>${e(m.name)}</th>${cells}</tr>`;
  }).join('');

  // Timeline.
  const events = [
    ...d.doses.map((x) => ({ at: x.at, kind: 'dose', x })),
    ...d.readings.map((x) => ({ at: x.at, kind: 'reading', x })),
    ...d.notes.map((x) => ({ at: x.at, kind: 'note', x })),
    ...d.stock.filter((x) => x.reason !== 'dose').map((x) => ({ at: x.at, kind: 'stock', x })),
  ].sort((a, b) => a.at - b.at);
  const medById = new Map(d.meds.map((m) => [m.id, m]));
  let lastDay = '';
  const timeline = events.map((ev) => {
    const dl = dateLabel(ev.at, tz);
    const head = dl !== lastDay ? `<tr class="day"><td colspan="3">${e(dl)}</td></tr>` : '';
    lastDay = dl;
    let text = '';
    if (ev.kind === 'dose') {
      const x = ev.x;
      const m = medById.get(x.medicineId);
      const o = m?.orders.find((v) => v.id === x.orderId);
      const conv = x.status === 'given' ? strengthText(o, x.amount) : '';
      text = `<b>${e(m?.name ?? 'Medicine')}</b> — ${e(STATUS[x.status])}${x.status === 'given' ? ` ${e(fmtAmount(x.amount, o?.unit))}${conv ? ` (${e(conv)})` : ''}` : ''}`;
      if (x.slotKey && /^\d{4}-/.test(x.slotKey)) text +=` <span class="muted">for the ${e(x.slotKey.slice(11))} dose</span>`;
      if (x.painBefore != null) text += ` · pain before ${x.painBefore}/10`;
      if (x.at < x.loggedAt - 5 * 60000) text += ` <span class="muted">· recorded ${e(full(x.loggedAt, tz))}</span>`;
      if (x.offline) text += ' <span class="tag">recorded offline</span>';
      if (x.overrideReason) text += `<div class="warnline">Override: ${e(x.overrideReason)} (${e((x.issues || []).filter((i) => i.severity === 'block').map((i) => i.text).join('; '))})</div>`;
      if (x.conflict) text += `<div class="warnline">Possible overlap with another dose${x.conflictResolvedAt ? ` — checked by ${e(who(x.conflictResolvedBy))}` : ' — not yet checked'}</div>`;
      if (x.deletedAt) text = `<s>${text}</s> <span class="tag">removed by ${e(who(x.deletedBy))}</span>`;
      if (x.revision > 1) text += ' <span class="muted">(edited)</span>';
      if (x.note) text += `<div class="muted">${e(x.note)}</div>`;
    } else if (ev.kind === 'reading') {
      const x = ev.x;
      text = `${e(x.label || READING_LABEL[x.type] || x.type)}: <b>${e(readingValue(x))}</b>${x.text && x.value != null ? ` — ${e(x.text)}` : ''}${x.note ? `<div class="muted">${e(x.note)}</div>` : ''}`;
    } else if (ev.kind === 'note') {
      text = `${ev.x.kind === 'handoff' ? '<b>Handoff note:</b> ' : '<b>Note:</b> '}${e(ev.x.text)}`;
    } else {
      const x = ev.x;
      const m = medById.get(x.medicineId);
      const o = m ? m.orders[m.orders.length - 1] : null;
      text = `Stock — ${e(m?.name ?? '')}: ${e(x.reason)} ${x.delta > 0 ? '+' : ''}${e(fmtAmount(x.delta, o?.unit))}, now ${e(fmtAmount(x.qtyAfter, o?.unit))}${x.note ? ` — ${e(x.note)}` : ''}`;
    }
    const by = ev.x.memberId ? e(who(ev.x.memberId)) : '';
    return `${head}<tr><td class="t">${e(clock(ev.at, tz))}</td><td>${text}</td><td class="by">${by}</td></tr>`;
  }).join('');

  const given = d.doses.filter((x) => x.status === 'given' && !x.deletedAt);
  const overrides = d.doses.filter((x) => x.overrideReason && !x.deletedAt).length;
  const team = d.person.careTeam.length ? `<h2>Care team</h2><ul class="team">${d.person.careTeam.map((c) => `<li><b>${e(c.label)}</b> ${e(c.name)} ${e(c.phone)}${c.note ? ` — ${e(c.note)}` : ''}</li>`).join('')}</ul>` : '';
  const revs = d.revisions.length ? `<h2>Corrections</h2><table class="tl">${d.revisions.map((r) => `<tr><td class="t">${e(full(r.changed_at, tz))}</td><td>${e(r.reason)}</td><td class="by">${e(who(r.changed_by))}</td></tr>`).join('')}</table>` : '';
  const legend = '<p class="muted">Initials show who recorded each dose. ⚠ = recorded with an override reason. Times are in ' + e(tz) + '.</p>';

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${e(d.person.name)} — medication record</title>
<style>
:root{color-scheme:light}
body{font:14px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#111;margin:0;padding:16px;background:#fff}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:20px 0 8px;border-bottom:2px solid #111;padding-bottom:2px}
.muted{color:#555;font-size:12px}.tag{display:inline-block;border:1px solid #888;border-radius:4px;padding:0 4px;font-size:11px;margin-left:4px}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #bbb;padding:4px 6px;vertical-align:top;text-align:left}
.mar{overflow-x:auto}.mar table{min-width:${Math.max(600, days.length * 90)}px}.mar td div{white-space:nowrap;font-size:12px}
.mar th{background:#f2f2f2}.init{font-weight:700}.not{color:#555;font-style:italic}.warn{background:#fff3cd}.del{text-decoration:line-through;color:#888}.miss{color:#a32020;font-weight:700}
.tl td.t{white-space:nowrap;width:70px}.tl td.by{white-space:nowrap;width:90px;color:#333}.tl tr.day td{background:#f2f2f2;font-weight:700}
.warnline{color:#8a4b00;font-size:12px}.ver{margin-bottom:6px}.team{margin:0;padding-left:18px}
.summary{display:flex;gap:16px;flex-wrap:wrap;margin:8px 0}.summary div{border:1px solid #bbb;border-radius:6px;padding:6px 10px}
.banner{background:#eef6ff;border:1px solid #9cc3f5;border-radius:6px;padding:8px;margin-bottom:12px}
@media print{body{padding:0}.noprint{display:none}h2{break-after:avoid}tr{break-inside:avoid}}
</style></head><body>
${guest ? `<div class="banner noprint">Read-only report shared by the family, with records up to ${e(full(d.to, tz))}. This link stops working on ${e(full(expiresAt, tz))}. To print, use your browser's Print or Share menu.</div>` : `<div class="banner noprint">To print or save as PDF, use your browser's Print or Share menu.</div>`}
<h1>${e(d.person.name)} — medication record</h1>
<div class="muted">${e(dateLabel(d.from, tz))} to ${e(dateLabel(d.to - 1, tz))}${d.episode ? ` · Episode: ${e(d.episode.title)}` : ''} · ${e(d.household.name)} · generated ${e(full(now, tz))}${viewer ? ` by ${e(viewer)}` : ''}</div>
<div class="summary"><div><b>${given.length}</b> doses given</div><div><b>${d.doses.filter((x) => x.status !== 'given' && !x.deletedAt).length}</b> skipped / refused / not given</div><div><b>${overrides}</b> with override reason</div><div><b>${d.readings.length}</b> readings</div></div>
${team}
${d.person.notes ? `<h2>Notes about ${e(d.person.name)}</h2><p>${e(d.person.notes)}</p>` : ''}
<h2>Medicines and instructions</h2><table>${medsHtml || '<tr><td>No medicines</td></tr>'}</table>
<h2>Administration record</h2>${legend}<div class="mar"><table><tr><th>Medicine</th>${days.map((x) => `<th>${e(dateLabel(zonedToUtc({ ...x, hh: 12, mm: 0 }, tz), tz))}</th>`).join('')}</tr>${grid || `<tr><td colspan="${days.length + 1}">No doses recorded</td></tr>`}</table></div>
<h2>Timeline</h2><table class="tl">${timeline || '<tr><td>Nothing recorded</td></tr>'}</table>
${revs}
</body></html>`;
}

function orderSummary(o) {
  const parts = [];
  if (o.type === 'prn') {
    const dose = o.doseMin != null && o.doseMax != null && o.doseMin !== o.doseMax ? `${fmtAmount(o.doseMin)}–${fmtAmount(o.doseMax, o.unit)}` : fmtAmount(o.doseAmount ?? o.doseMin ?? o.doseMax, o.unit);
    parts.push(`<b>${e(dose)}</b> as needed, at least ${e(humanMin(o.minIntervalMinutes))} apart`);
    if (o.maxDoses24h) parts.push(`max ${o.maxDoses24h} doses/24 h`);
    if (o.maxAmount24h) parts.push(`max ${e(fmtAmount(o.maxAmount24h, o.unit))}/24 h`);
  } else {
    parts.push(`<b>${e(fmtAmount(o.doseAmount ?? o.doseMin, o.unit))}</b> ${e(describeSchedule(o.schedule, hm12))}`);
  }
  if (o.strengthAmount) parts.push(`strength ${e(fmtAmount(o.strengthAmount, o.strengthUnit))} per ${e(o.unit)}`);
  if (o.instructions) parts.push(e(o.instructions));
  return parts.join(' · ');
}

function humanMin(m) {
  if (!m) return '';
  if (m % 60 === 0) return `${m / 60} h`;
  return m > 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
}

function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // keep spreadsheets from running formulas
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function renderCsv(db, householdId, query, now) {
  const d = load(db, householdId, query, now);
  const tz = d.household.tz;
  const who = (id) => d.members.get(id)?.name ?? '';
  const medById = new Map(d.meds.map((m) => [m.id, m]));
  const rows = [['type', 'date_time', 'person', 'item', 'status_or_value', 'amount', 'unit', 'strength', 'by', 'recorded_at', 'override_reason', 'flags', 'note']];
  for (const x of d.doses) {
    const m = medById.get(x.medicineId);
    const o = m?.orders.find((v) => v.id === x.orderId);
    const flags = [x.offline && 'offline', x.conflict && 'possible-overlap', x.deletedAt && 'removed', x.revision > 1 && 'edited'].filter(Boolean).join(' ');
    rows.push(['dose', full(x.at, tz), d.person.name, m?.name, x.status, x.amount, o?.unit, x.status === 'given' ? strengthText(o, x.amount) : '', who(x.memberId), full(x.loggedAt, tz), x.overrideReason, flags, x.note]);
  }
  for (const r of d.readings) rows.push(['reading', full(r.at, tz), d.person.name, r.label || READING_LABEL[r.type], readingValue(r), '', r.unit, '', who(r.memberId), full(r.loggedAt, tz), '', '', [r.text, r.note].filter(Boolean).join(' — ')]);
  for (const n of d.notes) rows.push(['note', full(n.at, tz), d.person.name, n.kind, '', '', '', '', who(n.memberId), '', '', '', n.text]);
  const csv = '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  return { csv, filename: `${d.person.name.replace(/[^\w-]+/g, '_')}_${formatDate(d.fromDate)}_${formatDate(d.toDate)}.csv` };
}

/** A blank paper log to print and keep by the bed, for when phones or the server are down. */
export function renderPaperLog(db, householdId, query, now) {
  const household = map.household(db.get('SELECT * FROM households WHERE id = ?', householdId));
  const person = map.person(db.get('SELECT * FROM people WHERE id = ? AND household_id = ?', query.personId, householdId));
  if (!person) throw new HttpError(404, 'Choose a person');
  const tz = household.tz;
  const meds = loadMedicines(db, householdId).filter((m) => m.personId === person.id && m.status !== 'discontinued');
  const current = (m) => m.orders.find((o) => o.effectiveFrom <= now && (o.effectiveTo == null || o.effectiveTo > now)) || m.orders[m.orders.length - 1];
  const rows = Array.from({ length: 22 }, () => '<tr><td></td><td></td><td></td><td></td><td></td><td></td></tr>').join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Paper log — ${e(person.name)}</title>
<style>body{font-family:system-ui,sans-serif;color:#111;padding:16px;max-width:1000px;margin:auto}h1{font-size:20px;margin:0 0 4px}.muted{color:#555;font-size:12px}
table{border-collapse:collapse;width:100%;margin-top:10px}td,th{border:1px solid #888;padding:4px 6px;text-align:left;vertical-align:top;font-size:12px}.log td{height:26px}
.banner{background:#eef6ff;border:1px solid #9cc3f5;border-radius:6px;padding:8px;margin-bottom:12px}@media print{.noprint{display:none}body{padding:0}}</style></head><body>
<div class="banner noprint">Print this and keep it by the bed. When the app is back, enter each paper line as a dose given earlier.</div>
<h1>${e(person.name)} — paper medication log</h1>
<div class="muted">${e(household.name)} · printed ${e(full(now, tz))}. Before giving anything, check the lines below and ask the others.</div>
<table><tr><th>Medicine</th><th>Dose and timing</th></tr>${meds.map((m) => { const o = current(m); return `<tr><td><b>${e(m.name)}</b>${m.status === 'held' ? ' (on hold)' : ''}</td><td>${o ? orderSummary(o) : ''}</td></tr>`; }).join('')}</table>
<table class="log"><tr><th style="width:13%">Date</th><th style="width:10%">Time</th><th style="width:24%">Medicine</th><th style="width:11%">Amount</th><th style="width:14%">Given by</th><th>Notes (pain score, reason)</th></tr>${rows}</table>
</body></html>`;
}