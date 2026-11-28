// The pick-up list and stock counts. Registered by ../api.js.

import { newId } from '../db.js';
import { HttpError } from '../http.js';
import { bumpVersion } from '../store.js';
import { requireRole } from '../auth.js';
import { stockChange } from '../care.js';
import { str, sameHousehold, changed } from './helpers.js';

export function register(r, ctx) {
  const { db } = ctx;
  const now = () => ctx.now();

  // ---------- pick-up list, stock ----------
  r.post('/api/pickup', (req, res, { auth, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    const text = str(body.text, 120);
    if (!text) throw new HttpError(400, 'Write what to pick up');
    if (body.medicineId) sameHousehold(db, 'medicines', body.medicineId, auth.household.id);
    const id = newId();
    db.insert('pickup_items', { id, household_id: auth.household.id, text, medicine_id: body.medicineId || null, added_by: auth.member.id, added_at: now() });
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { id };
  });
  r.patch('/api/pickup/:id', (req, res, { auth, params, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    const item = sameHousehold(db, 'pickup_items', params.id, auth.household.id);
    if (body.done && item.auto && item.medicine_id) {
      const m = db.get('SELECT stock_qty, stock_low, status FROM medicines WHERE id = ?', item.medicine_id);
      if (m && m.status !== 'discontinued' && m.stock_qty != null && m.stock_low != null && m.stock_qty <= m.stock_low) {
        throw new HttpError(409, 'Still running low here. Record the refill on the medicine (Stock), and this comes off the list by itself.', { code: 'stillLow' });
      }
    }
    if (body.done !== undefined) db.run('UPDATE pickup_items SET done_at = ?, done_by = ? WHERE id = ?', body.done ? now() : null, body.done ? auth.member.id : null, params.id);
    if (body.text !== undefined) db.run('UPDATE pickup_items SET text = ? WHERE id = ?', str(body.text, 120), params.id);
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });
  r.post('/api/pickup/:id/delete', (req, res, { auth, params }) => {
    requireRole(auth, 'admin', 'caregiver');
    sameHousehold(db, 'pickup_items', params.id, auth.household.id);
    db.run('DELETE FROM pickup_items WHERE id = ?', params.id);
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });
  r.post('/api/stock', (req, res, { auth, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    if (['set', 'correction', 'disposed'].includes(body.kind)) requireRole(auth, 'admin');
    const out = stockChange(db, auth, body, now());
    changed(ctx, auth.household.id);
    return out;
  });
}
