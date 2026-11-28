// Row <-> object mapping and the household snapshot sent to clients.

const j = (s, fallback) => {
  if (s == null) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
};
const b = (v) => !!v;

export const map = {
  household: (r) => r && ({ id: r.id, name: r.name, tz: r.tz, settings: j(r.settings, {}), version: r.version, remindersPausedReason: r.reminders_paused_reason, createdAt: r.created_at }),
  member: (r) => r && ({ id: r.id, name: r.name, role: r.role, status: r.status, color: r.color, alwaysNotify: b(r.always_notify), escalation: r.escalation, digest: b(r.digest), createdAt: r.created_at }),
  person: (r) => r && ({ id: r.id, name: r.name, color: r.color, status: r.status, careTeam: j(r.care_team, []), notes: r.notes, createdAt: r.created_at, sort: r.sort }),
  group: (r) => r && ({ id: r.id, name: r.name, unit: r.unit, maxAmount24h: r.max_amount_24h, createdAt: r.created_at }),
  medicine: (r) => r && ({ id: r.id, personId: r.person_id, name: r.name, form: r.form, color: r.color, status: r.status, ingredientGroupId: r.ingredient_group_id, stockQty: r.stock_qty, stockLow: r.stock_low, controlled: b(r.controlled), createdAt: r.created_at, sort: r.sort, replacesId: r.replaces_id ?? null, orders: [] }),
  order: (r) => r && ({
    id: r.id, medicineId: r.medicine_id, version: r.version, effectiveFrom: r.effective_from, effectiveTo: r.effective_to,
    type: r.type, unit: r.unit, strengthAmount: r.strength_amount, strengthUnit: r.strength_unit, ingredientPerUnit: r.ingredient_per_unit,
    doseAmount: r.dose_amount, doseMin: r.dose_min, doseMax: r.dose_max,
    minIntervalMinutes: r.min_interval_minutes, maxDoses24h: r.max_doses_24h, maxAmount24h: r.max_amount_24h,
    schedule: j(r.schedule, null), instructions: r.instructions, requirePain: b(r.require_pain), followup: j(r.followup, null),
    changeNote: r.change_note, createdBy: r.created_by, createdAt: r.created_at,
    orderedBy: r.ordered_by || '', orderedHow: r.ordered_how || '', needsReview: b(r.needs_review), reviewedBy: r.reviewed_by || null, reviewedAt: r.reviewed_at || null,
  }),
  dose: (r) => r && ({
    id: r.id, personId: r.person_id, medicineId: r.medicine_id, orderId: r.order_id, slotKey: r.slot_key, status: r.status,
    amount: r.amount, at: r.at, loggedAt: r.logged_at, deviceAt: r.device_at, memberId: r.member_id, note: r.note,
    overrideReason: r.override_reason, issues: j(r.issues, []), painBefore: r.pain_before, offline: b(r.offline),
    conflict: b(r.conflict), conflictResolvedAt: r.conflict_resolved_at, conflictResolvedBy: r.conflict_resolved_by,
    claimId: r.claim_id, deletedAt: r.deleted_at, deletedBy: r.deleted_by, revision: r.revision,
  }),
  claim: (r) => r && ({ id: r.id, medicineId: r.medicine_id, slotKey: r.slot_key, memberId: r.member_id, createdAt: r.created_at, expiresAt: r.expires_at, resolvedAt: r.resolved_at, resolvedBy: r.resolved_by, outcome: r.outcome }),
  followup: (r) => r && ({ id: r.id, doseId: r.dose_id, personId: r.person_id, medicineId: r.medicine_id, dueAt: r.due_at, text: r.text, readingType: r.reading_type, memberId: r.member_id, doneAt: r.done_at, doneBy: r.done_by, dismissedAt: r.dismissed_at }),
  reading: (r) => r && ({ id: r.id, personId: r.person_id, type: r.type, label: r.label, value: r.value, value2: r.value2, text: r.text, unit: r.unit, at: r.at, loggedAt: r.logged_at, memberId: r.member_id, note: r.note, doseId: r.dose_id, deletedAt: r.deleted_at }),
  routine: (r) => r && ({ id: r.id, personId: r.person_id, label: r.label, readingType: r.reading_type, schedule: j(r.schedule, null), status: r.status, createdBy: r.created_by, createdAt: r.created_at }),
  routineEvent: (r) => r && ({ id: r.id, routineId: r.routine_id, slotKey: r.slot_key, status: r.status, at: r.at, memberId: r.member_id, note: r.note, readingId: r.reading_id, deletedAt: r.deleted_at }),
  shift: (r) => r && ({ id: r.id, memberId: r.member_id, startedAt: r.started_at, endedAt: r.ended_at, autoEnded: b(r.auto_ended), handoffNote: r.handoff_note }),
  note: (r) => r && ({ id: r.id, personId: r.person_id, memberId: r.member_id, at: r.at, text: r.text, kind: r.kind, episodeId: r.episode_id, deletedAt: r.deleted_at }),
  episode: (r) => r && ({ id: r.id, personId: r.person_id, title: r.title, startedAt: r.started_at, endedAt: r.ended_at, notes: r.notes, createdBy: r.created_by }),
  pickup: (r) => r && ({ id: r.id, text: r.text, medicineId: r.medicine_id, auto: b(r.auto), addedBy: r.added_by, addedAt: r.added_at, doneBy: r.done_by, doneAt: r.done_at }),
  stockEvent: (r) => r && ({ id: r.id, medicineId: r.medicine_id, delta: r.delta, qtyAfter: r.qty_after, reason: r.reason, note: r.note, memberId: r.member_id, doseId: r.dose_id, at: r.at }),
  shareLink: (r) => r && ({ id: r.id, personId: r.person_id, label: r.label, createdBy: r.created_by, createdAt: r.created_at, expiresAt: r.expires_at, revokedAt: r.revoked_at }),
};

const DAY = 86400000;

/** Medicines with their order versions attached. */
export function loadMedicines(db, householdId) {
  const meds = db.all('SELECT * FROM medicines WHERE household_id = ? ORDER BY sort, created_at', householdId).map(map.medicine);
  const byId = new Map(meds.map((m) => [m.id, m]));
  const orders = db.all('SELECT o.* FROM orders o JOIN medicines m ON m.id = o.medicine_id WHERE m.household_id = ? ORDER BY o.version', householdId);
  for (const o of orders) byId.get(o.medicine_id)?.orders.push(map.order(o));
  const off = offPeriods(db, householdId, meds.map((m) => m.id));
  // When the person's care was paused: an "after the last dose" time that fell in a pause comes due
  // when care resumes, the same as after a hold.
  const pauses = pausePeriods(db, householdId);
  for (const m of meds) { m.offPeriods = off.get(m.id) || []; m.carePauses = pauses.get(m.personId) || []; m.groupPeriods = []; }
  // When each medicine was in which shared-ingredient group (its doses count toward that group's limit).
  for (const g of db.all('SELECT g.* FROM group_memberships g JOIN medicines m ON m.id = g.medicine_id WHERE m.household_id = ? ORDER BY g.from_at', householdId)) {
    byId.get(g.medicine_id)?.groupPeriods.push({ groupId: g.group_id, from: g.from_at, to: g.to_at });
  }
  // The latest dose ever recorded for each medicine, however old: an "every 10 days after the last
  // dose" schedule counts from it even when it is older than the recent doses sent to phones.
  const last = db.all(`SELECT medicine_id, MAX(at) at FROM doses WHERE household_id = ? AND deleted_at IS NULL GROUP BY medicine_id`, householdId);
  for (const r of last) { const m = byId.get(r.medicine_id); if (m) m.lastDoseAt = r.at; }
  // A medicine switched to another unit counts "after the last dose" from the latest dose on any of
  // its entries, older or newer (an older entry restarted counts from the newer one's doses too).
  const links = new Map(meds.map((m) => [m.id, []]));
  for (const m of meds) if (m.replacesId && links.has(m.replacesId)) { links.get(m.id).push(m.replacesId); links.get(m.replacesId).push(m.id); }
  const done = new Set();
  for (const m of meds) {
    if (done.has(m.id)) continue;
    const group = [];
    for (const stack = [m.id]; stack.length;) {
      const id = stack.pop();
      if (done.has(id)) continue;
      done.add(id);
      group.push(byId.get(id));
      stack.push(...links.get(id));
    }
    const latest = Math.max(...group.map((x) => x.lastDoseAt ?? -Infinity));
    if (Number.isFinite(latest)) for (const x of group) x.lastDoseAt = latest;
  }
  return meds;
}

/**
 * When each person's care was paused (a hospital stay) or archived, rebuilt from the audit log:
 * Map personId -> [{from, to}] (to null = still paused). A dose time that fell in a pause isn't due
 * after care resumes, and isn't "not recorded" in the report.
 */
export function pausePeriods(db, householdId) {
  const out = new Map();
  const since = new Map();
  for (const r of db.all("SELECT target, at, detail FROM audit_log WHERE household_id = ? AND action = 'person.update' ORDER BY at, rowid", householdId)) {
    let status = null;
    try { status = JSON.parse(r.detail || '{}').status ?? null; } catch { status = null; }
    if (!status) continue;
    if (!out.has(r.target)) out.set(r.target, []);
    if (status === 'active') {
      if (since.has(r.target)) out.get(r.target).push({ from: since.get(r.target), to: r.at });
      since.delete(r.target);
    } else if (!since.has(r.target)) since.set(r.target, r.at);
  }
  for (const [id, from] of since) out.get(id).push({ from, to: null });
  return out;
}
export function withPauses(db, householdId, people) {
  const p = pausePeriods(db, householdId);
  return people.map((x) => x && { ...x, pausedPeriods: p.get(x.id) || [] });
}

/**
 * When each medicine was on hold or stopped, rebuilt from the audit log: Map medId -> [{from, to}] (to null = still off).
 * Today, the scheduler and the report use it so a dose time that fell while a medicine was held
 * doesn't come back as due or "not recorded" after it is resumed.
 */
export function offPeriods(db, householdId, medIds) {
  const out = new Map(medIds.map((id) => [id, []]));
  if (!medIds.length) return out;
  const ph = medIds.map(() => '?').join(',');
  const rows = db.all(`SELECT action, target, at, detail FROM audit_log WHERE household_id = ? AND target IN (${ph}) AND action IN ('medicine.hold','medicine.resume','medicine.update','medicine.replace') ORDER BY at, rowid`, householdId, ...medIds);
  const since = new Map(); // medId -> when the current off period started
  for (const r of rows) {
    // Switched to another unit: stopped from then on (its doses before the switch still count).
    let status = r.action === 'medicine.hold' ? 'held' : r.action === 'medicine.resume' ? 'active' : r.action === 'medicine.replace' ? 'discontinued' : null;
    if (!status) {
      try { status = JSON.parse(r.detail || '{}').status ?? null; } catch { status = null; }
    }
    if (!status) continue;
    if (status === 'active') {
      if (since.has(r.target)) out.get(r.target).push({ from: since.get(r.target), to: r.at });
      since.delete(r.target);
    } else if (!since.has(r.target)) since.set(r.target, r.at);
  }
  for (const [id, from] of since) out.get(id).push({ from, to: null }); // null = still off
  return out;
}


// Recent doses, plus (for checking a dose recorded or corrected for an older time) every dose
// within two days of each time in `around`, so its timing and 24-hour checks see the whole picture.
function loadDoses(db, householdId, since, around = []) {
  const times = (around || []).filter((t) => Number.isFinite(t) && t < since + 2 * DAY);
  const extra = times.map(() => ' OR (at >= ? AND at <= ?)').join('');
  const args = times.flatMap((t) => [t - 2 * DAY, t + 2 * DAY]);
  const recent = db.all(`SELECT * FROM doses WHERE household_id = ? AND (at >= ? OR (conflict = 1 AND conflict_resolved_at IS NULL)${extra}) ORDER BY at`, householdId, since, ...args);
  const have = new Set(recent.map((d) => d.id));
  const older = [];
  const add = (rows) => { for (const d of rows) if (!have.has(d.id)) { have.add(d.id); older.push(d); } };
  // Per medicine (each entry of a switched medicine on its own, so the whole chain is covered): the
  // live entry with the latest time before `before` (or the earliest after `after`), optionally only
  // given doses.
  const nearest = (givenOnly, { before, after }) => {
    const status = givenOnly ? "AND status = 'given'" : '';
    const pick = before != null ? ['MAX', '<', before] : ['MIN', '>', after];
    return db.all(`SELECT d.* FROM doses d JOIN (SELECT medicine_id, ${pick[0]}(at) at FROM doses WHERE household_id = ? AND deleted_at IS NULL ${status} AND at ${pick[1]} ? GROUP BY medicine_id) l ON l.medicine_id = d.medicine_id AND l.at = d.at WHERE d.household_id = ? AND d.deleted_at IS NULL ${status.replace('status', 'd.status')}`, householdId, pick[2], householdId);
  };
  // The latest given dose (a "no sooner than 14 days after the last dose" check) and the latest
  // entry of any status (an "every 10 days after the last dose" schedule counts from a skip too),
  // however old, so both hold after they leave the recent window.
  add(nearest(true, { before: since }));
  add(nearest(false, { before: since }));
  // A dose entered or corrected for an older time is checked against the given doses either side
  // of it, however far (a 14-day gap), besides the two days around it loaded above.
  for (const t of times) {
    add(nearest(true, { before: t - 2 * DAY }));
    add(nearest(true, { after: t + 2 * DAY }));
  }
  return [...older, ...recent].sort((a, b) => a.at - b.at).map(map.dose);
}

/**
 * Everything the app needs to work, including offline. Recent windows only; older records
 * come from the history endpoint.
 */
export function loadState(db, householdId, now = Date.now(), opts = {}) {
  const household = map.household(db.get('SELECT * FROM households WHERE id = ?', householdId));
  if (!household) return null;
  const doseDays = opts.doseDays ?? 8;
  const members = db.all("SELECT * FROM members WHERE household_id = ? AND status != 'removed' ORDER BY created_at", householdId).map(map.member);
  const onShift = new Set(db.all('SELECT member_id FROM shifts WHERE household_id = ? AND ended_at IS NULL', householdId).map((r) => r.member_id));
  return {
    household,
    members: members.map((m) => ({ ...m, onShift: onShift.has(m.id) })),
    people: withPauses(db, householdId, db.all('SELECT * FROM people WHERE household_id = ? ORDER BY sort, created_at', householdId).map(map.person)),
    ingredientGroups: db.all('SELECT * FROM ingredient_groups WHERE household_id = ? ORDER BY name', householdId).map(map.group),
    medicines: loadMedicines(db, householdId),
    doses: loadDoses(db, householdId, now - doseDays * DAY, opts.around),
    claims: db.all('SELECT c.* FROM claims c WHERE household_id = ? AND (resolved_at IS NULL OR created_at >= ?) ORDER BY created_at', householdId, now - 2 * DAY).map(map.claim),
    followups: db.all('SELECT * FROM followups WHERE household_id = ? AND ((done_at IS NULL AND dismissed_at IS NULL) OR due_at >= ?) ORDER BY due_at', householdId, now - 2 * DAY).map(map.followup),
    readings: db.all('SELECT * FROM readings WHERE household_id = ? AND at >= ? AND deleted_at IS NULL ORDER BY at', householdId, now - 30 * DAY).map(map.reading),
    routines: withLastDone(db, householdId, db.all("SELECT * FROM routines WHERE household_id = ? AND status != 'deleted' ORDER BY created_at", householdId).map(map.routine)),
    routineEvents: db.all('SELECT * FROM routine_events WHERE household_id = ? AND at >= ? ORDER BY at', householdId, now - doseDays * DAY).map(map.routineEvent),
    shifts: db.all('SELECT * FROM shifts WHERE household_id = ? AND (ended_at IS NULL OR started_at >= ?) ORDER BY started_at', householdId, now - 14 * DAY).map(map.shift),
    notes: db.all('SELECT * FROM notes WHERE household_id = ? AND at >= ? AND deleted_at IS NULL ORDER BY at', householdId, now - 14 * DAY).map(map.note),
    episodes: db.all('SELECT * FROM episodes WHERE household_id = ? ORDER BY started_at DESC', householdId).map(map.episode),
    pickup: db.all('SELECT * FROM pickup_items WHERE household_id = ? AND (done_at IS NULL OR done_at >= ?) ORDER BY added_at', householdId, now - 7 * DAY).map(map.pickup),
    stockEvents: db.all('SELECT * FROM stock_events WHERE household_id = ? AND at >= ? ORDER BY at', householdId, now - 30 * DAY).map(map.stockEvent),
    snoozes: db.all('SELECT * FROM snoozes WHERE household_id = ? AND until > ?', householdId, now).map((r) => ({ occurrenceId: r.occurrence_id, memberId: r.member_id, until: r.until })),
    serverTime: now,
  };
}

// When each routine was last done, however long ago (its events are sent for the last 8 days only).
function withLastDone(db, householdId, routines) {
  const last = new Map(db.all('SELECT routine_id, MAX(at) at FROM routine_events WHERE household_id = ? AND deleted_at IS NULL GROUP BY routine_id', householdId).map((r) => [r.routine_id, r.at]));
  return routines.map((r) => ({ ...r, lastDoneAt: last.get(r.id) ?? null }));
}

export function bumpVersion(db, householdId) {
  db.run('UPDATE households SET version = version + 1 WHERE id = ?', householdId);
  return db.get('SELECT version FROM households WHERE id = ?', householdId).version;
}

export function audit(db, householdId, memberId, action, target, detail = {}, now = Date.now()) {
  db.insert('audit_log', { id: crypto.randomUUID(), household_id: householdId, member_id: memberId, at: now, action, target, detail });
}
