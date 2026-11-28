// Readings, follow-ups, routines, shifts, notes and episodes. Registered by ../api.js.

import { newId } from '../db.js';
import { HttpError } from '../http.js';
import { map, audit, bumpVersion, loadState } from '../store.js';
import { requireRole } from '../auth.js';
import { sendResolution, dropPendingFor, reopenReminders } from '../scheduler.js';
import { validateSchedule } from '../../shared/schedule.js';
import { settingsOf, computeToday } from '../../shared/engine.js';
import { zonedToUtc } from '../../shared/time.js';
import { READING_TYPES, str, num, sameHousehold, changed, sanitizeSchedule } from './helpers.js';

// Who did it, for a lock-screen message: nobody's name under "Nothing personal".
const byWho = (auth) => (settingsOf(auth.household).lockScreen === 'none' ? 'Someone' : auth.member.name);

/**
 * When a task's dose time fell, from its slot key alone, so a slot that is no longer on Today (done
 * by someone else, and an "after last done" task moved on) is still checked: a calendar time
 * ("2026-06-01T09:00"), the nth step of a fixed interval ("step:3"), or the time after the done
 * it counts from ("after:<when>", "after:start" for the first). NaN if the key can't be read.
 */
function slotTime(routine, key, tz) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)$/.exec(key);
  if (m) return zonedToUtc({ y: +m[1], m: +m[2], d: +m[3], hh: +m[4], mm: +m[5] }, tz);
  let s;
  try { s = JSON.parse(routine.schedule); } catch { return NaN; }
  if (s?.kind !== 'interval') return NaN;
  const step = s.everyMinutes * 60000;
  const k = /^step:(\d+)$/.exec(key);
  if (k) return s.firstDueAt + Number(k[1]) * step;
  const a = /^after:(start|\d+)$/.exec(key);
  if (a) return a[1] === 'start' ? s.firstDueAt : Math.max(Number(a[1]) + step, s.firstDueAt);
  return NaN;
}

export function register(r, ctx) {
  const { db } = ctx;
  const now = () => ctx.now();

  // ---------- readings, follow-ups, routines ----------
  r.post('/api/readings', (req, res, { auth, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    sameHousehold(db, 'people', body.personId, auth.household.id);
    if (!READING_TYPES.includes(body.type)) throw new HttpError(400, 'Unknown reading type');
    const id = typeof body.id === 'string' && /^[\w-]{8,64}$/.test(body.id) ? body.id : newId();
    if (db.get('SELECT 1 FROM readings WHERE id = ?', id)) return { id, duplicate: true };
    let at = Number.isFinite(body.at) ? Math.round(body.at) : now();
    // Offline readings carry the phone's clock. As with doses, shift them onto the server clock when
    // that phone's clock is measurably off, unless the time was typed in by hand.
    const skew = auth.session?.clockSkewMs;
    if (body.offline && (body.atSource === 'device' || body.atSource == null) && Number.isFinite(body.at) && Number.isFinite(skew) && Math.abs(skew) > 2 * 60000) at -= skew;
    if (at > now() + 120000) throw new HttpError(400, 'Time is in the future');
    // A reading that completes a check-in or a care task must be for that task's person (and, for a
    // task, its reading type), or one patient's chart would close another's check.
    const followup = body.followupId ? sameHousehold(db, 'followups', body.followupId, auth.household.id) : null;
    if (followup && followup.person_id !== body.personId) throw new HttpError(400, 'This check-in is for someone else');
    const routine = body.routineId ? sameHousehold(db, 'routines', body.routineId, auth.household.id) : null;
    if (routine && (routine.person_id !== body.personId || (routine.reading_type && routine.reading_type !== body.type))) throw new HttpError(400, 'This task is for a different person or reading');
    if (routine && !str(body.slotKey, 80)) throw new HttpError(400, 'Missing slot');
    // A reading completes a task or answers a check-in only if it was taken for it: not before the
    // task came due (yesterday's temperature can't close today's check), nor before the dose a
    // check-in follows. Earlier readings are still saved, just without closing anything.
    if (routine) {
      const state = loadState(db, auth.household.id, now());
      const item = computeToday(state, now()).routines.find((x) => x.id === `${routine.id}|${str(body.slotKey, 80)}`);
      const dueFrom = item?.dueFrom ?? (slotTime(routine, str(body.slotKey, 80), state.household.tz) - settingsOf(state.household).dueEarlyMin * 60000);
      if (Number.isFinite(dueFrom) && at < dueFrom) throw new HttpError(400, 'This reading was taken before the task came due, so it can’t complete it. Take a new one, or save it from Readings without the task.', { code: 'readingTooEarly' });
    }
    if (followup) {
      const dose = db.get('SELECT at FROM doses WHERE id = ?', followup.dose_id);
      if (dose && at < dose.at) throw new HttpError(400, 'This reading was taken before the dose, so it can’t answer the check-in. Take a new one.', { code: 'readingTooEarly' });
    }
    const value = num(body.value);
    const value2 = num(body.value2);
    if (Number.isNaN(value) || Number.isNaN(value2)) throw new HttpError(400, 'Enter a number');
    if (['pain', 'agitation', 'nausea'].includes(body.type) && (value == null || value < 0 || value > 10)) throw new HttpError(400, 'Score must be 0–10');
    if (body.type !== 'custom' && body.type !== 'bowel' && body.type !== 'sleep' && body.type !== 'intake' && body.type !== 'breathing' && value == null) throw new HttpError(400, 'Enter a value');
    let doneRoutine = false;
    db.tx(() => {
      db.insert('readings', { id, household_id: auth.household.id, person_id: body.personId, type: body.type, label: str(body.label, 60), value, value2, text: str(body.text, 500), unit: str(body.unit, 12), at, logged_at: now(), member_id: auth.member.id, note: str(body.note, 1000), dose_id: body.doseId || null });
      // Two caregivers answering the same check-in or task: the reading measured last is its answer
      // (on a tie, the one that arrived last), whatever order the phones send them in, so an older reading
      // uploaded late stays in the log without replacing a newer answer, and removing the other one
      // (a mistyped one) doesn't open it again. Who answered follows the chosen reading.
      if (followup) {
        const f = db.get('SELECT f.done_at, f.reading_id, r.at AS reading_at FROM followups f LEFT JOIN readings r ON r.id = f.reading_id WHERE f.id = ?', followup.id);
        const answerAt = f.reading_id ? f.reading_at : f.done_at;
        if (f.done_at == null || answerAt == null || at >= answerAt) {
          db.run('UPDATE followups SET done_at = COALESCE(done_at, ?), done_by = ?, reading_id = ? WHERE id = ?', now(), auth.member.id, id, followup.id);
        }
      }
      if (routine) {
        const slotKey = str(body.slotKey, 80);
        const added = db.run('INSERT OR IGNORE INTO routine_events (id, household_id, routine_id, slot_key, status, at, member_id, reading_id) VALUES (?,?,?,?,?,?,?,?)', newId(), auth.household.id, body.routineId, slotKey, 'done', at, auth.member.id, id);
        const skipped = !added.changes && db.get("SELECT id, member_id FROM routine_events WHERE routine_id = ? AND slot_key = ? AND deleted_at IS NULL AND status = 'skipped'", body.routineId, slotKey);
        if (skipped) {
          // Someone tapped Skip while this reading was being taken: the reading is what happened, so
          // it completes the task. The skip is kept (removed, not erased) and the change is audited.
          db.run('UPDATE routine_events SET deleted_at = ? WHERE id = ?', now(), skipped.id);
          db.run('INSERT INTO routine_events (id, household_id, routine_id, slot_key, status, at, member_id, reading_id) VALUES (?,?,?,?,?,?,?,?)', newId(), auth.household.id, body.routineId, slotKey, 'done', at, auth.member.id, id);
          audit(db, auth.household.id, auth.member.id, 'routine.doneAfterSkip', body.routineId, { slotKey, skippedBy: skipped.member_id, readingId: id }, now());
          doneRoutine = true;
        } else if (added.changes) doneRoutine = true;
        else db.run("UPDATE routine_events SET reading_id = ?, at = ?, member_id = ? WHERE routine_id = ? AND slot_key = ? AND deleted_at IS NULL AND status = 'done' AND ? >= at", id, at, auth.member.id, body.routineId, slotKey, at);
      }
      bumpVersion(db, auth.household.id);
    });
    changed(ctx, auth.household.id);
    // A reading that completes a care task clears that task's reminder on everyone's phone.
    if (doneRoutine) sendResolution(db, ctx.pusher, `${routine.id}|${str(body.slotKey, 80)}`, `✓ ${byWho(auth)} did it`).catch(() => {});
    if (body.followupId) sendResolution(db, ctx.pusher, `followup:${body.followupId}`, `✓ ${byWho(auth)} answered the check-in`, 'Check-in').catch((e) => ctx.log(`push: ${e.message}`));
    return { id };
  });
  r.post('/api/readings/:id/delete', (req, res, { auth, params }) => {
    requireRole(auth, 'admin', 'caregiver');
    const row = sameHousehold(db, 'readings', params.id, auth.household.id);
    if (auth.member.role !== 'admin' && row.member_id !== auth.member.id) throw new HttpError(403, 'Only an admin can remove someone else’s entry');
    // The care task this reading completed (a 9 am temperature check) is open again, so a
    // replacement reading can be taken and the reminder comes back.
    const tasks = db.all('SELECT id, routine_id, slot_key FROM routine_events WHERE reading_id = ? AND deleted_at IS NULL', params.id);
    // Likewise the check-in it answered ("Is the pain easing?"), unless it was closed another way since.
    const checkins = db.all('SELECT id FROM followups WHERE reading_id = ? AND done_at IS NOT NULL AND dismissed_at IS NULL', params.id);
    db.tx(() => {
      db.run('UPDATE readings SET deleted_at = ? WHERE id = ?', now(), params.id);
      // The pain score taken on Give is also kept on the dose ("pain before 9/10" in the record and
      // the nurse report): removing the reading removes it there too, as a dose revision.
      const dose = db.get('SELECT * FROM doses WHERE pain_reading_id = ? AND household_id = ?', params.id, auth.household.id);
      if (dose) {
        db.insert('dose_revisions', { id: newId(), dose_id: dose.id, changed_by: auth.member.id, changed_at: now(), before: map.dose(dose), reason: 'Before-dose pain score removed' });
        db.run('UPDATE doses SET pain_before = NULL, pain_reading_id = NULL, revision = revision + 1 WHERE id = ?', dose.id);
      }
      for (const ev of tasks) db.run('UPDATE routine_events SET deleted_at = ? WHERE id = ?', now(), ev.id);
      for (const f of checkins) db.run('UPDATE followups SET done_at = NULL, done_by = NULL, reading_id = NULL WHERE id = ?', f.id);
      audit(db, auth.household.id, auth.member.id, 'reading.delete', params.id, tasks.length ? { reopened: tasks.map((ev) => ev.slot_key) } : {}, now());
      bumpVersion(db, auth.household.id);
    });
    changed(ctx, auth.household.id);
    for (const ev of tasks) {
      const tag = `${ev.routine_id}|${ev.slot_key}`;
      dropPendingFor(db, tag);
      reopenReminders(db, ctx.pusher, { householdId: auth.household.id, tags: [tag], title: 'Not done', now: now(), log: ctx.log, textFor: () => 'Its reading was removed, so it isn’t done any more. Open the app to check.' });
    }
    for (const f of checkins) {
      const tag = `followup:${f.id}`;
      dropPendingFor(db, tag);
      reopenReminders(db, ctx.pusher, { householdId: auth.household.id, tags: [tag], title: 'Check-in', now: now(), log: ctx.log, textFor: () => 'Its answer was removed, so the check-in is open again. Open the app to answer it.' });
    }
    return { ok: true };
  });
  r.post('/api/followups/:id/:action', (req, res, { auth, params }) => {
    requireRole(auth, 'admin', 'caregiver');
    sameHousehold(db, 'followups', params.id, auth.household.id);
    if (params.action === 'done') db.run('UPDATE followups SET done_at = ?, done_by = ? WHERE id = ?', now(), auth.member.id, params.id);
    else if (params.action === 'dismiss') db.run('UPDATE followups SET dismissed_at = ?, done_by = ?, superseded_by = NULL WHERE id = ?', now(), auth.member.id, params.id);
    else throw new HttpError(404, 'Unknown action');
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    sendResolution(db, ctx.pusher, `followup:${params.id}`, params.action === 'done' ? `✓ ${byWho(auth)} did the check-in` : `${byWho(auth)} closed the check-in`, 'Check-in').catch((e) => ctx.log(`push: ${e.message}`));
    return { ok: true };
  });
  r.post('/api/routines', (req, res, { auth, body }) => {
    requireRole(auth, 'admin');
    sameHousehold(db, 'people', body.personId, auth.household.id);
    const label = str(body.label, 80);
    if (!label) throw new HttpError(400, 'Name the task');
    const s = body.schedule;
    if (s?.kind === 'interval' && s.firstDueAt == null) s.firstDueAt = now();
    const errors = validateSchedule(s);
    if (errors.length) throw new HttpError(400, errors[0]);
    const id = newId();
    db.insert('routines', { id, household_id: auth.household.id, person_id: body.personId, label, reading_type: READING_TYPES.includes(body.readingType) ? body.readingType : null, schedule: sanitizeSchedule(s), created_by: auth.member.id, created_at: now() });
    audit(db, auth.household.id, auth.member.id, 'routine.create', id, { label }, now());
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { id };
  });
  r.patch('/api/routines/:id', (req, res, { auth, params, body }) => {
    requireRole(auth, 'admin');
    sameHousehold(db, 'routines', params.id, auth.household.id);
    const u = {};
    if (body.label !== undefined) u.label = str(body.label, 80);
    if (body.readingType !== undefined) u.reading_type = READING_TYPES.includes(body.readingType) ? body.readingType : null;
    if (body.status !== undefined) {
      if (!['active', 'paused', 'deleted'].includes(body.status)) throw new HttpError(400, 'Unknown status');
      u.status = body.status;
    }
    if (body.schedule !== undefined) {
      const errors = validateSchedule(body.schedule);
      if (errors.length) throw new HttpError(400, errors[0]);
      u.schedule = sanitizeSchedule(body.schedule);
    }
    db.update('routines', params.id, u);
    if (u.schedule !== undefined || u.status !== undefined) {
      // The key of an "after the last time it was done" turn stays the same when the interval
      // changes (2 h to 4 h), so its reminders would count as sent and the new time wouldn't ring.
      // Replace what the phones show and forget what was sent for this task: the scheduler sends
      // the turn again at its new time (one already more than 30 minutes overdue stays quiet). A
      // reminder being sent right now keeps its record: once it has gone, the scheduler sees the
      // change and replaces it on the phones it reached.
      const [text, title] = u.status === 'deleted' ? ['This task was removed.', 'Removed']
        : u.status === 'paused' ? ['This task is paused.', 'Paused']
          : ['The task’s schedule changed. Open the app to see when it’s due.', 'Schedule changed'];
      const tags = db.all("SELECT DISTINCT tag FROM notifications_sent WHERE household_id = ? AND tag LIKE ? AND sent_at > ?", auth.household.id, `${params.id}|%`, now() - 24 * 3600000).map((x) => x.tag);
      for (const tag of tags) {
        dropPendingFor(db, tag);
        // sendResolution reads who has it before its first await, so the rows can go straight after.
        sendResolution(db, ctx.pusher, tag, text, title).catch((e) => ctx.log(`push: ${e.message}`));
        db.run('DELETE FROM notifications_sent WHERE household_id = ? AND tag = ? AND skipped != 3', auth.household.id, tag);
      }
    }
    audit(db, auth.household.id, auth.member.id, 'routine.update', params.id, Object.keys(u), now());
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });
  r.post('/api/routine-events', (req, res, { auth, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    sameHousehold(db, 'routines', body.routineId, auth.household.id);
    const status = ['done', 'skipped'].includes(body.status) ? body.status : 'done';
    const slot = str(body.slotKey, 80);
    if (!slot) throw new HttpError(400, 'Missing slot');
    const existing = db.get('SELECT * FROM routine_events WHERE routine_id = ? AND slot_key = ? AND deleted_at IS NULL', body.routineId, slot);
    if (existing) throw new HttpError(409, 'Already recorded', { issues: [{ code: 'slotDone', severity: 'error', text: 'Someone already recorded this' }] });
    const id = newId();
    db.insert('routine_events', { id, household_id: auth.household.id, routine_id: body.routineId, slot_key: slot, status, at: Number.isFinite(body.at) ? Math.min(body.at, now()) : now(), member_id: auth.member.id, note: str(body.note, 500) });
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    sendResolution(db, ctx.pusher, `${body.routineId}|${slot}`, status === 'skipped' ? `${byWho(auth)} skipped it: not done` : `✓ ${byWho(auth)} did it`, status === 'skipped' ? 'Skipped' : 'Done', { slot: true }).catch(() => {});
    return { id };
  });
  r.post('/api/routine-events/:id/delete', (req, res, { auth, params }) => {
    requireRole(auth, 'admin', 'caregiver');
    sameHousehold(db, 'routine_events', params.id, auth.household.id);
    db.run('UPDATE routine_events SET deleted_at = ? WHERE id = ?', now(), params.id);
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });

  // ---------- shifts, notes, episodes ----------
  r.post('/api/shifts/start', (req, res, { auth }) => {
    requireRole(auth, 'admin', 'caregiver');
    const open = db.get('SELECT * FROM shifts WHERE member_id = ? AND ended_at IS NULL', auth.member.id);
    if (open) return { shift: map.shift(open), alreadyOn: true };
    const prev = db.get('SELECT * FROM shifts WHERE member_id = ? ORDER BY started_at DESC LIMIT 1', auth.member.id);
    const id = newId();
    db.insert('shifts', { id, household_id: auth.household.id, member_id: auth.member.id, started_at: now() });
    audit(db, auth.household.id, auth.member.id, 'shift.start', id, {}, now());
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { shift: map.shift(db.get('SELECT * FROM shifts WHERE id = ?', id)), previousShiftEndedAt: prev?.ended_at ?? null };
  });
  r.post('/api/shifts/end', (req, res, { auth, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    const open = db.get('SELECT * FROM shifts WHERE member_id = ? AND ended_at IS NULL', auth.member.id);
    if (!open) return { ok: true, notOn: true };
    const note = str(body.handoffNote, 2000);
    db.run('UPDATE shifts SET ended_at = ?, handoff_note = ? WHERE id = ?', now(), note, open.id);
    if (note) db.insert('notes', { id: newId(), household_id: auth.household.id, person_id: null, member_id: auth.member.id, at: now(), text: note, kind: 'handoff' });
    audit(db, auth.household.id, auth.member.id, 'shift.end', open.id, {}, now());
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });
  r.post('/api/notes', (req, res, { auth, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    if (body.personId) sameHousehold(db, 'people', body.personId, auth.household.id);
    if (body.episodeId) sameHousehold(db, 'episodes', body.episodeId, auth.household.id);
    const text = str(body.text, 2000);
    if (!text) throw new HttpError(400, 'Write something');
    const id = typeof body.id === 'string' && /^[\w-]{8,64}$/.test(body.id) ? body.id : newId();
    if (db.get('SELECT 1 FROM notes WHERE id = ?', id)) return { id, duplicate: true };
    db.insert('notes', { id, household_id: auth.household.id, person_id: body.personId || null, member_id: auth.member.id, at: Number.isFinite(body.at) ? Math.min(body.at, now()) : now(), text, kind: body.kind === 'handoff' ? 'handoff' : 'note', episode_id: body.episodeId || null });
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { id };
  });
  r.post('/api/notes/:id/delete', (req, res, { auth, params }) => {
    requireRole(auth, 'admin', 'caregiver');
    const n = sameHousehold(db, 'notes', params.id, auth.household.id);
    if (auth.member.role !== 'admin' && n.member_id !== auth.member.id) throw new HttpError(403, 'Only an admin can remove someone else’s note');
    db.run('UPDATE notes SET deleted_at = ? WHERE id = ?', now(), params.id);
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });
  r.post('/api/episodes', (req, res, { auth, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    sameHousehold(db, 'people', body.personId, auth.household.id);
    const title = str(body.title, 80);
    if (!title) throw new HttpError(400, 'Name the episode');
    const id = newId();
    db.insert('episodes', { id, household_id: auth.household.id, person_id: body.personId, title, started_at: Number.isFinite(body.startedAt) ? body.startedAt : now(), ended_at: null, notes: str(body.notes, 2000), created_by: auth.member.id });
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { id };
  });
  r.patch('/api/episodes/:id', (req, res, { auth, params, body }) => {
    requireRole(auth, 'admin', 'caregiver');
    sameHousehold(db, 'episodes', params.id, auth.household.id);
    const u = {};
    if (body.title !== undefined) u.title = str(body.title, 80);
    if (body.notes !== undefined) u.notes = str(body.notes, 2000);
    if (body.ended !== undefined) u.ended_at = body.ended ? now() : null;
    db.update('episodes', params.id, u);
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });
}
