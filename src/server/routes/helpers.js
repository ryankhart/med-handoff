// Shared helpers for the API routes: input checks, household scoping, and dose-instruction parsing.

import { newId } from '../db.js';
import { HttpError, cookie, isSecure } from '../http.js';
import { SESSION_COOKIE, SECURE_SESSION_COOKIE, SESSION_MAX_AGE } from '../auth.js';
import { validateSchedule } from '../../shared/schedule.js';

export const DAY = 86400000;
export const READING_TYPES = ['temperature', 'pain', 'agitation', 'breathing', 'nausea', 'pulse', 'bp', 'spo2', 'respRate', 'glucose', 'bowel', 'sleep', 'intake', 'weight', 'custom'];

export const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
export const num = (v) => (v === '' || v == null ? null : Number.isFinite(Number(v)) ? Number(v) : NaN);
export function posNum(v, field) {
  const n = num(v);
  if (n == null) return null;
  if (Number.isNaN(n) || n < 0) throw new HttpError(400, `${field} must be a number`);
  return n;
}
export function posInt(v, field) {
  const n = posNum(v, field);
  if (n == null) return null;
  if (!Number.isInteger(n)) throw new HttpError(400, `${field} must be a whole number`);
  return n;
}

export function sameHousehold(db, table, id, householdId) {
  const row = db.get(`SELECT * FROM ${table} WHERE id = ? AND household_id = ?`, id, householdId);
  if (!row) throw new HttpError(404, 'Not found');
  return row;
}

export function setSessionCookie(ctx, req, res, token) {
  const secure = ctx.config.secureCookies ?? isSecure(req, ctx.config.trustProxy);
  res.setHeader('Set-Cookie', cookie(secure ? SECURE_SESSION_COOKIE : SESSION_COOKIE, token, { maxAge: SESSION_MAX_AGE, secure }));
}

export function changed(ctx, householdId) {
  ctx.hub.publish(householdId, 'changed', {});
}

/** Validate and normalise an order (dose instructions) from the client. */
export function parseOrder(o, now) {
  if (!o || typeof o !== 'object') throw new HttpError(400, 'Dose instructions are missing');
  const type = o.type === 'prn' ? 'prn' : 'scheduled';
  const unit = str(o.unit, 20);
  if (!unit) throw new HttpError(400, 'Pick the unit you give it in (for example mL or tablet)');
  const out = {
    type, unit,
    strength_amount: posNum(o.strengthAmount, 'Strength'),
    strength_unit: str(o.strengthUnit, 20) || null,
    ingredient_per_unit: posNum(o.ingredientPerUnit, 'Ingredient amount'),
    dose_amount: posNum(o.doseAmount, 'Dose'),
    dose_min: posNum(o.doseMin, 'Lowest dose'),
    dose_max: posNum(o.doseMax, 'Highest dose'),
    min_interval_minutes: posInt(o.minIntervalMinutes, 'Time between doses'),
    max_doses_24h: posInt(o.maxDoses24h, 'Most doses in 24 hours'),
    max_amount_24h: posNum(o.maxAmount24h, 'Most in 24 hours'),
    instructions: str(o.instructions, 1000),
    require_pain: o.requirePain ? 1 : 0,
    followup: null,
    schedule: null,
  };
  if (out.strength_amount && !out.strength_unit) throw new HttpError(400, 'Strength needs a unit (for example mg)');
  if (out.dose_min != null && out.dose_max != null && out.dose_min > out.dose_max) throw new HttpError(400, 'Lowest dose is more than highest dose');
  if (out.dose_amount === 0 || out.dose_min === 0) throw new HttpError(400, 'Dose must be more than zero');
  const smallest = out.dose_min ?? out.dose_amount;
  if (out.max_amount_24h != null && smallest != null && smallest > out.max_amount_24h) throw new HttpError(400, 'The daily maximum is less than one dose, so no dose could ever be given. Check both numbers.');
  if (type === 'prn') {
    if (!out.min_interval_minutes || out.min_interval_minutes < 5) throw new HttpError(400, 'Set the shortest time allowed between doses');
    if (out.dose_amount == null && out.dose_min == null) throw new HttpError(400, 'Set the usual dose');
  } else {
    if (out.dose_amount == null && out.dose_min == null) throw new HttpError(400, 'Set the dose');
    const s = o.schedule;
    if (s?.kind === 'interval' && s.firstDueAt == null) s.firstDueAt = now;
    const errors = validateSchedule(s);
    if (errors.length) throw new HttpError(400, errors[0]);
    out.schedule = sanitizeSchedule(s);
  }
  if (o.followup && Number(o.followup.minutes) > 0) {
    const minutes = posInt(o.followup.minutes, 'Follow-up time');
    if (minutes > 24 * 60) throw new HttpError(400, 'Follow-up must be within 24 hours');
    out.followup = { minutes, text: str(o.followup.text, 200) || 'How is it working?', readingType: READING_TYPES.includes(o.followup.readingType) ? o.followup.readingType : null };
  }
  return out;
}

/** A medicine linked to a shared-ingredient limit must say how much of the ingredient each unit has. */
export function requireConversion(db, groupId, parsed, householdId, groupOverride = null) {
  if (!groupId && !groupOverride) return;
  const g = groupOverride || db.get('SELECT * FROM ingredient_groups WHERE id = ? AND household_id = ?', groupId, householdId);
  if (!g) throw new HttpError(404, 'Shared ingredient not found');
  const per = parsed.ingredient_per_unit ?? (parsed.strength_amount && parsed.strength_unit === g.unit ? parsed.strength_amount : null);
  if (!per) throw new HttpError(400, `Enter how many ${g.unit} of ${g.name} are in each ${parsed.unit}, so its daily limit can be checked`);
  const smallest = parsed.dose_min ?? parsed.dose_amount;
  if (smallest != null && smallest * per > g.max_amount_24h) throw new HttpError(400, `One dose (${smallest * per} ${g.unit}) is more than the ${g.name} daily limit (${g.max_amount_24h} ${g.unit}). Check both numbers.`);
}
export function orderRowToParsed(row) {
  return row && { unit: row.unit, ingredient_per_unit: row.ingredient_per_unit, strength_amount: row.strength_amount, strength_unit: row.strength_unit, dose_min: row.dose_min, dose_amount: row.dose_amount };
}

export function sanitizeSchedule(s) {
  if (s.kind === 'interval') return { kind: 'interval', everyMinutes: s.everyMinutes, firstDueAt: s.firstDueAt, endAt: s.endAt ?? null, anchor: s.anchor === 'lastDose' ? 'lastDose' : 'fixed' };
  if (s.kind === 'monthly') return { kind: 'monthly', times: [...s.times].sort(), monthDays: [...new Set(s.monthDays)].sort((a, b) => a - b), startDate: s.startDate, endDate: s.endDate || null };
  return { kind: 'times', times: [...s.times].sort(), weekdays: s.weekdays ? [...new Set(s.weekdays)].sort() : null, everyNDays: s.everyNDays ?? 1, startDate: s.startDate, endDate: s.endDate || null };
}

export function insertOrder(db, medicineId, parsed, { effectiveFrom, changeNote, memberId, now, orderedBy = '', orderedHow = '', needsReview = false }) {
  const prev = db.get('SELECT * FROM orders WHERE medicine_id = ? ORDER BY version DESC LIMIT 1', medicineId);
  const version = prev ? prev.version + 1 : 1;
  const from = effectiveFrom ?? now;
  if (prev) {
    if (from < prev.effective_from) throw new HttpError(400, 'A change cannot start before the current instructions began');
    db.run('UPDATE orders SET effective_to = ? WHERE medicine_id = ? AND (effective_to IS NULL OR effective_to > ?) AND version < ?', from, medicineId, from, version);
  }
  const id = newId();
  db.insert('orders', { id, medicine_id: medicineId, version, effective_from: from, effective_to: null, ...parsed, change_note: str(changeNote, 300), created_by: memberId, created_at: now, ordered_by: str(orderedBy, 80), ordered_how: str(orderedHow, 20), needs_review: needsReview ? 1 : 0 });
  return id;
}
