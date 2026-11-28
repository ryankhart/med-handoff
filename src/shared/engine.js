// Care engine: which doses are due, what state each is in, and whether a planned dose is safe.
// Pure functions shared by the server (scheduler, write guards) and the browser (Today view).

import { occurrences } from './schedule.js';
import { prnStatus, round } from './as-needed.js';
import { zonedToUtc } from './time.js';

export const DEFAULT_SETTINGS = Object.freeze({
  dueEarlyMin: 30,       // a scheduled dose counts as "due" this long before its time
  overdueAfterMin: 15,   // ...and "overdue" this long after (first escalation)
  missedAfterMin: 120,   // ...and "missed" after this (or when the next dose is due)
  recentGapMin: 60,      // scheduled medicine: warn if the same medicine was given this recently
  claimMinutes: 10,      // how long an "I'm giving this" claim lasts
  shiftMaxHours: 14,     // shifts end automatically after this
  lockScreen: 'person',  // 'full' | 'person' | 'none'
  digestTime: '09:00',   // refill digest time (household zone); '' disables
  backdateHours: 24,     // caregivers can backdate this far; admins further
});

export function settingsOf(household) {
  return { ...DEFAULT_SETTINGS, ...(household?.settings || {}) };
}

const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;

/** Order version in force at instant t (null if none). */
export function orderAt(med, t) {
  let best = null;
  for (const o of med.orders || []) {
    if (o.effectiveFrom <= t && (o.effectiveTo == null || t < o.effectiveTo)) {
      if (!best || o.effectiveFrom > best.effectiveFrom) best = o;
    }
  }
  return best;
}

export function currentOrder(med, now) {
  return orderAt(med, now) || [...(med.orders || [])].sort((a, b) => b.effectiveFrom - a.effectiveFrom)[0] || null;
}

const liveDose = (d) => !d.deletedAt;
const DUPLICATE_MS = 15 * MIN; // two doses this close together are most likely one dose recorded twice
const SLOT_REACH_MS = 12 * 60 * MIN; // how far from its dose time a dose can still count for it
/** The occurrence a slot key names, searched within 8 days of `at`. */
export function slotOccurrence(med, slotKey, at, tz, doses) {
  if (!slotKey) return null;
  return medOccurrences(med, at - 8 * DAY, at + 2 * DAY, tz, doses).find((o) => o.key === slotKey) || null;
}
export { SLOT_REACH_MS };
/** Server findings that depend on the time and amount checked ("too soon", daily limits). */
// "Now given in another unit" also depends on the time: a dose time before the switch is recorded
// on the old entry as usual.
export const TIMED_FINDINGS = new Set(['prnInterval', 'prnMaxDoses', 'prnMaxAmount', 'groupMax', 'recentDose', 'replaced']);
/**
 * Give sheet: the phone's own findings plus the server's from the claim check that still apply.
 * - "Someone else is giving this" stands while that claim is live (otherLive) or came from a save.
 * - Time- and amount-based findings stand only for the time and amount the server checked ("now",
 *   the usual dose); for another time or amount, the phone's own check (and the save) decide.
 * - A finding the phone also has isn't repeated.
 * The result carries `.local`: the codes the phone found itself.
 */
export function mergeServerFindings(local, serverIssues, { otherLive = false, checked = null, at = null, amount = null } = {}) {
  const codes = new Set(local.map((i) => i.code));
  const sameAsChecked = !checked || ((at == null || Math.abs(at - checked.at) < 5 * MIN) && (amount == null || amount === checked.amount));
  const out = [...local];
  for (const si of serverIssues) {
    if (codes.has(si.code)) continue;
    if (si.code === 'claimedByOther' && !si.fromSave && !otherLive) continue;
    if (TIMED_FINDINGS.has(si.code) && !si.fromSave && !sameAsChecked) continue;
    out.push(si);
  }
  out.local = codes;
  return out;
}
/** The unit a dose was recorded in: its own instructions' unit (`_unit` for a replaced medicine's dose). */
export const doseUnit = (med, d) => d._unit ?? med.orders.find((o) => o.id === d.orderId)?.unit;
/**
 * The other entries of this medicine: every entry it was switched from or to (another unit), in
 * either direction. A restarted old entry still sees the doses recorded on the entry that replaced it.
 */
export function chainOthers(state, med) {
  const ids = new Set([med.id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const m of state.medicines) {
      if (ids.has(m.id) ? m.replacesId && !ids.has(m.replacesId) : m.replacesId && ids.has(m.replacesId)) {
        ids.add(ids.has(m.id) ? m.replacesId : m.id);
        grew = true;
      }
    }
  }
  ids.delete(med.id);
  return state.medicines.filter((m) => ids.has(m.id));
}
/** Ids of every entry of this medicine, itself included (see chainOthers). */
export const chainIds = (state, med) => [med.id, ...chainOthers(state, med).map((m) => m.id)];
/**
 * Doses of this medicine's other entries (switched to or from another unit), each marked with its
 * own unit. They count in the timing checks (time since the last dose, doses in 24 h) and block an
 * unchecked daily total, but never fill this entry's dose times by key (see chainSlotTimes).
 */
export function chainDoses(state, med) {
  const out = [];
  for (const other of chainOthers(state, med)) {
    for (const d of state.doses) {
      if (d.medicineId !== other.id) continue;
      const o = other.orders.find((x) => x.id === d.orderId);
      out.push({ ...d, _unit: d._unit ?? o?.unit, _order: o, _fromMedicine: other.id });
    }
  }
  return out;
}
/** The medicines this one replaced, newest first (each switch to another unit adds one). */
export function predecessors(state, med) {
  const out = [];
  const seen = new Set([med.id]);
  let cur = med;
  while (cur.replacesId && !seen.has(cur.replacesId)) {
    const prev = state.medicines.find((m) => m.id === cur.replacesId);
    if (!prev) break;
    seen.add(prev.id);
    out.push(prev);
    cur = prev;
  }
  return out;
}
/**
 * Dose times this medicine's other entries already dealt with, keyed by the dose time: an 8:00
 * dose given early at 7:35, then a switch to another unit at 7:50, still counts for the new 8:00.
 */
export function chainSlotTimes(state, med, tz = state.household.tz) {
  const out = new Map();
  const start = med.orders[0]?.effectiveFrom ?? 0;
  for (const p of chainOthers(state, med)) {
    for (const d of state.doses) {
      if (d.medicineId !== p.id || !d.slotKey || !liveDose(d) || d.at < start - DAY) continue;
      // A set time ("2026-06-03T08:00") names its own time, even when it falls after the old
      // instructions ended (given early, then switched before the time came).
      const k = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(d.slotKey);
      const t = k ? zonedToUtc({ y: +k[1], m: +k[2], d: +k[3], hh: +k[4], mm: +k[5] }, tz) : slotOccurrence(p, d.slotKey, d.at, tz, state.doses)?.at;
      if (t != null && !out.has(t)) out.set(t, d);
    }
  }
  return out;
}
/** The medicine that replaced this one (switched to another unit), if any: the newest switch. */
export const successorOf = (state, med) => state.medicines.filter((m) => m.replacesId === med.id).sort((a, b) => b.createdAt - a.createdAt)[0] || null;
/**
 * A dose time the entry that replaced this one took over: at the switch, the dose that was due or
 * overdue (and every later one) moved to the new entry, whose instructions start at that dose time.
 * Only times under the instructions in force at the switch (a restarted entry's later ones are its own).
 */
export function handedOver(state, med, occ) {
  const v = med.orders.find((o) => o.id === occ.orderId);
  if (!v) return false;
  return state.medicines.some((s) => {
    if (s.replacesId !== med.id) return false;
    const takeover = Math.min(s.createdAt, ...s.orders.map((o) => o.effectiveFrom));
    return v.effectiveFrom < s.createdAt && (v.effectiveTo == null || v.effectiveTo >= s.createdAt - MIN) && occ.at >= takeover;
  });
}
/** A medicine switched to another unit has no current instructions; doses recorded on it use its last. */
export const replacedOrder = (state, med) => (successorOf(state, med) ? med.orders.at(-1) || null : null);
/**
 * The caregiver started giving this medicine before it was switched to another unit (their claim
 * on it is older than the switch): what they gave is recorded here, in the old unit, at the dose
 * time they opened, even though the old instructions have since ended.
 */
export function startedBeforeSwitch(state, med, claimId, memberId) {
  const next = successorOf(state, med);
  if (!next || !claimId) return false;
  const c = (state.claims || []).find((x) => x.id === claimId);
  return !!c && c.medicineId === med.id && c.memberId === memberId && c.createdAt < next.createdAt;
}
/**
 * A given dose's amount in `order`'s unit and strength, or null when it can't be converted:
 * - same unit and same (or unknown) strength: as recorded;
 * - both strengths in one unit (20 mg/mL then 2 mg/mL; 15 mg tablets then 20 mg/mL): through it,
 *   so 1.5 mL of 20 mg/mL counts as 15 mL of 2 mg/mL, and a 15 mg tablet as 0.75 mL of 20 mg/mL;
 * - one side's strength is in the other's unit (0.5 mL of 20 mg/mL = 10 mg).
 */
export function amountInUnit(med, d, order) {
  const from = d._order || med.orders.find((o) => o.id === d.orderId);
  const unit = d._unit ?? from?.unit;
  if (!unit) return d.amount;
  const fs = from?.strengthAmount && from.strengthUnit ? from : null;
  const ts = order.strengthAmount && order.strengthUnit ? order : null;
  if (fs && ts && fs.strengthUnit === ts.strengthUnit) return fs.strengthAmount === ts.strengthAmount && unit === order.unit ? d.amount : (d.amount * fs.strengthAmount) / ts.strengthAmount;
  if (unit === order.unit) return fs && ts ? null : d.amount; // strengths in different units (mg vs mcg): can't tell
  if (fs && fs.strengthUnit === order.unit) return d.amount * fs.strengthAmount;
  if (ts && ts.strengthUnit === unit) return d.amount / ts.strengthAmount;
  return null;
}
/** How a dose that can't be added was recorded: its unit, with its strength ("mL at 20 mcg per mL"). */
function doseLabel(med, d) {
  const o = d._order || med.orders.find((x) => x.id === d.orderId);
  const unit = doseUnit(med, d) || '';
  return o?.strengthAmount && o.strengthUnit ? `${unit} at ${fmtAmount(o.strengthAmount, o.strengthUnit)} per ${unit}` : unit;
}
/** A unit's name in running text ("in tablets", "in mL"). */
export const unitName = (unit) => PLURAL[unit] || unit;
/** This medicine's doses plus those of its other entries (see chainDoses). */
export const lineageDoses = (state, med) => [...state.doses.filter((d) => d.medicineId === med.id), ...chainDoses(state, med)];
/**
 * Given doses within a day either side of `at` recorded in another unit than `order` (only possible
 * when the unit changed while a phone was offline). They can't be added to this unit's 24 h total.
 */
export function otherUnitDoses(med, order, doses, at) {
  return doses.filter((d) => d.status === 'given' && !d.deletedAt && d.at > at - DAY && d.at <= at + DAY && amountInUnit(med, d, order) == null);
}
/** Given doses with amounts in `order`'s unit (converted where possible; unconvertible ones count 0). */
const inOrderUnit = (med, order, doses) => doses.map((d) => {
  if (d.status !== 'given') return d;
  const a = amountInUnit(med, d, order);
  return a === d.amount ? d : { ...d, amount: a ?? 0 };
});
const MISSED_LOOKBACK = 7 * DAY;
const givenDose = (d) => !d.deletedAt && d.status === 'given';

/**
 * Scheduled occurrences of a medicine in [from, to), across order versions.
 * Each: { medicineId, orderId, key, at, id }
 */
export function medOccurrences(med, from, to, tz, doses = []) {
  const out = [];
  const orders = med.orders || [];
  // Times it was off: held or stopped, and the person's care paused (a hospital stay).
  const offs = [...(med.offPeriods || []), ...(med.carePauses || [])];
  for (const o of orders) {
    if (o.type !== 'scheduled' || !o.schedule) continue;
    const lastDoseKind = o.schedule.kind === 'interval' && o.schedule.anchor === 'lastDose';
    // The one pending "after the last dose" time of the instructions in force stays in view however
    // long ago it fell: nothing else would ever come due (a 72-hour patch nobody recorded for a week).
    const a = Math.max(lastDoseKind && o.effectiveTo == null ? -Infinity : from, o.effectiveFrom);
    const b = Math.min(to, o.effectiveTo ?? Infinity);
    if (b <= a) continue;
    // Newer "after the last dose" instructions count from the same last dose: their pending time
    // replaces this version's, so one dose never shows as two cards (0.5 mL at 8:00 and 1 mL at 8:20).
    const supersededBy = o.effectiveTo != null && lastDoseKind
      ? orders.find((n) => n !== o && n.effectiveFrom >= o.effectiveTo - MIN && n.effectiveFrom <= o.effectiveTo + MIN && n.type === 'scheduled' && n.schedule?.kind === 'interval' && n.schedule.anchor === 'lastDose')
      : null;
    let ctx = {};
    // Interval dose times are named after their version (two versions can both have a first dose
    // "after start"), except ones already recorded under the older plain name.
    const keyOf = (k) => (!k.startsWith('step:') && !k.startsWith('after:') ? k : k.startsWith('after:') && doses.some((d) => d.medicineId === med.id && d.slotKey === k) ? k : `${k}@${o.id}`);
    if (o.schedule.kind === 'interval' && o.schedule.anchor === 'lastDose') {
      // Count from the last time anyone dealt with it: given, or recorded as skipped/refused/not given.
      // So after a missed dose is resolved, the schedule restarts from then instead of staying stuck.
      // Each version counts only from doses recorded while it applied (or before): a dose under
      // later instructions must not move an earlier version's unrecorded dose time out of sight.
      const end = Math.min(to, o.effectiveTo ?? Infinity);
      const last = doses.filter((d) => liveDose(d) && d.medicineId === med.id && d.at < end).sort((x, y) => y.at - x.at)[0];
      // No dose in the loaded window: fall back to the newest dose ever recorded (med.lastDoseAt),
      // if it is before the window's end (so a report of an older range never counts from a later dose).
      // The newer of the two: an older dose that is loaded (kept for gap checks) never hides a newer
      // entry that isn't (a skip that left the window).
      const everAt = med.lastDoseAt != null && med.lastDoseAt < end ? med.lastDoseAt : null;
      const lastAt = last && (everAt == null || last.at >= everAt) ? last.at : everAt;
      // Never before these instructions took effect: a first-dose time a little before saving
      // must not fall outside this version's window and vanish. Nor during a hold that has since
      // ended: the one "next" dose would fall in the hold and never show, so it comes due at the
      // moment the medicine was resumed instead.
      // The same goes for a pause of the person's care.
      const ctxAfter = (anchorAt, until) => {
        const resumedAt = Math.max(0, ...offs.filter((p) => p.to != null && p.to > (anchorAt ?? -Infinity) && p.to <= until).map((p) => p.to));
        return { lastGivenAt: anchorAt, notBefore: Math.max(o.effectiveFrom, resumedAt) };
      };
      ctx = ctxAfter(lastAt, end);
      // A dose time that came due and was never recorded stays visible (missed) even when a later
      // extra dose restarts the timer. Only a dose recorded without a dose time (an extra dose)
      // leaves the time before it uncovered: a dose recorded for a dose time covers the gap before
      // it, whatever happened to the earlier dose's time since (corrected, or removed).
      const mine = doses.filter((d) => liveDose(d) && d.medicineId === med.id && d.at < end).sort((x, y) => x.at - y.at);
      for (let i = 0; i < mine.length; i++) {
        if (mine[i].slotKey) continue;
        const prevAt = i === 0 ? null : mine[i - 1].at;
        for (const occ of occurrences(o.schedule, Math.max(a, from), Math.min(b, mine[i].at), tz, ctxAfter(prevAt, mine[i].at))) {
          const key = keyOf(occ.key);
          if (mine.some((d) => d.slotKey === key)) continue; // recorded (given, skipped…): not missed
          out.push({ medicineId: med.id, orderId: o.id, key, at: occ.at, id: `${med.id}|${key}` });
        }
      }
    }
    if (supersededBy) continue;
    for (const occ of occurrences(o.schedule, a, b, tz, ctx)) {
      const key = keyOf(occ.key);
      out.push({ medicineId: med.id, orderId: o.id, key, at: occ.at, id: `${med.id}|${key}`, ...(lastDoseKind && o.effectiveTo == null ? { pending: true } : {}) });
    }
  }
  out.sort((x, y) => x.at - y.at);
  // A slot can appear under two versions only if versions overlap; keep the first.
  const seen = new Set();
  return out.filter((o) => (seen.has(o.id) ? false : (seen.add(o.id), true)));
}

/**
 * State of one scheduled occurrence.
 * resolution: the live dose logged against the slot, if any.
 * Returns { state, resolution, dueFrom, overdueAt, missedAt }
 *   state: 'upcoming' | 'due' | 'overdue' | 'missed' | 'done' | 'held' | 'paused'
 */
export function occurrenceState(occ, resolution, now, settings, nextAt, flags = {}) {
  const s = settings;
  const dueFrom = occ.at - s.dueEarlyMin * MIN;
  const overdueAt = occ.at + s.overdueAfterMin * MIN;
  let missedAt = occ.at + s.missedAfterMin * MIN;
  if (nextAt != null && nextAt > occ.at) missedAt = Math.min(missedAt, Math.max(overdueAt, nextAt));
  let state;
  if (resolution) state = 'done';
  else if (flags.held) state = 'held';
  else if (flags.paused) state = 'paused';
  else if (now < dueFrom) state = 'upcoming';
  else if (now < overdueAt) state = 'due';
  else if (now < missedAt) state = 'overdue';
  else state = 'missed';
  return { state, resolution: resolution || null, dueFrom, overdueAt, missedAt };
}

/** Map slot id -> live dose for quick lookup. Later entries win only if earlier was deleted. */
export function slotIndex(doses) {
  const m = new Map();
  for (const d of doses) {
    if (!d.slotKey || !liveDose(d)) continue;
    const id = `${d.medicineId}|${d.slotKey}`;
    const prev = m.get(id);
    if (!prev || d.at < prev.at) m.set(id, d);
  }
  return m;
}

/** Whether `t` fell in a pause of this person's care that has since ended (one still going shows as "care paused"). */
const inPause = (person, t) => (person?.pausedPeriods || []).some((p) => p.to != null && t >= p.from && t < p.to);
/** When this person's care last resumed after `after` (a pause that ended), or 0. */
const resumedAfter = (person, after) => Math.max(0, ...(person?.pausedPeriods || []).filter((p) => p.to != null && p.to > (after ?? -Infinity)).map((p) => p.to));
/**
 * The shortest time between two dose times of a schedule (an hourly one: 60 min), or null. A dose
 * recorded on its dose time is "too soon" after the previous one only within half of this.
 */
export function scheduleSpacingMin(s) {
  if (!s) return null;
  if (s.kind === 'interval') return s.everyMinutes;
  if (s.kind !== 'times' && s.kind !== 'monthly') return null;
  const mins = [...(s.times || [])].map((t) => +t.slice(0, 2) * 60 + +t.slice(3, 5)).sort((x, y) => x - y);
  if (!mins.length) return null;
  const wrap = s.kind === 'times' ? 1440 * (s.weekdays ? 1 : s.everyNDays ?? 1) : 1440;
  let best = mins[0] + wrap - mins.at(-1);
  for (let i = 1; i < mins.length; i++) best = Math.min(best, mins[i] - mins[i - 1]);
  return best;
}

/**
 * Everything the Today view and the scheduler need for one household.
 * state: { household, people, medicines, doses, claims, routines, routineEvents, followups, ingredientGroups }
 */
export function computeToday(state, now) {
  const tz = state.household.tz;
  const settings = settingsOf(state.household);
  // Look back 7 days so an unresolved dose stays an open item for a week (doses are loaded for 8).
  const from = now - MISSED_LOOKBACK;
  const to = now + DAY;
  const peopleById = new Map(state.people.map((p) => [p.id, p]));
  const slots = slotIndex(state.doses);
  const scheduled = [];
  const prn = [];

  for (const med of state.medicines) {
    const person = peopleById.get(med.personId);
    // A medicine switched to another unit keeps showing the dose times before the switch that nobody
    // recorded ("Missed?"); everything after it belongs to the new entry.
    const replaced = med.status === 'discontinued' && successorOf(state, med);
    if (!person || person.status === 'archived' || (med.status === 'discontinued' && !replaced)) continue;
    const order = currentOrder(med, now) || (replaced ? med.orders.at(-1) : null);
    if (!order) continue;
    const flags = { held: med.status === 'held', paused: person.status === 'paused' };
    if (order.type === 'prn' && !replaced) {
      const medDoses = lineageDoses(state, med).filter(liveDose);
      // A dose in another unit isn't added to this unit's total (0.5 mL is not 0.5 mg): the card says
      // the total can't be checked, the same as Give does.
      const mixed = order.maxAmount24h ? otherUnitDoses(med, order, medDoses, now) : [];
      const st = prnStatus(order, inOrderUnit(med, order, medDoses), now);
      if (st.lastDose) st.lastDose = medDoses.find((d) => d.id === st.lastDose.id) || st.lastDose; // shown in its own unit
      const group = groupStatus(state, med, order, now);
      let nextAllowedAt = st.nextAllowedAt;
      let reasons = [...st.reasons];
      if (mixed.length) { reasons.push('mixedUnits'); st.allowedNow = false; st.reason = st.reason || 'mixedUnits'; st.mixedUnit = doseLabel(med, mixed[0]); }
      if (group && !group.allowedNow) {
        reasons.push(group.reason === 'noFit' ? 'groupNoFit' : group.reason === 'groupUnknown' ? 'groupUnknown' : 'groupMax');
        nextAllowedAt = group.nextAllowedAt == null || st.reason === 'noFit' ? null : Math.max(nextAllowedAt ?? 0, group.nextAllowedAt);
      }
      prn.push({ med, person, order, ...st, nextAllowedAt, reasons, reason: st.reason || (group && !group.allowedNow ? reasons.at(-1) : null), allowedNow: st.allowedNow && (!group || group.allowedNow), group, flags });
      // Fall through: slots from an earlier scheduled version that nobody resolved must stay visible.
    }
    // A medicine switched to another unit counts from the other entries' last dose, and a dose time
    // one of them already recorded (same day and time) counts as done here.
    const others = med.replacesId || replaced || state.medicines.some((m) => m.replacesId === med.id) ? chainOthers(state, med) : [];
    const medX = person.pausedPeriods?.length && !med.carePauses ? { ...med, carePauses: person.pausedPeriods } : med;
    const occs = medOccurrences(medX, from, to, tz, others.length ? [...state.doses, ...chainDoses(state, med).map((d) => ({ ...d, medicineId: med.id, slotKey: null }))] : state.doses);
    const preTimes = others.length ? chainSlotTimes(state, med, tz) : null;
    // A time that fell while the medicine was on hold stays withheld after it is resumed: it must not
    // come back as overdue (and ring) just because the hold has ended.
    // Nor one that fell while the person's care was paused (a hospital stay) and has since resumed.
    const wasOff = (t) => (med.offPeriods || []).some((p) => t >= p.from && (p.to == null || t < p.to)) || inPause(person, t);
    const cur = currentOrder(med, now);
    occs.forEach((occ, i) => {
      const next = occs[i + 1];
      const res = slots.get(occ.id) ?? preTimes?.get(occ.at);
      // Switched to another unit: the dose due at the switch and every later one moved to the new entry.
      if (replaced && handedOver(state, med, occ)) return;
      const st = occurrenceState(occ, res, now, settings, next ? next.at : null, wasOff(occ.at) && !flags.held ? { ...flags, held: true } : flags);
      // What's left of a switched entry: the old dose times nobody recorded, as "Missed?".
      if (replaced && st.state !== 'missed') return;
      // A dose not yet given is given as the instructions say now: after the nurse lowers 30 mg to
      // 20 mg at 8:10, the 8:00 card shows 20 mg (and says it changed). A missed or recorded one
      // keeps the instructions of its own time.
      const own = orderAt(med, occ.at) || order;
      const live = !res && ['upcoming', 'due', 'overdue'].includes(st.state) && cur && cur.type === 'scheduled' && cur.id !== own.id;
      scheduled.push({ ...occ, ...st, med, person, order: live ? cur : own, ...(live ? { changedFrom: own } : {}) });
    });
  }

  // Routines (non-medicine care tasks and reading reminders) reuse the scheduled machinery.
  const routineItems = [];
  const routineDone = new Map();
  for (const e of state.routineEvents || []) if (!e.deletedAt) routineDone.set(`${e.routineId}|${e.slotKey}`, e);
  for (const r of state.routines || []) {
    const person = peopleById.get(r.personId);
    if (!person || person.status === 'archived' || r.status !== 'active') continue;
    // "Every N hours after last done": one pending time, counted from the last time it was done
    // (however long ago: r.lastDoneAt), never before care resumed after a pause, and kept in view
    // however long it goes unanswered, since nothing else would ever come due.
    const afterLast = r.schedule?.kind === 'interval' && r.schedule.anchor === 'lastDose';
    const lastAt = Math.max(lastRoutineAt(state.routineEvents || [], r.id) ?? -Infinity, r.lastDoneAt ?? -Infinity);
    const lastGivenAt = Number.isFinite(lastAt) ? lastAt : null;
    const occs = occurrences(r.schedule, afterLast ? r.createdAt ?? 0 : Math.max(from, r.createdAt ?? 0), to, tz, {
      lastGivenAt,
      notBefore: afterLast ? Math.max(r.createdAt ?? 0, resumedAfter(person, lastGivenAt ?? r.createdAt)) || undefined : undefined,
    });
    occs.forEach((o, i) => {
      const id = `${r.id}|${o.key}`;
      const st = occurrenceState(o, routineDone.get(id), now, settings, occs[i + 1]?.at ?? null, { paused: person.status === 'paused', held: person.status !== 'paused' && inPause(person, o.at) });
      routineItems.push({ id, routineId: r.id, key: o.key, at: o.at, ...st, routine: r, person, ...(afterLast ? { pending: true } : {}) });
    });
  }

  const openItems = computeOpenItems(state, now, scheduled, routineItems, settings);
  return { now, settings, scheduled, prn, routines: routineItems, openItems };
}

function lastRoutineAt(events, routineId) {
  let best = null;
  for (const e of events) if (!e.deletedAt && e.routineId === routineId && (best == null || e.at > best)) best = e.at;
  return best;
}

function computeOpenItems(state, now, scheduled, routineItems, settings) {
  const items = [];
  for (const s of scheduled) {
    // The one pending "after the last dose" time stays until someone answers it.
    if (s.state === 'missed' && (s.pending || now - s.at < MISSED_LOOKBACK)) items.push({ kind: 'missed', id: `missed:${s.id}`, at: s.at, occ: s });
  }
  for (const r of routineItems) {
    if (r.state === 'missed' && (r.pending || now - r.at < DAY)) items.push({ kind: 'routineMissed', id: `rmissed:${r.id}`, at: r.at, occ: r });
  }
  for (const c of state.claims || []) {
    if (!c.resolvedAt && c.expiresAt <= now) items.push({ kind: 'unconfirmed', id: `claim:${c.id}`, at: c.createdAt, claim: c });
  }
  for (const d of state.doses) {
    if (d.conflict && !d.conflictResolvedAt && !d.deletedAt) items.push({ kind: 'conflict', id: `conflict:${d.id}`, at: d.at, dose: d });
  }
  for (const f of state.followups || []) {
    if (!f.doneAt && !f.dismissedAt && f.dueAt <= now + 5 * MIN) items.push({ kind: 'followup', id: `followup:${f.id}`, at: f.dueAt, followup: f });
  }
  for (const m of state.medicines) {
    if (m.status !== 'active' || m.stockQty == null || m.stockLow == null) continue;
    if (m.stockQty <= m.stockLow) items.push({ kind: 'lowStock', id: `stock:${m.id}`, at: now, med: m });
  }
  // A caregiver recorded a change the nurse gave; an admin should check it against the hospice order.
  if (state.me?.role === 'admin') {
    for (const m of state.medicines) {
      for (const o of m.orders || []) if (o.needsReview) items.push({ kind: 'orderReview', id: `review:${o.id}`, at: o.createdAt, med: m, order: o });
    }
  }
  items.sort((a, b) => a.at - b.at);
  return items;
}

/** Ingredient-group (shared ingredient) status for a PRN or scheduled medicine. */
/**
 * How much of a shared ingredient one logging unit contains: the order's own figure, or its
 * strength when that is in the group's unit (e.g. 500 mg per tablet for an acetaminophen group).
 */
export function ingredientPerUnit(order, group) {
  if (!order || !group) return null;
  if (order.ingredientPerUnit) return order.ingredientPerUnit;
  if (order.strengthAmount && order.strengthUnit && order.strengthUnit === group.unit) return order.strengthAmount;
  return null;
}

// Doses of every medicine in the group for the same person, converted to the ingredient.
// A dose counts for the group the medicine was in when it was given (its membership has a history:
// a medicine taken out of the group still counts for the doses given while it was in).
const inGroupAt = (m, groupId, at) => (m.groupPeriods?.length ? m.groupPeriods.some((p) => p.groupId === groupId && at >= p.from && (p.to == null || at < p.to)) : m.ingredientGroupId === groupId);
function groupDoses(state, med, group, excludeId = null) {
  const groupMeds = new Map(state.medicines.filter((m) => m.personId === med.personId && (m.ingredientGroupId === group.id || m.groupPeriods?.some((p) => p.groupId === group.id))).map((m) => [m.id, m]));
  return state.doses
    .filter((d) => givenDose(d) && groupMeds.has(d.medicineId) && d.id !== excludeId && inGroupAt(groupMeds.get(d.medicineId), group.id, d.at))
    .map((d) => {
      const m = groupMeds.get(d.medicineId);
      const o = orderById(m, d.orderId) || orderAt(m, d.at);
      const per = ingredientPerUnit(o, group);
      // A dose recorded under instructions with no ingredient amount can't be converted: it is
      // flagged (not counted as zero) so the limit check says it can't be trusted.
      return { at: d.at, status: 'given', amount: (d.amount ?? 0) * (per ?? 0), unknown: per == null, medName: m.name };
    });
}
const DAY_MS = 86400000;
function unknownIn(converted, at) {
  return converted.find((d) => d.unknown && d.at > at - DAY_MS && d.at <= at + DAY_MS);
}

export function groupStatus(state, med, order, now, plannedAmount) {
  if (!med.ingredientGroupId) return null;
  const group = (state.ingredientGroups || []).find((g) => g.id === med.ingredientGroupId);
  if (!group || !group.maxAmount24h) return null;
  const per = ingredientPerUnit(order, group);
  if (!per) return { group, allowedNow: false, nextAllowedAt: null, reason: 'groupUnknown' };
  const converted = groupDoses(state, med, group);
  if (unknownIn(converted, now)) return { group, allowedNow: false, nextAllowedAt: null, reason: 'groupUnknown' };
  const planned = (plannedAmount ?? order.doseMin ?? order.doseAmount ?? 0) * per;
  const st = prnStatus({ maxAmount24h: group.maxAmount24h }, converted, now, planned);
  return { group, ...st };
}

function orderById(med, id) {
  return med?.orders?.find((o) => o.id === id) || null;
}

/**
 * Guard checks for a planned dose. Returns a list of issues:
 *   { code, severity: 'error' | 'block' | 'warn' | 'info', text, until? }
 * 'error' cannot be overridden; 'block' needs an override reason; 'warn'/'info' are shown.
 *
 * input: { state, medicineId, slotKey, status, amount, at, now, memberId, memberRole, claimId }
 */
export function checkDose(input) {
  const { state, medicineId, slotKey, status = 'given', amount, at, now, memberId, memberRole, claimId, names = {} } = input;
  const issues = [];
  const settings = settingsOf(state.household);
  const med = state.medicines.find((m) => m.id === medicineId);
  if (!med) return [{ code: 'noMedicine', severity: 'error', text: 'Medicine not found' }];
  const person = state.people.find((p) => p.id === med.personId);
  const order = orderAt(med, at) || currentOrder(med, now) || replacedOrder(state, med);
  if (!order) return [{ code: 'noOrder', severity: 'error', text: 'This medicine has no dose instructions yet' }];
  const who = (id) => names[id] || 'Someone';

  if (!Number.isFinite(at)) issues.push({ code: 'badTime', severity: 'error', text: 'Time is missing' });
  if (at > now + 2 * MIN) issues.push({ code: 'future', severity: 'error', text: 'Time is in the future' });
  const backLimit = memberRole === 'admin' ? 30 * DAY : settings.backdateHours * HOUR;
  if (at < now - backLimit) issues.push({ code: 'tooFarBack', severity: 'error', text: memberRole === 'admin' ? 'More than 30 days ago' : `More than ${settings.backdateHours} hours ago — ask an admin to record this` });
  else if (at < now - 5 * MIN) issues.push({ code: 'backdated', severity: 'info', text: 'Recorded for an earlier time' });

  if (person?.status === 'archived') issues.push({ code: 'personArchived', severity: 'error', text: `${person.name} is archived` });
  else if (person?.status === 'paused') issues.push({ code: 'personPaused', severity: 'block', text: `Reminders for ${person.name} are paused` });
  const next = med.status === 'discontinued' ? successorOf(state, med) : null;
  // "Not given" for a dose time is about that dose time: a "Missed?" from before the switch can be
  // closed on the old entry, whenever it is recorded.
  const slotAt = next && slotKey && status !== 'given' ? slotOccurrence(med, slotKey, at, state.household.tz, state.doses)?.at : null;
  if (next && (slotAt ?? at) >= next.createdAt) {
    // Switched to another unit. Only someone who started giving the old one before the switch (and
    // so gave it as it was) records it here; anyone else uses the new one. Records for times before
    // the switch (a missed dose, a late entry) belong here as usual.
    const mine = startedBeforeSwitch(state, med, claimId, memberId);
    const unit = unitName(currentOrder(next, now)?.unit ?? next.orders.at(-1)?.unit);
    issues.push(mine
      ? { code: 'replaced', severity: 'block', text: `This medicine is now given in ${unit} (changed while you had this open). If you gave it as before, say so; it is recorded here, in ${order.unit}.` }
      : { code: 'replaced', severity: 'error', text: `This medicine is now given in ${unit}. Record it on “${next.name}” in ${unit}.` });
  } else if (med.status === 'discontinued' && !next) issues.push({ code: 'discontinued', severity: 'block', text: 'This medicine was stopped' });
  if (med.status === 'held') issues.push({ code: 'held', severity: 'block', text: 'This medicine is on hold' });

  const medDoses = state.doses.filter((d) => d.medicineId === med.id && liveDose(d) && d.id !== input.doseId);
  // Doses of its other entries (switched to or from another unit, a restarted old one) count for timing too.
  const given = [...medDoses, ...chainDoses(state, med).filter((d) => liveDose(d) && d.id !== input.doseId)].filter((d) => d.status === 'given');

  // Someone else is giving it right now, on this entry or another of its entries (another unit).
  const lineage = new Set(chainIds(state, med));
  for (const c of state.claims || []) {
    if (!lineage.has(c.medicineId) || c.resolvedAt || c.id === claimId || c.id === input.resolvesClaimId) continue;
    if (c.expiresAt > now && c.memberId !== memberId) {
      issues.push({ code: 'claimedByOther', severity: 'block', text: `${who(c.memberId)} started giving this ${ago(now - c.createdAt)}` });
    } else if (c.expiresAt <= now && now - c.createdAt < 12 * 60 * MIN) {
      // Someone started giving it and never confirmed (phone died, got distracted). It may be in the patient.
      issues.push({ code: 'unconfirmedClaim', severity: 'block', text: `${c.memberId === memberId ? 'You' : who(c.memberId)} started giving this at ${fmtClock(c.createdAt, state.household.tz)} and didn’t confirm. Check whether it was given first.`, claimId: c.id });
    }
  }

  if (status === 'given') {
    if (amount == null || !Number.isFinite(amount) || amount <= 0) {
      issues.push({ code: 'noAmount', severity: 'error', text: 'Enter the amount given' });
    }
    if (order.doseMax != null && amount > order.doseMax + 1e-9) issues.push({ code: 'aboveRange', severity: 'block', text: `More than the usual dose (${fmtAmount(order.doseMax, order.unit)})` });
    // Below the range (0.05 typed for 0.5) needs a reason too, like above it: a dose too small to
    // help matters on a comfort-care plan, and a slipped decimal point goes both ways.
    if (order.doseMin != null && amount < order.doseMin - 1e-9) issues.push({ code: 'belowRange', severity: 'block', text: `Less than the usual dose (${fmtAmount(order.doseMin, order.unit)})` });
    if (order.doseAmount != null && order.doseMin == null && order.doseMax == null && Math.abs(amount - order.doseAmount) > 1e-9) {
      issues.push({ code: amount > order.doseAmount ? 'aboveRange' : 'belowRange', severity: 'block', text: `Prescribed dose is ${fmtAmount(order.doseAmount, order.unit)}` });
    }
    // The dose from before a recent change (30 mg, lowered to 20 mg at 8:10): the most likely
    // mistake right after a change, so it needs who approved it in the caregiver's own words.
    const before = med.orders.find((p) => p !== order && p.effectiveTo != null && Math.abs(p.effectiveTo - order.effectiveFrom) <= MIN && p.unit === order.unit);
    const usualNow = order.doseAmount ?? order.doseMin;
    if (before && amount != null && at - order.effectiveFrom < DAY && before.doseAmount != null && usualNow != null && Math.abs(amount - before.doseAmount) < 1e-9 && Math.abs(before.doseAmount - usualNow) > 1e-9
      && (order.doseMin == null || order.doseMax == null || amount < order.doseMin - 1e-9 || amount > order.doseMax + 1e-9)) {
      issues.push({ code: 'oldDose', severity: 'block', strong: true, text: `${fmtAmount(amount, order.unit)} was the dose before the instructions changed at ${fmtClock(order.effectiveFrom, state.household.tz)}. It is ${fmtAmount(usualNow, order.unit)} now. To go ahead, write who approved the old dose.` });
    }
    // Twice the usual or more (5 mL typed for 0.5 mL): a slip of the decimal point, most likely.
    // This needs a typed reason naming who approved it, not a preset tap, and a second confirmation.
    const usual = order.doseMax ?? order.doseAmount;
    if (usual && amount >= 2 * usual - 1e-9) {
      const conv = strengthText(order, amount);
      issues.push({ code: 'muchMore', severity: 'block', strong: true, text: `${fmtAmount(amount, order.unit)}${conv ? ` (${conv.split(' = ')[1]})` : ''} is ${round(amount / usual)}× the usual dose of ${fmtAmount(usual, order.unit)}. Check the decimal point. To go ahead, write who approved it.` });
    }
  }

  if (slotKey) {
    // The same dose time already recorded under the old unit counts too.
    const existing = medDoses.find((d) => d.slotKey === slotKey)
      || (lineage.size > 1 ? chainSlotTimes(state, med).get(slotOccurrence(med, slotKey, at, state.household.tz, state.doses)?.at) : null);
    if (existing) {
      issues.push({ code: 'slotDone', severity: 'block', text: `${who(existing.memberId)} already recorded this dose (${existing.status}) at ${fmtClock(existing.at, state.household.tz)}` });
    }
    if (status === 'given' && order.type === 'scheduled') {
      const occ = slotOccurrence(med, slotKey, at, state.household.tz, state.doses);
      // A time more than 12 hours from the dose time (yesterday's 8 pm entered on today's 8 pm card)
      // belongs to another dose time: saving it here would close today's dose.
      // An "after the last dose" time given late is that dose however late (nothing else comes due).
      if (occ && Math.abs(occ.at - at) > SLOT_REACH_MS && !(occ.pending && at >= occ.at)) issues.push({ code: 'slotMismatch', severity: 'error', text: `This time is ${humanGap(Math.abs(occ.at - at))} ${occ.at > at ? 'before' : 'after'} the dose it’s for (${fmtClock(occ.at, state.household.tz)}). Record it on the right dose (Today › Missed?), or as an extra dose (Medicines).` });
      // Given early (the nurse said "give the 8 pm one now"): allowed, but said plainly and kept on the record.
      else if (occ && occ.at - at > settings.dueEarlyMin * MIN) issues.push({ code: 'early', severity: 'warn', text: `Early: ${humanGap(occ.at - at)} before its ${fmtClock(occ.at, state.household.tz)} time` });
    }
  }

  if (status === 'given') {
    // A dose in another unit (only possible when the unit changed while a phone was offline) can't
    // be added to this unit's 24-hour total: say so instead of adding 0.5 mL as 0.5 mg.
    const mixed = otherUnitDoses(med, order, given, at);
    if (mixed.length && order.maxAmount24h) issues.push({ code: 'mixedUnits', severity: 'block', text: `A dose in the last 24 h was recorded in ${doseLabel(med, mixed[0])}, so the ${order.unit} total can’t be checked. Check with the nurse.` });
    const sameUnit = inOrderUnit(med, order, given);
    if (order.type === 'prn') {
      for (const i of checkPrnAt(order, sameUnit, at, amount)) issues.push(i);
    } else {
      // A dose on its own dose time is "too soon" only within half the schedule's spacing: an hourly
      // medicine given at 8:05 for 8:00 and at 9:00 for 9:00 is on schedule, not a warning each hour.
      const spacing = slotKey ? scheduleSpacingMin(order.schedule) : null;
      const gap = Math.min(settings.recentGapMin, spacing ? spacing / 2 : Infinity) * MIN;
      // Doses for the same dose time are caught by slotDone above. Two doses with no dose time
      // (early or extra doses) are different doses and are compared here.
      const near = given.filter((d) => Math.abs(d.at - at) < gap && !(d.slotKey && slotKey && d.slotKey === slotKey));
      for (const d of near) {
        // Within 15 minutes it is almost certainly the same dose recorded twice: a preset tap is not enough.
        const dup = Math.abs(d.at - at) < DUPLICATE_MS;
        issues.push({ code: 'recentDose', severity: 'block', strong: dup || undefined, text: `${who(d.memberId)} gave ${fmtAmount(d.amount, doseUnit(med, d) || order.unit)} at ${fmtClock(d.at, state.household.tz)}${dup ? '. This looks like the same dose. To go ahead, write who approved a second one.' : ''}` });
      }
    }
    const g = groupCheckAt(state, med, order, at, amount, input.doseId);
    if (g) issues.push(g);
  }
  return issues;
}

/** PRN rules evaluated for a dose at `at`, considering doses before and after it. */
export function checkPrnAt(order, given, at, amount) {
  const issues = [];
  const list = given.slice().sort((a, b) => a.at - b.at);
  if (order.minIntervalMinutes) {
    const gap = order.minIntervalMinutes * MIN;
    const before = list.filter((d) => d.at <= at).pop();
    const after = list.find((d) => d.at > at);
    if (before && at - before.at < gap) {
      // Very soon after the last one (under 15 minutes, or under half the gap): most likely a second
      // person giving the same dose. That needs the caregiver's own words, not one preset tap.
      const dup = at - before.at < DUPLICATE_MS || at - before.at < gap / 2;
      issues.push({ code: 'prnInterval', severity: 'block', strong: dup || undefined, text: `Too soon: the last dose was ${at - before.at < MIN ? 'just now' : `${humanGap(at - before.at)} earlier`}; doses need ${humanGap(gap)} between them${dup ? '. To go ahead, write who approved giving it this early.' : ''}`, until: before.at + gap });
    }
    else if (after && after.at - at < gap) issues.push({ code: 'prnInterval', severity: 'block', text: `Only ${humanGap(after.at - at)} before a later recorded dose` });
  }
  const windows = [at, ...list.filter((d) => d.at > at && d.at < at + DAY).map((d) => d.at)];
  let worstCount = null;
  let worstAmount = null;
  for (const end of windows) {
    const inWin = list.filter((d) => d.at > end - DAY && d.at <= end);
    const count = inWin.length + 1;
    const total = round(inWin.reduce((s, d) => s + (d.amount ?? 0), 0) + (amount ?? 0));
    if (order.maxDoses24h && count > order.maxDoses24h && !worstCount) worstCount = { count };
    if (order.maxAmount24h && total > order.maxAmount24h + 1e-9 && !worstAmount) worstAmount = { total };
  }
  if (worstCount) issues.push({ code: 'prnMaxDoses', severity: 'block', text: `Would be ${worstCount.count} doses in 24 hours (limit ${order.maxDoses24h})` });
  if (worstAmount) issues.push({ code: 'prnMaxAmount', severity: 'block', text: `Would be ${fmtAmount(worstAmount.total, order.unit)} in 24 hours (limit ${fmtAmount(order.maxAmount24h, order.unit)})` });
  return issues;
}

/** The shared-ingredient group a medicine was in at `at` (its membership history, or its current group). */
export function groupIdAt(med, at) {
  if (!med.groupPeriods?.length) return med.ingredientGroupId || null;
  return med.groupPeriods.find((p) => at >= p.from && (p.to == null || at < p.to))?.groupId ?? null;
}
function groupCheckAt(state, med, order, at, amount, excludeId = null) {
  // A dose entered for an earlier time counts toward the group the medicine was in then.
  const groupId = groupIdAt(med, at);
  if (!groupId) return null;
  const group = (state.ingredientGroups || []).find((g) => g.id === groupId);
  if (!group?.maxAmount24h) return null;
  const per = ingredientPerUnit(order, group);
  // Linked to a limit but no way to convert: say so rather than silently skipping the check.
  if (!per) return { code: 'groupUnknown', severity: 'block', text: `${group.name}: this medicine's amount per ${order.unit} isn't set, so the daily ${group.unit || 'mg'} limit can't be checked` };
  const converted = groupDoses(state, med, group, excludeId); // a corrected dose isn't counted twice
  const u = unknownIn(converted, at);
  if (u) return { code: 'groupUnknown', severity: 'block', text: `${group.name}: a ${u.medName} dose at ${fmtClock(u.at, state.household.tz)} was recorded under instructions without its ${group.unit || 'mg'} amount, so the daily limit can't be checked. Check the total with the nurse.` };
  const planned = (amount ?? 0) * per;
  const issues = checkPrnAt({ maxAmount24h: group.maxAmount24h, unit: group.unit || 'mg' }, converted, at, planned);
  const hit = issues.find((i) => i.code === 'prnMaxAmount');
  if (!hit) return null;
  return { code: 'groupMax', severity: 'block', text: `${group.name}: ${hit.text.replace('Would be ', 'would be ')}` };
}

// One-tap override reasons offered on the phone. A strong warning (a much bigger dose than usual)
// needs words of the caregiver's own after any preset.
export const OVERRIDE_PRESETS = ['Nurse said OK', 'Breakthrough pain', 'Distress or agitation', 'Last dose was spat out', 'Correcting the record'];
/** The reason with any leading preset removed: what the caregiver wrote themselves. */
export function reasonDetail(reason) {
  const txt = String(reason || '').trim();
  const p = OVERRIDE_PRESETS.find((r) => txt === r || txt.startsWith(`${r}.`));
  return p ? txt.slice(p.length).replace(/^\.\s*/, '').trim() : txt;
}

/** Does the list of issues allow saving, given an override reason? */
export function canSave(issues, overrideReason) {
  if (issues.some((i) => i.severity === 'error')) return false;
  if (issues.some((i) => i.severity === 'block') && !(overrideReason && overrideReason.trim().length >= 3)) return false;
  if (issues.some((i) => i.strong) && reasonDetail(overrideReason).length < 8) return false;
  return true;
}

/**
 * The Give sheet's confirm button: does it work, and if not, why (shown next to it). Kept here, as
 * a pure function, so the rule between a tired caregiver and a dose is unit-tested.
 * form: { mode: 'online'|'offline'|'checking', claiming, claimFailed, orderMoved, needHour,
 *         status, amount (number|null|NaN), reason }
 */
export function giveGate(issues, form) {
  const { mode, claiming, claimFailed, orderMoved, needHour, status, amount, reason } = form;
  const firstError = issues.find((i) => i.severity === 'error');
  const strong = issues.some((i) => i.strong);
  let why = '';
  if (mode === 'checking' || (mode === 'online' && claiming)) why = 'Checking with the others…';
  else if (mode === 'online' && claimFailed) why = 'Couldn’t check whether someone else is giving this.';
  else if (orderMoved) why = 'Read the new instructions above first.';
  else if (needHour) why = 'Pick which of the two times above.';
  else if (firstError) why = firstError.text;
  else if (!canSave(issues, reason)) why = strong ? 'Needs a written reason above: who approved this.' : 'Needs a reason above (see the warning at the top).';
  else if (status === 'given' && (amount == null || Number.isNaN(amount))) why = 'Enter the amount.';
  return { ok: !why, why, strong, blocking: issues.some((i) => i.severity === 'block') };
}

// Countable units take a plural ("2 tablets"); measures don't ("2 mL", "0.5 mg").
const PLURAL = { tablet: 'tablets', capsule: 'capsules', patch: 'patches', drop: 'drops', puff: 'puffs', suppository: 'suppositories', dose: 'doses', spray: 'sprays', sachet: 'sachets', lozenge: 'lozenges', vial: 'vials', ampule: 'ampules', unit: 'units', application: 'applications' };
export function fmtAmount(n, unit) {
  if (n == null) return '';
  const v = Number.isInteger(n) ? String(n) : String(round(n));
  if (!unit) return v;
  return `${v} ${Number(n) !== 1 && PLURAL[unit] ? PLURAL[unit] : unit}`;
}

/** "0.5 mL = 10 mg" style conversion when the order has a strength. */
export function strengthText(order, amount) {
  if (!order?.strengthAmount || !order?.strengthUnit || amount == null) return '';
  return `${fmtAmount(amount, order.unit)} = ${fmtAmount(round(amount * order.strengthAmount), order.strengthUnit)}`;
}

export function fmtClock(ms, tz) {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(ms)).toLowerCase().replace(' ', ' ');
}

export function humanGap(ms) {
  const m = Math.round(ms / MIN);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}

export function ago(ms) {
  if (ms < MIN) return 'just now';
  return `${humanGap(ms)} ago`;
}
