// People being cared for and their care team. Registered by ../api.js.

import { newId } from '../db.js';
import { HttpError } from '../http.js';
import { audit, bumpVersion } from '../store.js';
import { PERSON_COLORS, requireRole } from '../auth.js';
import { sendResolution } from '../scheduler.js';
import { DAY, str, sameHousehold, changed } from './helpers.js';

export function register(r, ctx) {
  const { db } = ctx;
  const now = () => ctx.now();

  // ---------- people ----------
  function parseCareTeam(list) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, 20).map((c) => ({ label: str(c.label, 40), name: str(c.name, 80), phone: str(c.phone, 40).replace(/[^\d+()\-.\s#*]/g, ''), note: str(c.note, 200) })).filter((c) => c.label || c.name || c.phone);
  }
  r.post('/api/people', (req, res, { auth, body }) => {
    requireRole(auth, 'admin');
    const count = db.get('SELECT COUNT(*) n FROM people WHERE household_id = ?', auth.household.id).n;
    const id = newId();
    db.insert('people', { id, household_id: auth.household.id, name: str(body.name, 60) || 'Patient', color: /^#[0-9a-f]{6}$/i.test(body.color) ? body.color : PERSON_COLORS[count % PERSON_COLORS.length], care_team: parseCareTeam(body.careTeam), notes: str(body.notes, 2000), created_at: now(), sort: count });
    audit(db, auth.household.id, auth.member.id, 'person.create', id, {}, now());
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { id };
  });
  r.patch('/api/people/:id', (req, res, { auth, params, body }) => {
    requireRole(auth, 'admin');
    const p = sameHousehold(db, 'people', params.id, auth.household.id);
    const u = {};
    if (body.name !== undefined) u.name = str(body.name, 60) || p.name;
    if (body.color !== undefined && /^#[0-9a-f]{6}$/i.test(body.color)) u.color = body.color;
    if (body.careTeam !== undefined) u.care_team = parseCareTeam(body.careTeam);
    if (body.notes !== undefined) u.notes = str(body.notes, 2000);
    if (body.status !== undefined) {
      if (!['active', 'paused', 'archived'].includes(body.status)) throw new HttpError(400, 'Unknown status');
      u.status = body.status;
    }
    const stopping = (u.status === 'archived' || u.status === 'paused') && p.status === 'active';
    const tags = db.tx(() => {
      db.update('people', p.id, u);
      audit(db, auth.household.id, auth.member.id, 'person.update', p.id, u.status ? { status: u.status } : Object.keys(u), now());
      bumpVersion(db, auth.household.id);
      if (!stopping) return [];
      // Nothing more should ring for this person: close check-ins, claims and snoozes in the same
      // transaction, then quietly replace any reminder already showing on a phone.
      const t = now();
      db.run('UPDATE followups SET dismissed_at = ? WHERE person_id = ? AND done_at IS NULL AND dismissed_at IS NULL', t, p.id);
      db.run("UPDATE claims SET resolved_at = ?, resolved_by = ?, outcome = 'cancelled' WHERE resolved_at IS NULL AND medicine_id IN (SELECT id FROM medicines WHERE person_id = ?)", t, auth.member.id, p.id);
      // Medicines and routines (dose times are "<id>|<time>"), and check-ins ("followup:<id>").
      const ownerIds = [...db.all('SELECT id FROM medicines WHERE person_id = ?', p.id), ...db.all('SELECT id FROM routines WHERE person_id = ?', p.id)].map((m) => m.id);
      const followupTags = new Set(db.all('SELECT id FROM followups WHERE person_id = ?', p.id).map((f) => `followup:${f.id}`));
      if (ownerIds.length) db.run(`DELETE FROM snoozes WHERE ${ownerIds.map(() => 'occurrence_id LIKE ?').join(' OR ')}`, ...ownerIds.map((id) => `${id}|%`));
      const mine = (tag) => !!tag && (ownerIds.some((id) => tag.startsWith(`${id}|`)) || followupTags.has(tag));
      // Queued "done" messages for them would only bring the old wording back.
      for (const q of db.all('SELECT id, message FROM pending_pushes WHERE household_id = ?', auth.household.id)) {
        if (mine(JSON.parse(q.message).tag)) db.run('DELETE FROM pending_pushes WHERE id = ?', q.id);
      }
      return db.all('SELECT DISTINCT tag FROM notifications_sent WHERE household_id = ? AND sent_at > ? AND skipped = 0', auth.household.id, t - DAY)
        .map((r) => r.tag).filter(mine);
    });
    for (const tag of tags) sendResolution(db, ctx.pusher, tag, u.status === 'archived' ? 'No more reminders' : 'Reminders paused', u.status === 'archived' ? 'Care ended' : 'Reminders paused').catch((e) => ctx.log(`push: ${e.message}`));
    changed(ctx, auth.household.id);
    return { ok: true };
  });
}
