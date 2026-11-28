// A small append-only log of access that was taken away (devices signed out, people removed,
// roles lowered, invites and recovery codes used or cancelled, guest links turned off).
// It lives next to the database, not in it, so restoring an older backup can't bring that access
// back: scripts/restore.js re-applies every entry to the restored database.

import { appendFileSync, existsSync, readFileSync, writeFileSync, openSync, writeSync, fsyncSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError } from './http.js';

export const REVOCATIONS_FILE = 'revocations.jsonl';

export function createRevocationLog(dataDir, log = () => {}) {
  const file = dataDir ? join(dataDir, REVOCATIONS_FILE) : null;
  // Create it at start, so a restore can tell "nothing was revoked" from "the journal was lost".
  if (file && !existsSync(file)) {
    try { appendFileSync(file, JSON.stringify({ type: 'start', at: Date.now() }) + '\n', { mode: 0o600 }); } catch (e) { log(`revocations: could not create: ${e.message}`); }
  }
  // Written (and flushed to disk) before the change is confirmed: if it can't be written, the request
  // fails (inside its transaction, so nothing changes) rather than reporting a sign-out that a
  // restore could undo.
  return function record(type, id, extra = {}) {
    if (!file || !id) return;
    try {
      const fd = openSync(file, 'a', 0o600);
      try {
        writeSync(fd, JSON.stringify({ type, id, at: Date.now(), ...extra }) + '\n');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (e) {
      log(`revocations: could not write: ${e.message}`);
      throw new HttpError(503, 'Couldn’t save this change safely on the server. Try again; if it keeps failing, the server’s disk may be full.');
    }
  };
}

export function readRevocations(dataDir, file = join(dataDir, REVOCATIONS_FILE)) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

/**
 * Merge journals in time order, dropping only copies of the same event (the same entry found in
 * both the data folder's journal and the backup copy). Every role change is kept, so viewer →
 * admin → viewer ends as viewer.
 */
export function mergeRevocations(...lists) {
  const seen = new Set();
  return lists.flat().filter((e) => e && e.type)
    .sort((a, b) => (a.at || 0) - (b.at || 0))
    .filter((e) => {
      const k = `${e.type}|${e.id ?? ''}|${e.role ?? ''}|${e.at ?? ''}`;
      return seen.has(k) ? false : seen.add(k);
    });
}
/** Write a whole journal (used by restore to keep the recovered one with the restored database). */
export function writeRevocations(dataDir, entries) {
  writeFileSync(join(dataDir, REVOCATIONS_FILE), entries.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
}

/** Apply logged revocations to a database (used after a restore). Returns how many changed something. */
export function applyRevocations(db, entries) {
  let n = 0;
  for (const e of entries) {
    const at = e.at || Date.now();
    let r;
    if (e.type === 'session') r = db.run('UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?', at, e.id);
    else if (e.type === 'member') {
      r = db.run("UPDATE members SET status = 'removed' WHERE id = ?", e.id);
      db.run('UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE member_id = ?', at, e.id);
    } else if (e.type === 'role' && ['admin', 'caregiver', 'viewer'].includes(e.role)) r = db.run('UPDATE members SET role = ? WHERE id = ?', e.role, e.id);
    else if (e.type === 'invite') r = db.run('UPDATE invites SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND used_at IS NULL', at, e.id);
    else if (e.type === 'recovery') r = db.run('UPDATE recovery_codes SET used_at = COALESCE(used_at, ?) WHERE id = ?', at, e.id);
    else if (e.type === 'share') r = db.run('UPDATE share_links SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?', at, e.id);
    else if (e.type === 'resetAll') {
      // A restore that had no journal signed everyone out; anything older stays cancelled on any later restore.
      r = db.run('UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE created_at < ? AND revoked_at IS NULL', at, at);
      db.run('UPDATE invites SET revoked_at = COALESCE(revoked_at, ?) WHERE created_at < ? AND used_at IS NULL', at, at);
      db.run('UPDATE share_links SET revoked_at = COALESCE(revoked_at, ?) WHERE created_at < ?', at, at);
      db.run('UPDATE recovery_codes SET used_at = COALESCE(used_at, ?) WHERE created_at < ?', at, at);
    }
    if (r?.changes) n++;
  }
  // Sessions of removed members can't sign in either way; drop their push subscriptions too.
  db.run('DELETE FROM push_subscriptions WHERE session_id IN (SELECT id FROM sessions WHERE revoked_at IS NOT NULL)');
  return n;
}
