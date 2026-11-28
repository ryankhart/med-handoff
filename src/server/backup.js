// SQLite snapshots with VACUUM INTO (consistent while the app runs).
// Hourly snapshots: the newest 48 are kept, plus the first of each day for 14 days.
// Optional: an encrypted copy of each snapshot in a second folder (another disk or the NAS),
// set with BACKUP_COPY_DIR and BACKUP_PASSPHRASE. Restore with scripts/restore.js.

import { mkdirSync, readdirSync, unlinkSync, existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { REVOCATIONS_FILE, readRevocations } from './revocations.js';

const NAME = /^med-handoff-(\d{4}-\d{2}-\d{2})T(\d{2})-\d{2}-\d{2}\.sqlite(\.enc)?$/;
const MAGIC = Buffer.from('MHBK1');

export function backupNow(db, dir, now = new Date()) {
  mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[:]/g, '-').replace(/\..+$/, '');
  const file = join(dir, `med-handoff-${stamp}.sqlite`);
  if (existsSync(file)) return file;
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}

/** Which snapshot files to delete: keep the newest `hourly`, plus the first of each of the last `daily` days. */
export function toPrune(files, { hourly = 48, daily = 14 } = {}) {
  const snaps = files.filter((f) => NAME.test(f)).sort();
  const keep = new Set(snaps.slice(-hourly));
  const firstOfDay = new Map();
  for (const f of snaps) {
    const day = f.match(NAME)[1];
    if (!firstOfDay.has(day)) firstOfDay.set(day, f);
  }
  for (const f of [...firstOfDay.values()].slice(-daily)) keep.add(f);
  return snaps.filter((f) => !keep.has(f));
}

function prune(dir, opts) {
  for (const f of toPrune(readdirSync(dir), opts)) unlinkSync(join(dir, f));
}

/** AES-256-GCM with a scrypt key from the passphrase. Layout: MAGIC | salt(16) | iv(12) | tag(16) | data. */
export function encryptFile(src, dest, passphrase) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(readFileSync(src)), c.final()]);
  writeFileSync(dest, Buffer.concat([MAGIC, salt, iv, c.getAuthTag(), data]), { mode: 0o600 });
}
export function decryptFile(src, dest, passphrase) {
  const buf = readFileSync(src);
  if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Not a Med Handoff backup');
  let o = MAGIC.length;
  const salt = buf.subarray(o, (o += 16));
  const iv = buf.subarray(o, (o += 12));
  const tag = buf.subarray(o, (o += 16));
  const d = createDecipheriv('aes-256-gcm', scryptSync(passphrase, salt, 32), iv);
  d.setAuthTag(tag);
  writeFileSync(dest, Buffer.concat([d.update(buf.subarray(o)), d.final()]), { mode: 0o600 });
}

export function createBackups({ db, dir, dataDir = null, copyDir = null, passphrase = null, log = () => {}, intervalMs = 3600000 }) {
  let timer = null;
  // Each journal gets its own copy, named after the moment it was started. A server started again
  // on an empty disk begins a new journal, and its copy must not overwrite the full one from before
  // (restore merges every copy it is given).
  // A copy that fails (the NAS is unreachable) is recorded for the Team page and retried every
  // minute until it works: until then the copy folder lacks the newest sign-outs, and a restore from
  // it alone could give that access back.
  let retry = null;
  function journalCopyState(ok, error) {
    try { db.run("INSERT OR REPLACE INTO server_state (key, value) VALUES ('journal_copy', ?)", JSON.stringify({ at: Date.now(), ok, ...(error ? { error: String(error).slice(0, 200) } : {}) })); } catch { /* ignore */ }
    clearTimeout(retry);
    retry = ok ? null : setTimeout(copyJournal, 60000);
    retry?.unref?.();
  }
  function copyJournal() {
    if (!copyDir || !passphrase) return;
    try {
      const journal = join(dataDir || dirname(dir), REVOCATIONS_FILE);
      if (!existsSync(journal)) return;
      const first = readRevocations(null, journal)[0];
      const name = first?.type === 'start' ? `revocations-${first.at}.jsonl.enc` : `${REVOCATIONS_FILE}.enc`;
      mkdirSync(copyDir, { recursive: true });
      // Written to a temporary name, then renamed: a crash mid-write never leaves a broken copy.
      const tmp = join(copyDir, `${name}.tmp`);
      encryptFile(journal, tmp, passphrase);
      renameSync(tmp, join(copyDir, name));
      journalCopyState(true);
    } catch (e) {
      log(`backup: journal copy failed: ${e.message}`);
      journalCopyState(false, e.message);
    }
  }
  function run() {
    try {
      const f = backupNow(db, dir);
      prune(dir);
      if (copyDir && passphrase) {
        mkdirSync(copyDir, { recursive: true });
        encryptFile(f, join(copyDir, `${basename(f)}.enc`), passphrase);
        // The sign-out journal lives beside the database. If this disk dies, restoring from the copy
        // folder needs it too, or removed people and signed-out phones would get access back.
        copyJournal();
        // The push keys too: phones' subscriptions only work with the keys they were made with.
        const keys = join(dataDir || dirname(dir), 'vapid.json');
        if (existsSync(keys)) encryptFile(keys, join(copyDir, 'vapid.json.enc'), passphrase);
        prune(copyDir);
      }
      db.run("INSERT OR REPLACE INTO server_state (key, value) VALUES ('last_backup', ?)", JSON.stringify({ at: Date.now(), ok: true, copied: !!(copyDir && passphrase) }));
    } catch (e) {
      log(`backup: failed: ${e.message}`);
      try { db.run("INSERT OR REPLACE INTO server_state (key, value) VALUES ('last_backup', ?)", JSON.stringify({ at: Date.now(), ok: false, error: e.message.slice(0, 200) })); } catch { /* ignore */ }
    }
  }
  return {
    run,
    copyJournal,
    start() {
      run();
      timer = setInterval(run, intervalMs);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
      clearTimeout(retry);
    },
  };
}
