// Reminder scheduler: runs every ~20 s, decides which reminder stages are due, sends each once.
// Never bursts after downtime: stages more than STALE_MS old are marked skipped, and a single
// summary goes out instead.

import { loadState, audit, bumpVersion } from './store.js';
import { computeToday, settingsOf, fmtClock, fmtAmount, currentOrder } from '../shared/engine.js';
import { partsInZone, parseHm, formatDate } from '../shared/time.js';
import { healthyMembers } from './push.js';
import { newId } from './db.js';

const MIN = 60000;
export const STALE_MS = 30 * MIN;
export const DOWNTIME_MS = 5 * MIN;

/** Who gets a reminder at an escalation level (0 = due). healthy: members with a working push device. */
export function recipientsFor(state, healthy, level) {
  const active = state.members.filter((m) => m.status === 'active' && m.role !== 'viewer');
  const onShift = active.filter((m) => m.onShift && healthy.has(m.id));
  const base = new Set(active.filter((m) => m.alwaysNotify).map((m) => m.id));
  if (onShift.length) onShift.forEach((m) => base.add(m.id));
  else active.forEach((m) => base.add(m.id)); // nobody reachable on shift -> everyone
  if (level >= 1) active.filter((m) => m.escalation === 'first').forEach((m) => base.add(m.id));
  if (level >= 2) active.filter((m) => m.escalation !== 'none').forEach((m) => base.add(m.id));
  return [...base];
}

export function createScheduler({ db, pusher, hub, log = () => {}, heartbeatUrl = null, fetchFn = globalThis.fetch, clock = () => Date.now() }) {
  let timer = null;
  let running = 0; // when the current tick started; 0 = idle
  let lastBeat = 0;

  // Tell an outside monitor (e.g. a free healthchecks.io check) that reminders are running,
  // so someone gets alerted if this computer sleeps or the server stops.
  function heartbeat(now) {
    if (!heartbeatUrl || now - lastBeat < 60000) return;
    lastBeat = now;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    Promise.resolve(fetchFn(heartbeatUrl, { method: 'GET', signal: ctrl.signal }))
      .then((r) => db.run("INSERT OR REPLACE INTO server_state (key, value) VALUES ('last_heartbeat', ?)", JSON.stringify({ at: now, ok: !!r?.ok })))
      .catch((e) => { db.run("INSERT OR REPLACE INTO server_state (key, value) VALUES ('last_heartbeat', ?)", JSON.stringify({ at: now, ok: false })); log(`heartbeat: ${e.message}`); })
      .finally(() => clearTimeout(t));
  }

  function wasSent(key) {
    return !!db.get('SELECT 1 FROM notifications_sent WHERE key = ?', key);
  }
  function markSent(householdId, key, tag, recipients, skipped, now) {
    db.run('INSERT OR IGNORE INTO notifications_sent (key, household_id, sent_at, tag, recipients, skipped) VALUES (?,?,?,?,?,?)', key, householdId, now, tag, JSON.stringify(recipients), skipped ? 1 : 0);
  }

  /**
   * Send a stage once. Returns true if this call claimed the key, 'retried' if it re-sent it to
   * phones that missed it earlier, false otherwise.
   */
  const ttlFor = (stageAt, now) => Math.max(60, Math.round((STALE_MS - (now - stageAt)) / 1000));
  // quiet: people who snoozed this reminder; a retry to their phones waits for "Snooze over".
  // refresh: works out the recipients again from who can be reached now (see fallBack).
  async function stage(householdId, key, stageAt, now, recipients, message, quiet = new Set(), refresh = null) {
    if (wasSent(key)) {
      return (await retryFailed(householdId, key, stageAt, now, message, quiet, refresh)) ? 'retried' : false;
    }
    if (now - stageAt > STALE_MS) {
      markSent(householdId, key, message.tag, [], true, now);
      return true;
    }
    // Claimed as "sending" (skipped = 3) first, so a second tick doesn't send it too. If the process
    // stops before the push service answers, start() clears these rows and the stage is sent again.
    db.run('INSERT OR IGNORE INTO notifications_sent (key, household_id, sent_at, tag, recipients, skipped) VALUES (?,?,?,?,?,3)', key, householdId, now, message.tag, JSON.stringify(recipients));
    if (!recipients.length) {
      db.run('UPDATE notifications_sent SET skipped = 0 WHERE key = ?', key);
      return true;
    }
    // This reminder takes the place of whatever the phones show under its tag: a replacement still
    // queued for an earlier one ("instructions changed", waiting out a push outage) must not be
    // retried afterwards, or it would close this reminder.
    if (message.tag) db.run("DELETE FROM pending_pushes WHERE json_extract(message, '$.tag') = ?", message.tag);
    let out;
    try {
      out = await pusher.toMembers(recipients, message, ttlFor(stageAt, now));
    } catch (e) {
      db.run('DELETE FROM notifications_sent WHERE key = ?', key); // try again next tick
      throw e;
    }
    if (!out) db.run('UPDATE notifications_sent SET skipped = 0 WHERE key = ?', key);
    // Nothing got through and something failed for a temporary reason (push service down,
    // network): free the stage so the next tick tries again, until it goes stale.
    else if (!out.delivered.length && out.failed > 0) db.run('DELETE FROM notifications_sent WHERE key = ?', key);
    // Nothing got through because every phone it went to has expired for good (410): those phones
    // are removed now, so the next tick works out again who can be reached (everyone, if that was
    // the only one on shift) and sends to them. Gone phones don't come back, so this ends.
    else if (!out.delivered.length && out.gone?.length) db.run('DELETE FROM notifications_sent WHERE key = ?', key);
    else if (out) {
      db.run('UPDATE notifications_sent SET recipients = ?, skipped = 0 WHERE key = ?', JSON.stringify(out.delivered), key);
      // Some phones got it, others failed for a temporary reason: retry just those phones on later
      // ticks (by phone, not person: Sam's tablet getting it doesn't mean his phone did).
      if (out.failedSubs?.length) {
        db.run('INSERT OR REPLACE INTO notifications_sent (key, household_id, sent_at, tag, recipients, skipped) VALUES (?,?,?,?,?,2)', `${key}:retry`, householdId, now, message.tag, JSON.stringify({ subs: out.failedSubs }));
      }
      if (out.gone?.length) await fallBack(householdId, key, stageAt, now, recipients, message, quiet, refresh);
    }
    return true;
  }
  /**
   * The people a later send of a reminder reached (a fallback to the others, a retry to a phone that
   * missed it) are added to its record. If the record was cleared while that send was on its way
   * (new instructions, the task rescheduled or stopped), it is written again with them, so the
   * replacement sent right after (scheduler's send) reaches them too.
   */
  function addReached(householdId, key, tag, who, now) {
    if (!who.length) return;
    const main = db.get('SELECT recipients FROM notifications_sent WHERE key = ?', key);
    if (main) db.run('UPDATE notifications_sent SET recipients = ? WHERE key = ?', JSON.stringify([...new Set([...JSON.parse(main.recipients), ...who])]), key);
    else db.run('INSERT OR IGNORE INTO notifications_sent (key, household_id, sent_at, tag, recipients, skipped) VALUES (?,?,?,?,?,0)', key, householdId, now, tag, JSON.stringify(who));
  }
  /**
   * Some phones it went to have expired for good (410) while others got it. Those phones are gone
   * now, so who should be reached may have changed: if Sam was the only one on shift and his phone
   * expired, everyone is reminded now, not just Ana who has "always notify me". Sends to the people
   * that adds (asked: who it already went to), keeping what was delivered; repeats while the new
   * sends turn up expired phones too (each round asks someone new, so it ends).
   */
  async function fallBack(householdId, key, stageAt, now, asked, message, quiet, refresh) {
    if (!refresh) return;
    const tried = new Set(asked);
    for (;;) {
      const extra = refresh().filter((id) => !tried.has(id) && !quiet.has(id));
      if (!extra.length) return;
      extra.forEach((id) => tried.add(id));
      const out = await pusher.toMembers(extra, message, ttlFor(stageAt, now));
      addReached(householdId, key, message.tag, out.delivered, now);
      if (out.failedSubs.length) {
        const retry = db.get('SELECT recipients FROM notifications_sent WHERE key = ? AND skipped = 2', `${key}:retry`);
        const subs = [...new Set([...(retry ? JSON.parse(retry.recipients).subs || [] : []), ...out.failedSubs])];
        db.run('INSERT OR REPLACE INTO notifications_sent (key, household_id, sent_at, tag, recipients, skipped) VALUES (?,?,?,?,?,2)', `${key}:retry`, householdId, now, message.tag, JSON.stringify({ subs }));
      }
      if (!out.gone.length) return;
    }
  }
  // A phone whose owner has since snoozed it, or who is no longer an active caregiver, is left out:
  // the snooze-over reminder reaches them instead.
  async function retryFailed(householdId, key, stageAt, now, message, quiet, refresh) {
    const row = db.get('SELECT * FROM notifications_sent WHERE key = ? AND skipped = 2', `${key}:retry`);
    if (!row) return false;
    if (now - stageAt > STALE_MS) {
      db.run('UPDATE notifications_sent SET skipped = 1 WHERE key = ?', row.key);
      return false;
    }
    const stored = JSON.parse(row.recipients).subs || [];
    const owners = new Map(stored.length ? db.all(`SELECT s.id, s.member_id FROM push_subscriptions s JOIN members m ON m.id = s.member_id WHERE s.id IN (${stored.map(() => '?').join(',')}) AND m.status = 'active' AND m.role != 'viewer'`, ...stored).map((r) => [r.id, r.member_id]) : []);
    const subs = stored.filter((id) => owners.has(id) && !quiet.has(owners.get(id)));
    if (!subs.length) { db.run('DELETE FROM notifications_sent WHERE key = ?', row.key); return false; }
    const out = await pusher.toSubs(subs, message, ttlFor(stageAt, now));
    const reached = subs.filter((id) => !out.failedSubs.includes(id));
    if (reached.length) {
      // The people those phones belong to now have it: "Done" goes to them too.
      const who = db.all(`SELECT DISTINCT member_id FROM push_subscriptions WHERE id IN (${reached.map(() => '?').join(',')})`, ...reached).map((r) => r.member_id);
      addReached(row.household_id, key, row.tag, who, now);
    }
    if (out.failedSubs.length) db.run('UPDATE notifications_sent SET recipients = ? WHERE key = ?', JSON.stringify({ subs: out.failedSubs }), row.key);
    else db.run('DELETE FROM notifications_sent WHERE key = ?', row.key);
    // A phone being retried turned out to have expired: as on the first send, reach whoever that
    // adds now. It already went to the people it reached and those whose phones are being retried.
    if (out.gone?.length) {
      const main = db.get('SELECT recipients FROM notifications_sent WHERE key = ?', key);
      await fallBack(householdId, key, stageAt, now, [...(main ? JSON.parse(main.recipients) : []), ...owners.values()], message, quiet, refresh);
    }
    return reached.length > 0;
  }

  function reminderText(state, item, level) {
    const s = settingsOf(state.household);
    const time = fmtClock(item.at, state.household.tz);
    const person = item.person.name;
    const prefix = level === 0 ? 'Due' : level === 1 ? 'Overdue' : 'Still not given';
    let body;
    if (item.med) {
      const order = item.order || currentOrder(item.med, item.at);
      const amt = order?.doseAmount != null ? ` ${fmtAmount(order.doseAmount, order.unit)}` : '';
      body = s.lockScreen === 'full' ? `${person}: ${item.med.name}${amt} (${time})` : s.lockScreen === 'person' ? `Dose for ${person} (${time})` : `A dose is due (${time})`;
    } else {
      body = s.lockScreen === 'none' ? `A care task is due (${time})` : s.lockScreen === 'person' ? `Care task for ${person} (${time})` : `${person}: ${item.routine.label} (${time})`;
    }
    return { title: `${prefix}${level ? '' : ' now'}`, body };
  }

  async function runHousehold(householdId, now, downtime) {
    const state = loadState(db, householdId, now);
    if (!state) return;
    const settings = settingsOf(state.household);

    // Shifts that ran too long end themselves.
    const maxMs = settings.shiftMaxHours * 3600000;
    for (const sh of state.shifts.filter((x) => !x.endedAt && now - x.startedAt > maxMs)) {
      db.run('UPDATE shifts SET ended_at = ?, auto_ended = 1 WHERE id = ?', sh.startedAt + maxMs, sh.id);
      audit(db, householdId, sh.memberId, 'shift.autoEnd', sh.id, {}, now);
      bumpVersion(db, householdId);
      hub.publish(householdId, 'changed', {});
      await pusher.toMembers([sh.memberId], { type: 'info', tag: `shift:${sh.id}`, title: 'Your shift ended', body: `It ended automatically after ${settings.shiftMaxHours} hours. Start a new shift if you are still caring.`, url: '/#today' });
      sh.endedAt = now;
      const m = state.members.find((x) => x.id === sh.memberId);
      if (m) m.onShift = false;
    }

    if (state.household.remindersPausedReason) return;
    const today = computeToday(state, now);
    const healthy = healthyMembers(db, householdId, now);
    // Snoozes are per person. Include ones that just ran out (the state snapshot only has live ones)
    // so "Snooze over" fires.
    const snoozed = new Map();
    for (const r of db.all('SELECT * FROM snoozes WHERE household_id = ? AND until > ?', householdId, now - STALE_MS)) {
      if (!snoozed.has(r.occurrence_id)) snoozed.set(r.occurrence_id, []);
      snoozed.get(r.occurrence_id).push({ memberId: r.member_id, until: r.until });
    }

    // An admin who resumed this household's reminders after the downtime began has already been
    // told to check (the restore notice); no separate summary for that stretch.
    const resumedAt = Number(db.get('SELECT value FROM server_state WHERE key = ?', `resumed:${householdId}`)?.value || 0);
    if (downtime && resumedAt > downtime.from) downtime = null;
    if (downtime) {
      const missedDuring = [...today.scheduled, ...today.routines].filter((i) => !['done', 'held', 'paused', 'upcoming'].includes(i.state) && i.at >= downtime.from && i.at < now);
      if (missedDuring.length) {
        const recipients = recipientsFor(state, healthy, 2);
        const key = `downtime:${downtime.from}`;
        if (!wasSent(key)) {
          markSent(householdId, key, key, recipients, false, now);
          await pusher.toMembers(recipients, {
            type: 'downtime', tag: key, title: 'Reminders were offline',
            body: `From ${fmtClock(downtime.from, state.household.tz)} to ${fmtClock(now, state.household.tz)}. Please check ${missedDuring.length} dose${missedDuring.length > 1 ? 's' : ''} in the app.`,
            url: '/#today',
          });
        }
      }
    }

    // A medicine given very often (say every 30 minutes) turns "missed" when the next dose is due,
    // which can come before the last escalation. Keep it in the ladder until that escalation has rung.
    const ladderEnd = (i) => i.at + 2 * settings.overdueAfterMin * MIN;
    // Dose times opened again recently (their entry removed or moved): they ring again even if they
    // count as missed by now, from the moment they were opened.
    const reopened = new Set(db.all("SELECT DISTINCT tag FROM notifications_sent WHERE household_id = ? AND key LIKE '%:reopened:%' AND sent_at > ?", householdId, now - STALE_MS).map((r) => r.tag));
    const items = [...today.scheduled.filter((i) => i.state === 'due' || i.state === 'overdue' || (i.state === 'missed' && i.med && ((now >= ladderEnd(i) && now - ladderEnd(i) <= STALE_MS) || reopened.has(i.id)))), ...today.routines.filter((i) => i.state === 'due' || i.state === 'overdue' || (i.state === 'missed' && reopened.has(i.id)))];
    // The state snapshot was taken at the start of the tick, and earlier sends await the network.
    // Re-read the database right before each send, so a dose recorded meanwhile stops the reminder.
    // The instructions this tick's reminder text was written from, and whether newer ones were saved
    // since (a nurse lowering 30 mg to 20 mg while an earlier reminder was being sent).
    const ordersMoved = (item) => !!item.med && !!db.get('SELECT 1 FROM orders WHERE medicine_id = ? AND created_at >= ?', item.med.id, state.serverTime);
    // Likewise a care task whose schedule was changed since the tick began (every 2 h to every 4 h:
    // the reminder says 11:00 but the task is now due at 13:00).
    const scheduleMoved = (item) => {
      if (!item.routine) return false;
      const row = db.get('SELECT schedule FROM routines WHERE id = ?', item.routine.id);
      let current;
      try { current = JSON.stringify(JSON.parse(row?.schedule ?? 'null')); } catch { current = null; }
      return current !== JSON.stringify(item.routine.schedule ?? null);
    };
    // Why a reminder must not ring (any more), read fresh: null when it still should.
    const resolved = (item) => {
      const slot = item.id.slice(item.id.indexOf('|') + 1);
      // The person's care was paused or archived since the tick began.
      const personId = item.person?.id;
      if (personId && db.get('SELECT status FROM people WHERE id = ?', personId)?.status !== 'active') return 'paused';
      // Stopped or put on hold since the tick began: no reminder.
      if (item.med && db.get('SELECT status FROM medicines WHERE id = ?', item.med.id)?.status !== 'active') return 'stopped';
      if (item.routine && db.get('SELECT status FROM routines WHERE id = ?', item.routine.id)?.status !== 'active') return 'stopped';
      // New instructions since the tick began: the next tick sends it with them (if the dose time is still there).
      if (ordersMoved(item) || scheduleMoved(item)) return 'ordersMoved';
      // Recorded on this entry or (a set time) on another entry of the same medicine, as on Today.
      return slotStillDealtWith(db, item.id) ? 'recorded' : null;
    };
    const RESOLVED_TEXT = {
      paused: ['Reminders paused', 'Reminders paused'],
      stopped: ['No longer due. Open the app to check.', 'Stopped'],
      recorded: ['Already recorded', 'Done'],
    };
    // If it was recorded while the reminder was on its way (a first send or a retry to phones that
    // missed it), replace the reminder with "Done" on every phone that has it, those just reached too.
    const send = async (item, ...args) => {
      if (resolved(item)) return false;
      const sent = await stage(...args);
      if (sent && (ordersMoved(item) || scheduleMoved(item))) {
        // The instructions (or the task's schedule) changed while it was on its way: take the old
        // wording off the phones and let a later tick send it again, as it is now.
        const replacing = item.med
          ? sendResolution(db, pusher, item.id, 'The instructions changed. Open the app for the new dose.', 'Instructions changed')
          : sendResolution(db, pusher, item.id, 'The task’s schedule changed. Open the app to see when it’s due.', 'Schedule changed');
        db.run("DELETE FROM notifications_sent WHERE key = ? OR key = ?", args[1], `${args[1]}:retry`);
        await replacing;
      } else if (sent) {
        const why = resolved(item);
        if (why) await sendResolution(db, pusher, item.id, ...RESOLVED_TEXT[why]);
      }
      return true;
    };
    for (const item of items) {
      if (now < item.at) continue; // shown as due early in the app, reminded at its time
      const sns = snoozed.get(item.id) || [];
      const quiet = new Set(sns.filter((x) => x.until > now).map((x) => x.memberId));
      const stages = [
        { name: 'due', at: item.at, level: 0 },
        { name: 'esc1', at: item.at + settings.overdueAfterMin * MIN, level: 1 },
      ];
      if (item.med) stages.push({ name: 'esc2', at: item.at + 2 * settings.overdueAfterMin * MIN, level: 2 });
      for (const st of stages) {
        if (now < st.at) continue;
        const later = stages.find((x) => x.at > st.at && now >= x.at);
        if (later) {
          // Skip superseded stages silently so only the latest one rings.
          if (!wasSent(`${item.id}:${st.name}`)) markSent(householdId, `${item.id}:${st.name}`, item.id, [], true, now);
          continue;
        }
        const text = reminderText(state, item, st.level);
        // Opened again since (its entry removed or moved): the stage rings again from then.
        const reopenedAt = Number(db.get('SELECT MAX(sent_at) t FROM notifications_sent WHERE tag = ? AND key LIKE ?', item.id, `${item.id}:reopened:%`)?.t || 0);
        // People who snoozed skip this stage; they get "Snooze over" instead. Everyone else on time.
        await send(item, householdId, `${item.id}:${st.name}`, Math.max(st.at, reopenedAt), now, recipientsFor(state, healthy, st.level).filter((id) => !quiet.has(id)), {
          type: 'reminder', tag: item.id, occurrenceId: item.id, ...text, url: '/#today', urgency: 'high',
          actions: [{ action: 'snooze', title: 'Snooze 10 min' }],
        }, quiet, () => recipientsFor(state, healthyMembers(db, householdId, now), st.level));
      }
      for (const sn of sns.filter((x) => x.until <= now)) {
        const text = reminderText(state, item, 0);
        await send(item, householdId, `${item.id}:snooze:${sn.memberId}:${sn.until}`, sn.until, now, [sn.memberId], { type: 'reminder', tag: item.id, occurrenceId: item.id, ...text, title: 'Snooze over', url: '/#today', urgency: 'high', actions: [{ action: 'snooze', title: 'Snooze 10 min' }] });
      }
    }

    // Follow-up checks after a dose.
    for (const f of state.followups.filter((x) => !x.doneAt && !x.dismissedAt && x.dueAt <= now)) {
      // Done, dismissed, moved by a dose-time correction or its person's care paused since the tick
      // began: not this check-in (a moved one rings at its new time on a later tick).
      if (!db.get("SELECT 1 FROM followups f JOIN people p ON p.id = f.person_id WHERE f.id = ? AND f.done_at IS NULL AND f.dismissed_at IS NULL AND f.due_at = ? AND p.status = 'active'", f.id, f.dueAt)) continue;
      const person = state.people.find((p) => p.id === f.personId);
      const canAct = (id) => state.members.some((m) => m.id === id && m.status === 'active' && m.role !== 'viewer');
      // Who gave the dose, plus whoever a due reminder would reach: those on shift with a working
      // phone, "always notify me" people, and everyone when nobody on shift can be reached.
      const checkInTo = (reachable) => [...new Set([f.memberId, ...recipientsFor(state, reachable, 0)])].filter(canAct);
      const reopenedAt = Number(db.get('SELECT MAX(sent_at) t FROM notifications_sent WHERE tag = ? AND key LIKE ?', `followup:${f.id}`, `followup:${f.id}:reopened:%`)?.t || 0);
      // The key names the due time, so a send for 8:30 that was on its way while the dose was
      // corrected (check-in now 9:01) doesn't count as the 9:01 reminder.
      const sent = await stage(householdId, `followup:${f.id}:due:${f.dueAt}`, Math.max(f.dueAt, reopenedAt), now, checkInTo(healthy), {
        type: 'followup', tag: `followup:${f.id}`, title: 'Check-in', body: settings.lockScreen === 'none' ? 'A follow-up check is due' : settings.lockScreen === 'person' ? `Check-in for ${person?.name ?? ''}` : `${person?.name ?? ''}: ${f.text}`, url: '/#today',
      }, new Set(), () => checkInTo(healthyMembers(db, householdId, now)));
      // Done, dismissed or care paused while it was on its way: take it off the phones it reached.
      if (sent) {
        const now2 = db.get('SELECT f.done_at, f.dismissed_at, f.due_at, p.status FROM followups f JOIN people p ON p.id = f.person_id WHERE f.id = ?', f.id);
        if (now2 && (now2.done_at || now2.dismissed_at || now2.status !== 'active')) {
          await sendResolution(db, pusher, `followup:${f.id}`, now2.status !== 'active' ? 'Reminders paused' : now2.done_at ? 'Check-in done' : 'No longer needed', now2.status !== 'active' ? 'Reminders paused' : 'Check-in');
        } else if (now2 && now2.due_at !== f.dueAt) {
          // Moved while it was on its way: the phones that got it early are told the new time.
          await sendResolution(db, pusher, `followup:${f.id}`, `The dose time was corrected, so the check-in is now due at ${fmtClock(now2.due_at, state.household.tz)}.`, 'Check-in');
        }
      }
    }

    // Claims that expired without a dose.
    for (const c of state.claims.filter((x) => !x.resolvedAt && x.expiresAt <= now)) {
      const med = state.medicines.find((m) => m.id === c.medicineId);
      await stage(householdId, `claim:${c.id}`, c.expiresAt, now, [c.memberId], {
        type: 'unconfirmed', tag: `claim:${c.id}`, title: 'Did you give it?', body: `You started giving ${settings.lockScreen === 'full' ? med?.name ?? 'a medicine' : 'a dose'} but didn’t confirm. Open the app to record it.`, url: '/#today',
      });
    }

    // Daily refill digest.
    if (settings.digestTime && parseHm(settings.digestTime)) {
      const p = partsInZone(now, state.household.tz);
      const { hh, mm } = parseHm(settings.digestTime);
      const minutesNow = p.hh * 60 + p.mm;
      const target = hh * 60 + mm;
      if (minutesNow >= target && minutesNow < target + 30) {
        const open = state.pickup.filter((x) => !x.doneAt);
        const key = `digest:${formatDate(p)}`;
        if (open.length && !wasSent(key)) {
          const recipients = state.members.filter((m) => m.status === 'active' && m.digest).map((m) => m.id);
          markSent(householdId, key, 'digest', recipients, false, now);
          await pusher.toMembers(recipients, { type: 'digest', tag: 'digest', title: 'To pick up', body: settings.lockScreen === 'full' ? open.map((x) => x.text).slice(0, 4).join(', ') : `${open.length} item${open.length > 1 ? 's' : ''} on the list`, url: '/#pickup' });
        }
      }
    }
  }

  async function tick(now = clock()) {
    // A tick stuck for over 2 minutes (it shouldn't be: each push has a timeout) must not stop
    // every later reminder. Measured on the real clock on purpose: it's about elapsed time, and a
    // test's fake clock stands still while a tick runs.
    if (running && Date.now() - running < 120000) return;
    if (running) log('scheduler: previous tick still running after 2 min; starting a new one');
    running = Date.now();
    try {
      const last = Number(db.get("SELECT value FROM server_state WHERE key = 'last_tick'")?.value || 0);
      const downtime = last && now - last > DOWNTIME_MS ? { from: last, to: now } : null;
      if (downtime) log(`scheduler: downtime detected ${new Date(last).toISOString()} -> ${new Date(now).toISOString()}`);
      for (const h of db.all('SELECT id FROM households')) {
        try {
          await runHousehold(h.id, now, downtime);
        } catch (e) {
          log(`scheduler: household ${h.id.slice(0, 8)} failed: ${e.message}`);
        }
      }
      try { await retryPendingPushes(db, pusher); } catch (e) { log(`scheduler: retrying done messages failed: ${e.message}`); }
      db.run("INSERT OR REPLACE INTO server_state (key, value) VALUES ('last_tick', ?)", String(now));
      db.run('DELETE FROM notifications_sent WHERE sent_at < ?', now - 14 * 86400000);
      db.run('DELETE FROM snoozes WHERE until < ?', now - 86400000);
      heartbeat(now);
    } finally {
      running = 0;
    }
  }

  return {
    tick,
    start(intervalMs = 20000) {
      // Stages that were being sent when the server last stopped never reached the push service:
      // free them so this start sends them (same tag, so a phone that did get one just replaces it).
      db.run('DELETE FROM notifications_sent WHERE skipped = 3');
      tick().catch((e) => log(`scheduler: ${e.message}`));
      timer = setInterval(() => tick().catch((e) => log(`scheduler: ${e.message}`)), intervalMs);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
    },
  };
}

/** After a dose is logged, replace any reminder for that slot on phones that got one. */
export async function sendResolution(db, pusher, occurrenceId, text, title = 'Done', { slot = false, doseId = null } = {}) {
  const rows = db.all('SELECT recipients, household_id FROM notifications_sent WHERE tag = ? AND skipped = 0', occurrenceId);
  const recipients = [...new Set(rows.flatMap((r) => JSON.parse(r.recipients)))];
  if (!recipients.length) return 0;
  const message = { type: 'resolved', tag: occurrenceId, title, body: text, url: '/#today', urgency: 'normal', silent: true };
  // Kept before sending, so a restart mid-send still retries; cleared for the phones it reached.
  const id = newId();
  const subs = db.all(`SELECT id FROM push_subscriptions WHERE member_id IN (${recipients.map(() => '?').join(',')})`, ...recipients).map((r) => r.id);
  // slot: this says a dose time was dealt with; a retry first checks that it still is.
  // _dose: the dose it reports; a retry first checks that it is still recorded, with the same status.
  // _lock: the lock-screen setting the text was written for; a retry after it changed sends a plain text.
  const dose = doseId ? db.get('SELECT status FROM doses WHERE id = ?', doseId) : null;
  db.run('INSERT INTO pending_pushes (id, household_id, subs, message, created_at) VALUES (?,?,?,?,?)', id, rows[0].household_id, JSON.stringify(subs), JSON.stringify({ ...message, ...(slot ? { _slot: true } : {}), ...(dose ? { _dose: doseId, _status: dose.status } : {}), _lock: lockOf(db, rows[0].household_id) }), Date.now());
  let out;
  try {
    out = await pusher.toMembers(recipients, message, 3600);
  } catch (e) {
    db.run('DELETE FROM pending_pushes WHERE id = ?', id);
    throw e;
  }
  if (out?.failedSubs?.length) db.run('UPDATE pending_pushes SET subs = ? WHERE id = ?', JSON.stringify(out.failedSubs), id);
  else db.run('DELETE FROM pending_pushes WHERE id = ?', id);
  return recipients.length;
}

const lockOf = (db, householdId) => {
  const r = db.get('SELECT settings FROM households WHERE id = ?', householdId);
  let settings = {};
  try { settings = JSON.parse(r?.settings || '{}'); } catch { settings = {}; }
  return settingsOf({ settings }).lockScreen;
};

/** Retry "done" replacements that didn't reach some phones, until they do or 30 minutes pass. */
// Timed on the real clock, like the push services' own expiry.
export async function retryPendingPushes(db, pusher) {
  db.run('DELETE FROM pending_pushes WHERE created_at < ?', Date.now() - STALE_MS);
  // A household restored from a backup (reminders paused) doesn't replay old messages.
  db.run('DELETE FROM pending_pushes WHERE household_id IN (SELECT id FROM households WHERE reminders_paused_reason IS NOT NULL)');
  const rows = db.all("SELECT * FROM pending_pushes WHERE subs != '[]' ORDER BY created_at LIMIT 20");
  // Sent side by side (each push has its own timeout), so a push service outage can't hold up
  // the next round of reminders for long.
  await Promise.allSettled(rows.map(async (p) => {
    const { _slot, _lock, _dose, _status, ...message } = JSON.parse(p.message);
    // The lock-screen setting changed since this was written (say to "Nothing personal"): don't send
    // the old wording, which may name the caregiver or the medicine.
    if (_lock !== lockOf(db, p.household_id)) message.body = message.title === 'Not given' ? 'Recorded as not given' : 'Recorded';
    // "✓ given" for a dose time that has since been reopened (the entry was removed or moved) would
    // replace a real reminder: drop it.
    if (_slot && !slotStillDealtWith(db, message.tag)) { db.run('DELETE FROM pending_pushes WHERE id = ?', p.id); return; }
    // The dose it reports was removed or changed (undone, or "given" corrected to "not given").
    if (_dose && !db.get('SELECT 1 FROM doses WHERE id = ? AND deleted_at IS NULL AND status = ?', _dose, _status)) { db.run('DELETE FROM pending_pushes WHERE id = ?', p.id); return; }
    const { failedSubs } = await pusher.toSubs(JSON.parse(p.subs), message, 3600);
    if (failedSubs.length) db.run('UPDATE pending_pushes SET subs = ? WHERE id = ?', JSON.stringify(failedSubs), p.id);
    else db.run('DELETE FROM pending_pushes WHERE id = ?', p.id);
  }));
}
/** Every entry of a medicine switched between units: the ones it replaced and the ones that replaced it. */
export function chainIdsOf(db, id) {
  const ids = new Set([id]);
  for (let grew = true; grew;) {
    grew = false;
    const list = [...ids];
    const marks = list.map(() => '?').join(',');
    for (const r of db.all(`SELECT id, replaces_id FROM medicines WHERE id IN (${marks}) OR replaces_id IN (${marks})`, ...list, ...list)) {
      for (const x of [r.id, r.replaces_id]) if (x && !ids.has(x)) { ids.add(x); grew = true; }
    }
  }
  return [...ids];
}
/**
 * The reminder tags that stand for the same dose time: a set time ("2026-06-01T08:00") on a
 * medicine is the same dose time on every entry of it (as on Today); anything else is just itself.
 */
export function sameDoseTimeTags(db, tag) {
  const i = String(tag).indexOf('|');
  if (i < 0) return [tag];
  const owner = tag.slice(0, i), key = tag.slice(i + 1);
  if (!/^\d{4}-/.test(key) || !db.get('SELECT 1 FROM medicines WHERE id = ?', owner)) return [tag];
  return chainIdsOf(db, owner).map((id) => `${id}|${key}`);
}
/**
 * A dose time or care task opened again (its entry removed, or its time corrected away from it):
 * the phones that show "Done" for it are told it isn't recorded any more, and the reminder is sent
 * again at its current stage, counted as fresh from now (the scheduler sends it anew once the
 * earlier sends are forgotten, after the replacement has gone). `tags` all stand for the same time.
 */
export function reopenReminders(db, pusher, { householdId, tags, textFor, title, now, log = () => {} }) {
  if (slotStillDealtWith(db, tags[0])) return;
  for (const tag of tags) {
    sendResolution(db, pusher, tag, textFor(tag), title)
      .catch((e) => log(`push: ${e.message}`))
      .finally(() => {
        if (slotStillDealtWith(db, tags[0])) return;
        db.run('DELETE FROM notifications_sent WHERE tag = ?', tag);
        db.run("INSERT OR IGNORE INTO notifications_sent (key, household_id, sent_at, tag, recipients, skipped) VALUES (?,?,?,?,'[]',1)", `${tag}:reopened:${now}`, householdId, now, tag);
      });
  }
}
/** Whether a dose time has a live record: a dose on any entry of the medicine, or the routine done. */
export function slotStillDealtWith(db, tag) {
  const i = String(tag).indexOf('|');
  if (i < 0) return false;
  const owner = tag.slice(0, i), key = tag.slice(i + 1);
  if (db.get('SELECT 1 FROM routine_events WHERE routine_id = ? AND slot_key = ? AND deleted_at IS NULL', owner, key)) return true;
  const owners = sameDoseTimeTags(db, tag).map((x) => x.slice(0, x.indexOf('|')));
  return !!db.get(`SELECT 1 FROM doses WHERE medicine_id IN (${owners.map(() => '?').join(',')}) AND slot_key = ? AND deleted_at IS NULL`, ...owners, key);
}
/**
 * A dose time reopened (its entry removed or moved): forget any queued "done" message for it, and
 * any about that dose under another tag (the new entry's reminder after a switch to another unit).
 */
export function dropPendingFor(db, tag, doseId = null) {
  for (const p of db.all('SELECT id, message FROM pending_pushes')) {
    const m = JSON.parse(p.message);
    if (m.tag === tag || (doseId && m._dose === doseId)) db.run('DELETE FROM pending_pushes WHERE id = ?', p.id);
  }
}
