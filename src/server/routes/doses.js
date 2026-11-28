// Giving: claims, doses, corrections, conflicts and snooze. Registered by ../api.js.

import { HttpError } from '../http.js';
import { loadState, audit, bumpVersion } from '../store.js';
import { requireRole } from '../auth.js';
import { createClaim, releaseClaim, recordDose, editDose, deleteDose, resolvedMessage } from '../care.js';
import { sendResolution, recipientsFor, dropPendingFor, slotStillDealtWith, sameDoseTimeTags, reopenReminders, chainIdsOf } from '../scheduler.js';
import { healthyMembers } from '../push.js';
import { settingsOf, fmtClock } from '../../shared/engine.js';
import { str, sameHousehold, changed } from './helpers.js';

/** A dose's live check-ins: whether each is answered, and when it is due. */
const checkInsOf = (db, doseId) => new Map(db.all('SELECT id, due_at, done_at FROM followups WHERE dose_id = ? AND dismissed_at IS NULL', doseId).map((f) => [f.id, f]));
/** Check-ins still waiting for an answer, of every entry of a medicine switched between units. */
const openCheckIns = (db, medicineId) => {
  const ids = medicineId ? chainIdsOf(db, medicineId) : [];
  return ids.length ? db.all(`SELECT id FROM followups WHERE medicine_id IN (${ids.map(() => '?').join(',')}) AND done_at IS NULL AND dismissed_at IS NULL`, ...ids).map((f) => f.id) : [];
};
/** Check-ins that gave way to a newer dose's, of every entry of a medicine. */
const supersededCheckIns = (db, medicineId) => {
  const ids = medicineId ? chainIdsOf(db, medicineId) : [];
  return ids.length ? db.all(`SELECT id FROM followups WHERE medicine_id IN (${ids.map(() => '?').join(',')}) AND superseded_by IS NOT NULL`, ...ids).map((f) => f.id) : [];
};

export function register(r, ctx) {
  const { db } = ctx;
  const now = () => ctx.now();

  // A medicine switched to another unit has several entries; a set dose time ("2026-06-01T08:00")
  // recorded on one is dealt with on all of them (the new entry's reminder said "Done" too).
  const chainTags = (medicineId, slotKey) => sameDoseTimeTags(db, `${medicineId}|${slotKey}`);
  // A dose time opened again: a queued "done" message for it must not go out, and the phones are
  // told and reminded again (reopenReminders).
  function reopened(auth, medicineId, slotKey, doseId) {
    const tags = chainTags(medicineId, slotKey);
    for (const tag of tags) dropPendingFor(db, tag, doseId);
    const lock = settingsOf(auth.household).lockScreen;
    reopenReminders(db, ctx.pusher, {
      householdId: auth.household.id, tags, title: 'Not recorded', now: now(), log: ctx.log,
      textFor: (tag) => {
        const med = db.get('SELECT name FROM medicines WHERE id = ?', tag.slice(0, tag.indexOf('|')));
        return lock === 'full' && med ? `${med.name} isn’t recorded as given any more (the entry was changed). Open the app to check.` : 'A dose isn’t recorded as given any more (the entry was changed). Open the app to check.';
      },
    });
  }

  // Check-ins that were waiting and are now dismissed (their dose removed or corrected to "not
  // given", or a newer dose recorded with its own check-in): the phones that show one are told it's
  // no longer needed, and why, so nobody assesses a dose the record no longer has. One being sent
  // right now is replaced by the scheduler once it has gone.
  function clearCheckIns(ids) {
    for (const id of ids) {
      const f = db.get('SELECT d.status, d.deleted_at FROM followups f JOIN doses d ON d.id = f.dose_id WHERE f.id = ? AND f.dismissed_at IS NOT NULL', id);
      if (!f) continue;
      const text = f.deleted_at ? 'No longer needed: the dose was removed.'
        : f.status !== 'given' ? 'No longer needed: the dose isn’t recorded as given any more.'
          : 'No longer needed: a newer dose was recorded, with its own check-in.';
      const tag = `followup:${id}`;
      dropPendingFor(db, tag);
      sendResolution(db, ctx.pusher, tag, text, 'Check-in').catch((e) => ctx.log(`push: ${e.message}`));
    }
  }
  // Check-ins that had given way to a newer dose and are open again (that dose removed, or
  // corrected to an earlier time or "not given"): the phones showing "No longer needed" are told,
  // and it rings again as a fresh check-in (one long past due stays quiet, but shows in the list).
  function reopenSuperseded(ids, auth) {
    for (const id of ids) {
      if (!db.get('SELECT 1 FROM followups WHERE id = ? AND dismissed_at IS NULL AND done_at IS NULL', id)) continue;
      const tag = `followup:${id}`;
      dropPendingFor(db, tag);
      reopenReminders(db, ctx.pusher, {
        householdId: auth.household.id, tags: [tag], title: 'Check-in', now: now(), log: ctx.log,
        textFor: () => 'The newer dose was removed or corrected, so this check-in is needed again. Open the app to answer it.',
      });
    }
  }

  // ---------- giving ----------
  r.post('/api/claims', (req, res, { auth, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    const checkOnly = body.checkOnly === true;
    const out = createClaim(db, auth, { medicineId: body.medicineId, slotKey: body.slotKey ?? null, id: body.id, checkOnly }, now());
    if (out.claim) changed(ctx, auth.household.id); // only a new claim is news for the other phones
    return out;
  });
  r.post('/api/claims/:id/release', (req, res, { auth, params, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    const outcome = ['cancelled', 'dismissed', 'notGiven'].includes(body.outcome) ? body.outcome : 'cancelled';
    const c = releaseClaim(db, auth, params.id, outcome, now());
    changed(ctx, auth.household.id);
    return c;
  });

  r.post('/api/doses', async (req, res, { auth, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    const waiting = typeof body.medicineId === 'string' ? openCheckIns(db, body.medicineId) : [];
    const out = recordDose(db, auth, body, now());
    if (out.duplicate) return { dose: out.dose, duplicate: true };
    clearCheckIns(waiting);
    changed(ctx, auth.household.id);
    const state = loadState(db, auth.household.id, now());
    const tz = state.household.tz;
    if (out.dose.slotKey) {
      const occId = `${out.dose.medicineId}|${out.dose.slotKey}`;
      sendResolution(db, ctx.pusher, occId, resolvedMessage(state, out.dose, out.med, auth.member.name), out.dose.status === 'given' ? 'Done' : 'Not given', { slot: true, doseId: out.dose.id }).catch((e) => ctx.log(`push: ${e.message}`));
      // Recorded on a medicine that was switched to another unit: every other entry's reminder for the
      // same set time is dealt with too (older and newer entries alike).
      for (const tag of chainTags(out.dose.medicineId, out.dose.slotKey)) {
        if (tag !== occId) sendResolution(db, ctx.pusher, tag, resolvedMessage(state, out.dose, out.med, auth.member.name), out.dose.status === 'given' ? 'Done' : 'Not given', { doseId: out.dose.id }).catch((e) => ctx.log(`push: ${e.message}`));
      }
    }
    if (out.conflict) {
      const everyone = state.members.filter((m) => m.status === 'active' && m.role !== 'viewer').map((m) => m.id);
      const person = state.people.find((p) => p.id === out.med.personId);
      const level = settingsOf(state.household).lockScreen;
      ctx.pusher.toMembers(everyone, {
        type: 'conflict', tag: `conflict:${out.dose.id}`, title: 'Please check: possible double dose',
        body: level === 'none' ? 'A dose recorded offline may overlap another. Open the app to check.'
          : `${auth.member.name} recorded ${level === 'full' ? `${out.med.name} for ` : 'a dose for '}${person?.name ?? ''} at ${fmtClock(out.dose.at, tz)} while offline. It may overlap another dose.`,
        url: '/#today', urgency: 'high',
      }).catch((e) => ctx.log(`push: ${e.message}`));
    }
    if (out.effects.lowStock) {
      const admins = state.members.filter((m) => m.role === 'admin' && m.status === 'active').map((m) => m.id);
      ctx.pusher.toMembers(admins, { type: 'info', tag: `stock:${out.med.id}`, title: 'Running low', body: { person: `A medicine for ${state.people.find((p) => p.id === out.med.personId)?.name ?? ''} is running low`, full: `${out.med.name} is running low` }[settingsOf(state.household).lockScreen] || 'A medicine is running low', url: '/#pickup' }).catch(() => {});
    }
    return { dose: out.dose, issues: out.issues, conflict: out.conflict };
  });
  r.patch('/api/doses/:id', (req, res, { auth, params, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    const before = db.get('SELECT medicine_id, slot_key, status FROM doses WHERE id = ?', params.id);
    const checkIns = checkInsOf(db, params.id);
    const waiting = openCheckIns(db, before?.medicine_id);
    const gaveWay = supersededCheckIns(db, before?.medicine_id);
    const d = editDose(db, auth, params.id, body, now());
    clearCheckIns(waiting);
    reopenSuperseded(gaveWay, auth);
    // A check-in that is open after the correction and moved with the dose (8:30 → 9:15), or opened
    // again because its answer came before the new dose time, rings at its new time: what was
    // already sent for it is replaced and forgotten, so the reminder rounds start over.
    const tz = db.get('SELECT tz FROM households WHERE id = ?', auth.household.id).tz;
    for (const [id, f] of checkInsOf(db, params.id)) {
      const was = checkIns.get(id);
      if (!was || f.done_at != null) continue;
      const reopenedNow = was.done_at != null;
      if (!reopenedNow && was.due_at === f.due_at) continue;
      const tag = `followup:${id}`;
      dropPendingFor(db, tag);
      reopenReminders(db, ctx.pusher, {
        householdId: auth.household.id, tags: [tag], title: 'Check-in', now: now(), log: ctx.log,
        textFor: () => reopenedNow
          ? 'The dose time was corrected, so the check-in is open again. Open the app to answer it.'
          : `The dose time was corrected, so the check-in is now due at ${fmtClock(f.due_at, tz)}.`,
      });
    }
    // The dose time it was for opened again, or the dose is now "not given": a queued "✓ given" for
    // it must not go out.
    if (before?.slot_key && (!d.slotKey || d.status !== before.status)) dropPendingFor(db, `${before.medicine_id}|${before.slot_key}`, params.id);
    if (before?.slot_key && !d.slotKey) reopened(auth, before.medicine_id, before.slot_key, params.id);
    else if (before?.slot_key && d.status !== before.status) {
      // "Given" corrected to "not given" (or back): the phones' message says what is recorded now.
      const state = loadState(db, auth.household.id, now());
      const med = state.medicines.find((m) => m.id === d.medicineId);
      const by = state.members.find((m) => m.id === d.memberId)?.name ?? 'Someone';
      if (med) {
        for (const tag of chainTags(before.medicine_id, before.slot_key)) {
          if (tag !== `${before.medicine_id}|${before.slot_key}`) dropPendingFor(db, tag, params.id);
          sendResolution(db, ctx.pusher, tag, resolvedMessage(state, d, med, by), d.status === 'given' ? 'Done' : 'Not given', { doseId: d.id }).catch((e) => ctx.log(`push: ${e.message}`));
        }
      }
    }
    changed(ctx, auth.household.id);
    return d;
  });
  r.post('/api/doses/:id/delete', (req, res, { auth, params, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    const before = db.get('SELECT medicine_id, slot_key FROM doses WHERE id = ?', params.id);
    const waiting = openCheckIns(db, before?.medicine_id);
    const gaveWay = supersededCheckIns(db, before?.medicine_id);
    const out = deleteDose(db, auth, params.id, body.reason, now());
    clearCheckIns(waiting);
    reopenSuperseded(gaveWay, auth);
    if (before?.slot_key) reopened(auth, before.medicine_id, before.slot_key, params.id);
    changed(ctx, auth.household.id);
    return out;
  });
  r.post('/api/doses/:id/resolve-conflict', (req, res, { auth, params, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    sameHousehold(db, 'doses', params.id, auth.household.id);
    const note = str(body.note, 500);
    if (note.length < 3) throw new HttpError(400, 'Say what you found');
    // Only a dose that is actually flagged, and not by the person whose entry raised the flag
    // (an admin may check their own, for a household with one admin and nobody else to ask).
    const dose = db.get('SELECT member_id, conflict, conflict_resolved_at FROM doses WHERE id = ?', params.id);
    if (!dose.conflict || dose.conflict_resolved_at) throw new HttpError(409, 'This dose isn’t waiting to be checked');
    if (dose.member_id === auth.member.id && auth.member.role !== 'admin') throw new HttpError(403, 'Someone else on the team, or an admin, needs to check your own entry');
    db.run('UPDATE doses SET conflict_resolved_at = ?, conflict_resolved_by = ?, note = CASE WHEN note = \'\' THEN ? ELSE note || char(10) || ? END WHERE id = ?', now(), auth.member.id, `Checked: ${note}`, `Checked: ${note}`, params.id);
    audit(db, auth.household.id, auth.member.id, 'dose.conflictResolve', params.id, { note }, now());
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });
  r.post('/api/snooze', (req, res, { auth, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    // At most 15 minutes: longer and the overdue reminder would go stale (30 min) before it rang again.
    const minutes = Math.min(Math.max(Number(body.minutes) || 10, 5), 15);
    const occ = str(body.occurrenceId, 200);
    if (!occ.includes('|')) throw new HttpError(400, 'Unknown reminder');
    const [medOrRoutine] = occ.split('|');
    const owner = db.get('SELECT household_id FROM medicines WHERE id = ? UNION SELECT household_id FROM routines WHERE id = ?', medOrRoutine, medOrRoutine);
    if (!owner || owner.household_id !== auth.household.id) throw new HttpError(404, 'Unknown reminder');
    // Already dealt with (the "done" message may still be on its way): say so instead of snoozing,
    // so the phone doesn't replace "✓ given" with "Snoozed".
    // A set time recorded on another entry of a medicine switched between units counts too, as on Today.
    const key = occ.slice(occ.indexOf('|') + 1);
    const owners = sameDoseTimeTags(db, occ).map((tag) => tag.slice(0, tag.indexOf('|')));
    const done = db.get(`SELECT d.status, d.at, m.name FROM doses d JOIN members m ON m.id = d.member_id WHERE d.medicine_id IN (${owners.map(() => '?').join(',')}) AND d.slot_key = ? AND d.deleted_at IS NULL`, ...owners, key)
      || db.get("SELECT e.status, e.at, m.name FROM routine_events e JOIN members m ON m.id = e.member_id WHERE e.routine_id = ? AND e.slot_key = ? AND e.deleted_at IS NULL", medOrRoutine, key);
    if (done) {
      const tz = db.get('SELECT tz FROM households WHERE id = ?', auth.household.id).tz;
      const label = done.status === 'notGiven' ? 'not given' : done.status;
      // The phone shows this on the lock screen: no name under "Nothing personal".
      const who = settingsOf(auth.household).lockScreen === 'none' ? 'Someone' : done.name;
      return { resolved: true, text: `${who} already recorded it (${label}) at ${fmtClock(done.at, tz)}.` };
    }
    db.run('INSERT OR REPLACE INTO snoozes (occurrence_id, household_id, member_id, until) VALUES (?,?,?,?)', occ, auth.household.id, auth.member.id, now() + minutes * 60000);
    audit(db, auth.household.id, auth.member.id, 'reminder.snooze', occ, { minutes }, now());
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    // Does anyone else still get the next reminder? Worked out exactly as the scheduler picks who
    // to remind, so if the snoozer is the only one on shift the phone can say the others' next ring
    // is the overdue one, and otherwise it doesn't claim that.
    const st = loadState(db, auth.household.id, now());
    const others = recipientsFor(st, healthyMembers(db, auth.household.id, now()), 0).filter((id) => id !== auth.member.id);
    return { until: now() + minutes * 60000, othersReminded: others.length > 0 };
  });
}
