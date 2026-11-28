// SQLite access. All SQL lives here or in modules that receive `db` from here, so the driver
// (node:sqlite today) can be swapped for better-sqlite3 without touching callers.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID, randomBytes, createHash } from 'node:crypto';

const MIGRATIONS = [
  `
  CREATE TABLE households (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, tz TEXT NOT NULL,
    settings TEXT NOT NULL DEFAULT '{}', version INTEGER NOT NULL DEFAULT 1,
    reminders_paused_reason TEXT, created_at INTEGER NOT NULL
  );
  CREATE TABLE members (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL REFERENCES households(id),
    name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin','caregiver','viewer')),
    status TEXT NOT NULL CHECK (status IN ('pending','active','removed')),
    color TEXT NOT NULL, always_notify INTEGER NOT NULL DEFAULT 0,
    escalation TEXT NOT NULL DEFAULT 'first' CHECK (escalation IN ('first','second','none')),
    digest INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, member_id TEXT NOT NULL REFERENCES members(id),
    device_name TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
    clock_skew_ms INTEGER, revoked_at INTEGER
  );
  CREATE TABLE invites (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, code_hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL, member_id TEXT, created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, used_by TEXT, revoked_at INTEGER
  );
  CREATE TABLE recovery_codes (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, member_id TEXT NOT NULL,
    code_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, used_at INTEGER
  );
  CREATE TABLE people (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, name TEXT NOT NULL, color TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','archived')),
    care_team TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, sort INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE ingredient_groups (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, name TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'mg', max_amount_24h REAL NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE medicines (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, person_id TEXT NOT NULL REFERENCES people(id),
    name TEXT NOT NULL, form TEXT NOT NULL DEFAULT '', color TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','held','discontinued')),
    ingredient_group_id TEXT, stock_qty REAL, stock_low REAL, controlled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, sort INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE orders (
    id TEXT PRIMARY KEY, medicine_id TEXT NOT NULL REFERENCES medicines(id), version INTEGER NOT NULL,
    effective_from INTEGER NOT NULL, effective_to INTEGER,
    type TEXT NOT NULL CHECK (type IN ('scheduled','prn')),
    unit TEXT NOT NULL, strength_amount REAL, strength_unit TEXT, ingredient_per_unit REAL,
    dose_amount REAL, dose_min REAL, dose_max REAL,
    min_interval_minutes INTEGER, max_doses_24h INTEGER, max_amount_24h REAL,
    schedule TEXT, instructions TEXT NOT NULL DEFAULT '', require_pain INTEGER NOT NULL DEFAULT 0,
    followup TEXT, change_note TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
    UNIQUE (medicine_id, version)
  );
  CREATE TABLE doses (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, person_id TEXT NOT NULL, medicine_id TEXT NOT NULL,
    order_id TEXT NOT NULL, slot_key TEXT,
    status TEXT NOT NULL CHECK (status IN ('given','skipped','refused','notGiven')),
    amount REAL, at INTEGER NOT NULL, logged_at INTEGER NOT NULL, device_at INTEGER,
    member_id TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', override_reason TEXT NOT NULL DEFAULT '',
    issues TEXT NOT NULL DEFAULT '[]', pain_before INTEGER, offline INTEGER NOT NULL DEFAULT 0,
    conflict INTEGER NOT NULL DEFAULT 0, conflict_resolved_at INTEGER, conflict_resolved_by TEXT,
    claim_id TEXT, deleted_at INTEGER, deleted_by TEXT, revision INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX doses_med_at ON doses (medicine_id, at);
  CREATE INDEX doses_house_at ON doses (household_id, at);
  -- One live record per scheduled slot; extra real doses are stored without a slot.
  CREATE UNIQUE INDEX doses_slot ON doses (medicine_id, slot_key) WHERE slot_key IS NOT NULL AND deleted_at IS NULL;
  CREATE TABLE dose_revisions (
    id TEXT PRIMARY KEY, dose_id TEXT NOT NULL, changed_by TEXT NOT NULL, changed_at INTEGER NOT NULL,
    before TEXT NOT NULL, reason TEXT NOT NULL
  );
  CREATE TABLE claims (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, medicine_id TEXT NOT NULL, slot_key TEXT,
    member_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    resolved_at INTEGER, resolved_by TEXT, outcome TEXT
  );
  CREATE INDEX claims_med ON claims (medicine_id, resolved_at);
  CREATE TABLE followups (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, dose_id TEXT NOT NULL, person_id TEXT NOT NULL,
    medicine_id TEXT NOT NULL, due_at INTEGER NOT NULL, text TEXT NOT NULL, reading_type TEXT,
    member_id TEXT NOT NULL, done_at INTEGER, done_by TEXT, dismissed_at INTEGER
  );
  CREATE TABLE readings (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, person_id TEXT NOT NULL, type TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '', value REAL, value2 REAL, text TEXT NOT NULL DEFAULT '', unit TEXT NOT NULL DEFAULT '',
    at INTEGER NOT NULL, logged_at INTEGER NOT NULL, member_id TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
    dose_id TEXT, deleted_at INTEGER
  );
  CREATE INDEX readings_person_at ON readings (person_id, at);
  CREATE TABLE routines (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, person_id TEXT NOT NULL, label TEXT NOT NULL,
    reading_type TEXT, schedule TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
    created_by TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE routine_events (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, routine_id TEXT NOT NULL, slot_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'done', at INTEGER NOT NULL, member_id TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
    reading_id TEXT, deleted_at INTEGER
  );
  CREATE UNIQUE INDEX routine_slot ON routine_events (routine_id, slot_key) WHERE deleted_at IS NULL;
  CREATE TABLE shifts (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, member_id TEXT NOT NULL,
    started_at INTEGER NOT NULL, ended_at INTEGER, auto_ended INTEGER NOT NULL DEFAULT 0, handoff_note TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE notes (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, person_id TEXT, member_id TEXT NOT NULL,
    at INTEGER NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'note', episode_id TEXT, deleted_at INTEGER
  );
  CREATE TABLE episodes (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, person_id TEXT NOT NULL, title TEXT NOT NULL,
    started_at INTEGER NOT NULL, ended_at INTEGER, notes TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL
  );
  CREATE TABLE pickup_items (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, text TEXT NOT NULL, medicine_id TEXT,
    auto INTEGER NOT NULL DEFAULT 0, added_by TEXT, added_at INTEGER NOT NULL, done_by TEXT, done_at INTEGER
  );
  CREATE TABLE stock_events (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, medicine_id TEXT NOT NULL, delta REAL NOT NULL,
    qty_after REAL, reason TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', member_id TEXT, dose_id TEXT, at INTEGER NOT NULL
  );
  CREATE TABLE push_subscriptions (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, member_id TEXT NOT NULL, endpoint TEXT NOT NULL UNIQUE,
    keys TEXT NOT NULL, created_at INTEGER NOT NULL, last_ok_at INTEGER, last_error TEXT, last_error_at INTEGER
  );
  CREATE TABLE notifications_sent (
    key TEXT PRIMARY KEY, household_id TEXT NOT NULL, sent_at INTEGER NOT NULL,
    tag TEXT, recipients TEXT NOT NULL DEFAULT '[]', skipped INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX notifications_tag ON notifications_sent (tag);
  CREATE TABLE snoozes (
    occurrence_id TEXT PRIMARY KEY, household_id TEXT NOT NULL, member_id TEXT NOT NULL, until INTEGER NOT NULL
  );
  CREATE TABLE share_links (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, person_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, revoked_at INTEGER
  );
  CREATE TABLE audit_log (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, member_id TEXT, at INTEGER NOT NULL,
    action TEXT NOT NULL, target TEXT, detail TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX audit_house_at ON audit_log (household_id, at);
  CREATE TABLE server_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL);
  `,
  // v2 (after Fable 5.2's plan review): who ordered a change and how, admin review of
  // caregiver-entered changes, and an access log for guest report links.
  `
  ALTER TABLE orders ADD COLUMN ordered_by TEXT NOT NULL DEFAULT '';
  ALTER TABLE orders ADD COLUMN ordered_how TEXT NOT NULL DEFAULT '';
  ALTER TABLE orders ADD COLUMN needs_review INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE orders ADD COLUMN reviewed_by TEXT;
  ALTER TABLE orders ADD COLUMN reviewed_at INTEGER;
  CREATE TABLE share_access (
    id TEXT PRIMARY KEY, link_id TEXT NOT NULL, household_id TEXT NOT NULL, at INTEGER NOT NULL, ip_hash TEXT NOT NULL, agent TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX share_access_link ON share_access (link_id, at);
  `,
  // v3 (council round 1): a guest link is fixed to the number of days the family chose.
  `
  ALTER TABLE share_links ADD COLUMN days INTEGER NOT NULL DEFAULT 7;
  `,
  // v4 (council round 1, Opus/Fable): a snooze belongs to the person who tapped it. It quiets
  // their phone only; everyone else still gets the escalations on time.
  `
  CREATE TABLE snoozes_v4 (
    occurrence_id TEXT NOT NULL, household_id TEXT NOT NULL, member_id TEXT NOT NULL, until INTEGER NOT NULL,
    PRIMARY KEY (occurrence_id, member_id)
  );
  INSERT INTO snoozes_v4 SELECT occurrence_id, household_id, member_id, until FROM snoozes;
  DROP TABLE snoozes;
  ALTER TABLE snoozes_v4 RENAME TO snoozes;
  `,
  // v5 (council round 6): a guest link serves the report as it was when the link was made, so
  // later entries, backdated doses and edited notes never reach the guest.
  `
  ALTER TABLE share_links ADD COLUMN snapshot TEXT;
  `,
  // v6 (council round 7): "done" replacements that didn't reach a phone (its push service was
  // down) are kept and retried, also across restarts, so a stale "Due now" doesn't stay on it.
  `
  CREATE TABLE pending_pushes (
    id TEXT PRIMARY KEY, household_id TEXT NOT NULL, subs TEXT NOT NULL, message TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  `,
  // v7 (council round 8): a medicine switched to another unit is added again and points back at the
  // one it replaces, so the old one's recent doses still count in the timing checks.
  `
  ALTER TABLE medicines ADD COLUMN replaces_id TEXT;
  `,
  // v8 (council round 18): when a medicine was in a shared-ingredient group, so taking it out (a new
  // formulation without the ingredient) doesn't drop its earlier doses from the 24-hour total.
  `
  CREATE TABLE group_memberships (
    id TEXT PRIMARY KEY, medicine_id TEXT NOT NULL, group_id TEXT NOT NULL, from_at INTEGER NOT NULL, to_at INTEGER
  );
  CREATE INDEX group_memberships_medicine ON group_memberships (medicine_id);
  INSERT INTO group_memberships (id, medicine_id, group_id, from_at, to_at)
    SELECT 'gm-' || id, id, ingredient_group_id, 0, NULL FROM medicines WHERE ingredient_group_id IS NOT NULL;
  `,
  // v9 (council round 22): the reading that answered a check-in, so removing it opens the check-in again.
  `
  ALTER TABLE followups ADD COLUMN reading_id TEXT;
  `,
  // v10 (council round 24): the pain reading made from a dose's before-dose score.
  `
  ALTER TABLE doses ADD COLUMN pain_reading_id TEXT;
  UPDATE doses SET pain_reading_id = (SELECT r.id FROM readings r WHERE r.dose_id = doses.id AND r.type = 'pain' AND r.note = 'Before dose' AND r.deleted_at IS NULL ORDER BY r.logged_at LIMIT 1) WHERE pain_before IS NOT NULL;
  `,
  // v11 (council round 30): the newer dose a check-in gave way to, so it opens again if that dose
  // turns out to be older (a time correction) or is removed.
  `
  ALTER TABLE followups ADD COLUMN superseded_by TEXT;
  `,
];

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)');
  const row = db.prepare('SELECT v FROM schema_version').get();
  let v = row ? row.v : 0;
  if (!row) db.prepare('INSERT INTO schema_version (v) VALUES (0)').run();
  for (; v < MIGRATIONS.length; v++) {
    tx(db, () => {
      db.exec(MIGRATIONS[v]);
      db.prepare('UPDATE schema_version SET v = ?').run(v + 1);
    });
  }
  return wrap(db);
}

function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }
}

function wrap(raw) {
  const cache = new Map();
  const prep = (sql) => {
    let s = cache.get(sql);
    if (!s) { s = raw.prepare(sql); cache.set(sql, s); }
    return s;
  };
  let depth = 0;
  return {
    raw,
    all: (sql, ...p) => prep(sql).all(...p),
    get: (sql, ...p) => prep(sql).get(...p),
    run: (sql, ...p) => prep(sql).run(...p),
    exec: (sql) => raw.exec(sql),
    tx(fn) {
      if (depth > 0) return fn();
      depth++;
      try { return tx(raw, fn); } finally { depth--; }
    },
    insert(table, obj) {
      const keys = Object.keys(obj);
      const sql = `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`;
      return prep(sql).run(...keys.map((k) => toSql(obj[k])));
    },
    update(table, id, obj) {
      const keys = Object.keys(obj);
      if (!keys.length) return;
      const sql = `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
      return prep(sql).run(...keys.map((k) => toSql(obj[k])), id);
    },
    close: () => raw.close(),
  };
}

function toSql(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v !== null && typeof v === 'object') return JSON.stringify(v);
  return v;
}

export const newId = () => randomUUID();
export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

// Human-friendly code without look-alike characters: "K7Q2-M9XD".
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function humanCode(len = 8) {
  const b = randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += CODE_ALPHABET[b[i] % CODE_ALPHABET.length];
  return len === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : s.match(/.{1,4}/g).join('-');
}
export function normalizeCode(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
