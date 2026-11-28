// Writes that touch medication safety: claims, doses, edits, stock and follow-ups.
// Every write re-runs the shared guards against fresh database state.

import { newId } from './db.js';
import { HttpError } from './http.js';
import { loadState, map, audit, bumpVersion } from './store.js';
import { chainIdsOf } from './scheduler.js';
import { checkDose, canSave, reasonDetail, orderAt, currentOrder, amountInUnit, settingsOf, fmtAmount, fmtClock, medOccurrences, slotOccurrence, chainIds, startedBeforeSwitch, replacedOrder, SLOT_REACH_MS } from '../shared/engine.js';

const STATUSES = ['given', 'skipped', 'refused', 'notGiven'];

function namesOf(state) {
  return Object.fromEntries(state.members.map((m) => [m.id, m.name]));
}

/** Ask to give a medicine now. Refuses if someone else holds a live claim. */
export function createClaim(db, auth, { medicineId, slotKey = null, id = null, checkOnly = false }, now = Date.now()) {
  return db.tx(() => {
    // checkOnly: just run the checks again (the Give sheet re-asking after "too soon" ran out),
    // without replacing this phone's claim or telling every phone something changed.
    // Otherwise release my own older live claims on this medicine first. (An expired, unconfirmed
    // claim stays open until someone says what happened.)
    const state = loadState(db, auth.household.id, now);
    const med = state.medicines.find((m) => m.id === medicineId);
    if (!med) throw new HttpError(404, 'Medicine not found');
    // Also my live claims on its other entries (switched to or from another unit).
    const ids = chainIds(state, med);
    const inIds = `medicine_id IN (${ids.map(() => '?').join(',')})`;
    if (!checkOnly) db.run(`UPDATE claims SET resolved_at = ?, resolved_by = ?, outcome = 'replaced' WHERE ${inIds} AND member_id = ? AND resolved_at IS NULL AND expires_at > ?`, now, auth.member.id, ...ids, auth.member.id, now);
    const settings = settingsOf(state.household);
    // Someone giving it right now, also under the old unit if it was switched to another one.
    const live = db.get(`SELECT * FROM claims WHERE ${inIds} AND resolved_at IS NULL AND expires_at > ? AND member_id != ?`, ...ids, now, auth.member.id);
    const order = currentOrder(med, now);
    // Checked for "now" and the usual amount; the sheet keeps time- and amount-based findings only
    // while what the caregiver entered matches these.
    const checked = { at: now, amount: order?.doseAmount ?? order?.doseMin ?? 1 };
    const issues = checkDose({
      state, medicineId, slotKey, status: 'given', amount: checked.amount,
      at: now, now, memberId: auth.member.id, memberRole: auth.member.role, names: namesOf(state),
    }).filter((i) => i.code !== 'noAmount');
    // The instructions in force: a phone showing others fetches them before Give works.
    const orderId = order?.id ?? null;
    if (live) {
      return { claim: null, issues, checked, orderId, heldBy: { memberId: live.member_id, since: live.created_at, claimId: live.id } };
    }
    if (checkOnly) return { claim: null, issues, checked, orderId, heldBy: null };
    // The phone may name the claim, so it can release it even if it never hears the answer.
    const ownId = typeof id === 'string' && /^[\w-]{8,64}$/.test(id) && !db.get('SELECT 1 FROM claims WHERE id = ?', id) ? id : newId();
    const claim = { id: ownId, household_id: auth.household.id, medicine_id: medicineId, slot_key: slotKey, member_id: auth.member.id, created_at: now, expires_at: now + settings.claimMinutes * 60000 };
    db.insert('claims', claim);
    bumpVersion(db, auth.household.id);
    return { claim: map.claim(claim), issues, checked, orderId, heldBy: null };
  });
}

export function releaseClaim(db, auth, claimId, outcome = 'cancelled', now = Date.now()) {
  const c = db.get('SELECT * FROM claims WHERE id = ? AND household_id = ?', claimId, auth.household.id);
  if (!c) throw new HttpError(404, 'Not found');
  if (c.resolved_at) return map.claim(c);
  if (c.member_id !== auth.member.id && outcome === 'cancelled' && c.expires_at > now && auth.member.role !== 'admin') {
    throw new HttpError(403, 'Someone else is giving this');
  }
  db.run('UPDATE claims SET resolved_at = ?, resolved_by = ?, outcome = ? WHERE id = ?', now, auth.member.id, outcome, claimId);
  bumpVersion(db, auth.household.id);
  return map.claim({ ...c, resolved_at: now, outcome });
}

/**
 * Record a dose (given / skipped / refused / not given).
 * Online: refuses with 409 + issues unless every blocking issue has an override reason.
 * Offline replay (input.offline): always stores what happened; blocking issues mark a conflict.
 * Idempotent on input.id.
 */
export function recordDose(db, auth, input, now = Date.now()) {
  const id = typeof input.id === 'string' && /^[\w-]{8,64}$/.test(input.id) ? input.id : newId();
  const existing = db.get('SELECT * FROM doses WHERE id = ?', id);
  if (existing) {
    if (existing.household_id !== auth.household.id) throw new HttpError(409, 'Duplicate id');
    return { dose: map.dose(existing), duplicate: true, issues: JSON.parse(existing.issues) };
  }
  const status = STATUSES.includes(input.status) ? input.status : 'given';
  // An offline entry sent late without a time (an older phone build) was given when it was tapped,
  // not when it finally arrived: use the phone's tap time rather than the server's "now".
  const inputAt = Number.isFinite(input.at) ? input.at : input.offline && Number.isFinite(input.deviceAt) ? input.deviceAt : null;
  let at = inputAt != null ? Math.round(inputAt) : now;
  // An offline entry's time came from the phone's clock. If that clock is measurably off
  // (X-Device-Time vs server time when it reconnects), shift the time onto the server clock.
  const skew = auth.session?.clockSkewMs;
  // Only raw phone-clock times are corrected: a typed time is wall-clock time, and 'server' times
  // were already moved onto the server's clock by the phone. (No atSource = an older phone build.)
  const clockCorrectedMs = input.offline && (input.atSource === 'device' || input.atSource == null) && inputAt != null && Number.isFinite(skew) && Math.abs(skew) > 2 * 60000 ? skew : 0;
  at -= clockCorrectedMs;
  const amount = input.amount == null || input.amount === '' ? null : Number(input.amount);
  const offline = !!input.offline;
  const overrideReason = String(input.overrideReason || '').trim().slice(0, 500);
  const note = String(input.note || '').trim().slice(0, 1000);
  const painBefore = Number.isInteger(input.painBefore) && input.painBefore >= 0 && input.painBefore <= 10 ? input.painBefore : null;

  return db.tx(() => {
    const state = loadState(db, auth.household.id, now, { around: [Number(input.at)] });
    const med = state.medicines.find((m) => m.id === input.medicineId);
    if (!med) throw new HttpError(404, 'Medicine not found');
    let slotKey = typeof input.slotKey === 'string' && input.slotKey ? input.slotKey.slice(0, 80) : null;
    // "Not given" for an old dose time is about that dose time: use the instructions in force then,
    // even if the medicine has since become as-needed (which would otherwise drop the slot and leave
    // "Missed?" showing).
    const slotOcc = status !== 'given' && slotKey ? medOccurrences(med, now - 8 * 86400000, now + 86400000, state.household.tz, state.doses).find((o) => o.key === slotKey) : null;
    const order = orderAt(med, slotOcc?.at ?? at) || currentOrder(med, now) || replacedOrder(state, med);
    if (!order) throw new HttpError(400, 'This medicine has no dose instructions yet');
    if (order.type === 'prn') slotKey = null;
    // The slot must still exist in the instructions: if the 8:00 dose was moved to 8:15 while the
    // sheet was open, saving against 8:00 would leave 8:15 ringing as due.
    let slotGone = false;
    if (slotKey) {
      const lo = Math.min(at, now) - 8 * 86400000;
      const hi = Math.max(at, now) + 86400000;
      // Started before a switch to another unit: the dose time stays (the new entry counts it as done).
      if (!medOccurrences(med, lo, hi, state.household.tz, state.doses).some((o) => o.key === slotKey) && !startedBeforeSwitch(state, med, input.claimId, auth.member.id)) {
        if (!offline) {
          throw new HttpError(409, 'That dose time is no longer in the instructions', { issues: [{ code: 'slotGone', severity: 'error', text: 'This dose time was changed or removed in the instructions. Close this and open the dose again from Today.' }] });
        }
        slotKey = null; // offline: keep the dose, just not tied to a slot that no longer exists
        slotGone = true;
      }
    }
    // Offline, a time far from the dose time it was entered on (yesterday's dose typed on today's
    // card) is kept as a dose without a dose time, so today's dose stays open.
    let slotMismatch = false;
    if (offline && slotKey && status === 'given') {
      const occ = slotOccurrence(med, slotKey, at, state.household.tz, state.doses);
      if (occ && Math.abs(occ.at - at) > SLOT_REACH_MS && !(occ.pending && at >= occ.at)) { slotKey = null; slotMismatch = true; }
    }
    if (order.requirePain && status === 'given' && painBefore == null && !offline) {
      throw new HttpError(400, 'Record a pain score before giving this');
    }
    // The caregiver confirmed against the instructions on their screen. If those changed since
    // (a new order version, or their claim was voided by one), make them read the new ones.
    if (!offline) {
      const myClaim = input.claimId ? db.get('SELECT * FROM claims WHERE id = ? AND household_id = ?', input.claimId, auth.household.id) : null;
      // A claim made before a newer version of the instructions was saved was made against old ones.
      const claimOutdated = myClaim && (myClaim.outcome === 'orderChanged' || db.get('SELECT 1 FROM orders WHERE medicine_id = ? AND created_at > ?', med.id, myClaim.created_at));
      if ((input.orderId && input.orderId !== order.id) || claimOutdated) {
        throw new HttpError(409, 'The instructions changed', { issues: [{ code: 'orderChanged', severity: 'error', text: 'The instructions for this medicine changed while you had this open. Read the new instructions, then confirm again.' }], orderId: order.id });
      }
    }
    // Recording a dose someone else started (and didn't confirm) closes that claim.
    const resolves = typeof input.resolvesClaimId === 'string' ? db.get('SELECT * FROM claims WHERE id = ? AND household_id = ? AND medicine_id = ? AND resolved_at IS NULL', input.resolvesClaimId, auth.household.id, med.id) : null;
    // Recorded offline: the dose stays under the instructions the caregiver read, so its amount means
    // what they meant (0.5 mL of the old bottle strength stays that). If the instructions in force
    // differ in what an amount means (unit, strength, ingredient per unit), it is flagged.
    const readOrder = offline && typeof input.orderId === 'string' ? med.orders.find((o) => o.id === input.orderId) || null : null;
    const keptOrder = readOrder && readOrder.id !== order.id ? readOrder : null;
    const unitChanged = !!(keptOrder && status === 'given' && keptOrder.unit !== order.unit);
    const strengthChanged = !!(keptOrder && status === 'given' && !unitChanged && (keptOrder.strengthAmount !== order.strengthAmount || keptOrder.strengthUnit !== order.strengthUnit || keptOrder.ingredientPerUnit !== order.ingredientPerUnit));
    // The limits are checked in the instructions in force, so such an amount is converted first
    // where the strengths allow it (0.5 mL of 20 mg/mL counts as 1 mL of 10 mg/mL).
    const converted = strengthChanged && Number.isFinite(amount) ? amountInUnit(med, { amount, orderId: keptOrder.id }, order) : null;
    const issues = checkDose({
      state, medicineId: med.id, slotKey, status, amount: converted ?? amount, at, now, memberId: auth.member.id,
      memberRole: auth.member.role, claimId: input.claimId, resolvesClaimId: resolves?.id, names: namesOf(state),
    });
    if (unitChanged) issues.push({ code: 'unitChanged', severity: 'block', text: `Recorded offline as ${fmtAmount(amount, keptOrder.unit)} under the earlier instructions; this medicine is now given in ${order.unit}. Check the amount with whoever gave it.` });
    if (strengthChanged) issues.push({ code: 'strengthChanged', severity: 'block', text: `Recorded offline as ${fmtAmount(amount, keptOrder.unit)} under the earlier instructions${keptOrder.strengthAmount ? ` (${keptOrder.strengthAmount} ${keptOrder.strengthUnit ?? ''} per ${keptOrder.unit})` : ''}; the strength has changed since${order.strengthAmount ? ` (now ${order.strengthAmount} ${order.strengthUnit ?? ''} per ${order.unit})` : ''}. Check which bottle was used.` });
    if (slotMismatch) issues.push({ code: 'slotMismatch', severity: 'warn', text: 'Recorded without a dose time: its time was far from the dose it was entered on' });
    if (slotGone) issues.push({ code: 'slotGone', severity: 'info', text: 'Recorded without a scheduled time: the instructions changed while this phone was offline' });
    if (clockCorrectedMs) issues.push({ code: 'clockCorrected', severity: 'info', text: `Time adjusted by ${Math.round(Math.abs(clockCorrectedMs) / 60000)} min because this phone’s clock was ${clockCorrectedMs > 0 ? 'ahead' : 'behind'}` });
    let conflict = false;
    if (!canSave(issues, overrideReason)) {
      const hard = issues.filter((i) => i.severity === 'error');
      if (!offline || hard.some((i) => ['noAmount', 'badTime', 'personArchived'].includes(i.code))) {
        throw new HttpError(409, 'Check before saving', { issues });
      }
      conflict = true;
    }
    if (unitChanged || strengthChanged) conflict = true;
    if (offline && issues.some((i) => ['slotDone', 'recentDose', 'prnInterval', 'prnMaxDoses', 'prnMaxAmount', 'groupMax', 'claimedByOther'].includes(i.code))) conflict = true;
    // A second record for a slot that is already resolved keeps the dose but frees the slot.
    if (slotKey && db.get('SELECT 1 FROM doses WHERE medicine_id = ? AND slot_key = ? AND deleted_at IS NULL', med.id, slotKey)) {
      slotKey = null;
      conflict = conflict || offline;
    }
    const row = {
      id, household_id: auth.household.id, person_id: med.personId, medicine_id: med.id, order_id: keptOrder ? keptOrder.id : order.id,
      slot_key: slotKey, status, amount: status === 'given' ? amount : null, at, logged_at: now,
      device_at: Number.isFinite(input.deviceAt) ? input.deviceAt : null, member_id: auth.member.id,
      note: resolves && resolves.member_id !== auth.member.id ? `Started by ${namesOf(state)[resolves.member_id] ?? 'someone else'}; recorded by ${auth.member.name}. ${note}`.trim().slice(0, 1000) : note,
      override_reason: overrideReason, issues: issues.filter((i) => i.severity !== 'info' || i.code === 'backdated' || i.code === 'clockCorrected'),
      pain_before: painBefore, offline: offline ? 1 : 0, conflict: conflict ? 1 : 0, claim_id: input.claimId || null,
    };
    db.insert('doses', row);
    // The pain score asked on Give is also a pain reading (it shows in Readings and charts), made
    // here so it arrives with the dose even when the dose was queued offline, and tied to the dose,
    // so removing the reading clears the score kept on the dose.
    if (painBefore != null) {
      const readingId = newId();
      db.insert('readings', { id: readingId, household_id: auth.household.id, person_id: med.personId, type: 'pain', value: painBefore, at, logged_at: now, member_id: auth.member.id, note: 'Before dose', dose_id: id });
      db.run('UPDATE doses SET pain_reading_id = ? WHERE id = ?', readingId, id);
    }

    // Resolve claims: mine on this medicine, and the unconfirmed one this entry accounts for.
    // My open claims on this medicine, and on the entries it replaced or that replaced it (a claim
    // left on the old unit would otherwise turn into "didn't confirm" for a dose that was recorded).
    const chain = chainIds(state, med);
    db.run(`UPDATE claims SET resolved_at = ?, resolved_by = ?, outcome = ? WHERE medicine_id IN (${chain.map(() => '?').join(',')}) AND member_id = ? AND resolved_at IS NULL`, now, auth.member.id, status, ...chain, auth.member.id);
    if (resolves) db.run("UPDATE claims SET resolved_at = ?, resolved_by = ?, outcome = 'recorded' WHERE id = ?", now, auth.member.id, resolves.id);

    const effects = { lowStock: false, followup: null };
    if (status === 'given') {
      // Stock: decrement in the logging unit.
      if (med.stockQty != null && amount != null) {
        const after = Math.round((med.stockQty - amount) * 1000) / 1000;
        db.run('UPDATE medicines SET stock_qty = ? WHERE id = ?', after, med.id);
        db.insert('stock_events', { id: newId(), household_id: auth.household.id, medicine_id: med.id, delta: -amount, qty_after: after, reason: 'dose', member_id: auth.member.id, dose_id: id, at });
        if (med.stockLow != null && after <= med.stockLow && med.stockQty > med.stockLow) effects.lowStock = true;
        syncLowStockPickup(db, auth, med.id, now);
      }
      // Follow-up check (effectiveness, or "give X after Y").
      if (order.followup?.minutes) {
        const f = { id: newId(), household_id: auth.household.id, dose_id: id, person_id: med.personId, medicine_id: med.id, due_at: at + order.followup.minutes * 60000, text: String(order.followup.text || 'How is it working?').slice(0, 200), reading_type: order.followup.readingType || null, member_id: auth.member.id };
        db.insert('followups', f);
        supersedeCheckIns(db, med.id, now);
        // An older dose arriving late (recorded offline) gets no open check-in once a newer dose has one.
        const saved = db.get('SELECT * FROM followups WHERE id = ?', f.id);
        effects.followup = saved.dismissed_at ? null : map.followup(saved);
      }
    }
    audit(db, auth.household.id, auth.member.id, 'dose.record', id, { status, medicine: med.id, conflict, overridden: !!overrideReason }, now);
    bumpVersion(db, auth.household.id);
    const dose = map.dose(db.get('SELECT * FROM doses WHERE id = ?', id));
    return { dose, duplicate: false, issues, conflict, effects, med, order, tz: state.household.tz };
  });
}

/** Edit a dose; keeps the previous version. Caregivers may edit their own entries within 24 h. */
export function editDose(db, auth, doseId, changes, now = Date.now()) {
  return db.tx(() => {
    const row = db.get('SELECT * FROM doses WHERE id = ? AND household_id = ?', doseId, auth.household.id);
    if (!row || row.deleted_at) throw new HttpError(404, 'Not found');
    assertCanEdit(auth, row, now);
    const reason = String(changes.reason || '').trim();
    if (reason.length < 3) throw new HttpError(400, 'Say why you are changing this');
    const update = {};
    if (changes.amount !== undefined) update.amount = changes.amount == null || changes.amount === '' ? null : Number(changes.amount);
    if (changes.at !== undefined) {
      if (!Number.isFinite(changes.at) || changes.at > now + 120000) throw new HttpError(400, 'Time is not valid');
      update.at = Math.round(changes.at);
    }
    if (changes.note !== undefined) update.note = String(changes.note).slice(0, 1000);
    if (changes.status !== undefined) {
      if (!STATUSES.includes(changes.status)) throw new HttpError(400, 'Unknown status');
      update.status = changes.status;
      if (changes.status !== 'given') update.amount = null;
    }
    // A field resent unchanged (the Log form sends them all) is not a change.
    for (const k of ['at', 'amount', 'status']) if (update[k] !== undefined && update[k] === row[k]) delete update[k];
    const status = update.status ?? row.status;
    const amount = update.amount !== undefined ? update.amount : row.amount;
    const at = update.at ?? row.at;
    if (status === 'given' && !(Number.isFinite(amount) && amount > 0)) throw new HttpError(400, 'A given dose needs an amount above zero');

    // Re-run the same guards on the corrected dose (excluding itself). Hard errors refuse the edit;
    // limits it now breaks are kept on the record and flagged for everyone as a possible problem.
    // An old dose corrected (an admin fixing last month's log) is checked against the doses around
    // its old and new times, not only the last eight days.
    const state = loadState(db, auth.household.id, now, { around: [row.at, at] });
    const med = state.medicines.find((m) => m.id === row.medicine_id);
    const order = (med && (orderAt(med, at) || currentOrder(med, now) || replacedOrder(state, med))) || null;
    // A corrected time far from the dose time it was recorded for (8 am fixed to 8 pm) no longer
    // counts for that dose time: the slot opens again, so a dose that was really missed shows up.
    if (row.slot_key && update.at !== undefined && med) {
      const occ = slotOccurrence(med, row.slot_key, Math.min(row.at, update.at), state.household.tz, state.doses);
      if (occ && Math.abs(update.at - occ.at) > settingsOf(state.household).missedAfterMin * 60000) update.slot_key = null;
    }
    // The dose keeps the instructions it was recorded under unless its time moves into other
    // instructions in the same unit. A dose in another unit (recorded offline before a unit change)
    // stays in its own unit: relabelling 0.5 mL as 0.5 mg would falsify the record.
    const recordedOrder = med?.orders.find((o) => o.id === row.order_id) || null;
    const sameUnit = !recordedOrder || !order || recordedOrder.unit === order.unit;
    const sameMeaning = sameUnit && (!recordedOrder || !order || (recordedOrder.strengthAmount === order.strengthAmount && recordedOrder.strengthUnit === order.strengthUnit && recordedOrder.ingredientPerUnit === order.ingredientPerUnit));
    // Only a real change to what was given or when is checked again; a note-only edit leaves the
    // guards' verdict alone.
    const doseChanged = update.at !== undefined || update.amount !== undefined || update.status !== undefined;
    // The guards read the amount in the instructions at the dose's time (`order`). A dose that keeps
    // other instructions in the same unit (0.5 mL recorded at 20 mg/mL, now 10 mg/mL) is converted
    // first, so 1 mL of the old strength counts as the 2 mL it equals.
    const kept = sameMeaning && update.at !== undefined ? order : recordedOrder || order;
    let checkAmount = amount;
    if (med && sameUnit && !sameMeaning && status === 'given' && kept && order) checkAmount = amountInUnit(med, { amount, orderId: kept.id }, order);
    const issues = med && doseChanged && sameUnit && checkAmount != null ? checkDose({ state, medicineId: med.id, slotKey: update.slot_key === null ? null : row.slot_key, status, amount: status === 'given' ? checkAmount : null, at, now, memberId: row.member_id, memberRole: auth.member.role, doseId, names: namesOf(state) }).filter((i) => i.code !== 'claimedByOther' && i.code !== 'unconfirmedClaim') : [];
    if (doseChanged && sameUnit && checkAmount == null && status === 'given') issues.push({ code: 'strengthChanged', severity: 'block', text: `Recorded as ${fmtAmount(amount, kept.unit)} under earlier instructions${kept.strengthAmount ? ` (${kept.strengthAmount} ${kept.strengthUnit ?? ''} per ${kept.unit})` : ''}; the strength has changed since, so the limits can’t be checked. Check the amount with whoever gave it.` });
    if (doseChanged && !sameUnit && status === 'given') issues.push({ code: 'unitChanged', severity: 'block', text: `Recorded as ${fmtAmount(amount, recordedOrder.unit)}; this medicine is now given in ${order.unit}, so the limits can’t be checked. Check the amount with whoever gave it.` });
    const hard = issues.filter((i) => i.severity === 'error');
    if (hard.length) throw new HttpError(409, hard[0].text, { issues });
    // A much bigger amount than usual (a decimal slip) needs the same written reason as on Give.
    if (issues.some((i) => i.strong) && reasonDetail(reason).length < 8) throw new HttpError(409, 'This amount is much more than the usual dose. Write who approved it in the reason, or check the decimal point.', { issues });
    const blocks = issues.filter((i) => i.severity === 'block');
    if (blocks.length) {
      update.issues = JSON.stringify(issues.filter((i) => i.severity !== 'info'));
      update.conflict = 1;
      update.conflict_resolved_at = null;
    }
    if (order && order.id !== row.order_id && update.at !== undefined && sameMeaning) update.order_id = order.id;

    db.insert('dose_revisions', { id: newId(), dose_id: doseId, changed_by: auth.member.id, changed_at: now, before: map.dose(row), reason: reason.slice(0, 500) });
    update.revision = row.revision + 1;
    db.update('doses', doseId, update);
    // The check-in follows the dose: moved with a time change, closed if it's no longer "given".
    if (status !== 'given') {
      db.run('UPDATE followups SET dismissed_at = ?, superseded_by = NULL WHERE dose_id = ? AND done_at IS NULL AND dismissed_at IS NULL', now, doseId);
      supersedeCheckIns(db, row.medicine_id, now);
    } else if (update.at !== undefined && update.at !== row.at) {
      // Every check-in of the dose keeps its distance from the dose (30 minutes after it), answered
      // or not, so however many times the time is corrected, it is due 30 minutes after the last one.
      // One that gave way to a newer dose moves too: the correction may make this dose the newest
      // again (just below), and then it is due 30 minutes after the corrected time, not the old one.
      db.run('UPDATE followups SET due_at = due_at + ? WHERE dose_id = ? AND (dismissed_at IS NULL OR superseded_by IS NOT NULL)', update.at - row.at, doseId);
      // Answered before the corrected dose time (a reading taken, or "Done" tapped, at 8:31 for a
      // dose moved to 8:45): the answer can't say how the dose worked. A reading stays in the log;
      // the check-in opens again at its new time (the route rings it again).
      for (const f of db.all('SELECT f.id FROM followups f LEFT JOIN readings r ON r.id = f.reading_id WHERE f.dose_id = ? AND f.done_at IS NOT NULL AND f.dismissed_at IS NULL AND COALESCE(r.at, f.done_at) < ?', doseId, update.at)) {
        db.run('UPDATE followups SET done_at = NULL, done_by = NULL, reading_id = NULL WHERE id = ?', f.id);
      }
      supersedeCheckIns(db, row.medicine_id, now);
    }
    // Keep stock in step with amount changes.
    const oldGiven = row.status === 'given' ? row.amount ?? 0 : 0;
    const newStatus = update.status ?? row.status;
    const newGiven = newStatus === 'given' ? (update.amount !== undefined ? update.amount : row.amount) ?? 0 : 0;
    adjustStock(db, auth, row.medicine_id, oldGiven - newGiven, 'correction', `Dose edited: ${reason}`, doseId, now);
    audit(db, auth.household.id, auth.member.id, 'dose.edit', doseId, { reason }, now);
    bumpVersion(db, auth.household.id);
    return map.dose(db.get('SELECT * FROM doses WHERE id = ?', doseId));
  });
}

/**
 * The newest dose's check-in replaces the older doses' open ones, so the list shows one. "Newest"
 * is by when each dose was given, across every entry of a medicine switched between units: a dose
 * given at 9:15 that arrives late from an offline phone doesn't replace the check-in of the 9:30
 * dose (even if its own check-in falls due later, under older instructions), and gets none open
 * itself. A check-in only gives way to a newer dose's check-in that is open or answered, and opens
 * again when its dose is the newest once more (the newer dose removed, corrected to an earlier
 * time or to "not given"). Exported for the routes, which tell the phones about the ones reopened.
 */
export function supersedeCheckIns(db, medicineId, now) {
  const ids = chainIdsOf(db, medicineId);
  const rows = db.all(`SELECT f.id, f.done_at, f.dismissed_at, d.id dose_id, d.at FROM followups f JOIN doses d ON d.id = f.dose_id WHERE f.medicine_id IN (${ids.map(() => '?').join(',')}) AND (f.dismissed_at IS NULL OR f.superseded_by IS NOT NULL) AND d.deleted_at IS NULL AND d.status = 'given'`, ...ids);
  if (!rows.length) return;
  const newest = rows.reduce((a, r) => (r.at > a.at ? r : a));
  for (const r of rows) {
    if (r.at < newest.at) {
      if (r.dismissed_at == null && r.done_at == null) db.run('UPDATE followups SET dismissed_at = ?, superseded_by = ? WHERE id = ?', now, newest.dose_id, r.id);
    } else if (r.dismissed_at != null) {
      db.run('UPDATE followups SET dismissed_at = NULL, superseded_by = NULL WHERE id = ?', r.id);
    }
  }
}

export function deleteDose(db, auth, doseId, reason, now = Date.now()) {
  return db.tx(() => {
    const row = db.get('SELECT * FROM doses WHERE id = ? AND household_id = ?', doseId, auth.household.id);
    if (!row || row.deleted_at) throw new HttpError(404, 'Not found');
    assertCanEdit(auth, row, now);
    const why = String(reason || '').trim();
    if (why.length < 3) throw new HttpError(400, 'Say why you are removing this');
    db.insert('dose_revisions', { id: newId(), dose_id: doseId, changed_by: auth.member.id, changed_at: now, before: map.dose(row), reason: `Removed: ${why}`.slice(0, 500) });
    db.run('UPDATE doses SET deleted_at = ?, deleted_by = ?, revision = revision + 1 WHERE id = ?', now, auth.member.id, doseId);
    if (row.status === 'given' && row.amount) adjustStock(db, auth, row.medicine_id, row.amount, 'correction', `Dose removed: ${why}`, doseId, now);
    db.run('UPDATE followups SET dismissed_at = ?, superseded_by = NULL WHERE dose_id = ? AND done_at IS NULL', now, doseId);
    supersedeCheckIns(db, row.medicine_id, now);
    audit(db, auth.household.id, auth.member.id, 'dose.delete', doseId, { reason: why }, now);
    bumpVersion(db, auth.household.id);
    return { ok: true };
  });
}

function assertCanEdit(auth, row, now) {
  if (auth.member.role === 'admin') return;
  if (auth.member.role !== 'caregiver') throw new HttpError(403, 'Viewers can look but not record');
  if (row.member_id !== auth.member.id) throw new HttpError(403, 'Only an admin can change someone else’s entry');
  if (now - row.logged_at > 24 * 3600000) throw new HttpError(403, 'Entries older than 24 hours can only be changed by an admin');
}

function adjustStock(db, auth, medicineId, delta, reason, note, doseId, now) {
  if (!delta) return;
  const med = db.get('SELECT stock_qty FROM medicines WHERE id = ?', medicineId);
  if (med?.stock_qty == null) return;
  const after = Math.round((med.stock_qty + delta) * 1000) / 1000;
  db.run('UPDATE medicines SET stock_qty = ? WHERE id = ?', after, medicineId);
  db.insert('stock_events', { id: newId(), household_id: auth.household.id, medicine_id: medicineId, delta, qty_after: after, reason, note, member_id: auth.member.id, dose_id: doseId, at: now });
  syncLowStockPickup(db, auth, medicineId, now);
}

/**
 * Keeps the automatic "running low" item on the pickup list in step with the stock, however it
 * changed (a dose, a count, a correction, a new warning level): open while the stock is at or
 * below the warning level (even after a refill that didn't bring it above), done once it is above,
 * or once the medicine is stopped.
 */
export function syncLowStockPickup(db, auth, medicineId, now) {
  const m = db.get('SELECT id, household_id, name, stock_qty, stock_low, status FROM medicines WHERE id = ?', medicineId);
  if (!m) return;
  const low = m.stock_qty != null && m.stock_low != null && m.stock_qty <= m.stock_low && m.status !== 'discontinued';
  if (low) {
    if (!db.get('SELECT 1 FROM pickup_items WHERE medicine_id = ? AND done_at IS NULL', m.id)) {
      db.insert('pickup_items', { id: newId(), household_id: m.household_id, text: `${m.name} (running low)`, medicine_id: m.id, auto: 1, added_at: now });
    }
  } else {
    db.run('UPDATE pickup_items SET done_at = ?, done_by = ? WHERE medicine_id = ? AND auto = 1 AND done_at IS NULL', now, auth.member.id, m.id);
  }
}

/** Refill, count, disposal or correction. `qty` is absolute for 'count', a change otherwise. */
export function stockChange(db, auth, { medicineId, kind, qty, note = '', id = null }, now = Date.now()) {
  const kinds = ['refill', 'count', 'disposed', 'correction', 'set'];
  if (!kinds.includes(kind)) throw new HttpError(400, 'Unknown stock change');
  const n = Number(qty);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, 'Enter a number');
  // The phone gives each entry its own id, so saving it again (a second tap while the first was on
  // its way, or a retry after the answer was lost) applies it once.
  const entryId = typeof id === 'string' && /^[\w-]{8,64}$/.test(id) ? id : newId();
  return db.tx(() => {
    const med = db.get('SELECT * FROM medicines WHERE id = ? AND household_id = ?', medicineId, auth.household.id);
    if (!med) throw new HttpError(404, 'Medicine not found');
    const done = db.get('SELECT household_id, medicine_id FROM stock_events WHERE id = ?', entryId);
    if (done) {
      if (done.household_id !== auth.household.id || done.medicine_id !== medicineId) throw new HttpError(409, 'This entry was already saved for something else');
      return { qty: med.stock_qty, discrepancy: null, duplicate: true };
    }
    const before = med.stock_qty ?? 0;
    let after;
    if (kind === 'count' || kind === 'set') after = n;
    else if (kind === 'refill') after = before + n;
    else after = before - n;
    after = Math.round(after * 1000) / 1000;
    db.run('UPDATE medicines SET stock_qty = ? WHERE id = ?', after, medicineId);
    db.insert('stock_events', { id: entryId, household_id: auth.household.id, medicine_id: medicineId, delta: Math.round((after - before) * 1000) / 1000, qty_after: after, reason: kind, note: String(note).slice(0, 300), member_id: auth.member.id, at: now });
    syncLowStockPickup(db, auth, medicineId, now);
    audit(db, auth.household.id, auth.member.id, `stock.${kind}`, medicineId, { before, after }, now);
    bumpVersion(db, auth.household.id);
    return { qty: after, discrepancy: kind === 'count' ? Math.round((n - before) * 1000) / 1000 : null };
  });
}

/** Text for a resolved reminder, respecting the lock-screen detail setting. */
export function resolvedMessage(state, dose, med, memberName) {
  const s = settingsOf(state.household);
  const person = state.people.find((p) => p.id === med.personId);
  const order = med.orders.find((o) => o.id === dose.orderId);
  const verb = { given: 'gave', skipped: 'skipped', refused: 'recorded a refusal of', notGiven: 'marked as not given' }[dose.status];
  const what = s.lockScreen === 'full' ? `${med.name}${dose.amount != null ? ` ${fmtAmount(dose.amount, order?.unit)}` : ''}` : s.lockScreen === 'person' ? `${person?.name ?? ''}'s dose` : 'the dose';
  // "Nothing personal": not who recorded it either (the name stays inside the signed-in app).
  if (s.lockScreen === 'none') return `${dose.status === 'given' ? '✓ Dose recorded' : 'Recorded as not given'} at ${fmtClock(dose.at, state.household.tz)}`;
  return `${dose.status === 'given' ? '✓ ' : ''}${memberName} ${verb} ${what} at ${fmtClock(dose.at, state.household.tz)}`;
}
