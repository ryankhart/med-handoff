// Medicines, dose instructions (orders) and shared-ingredient groups. Registered by ../api.js.

import { newId } from '../db.js';
import { HttpError } from '../http.js';
import { audit, bumpVersion, loadState, offPeriods } from '../store.js';
import { requireRole } from '../auth.js';
import { sendResolution, chainIdsOf } from '../scheduler.js';
import { syncLowStockPickup } from '../care.js';
import { settingsOf, computeToday } from '../../shared/engine.js';
import {
  DAY, str, posNum, sameHousehold, changed, parseOrder, requireConversion, orderRowToParsed, insertOrder,
} from './helpers.js';

export function register(r, ctx) {
  const { db } = ctx;
  const now = () => ctx.now();
  // Replace any reminder for this medicine still showing on someone's lock screen, worded to the
  // household's lock-screen setting (no medicine name unless it is "full").
  // Every entry of a medicine switched between units: the ones it replaced and the ones that replaced it.
  const chainOf = (id) => chainIdsOf(db, id);
  const joinGroup = (medicineId, groupId, from) => db.insert('group_memberships', { id: newId(), medicine_id: medicineId, group_id: groupId, from_at: from, to_at: null });
  function clearReminders(auth, m, what, title) {
    const lock = settingsOf(auth.household).lockScreen;
    const text = lock === 'full' ? `${m.name} ${what}` : `This medicine ${what}`;
    for (const { tag } of db.all("SELECT DISTINCT tag FROM notifications_sent WHERE household_id = ? AND tag LIKE ? AND skipped = 0 AND sent_at > ?", auth.household.id, `${m.id}|%`, now() - DAY)) {
      sendResolution(db, ctx.pusher, tag, text, title).catch((e) => ctx.log(`push: ${e.message}`));
    }
  }
  // New instructions saved (the orders route, or an admin edit that sends them): a reminder already
  // on someone's phone may show the old dose. Replace it, and let the scheduler send it again with
  // the new instructions (if the dose time is still due). A reminder being sent right now keeps its
  // record: once it has gone, the scheduler sees the new instructions and replaces it on the phones
  // it reached (deleting the record now would leave nobody to tell, and the old dose on the phone).
  function remindAgainWithNewOrder(auth, m) {
    clearReminders(auth, m, 'has new instructions. Open the app for the new dose', 'Instructions changed');
    db.run("DELETE FROM notifications_sent WHERE household_id = ? AND tag LIKE ? AND sent_at > ? AND skipped != 3", auth.household.id, `${m.id}|%`, now() - DAY);
  }

  // ---------- ingredient groups ----------
  r.post('/api/ingredient-groups', (req, res, { auth, body }) => {
    requireRole(auth, 'admin');
    const max = posNum(body.maxAmount24h, 'Daily limit');
    if (!max) throw new HttpError(400, 'Set the most allowed in 24 hours');
    const id = newId();
    db.insert('ingredient_groups', { id, household_id: auth.household.id, name: str(body.name, 60) || 'Ingredient', unit: str(body.unit, 10) || 'mg', max_amount_24h: max, created_at: now() });
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { id };
  });
  r.patch('/api/ingredient-groups/:id', (req, res, { auth, params, body }) => {
    requireRole(auth, 'admin');
    sameHousehold(db, 'ingredient_groups', params.id, auth.household.id);
    const u = {};
    if (body.name !== undefined) u.name = str(body.name, 60);
    if (body.maxAmount24h !== undefined) {
      const max = posNum(body.maxAmount24h, 'Daily limit');
      if (!max) throw new HttpError(400, 'Set the most allowed in 24 hours');
      // Lowering the limit below one dose of a linked medicine would leave it ungivable.
      const g = { ...sameHousehold(db, 'ingredient_groups', params.id, auth.household.id), max_amount_24h: max };
      for (const row of db.all("SELECT m.id FROM medicines m WHERE m.ingredient_group_id = ? AND m.status != 'discontinued'", params.id)) {
        const o = db.get('SELECT * FROM orders WHERE medicine_id = ? ORDER BY version DESC LIMIT 1', row.id);
        if (o) requireConversion(db, null, orderRowToParsed(o), auth.household.id, g);
      }
      u.max_amount_24h = max;
    }
    db.update('ingredient_groups', params.id, u);
    audit(db, auth.household.id, auth.member.id, 'group.update', params.id, u, now());
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });

  // ---------- medicines ----------
  r.post('/api/medicines', (req, res, { auth, body }) => {
    requireRole(auth, 'admin');
    sameHousehold(db, 'people', body.personId, auth.household.id);
    if (body.ingredientGroupId) sameHousehold(db, 'ingredient_groups', body.ingredientGroupId, auth.household.id);
    const name = str(body.name, 80);
    if (!name) throw new HttpError(400, 'Name the medicine');
    const t = now();
    // An interval schedule with no first-dose time starts when the instructions take effect.
    const parsed = parseOrder(body.order, Number.isFinite(body.effectiveFrom) ? Math.min(body.effectiveFrom, t) : t);
    requireConversion(db, body.ingredientGroupId, parsed, auth.household.id);
    const id = newId();
    db.tx(() => {
      const count = db.get('SELECT COUNT(*) n FROM medicines WHERE household_id = ?', auth.household.id).n;
      db.insert('medicines', {
        id, household_id: auth.household.id, person_id: body.personId, name, form: str(body.form, 40), color: /^#[0-9a-f]{6}$/i.test(body.color) ? body.color : '#64748b',
        ingredient_group_id: body.ingredientGroupId || null, stock_qty: posNum(body.stockQty, 'Stock'), stock_low: posNum(body.stockLow, 'Low-stock level'),
        controlled: body.controlled ? 1 : 0, created_at: t, sort: count,
      });
      // Instructions start now, so a medicine added at 3 pm with an 8:00 time doesn't show a false
      // "Missed?" for this morning. (Doses already given today can still be recorded with a time.)
      const effectiveFrom = Number.isFinite(body.effectiveFrom) ? Math.min(body.effectiveFrom, t) : t;
      insertOrder(db, id, parsed, { effectiveFrom, changeNote: 'Added', memberId: auth.member.id, now: t });
      if (body.ingredientGroupId) joinGroup(id, body.ingredientGroupId, 0);
      if (body.stockQty != null && body.stockQty !== '') db.insert('stock_events', { id: newId(), household_id: auth.household.id, medicine_id: id, delta: posNum(body.stockQty, 'Stock'), qty_after: posNum(body.stockQty, 'Stock'), reason: 'set', note: 'Starting count', member_id: auth.member.id, at: t });
      syncLowStockPickup(db, auth, id, t);
      audit(db, auth.household.id, auth.member.id, 'medicine.create', id, { name }, t);
      bumpVersion(db, auth.household.id);
    });
    changed(ctx, auth.household.id);
    return { id };
  });
  r.patch('/api/medicines/:id', (req, res, { auth, params, body }) => {
    requireRole(auth, 'admin');
    const m = sameHousehold(db, 'medicines', params.id, auth.household.id);
    const u = {};
    if (body.name !== undefined) u.name = str(body.name, 80) || m.name;
    if (body.form !== undefined) u.form = str(body.form, 40);
    if (body.color !== undefined && /^#[0-9a-f]{6}$/i.test(body.color)) u.color = body.color;
    if (body.ingredientGroupId !== undefined) {
      if (body.ingredientGroupId) {
        sameHousehold(db, 'ingredient_groups', body.ingredientGroupId, auth.household.id);
        // A new order in the same request is checked with it below; otherwise the current order must convert.
        if (!body.order) requireConversion(db, body.ingredientGroupId, orderRowToParsed(db.get('SELECT * FROM orders WHERE medicine_id = ? ORDER BY version DESC LIMIT 1', m.id)), auth.household.id);
      }
      u.ingredient_group_id = body.ingredientGroupId || null;
    }
    if (body.stockLow !== undefined) u.stock_low = posNum(body.stockLow, 'Low-stock level');
    if (body.controlled !== undefined) u.controlled = body.controlled ? 1 : 0;
    if (body.status !== undefined) {
      if (!['active', 'held', 'discontinued'].includes(body.status)) throw new HttpError(400, 'Unknown status');
      // Stopping or restarting changes the instructions itself; doing it in the same request as new
      // instructions would leave them half-applied. One at a time.
      if (body.order) throw new HttpError(400, 'Change the status and the instructions separately');
      u.status = body.status;
      // Restarting one that was switched to another unit would give two live copies of it.
      // A medicine switched to another unit (once or several times) is one medicine: only one entry
      // of the whole chain, old or new, may be live. Restarting another would give two copies whose
      // timing checks can't see each other's doses.
      if (body.status === 'active' && m.status === 'discontinued') {
        const live = chainOf(m.id).filter((id) => id !== m.id).map((id) => db.get('SELECT name, status FROM medicines WHERE id = ?', id)).find((x) => x && x.status !== 'discontinued');
        if (live) throw new HttpError(400, `This medicine was switched to another unit and is given as “${live.name}” now. Change that one, or stop it before restarting this.`);
      }
    }
    // New instructions sent with the edit (e.g. moving into a shared-ingredient group with its
    // conversion) are checked against the new group and saved in the same transaction, so other
    // phones never see the group with the old instructions.
    const writeOrder = body.order ? prepareOrderChange(auth, m, body, u.ingredient_group_id !== undefined ? u.ingredient_group_id : m.ingredient_group_id) : null;
    db.tx(() => {
      // Everything is checked by now; all writes happen together below.
      if (u.status === 'discontinued') db.run('UPDATE orders SET effective_to = ? WHERE medicine_id = ? AND effective_to IS NULL', now(), m.id);
      if (u.status === 'active' && m.status === 'discontinued') {
        const last = db.get('SELECT * FROM orders WHERE medicine_id = ? ORDER BY version DESC LIMIT 1', m.id);
        if (last) {
          const { id: _i, medicine_id: _m, version: _v, effective_from: _f, effective_to: _t, created_by: _c, created_at: _a, change_note: _n, ...rest } = last;
          insertOrder(db, m.id, rest, { effectiveFrom: now(), changeNote: 'Restarted', memberId: auth.member.id, now: now() });
        }
      }
      db.update('medicines', m.id, u);
      if (u.ingredient_group_id !== undefined && u.ingredient_group_id !== m.ingredient_group_id) {
        // Doses given until now stay in the old group's total; from now on they count for the new one.
        db.run('UPDATE group_memberships SET to_at = ? WHERE medicine_id = ? AND to_at IS NULL', now(), m.id);
        if (u.ingredient_group_id) joinGroup(m.id, u.ingredient_group_id, now());
      }
      syncLowStockPickup(db, auth, m.id, now());
      audit(db, auth.household.id, auth.member.id, 'medicine.update', m.id, { ...u, reason: str(body.reason, 300) }, now());
      writeOrder?.();
      bumpVersion(db, auth.household.id);
    });
    changed(ctx, auth.household.id);
    if (u.status === 'discontinued' || u.status === 'held') clearReminders(auth, m, u.status === 'held' ? 'is on hold' : 'was stopped', u.status === 'held' ? 'On hold' : 'Stopped');
    else if (writeOrder) remindAgainWithNewOrder(auth, m);
    return { ok: true };
  });
  // Switch a medicine to another unit (the pharmacy changed tablets to liquid, mL to mg): its doses
  // are recorded and stocked in the old unit, so it is stopped and added again in the new one, linked
  // back to it. The old one's recent doses still count when checking the timing of the next dose.
  r.post('/api/medicines/:id/replace', (req, res, { auth, params, body }) => {
    requireRole(auth, 'admin');
    const m = sameHousehold(db, 'medicines', params.id, auth.household.id);
    if (m.status === 'discontinued') throw new HttpError(400, 'Restart the medicine first');
    const t = now();
    const parsed = parseOrder(body.order, t);
    const prev = db.get('SELECT unit FROM orders WHERE medicine_id = ? ORDER BY version DESC LIMIT 1', m.id);
    if (prev && prev.unit === parsed.unit) throw new HttpError(400, `It is already given in ${parsed.unit}. Change the dose or schedule instead`);
    requireConversion(db, m.ingredient_group_id, parsed, auth.household.id);
    // The old numbers mean something else in the new unit (10 mg is not 10 mL): the dose and limits
    // must have been entered again and confirmed in the new unit.
    if (body.numbersChecked !== true) {
      throw new HttpError(400, `Enter the dose and limits again in ${parsed.unit} and confirm you checked them against the label.`, { code: 'numbersNotChecked' });
    }
    const stockQty = body.stockQty == null || body.stockQty === '' ? null : posNum(body.stockQty, 'Stock');
    // Low-stock warnings must not go quiet: one that warned before needs a level in the new unit.
    const stockLow = body.stockLow == null || body.stockLow === '' ? null : posNum(body.stockLow, 'Low-stock level');
    if (m.stock_low != null && stockLow == null) throw new HttpError(400, `Set when to warn about low stock, in ${parsed.unit}`);
    // A warning level with no count would never warn: count what's on hand (0 if none yet).
    if (stockLow != null && stockQty == null) throw new HttpError(400, `Enter how much is on hand now, in ${parsed.unit} (0 if none has arrived yet)`);
    const changeNote = str(body.changeNote, 300);
    if (changeNote.length < 3) throw new HttpError(400, 'Say why the unit changed (for example "Pharmacy sent the liquid")');
    if (body.baseOrderId && db.get('SELECT id FROM orders WHERE medicine_id = ? ORDER BY version DESC LIMIT 1', m.id)?.id !== body.baseOrderId) {
      throw new HttpError(409, 'Someone changed these instructions while you were editing. Close this, read the new instructions, and try again.', { code: 'orderChangedWhileEditing' });
    }
    // A dose due or overdue right now (not yet given) moves to the new entry: its instructions start
    // at that dose time, so the 8:00 dose of a switch made at 8:05 is given (and rings) as the new one,
    // instead of vanishing and coming back hours later as a false "Missed?" on the old one.
    const dueNow = computeToday(loadState(db, auth.household.id, t), t).scheduled
      .filter((o) => o.medicineId === m.id && (o.state === 'due' || o.state === 'overdue') && o.at <= t);
    const takeover = Math.min(t, ...dueNow.map((o) => o.at));
    const id = newId();
    // A held medicine stays held under its new unit, from when it was put on hold: its dose times
    // during the hold aren't due on the new entry either, after it is resumed.
    const heldSince = m.status === 'held' ? offPeriods(db, auth.household.id, [m.id]).get(m.id).find((p) => p.to == null)?.from ?? t : null;
    db.tx(() => {
      db.run('UPDATE orders SET effective_to = ? WHERE medicine_id = ? AND effective_to IS NULL', t, m.id);
      db.update('medicines', m.id, { status: 'discontinued' });
      // The stopped entry's "running low" item is no longer needed (the new one gets its own).
      syncLowStockPickup(db, auth, m.id, t);
      db.insert('medicines', {
        id, household_id: auth.household.id, person_id: m.person_id, name: str(body.name, 80) || m.name, form: body.form !== undefined ? str(body.form, 40) : m.form, color: /^#[0-9a-f]{6}$/i.test(body.color) ? body.color : m.color,
        ingredient_group_id: m.ingredient_group_id, stock_qty: stockQty, stock_low: stockLow, controlled: m.controlled, created_at: t, sort: m.sort, replaces_id: m.id, status: m.status, // a held medicine stays held
      });
      if (m.ingredient_group_id) joinGroup(id, m.ingredient_group_id, 0);
      insertOrder(db, id, parsed, { effectiveFrom: takeover, changeNote: `Unit changed from ${prev?.unit ?? '?'} to ${parsed.unit}: ${changeNote}`, memberId: auth.member.id, now: t });
      if (stockQty != null) db.insert('stock_events', { id: newId(), household_id: auth.household.id, medicine_id: id, delta: stockQty, qty_after: stockQty, reason: 'set', note: `Starting count in ${parsed.unit}`, member_id: auth.member.id, at: t });
      // Already at or below the warning level (the liquid hasn't arrived yet): on the pickup list now.
      syncLowStockPickup(db, auth, id, t);
      audit(db, auth.household.id, auth.member.id, 'medicine.replace', m.id, { newId: id, from: prev?.unit, to: parsed.unit, reason: changeNote }, t);
      if (heldSince != null) audit(db, auth.household.id, auth.member.id, 'medicine.hold', id, { reason: 'On hold before the unit change' }, Math.min(heldSince, t));
      bumpVersion(db, auth.household.id);
    });
    changed(ctx, auth.household.id);
    clearReminders(auth, m, `is now given in ${parsed.unit}`, 'Unit changed');
    return { id, movedDose: dueNow.length ? Math.min(...dueNow.map((o) => o.at)) : null };
  });
  // Hold or resume: any caregiver can do this (a nurse says "hold the lorazepam" at 3 am), with a
  // reason. Stopping a medicine for good stays admin-only (PATCH above).
  r.post('/api/medicines/:id/hold', (req, res, { auth, params, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    const m = sameHousehold(db, 'medicines', params.id, auth.household.id);
    if (m.status === 'discontinued') throw new HttpError(400, 'This medicine was stopped. An admin can restart it.');
    const reason = str(body.reason, 300);
    if (reason.length < 3) throw new HttpError(400, 'Say why (e.g. “Nurse said hold while sleepy”)');
    const status = body.hold ? 'held' : 'active';
    db.update('medicines', m.id, { status });
    audit(db, auth.household.id, auth.member.id, body.hold ? 'medicine.hold' : 'medicine.resume', m.id, { reason }, now());
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    if (body.hold) clearReminders(auth, m, 'is on hold', 'On hold');
    return { ok: true, status };
  });
  // Any caregiver can record a change the nurse gave by phone (it takes effect at once);
  // changes entered by a caregiver are flagged for an admin to review.
  // Validates a change to a medicine's instructions and returns a function that writes it (run it
  // inside a transaction). groupId is the shared-ingredient group the medicine will be in.
  function prepareOrderChange(auth, m, body, groupId) {
    if (m.status === 'discontinued') throw new HttpError(400, 'Restart the medicine first');
    const t = now();
    const parsed = parseOrder(body.order, Number.isFinite(body.effectiveFrom) ? body.effectiveFrom : t);
    requireConversion(db, groupId, parsed, auth.household.id);
    // Daily totals and stock add up amounts in the medicine's unit. Switching mL to mg would add
    // old 0.5 mL doses as 0.5 mg, so once anything is recorded the unit stays.
    const prev = db.get('SELECT unit FROM orders WHERE medicine_id = ? ORDER BY version DESC LIMIT 1', m.id);
    const hasRecords = db.get("SELECT 1 FROM doses WHERE medicine_id = ? AND deleted_at IS NULL LIMIT 1", m.id) || m.stock_qty != null;
    if (prev && prev.unit !== parsed.unit && hasRecords) {
      throw new HttpError(400, `Doses are recorded in ${prev.unit}. To give it in ${parsed.unit}, use “Switch to another unit” in the editor.`, { code: 'unitLocked' });
    }
    const changeNote = str(body.changeNote, 300);
    if (changeNote.length < 3) throw new HttpError(400, 'Say what changed (for example "Nurse increased dose")');
    const orderedBy = str(body.orderedBy, 80);
    const orderedHow = ['phone', 'visit', 'written', 'other'].includes(body.orderedHow) ? body.orderedHow : '';
    const caregiver = auth.member.role !== 'admin';
    if (caregiver && (!orderedBy || !orderedHow)) throw new HttpError(400, 'Say who ordered the change and how (for example "Nurse Jordan, by phone")');
    const effectiveFrom = Number.isFinite(body.effectiveFrom) ? body.effectiveFrom : t;
    if (effectiveFrom < t - DAY) throw new HttpError(400, 'A change can start at most 24 hours ago');
    if (caregiver && effectiveFrom < t - 2 * 3600000) throw new HttpError(400, 'Ask an admin to record a change that started more than 2 hours ago');
    return () => {
      // The form names the version it was opened with. If someone saved a newer one meanwhile, this
      // full set of instructions would quietly undo it (an old strength, say): refuse and show it.
      if (typeof body.baseOrderId === 'string') {
        const newest = db.get('SELECT o.id, o.change_note, mb.name FROM orders o LEFT JOIN members mb ON mb.id = o.created_by WHERE o.medicine_id = ? ORDER BY o.version DESC LIMIT 1', m.id);
        if (newest && newest.id !== body.baseOrderId) throw new HttpError(409, `${newest.name ?? 'Someone'} changed these instructions while you were editing (“${newest.change_note}”). Close this, read the new instructions, and make your change again.`, { code: 'orderChangedWhileEditing' });
      }
      const oid = insertOrder(db, m.id, parsed, { effectiveFrom, changeNote, memberId: auth.member.id, now: t, orderedBy, orderedHow, needsReview: caregiver });
      // Claims stay open: whoever started giving may already have given it, and the others must
      // keep seeing that until someone records what happened. The giver's save is refused because
      // it names the old instructions (orderId), so they read the new ones first.
      audit(db, auth.household.id, auth.member.id, 'order.change', m.id, { changeNote, orderedBy, orderedHow, needsReview: caregiver }, t);
      return oid;
    };
  }
  r.post('/api/medicines/:id/orders', (req, res, { auth, params, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    const m = sameHousehold(db, 'medicines', params.id, auth.household.id);
    const write = prepareOrderChange(auth, m, body, m.ingredient_group_id);
    const id = db.tx(() => {
      const oid = write();
      bumpVersion(db, auth.household.id);
      return oid;
    });
    changed(ctx, auth.household.id);
    remindAgainWithNewOrder(auth, m);
    return { id };
  });
  r.post('/api/orders/:id/review', (req, res, { auth, params }) => {
    requireRole(auth, 'admin');
    const o = db.get('SELECT o.id FROM orders o JOIN medicines m ON m.id = o.medicine_id WHERE o.id = ? AND m.household_id = ?', params.id, auth.household.id);
    if (!o) throw new HttpError(404, 'Not found');
    db.run('UPDATE orders SET needs_review = 0, reviewed_by = ?, reviewed_at = ? WHERE id = ?', auth.member.id, now(), o.id);
    audit(db, auth.household.id, auth.member.id, 'order.review', o.id, {}, now());
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });
}
