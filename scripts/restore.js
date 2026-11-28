// Restore the database from a backup. Stop the server first.
//   node scripts/restore.js <backup.sqlite | backup.sqlite.enc> [--data-dir data] [--journal file]
// Encrypted copies need BACKUP_PASSPHRASE in the environment.
// --journal: the sign-out journal from the copy folder (revocations.jsonl.enc), when the data
// folder's own revocations.jsonl was lost. With no journal anywhere, everyone is signed out and
// each admin gets a new recovery code.
// --reset-access: sign everyone out anyway (use it when the copy folder may have missed recent
// sign-outs, e.g. the Team page said the backup copy was failing).
// The current database is kept beside it as med-handoff.sqlite.before-restore-<time>.
// Reminders start paused: a backup can be hours old, so an admin must check recent doses
// (paper log, the others) and press "resume reminders" in Settings.

import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { decryptFile } from '../src/server/backup.js';
import { openDb } from '../src/server/db.js';
import { applyRevocations, readRevocations, mergeRevocations, writeRevocations, REVOCATIONS_FILE } from '../src/server/revocations.js';
import { issueRecoveryCode } from '../src/server/auth.js';

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const src = args.find((a, i) => !a.startsWith('--') && !['--data-dir', '--journal'].includes(args[i - 1]));
const dataDir = resolve(opt('--data-dir') || process.env.DATA_DIR || 'data');
const journalArg = opt('--journal');
if (!src || !existsSync(src) || (journalArg && !existsSync(journalArg))) {
  console.error('Usage: node scripts/restore.js <backup.sqlite | backup.sqlite.enc> [--data-dir data] [--journal <revocations-….jsonl(.enc) or the backup copy folder>] [--reset-access]');
  process.exit(1);
}
// --journal is one journal file or a folder (the backup copy folder): every journal copy in it is used.
const journalFiles = !journalArg ? [] : statSync(journalArg).isDirectory()
  ? readdirSync(journalArg).filter((f) => /^revocations.*\.jsonl(\.enc)?$/.test(f)).map((f) => join(journalArg, f))
  : [journalArg];
if (journalFiles.some((f) => f.endsWith('.enc')) && !process.env.BACKUP_PASSPHRASE) {
  console.error('The journal copy is encrypted. Set BACKUP_PASSPHRASE first.');
  process.exit(1);
}
// The data folder may be gone with the server (restoring onto a new machine): make it first.
mkdirSync(dataDir, { recursive: true });
const live = join(dataDir, 'med-handoff.sqlite');
const staged = join(dataDir, 'med-handoff.sqlite.restoring');
if (src.endsWith('.enc')) {
  if (!process.env.BACKUP_PASSPHRASE) {
    console.error('This copy is encrypted. Set BACKUP_PASSPHRASE first.');
    process.exit(1);
  }
  decryptFile(src, staged, process.env.BACKUP_PASSPHRASE);
} else {
  copyFileSync(src, staged);
}

// Check it opens, then mark reminders paused and record when the snapshot was taken.
const db = openDb(staged);
const lastTick = Number(db.get("SELECT value FROM server_state WHERE key = 'last_tick'")?.value || 0);
const when = lastTick ? new Date(lastTick).toLocaleString() : 'an unknown time';
const households = db.all('SELECT id FROM households');
for (const h of households) {
  db.run('UPDATE households SET reminders_paused_reason = ?, version = version + 1 WHERE id = ?', `Restored from a backup taken around ${when}. Doses after that are missing — check the paper log and ask the others, record anything missing, then resume`, h.id);
}
// Access taken away after the snapshot (signed-out devices, removed people, used invites…)
// is logged outside the database; apply it again so the restore can't bring it back.
const recoveredLists = journalFiles.map((f) => {
  if (!f.endsWith('.enc')) return readRevocations(dataDir, f);
  const plain = join(dataDir, `${REVOCATIONS_FILE}.restoring`);
  decryptFile(f, plain, process.env.BACKUP_PASSPHRASE);
  const list = readRevocations(dataDir, plain);
  rmSync(plain);
  return list;
});
// One journal in time order (every role change kept), kept with the restored database below.
const entries = mergeRevocations(readRevocations(dataDir), ...recoveredLists);
const revoked = applyRevocations(db, entries);
// No journal at all (e.g. the data disk died and only the copy folder is left): we can't tell who
// lost access after the snapshot, so sign every phone out, cancel invites, guest links and
// recovery codes, and give each admin a new recovery code to get back in.
const newCodes = [];
// A journal only counts if it was already being kept when the snapshot was taken. One started after
// it (e.g. the server was started again on a new disk) can't know what was revoked in between. This
// applies to the data folder's journal and to every copy given with --journal.
const local = readRevocations(dataDir);
// When the snapshot was taken: the last scheduler tick in it, else the time in the file name, else
// the file's modified time.
const named = basename(src).match(/(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/);
const snapshotAt = lastTick || (named ? Date.parse(`${named[1]}T${named[2]}:${named[3]}:${named[4]}.999Z`) : statSync(src).mtimeMs);
const covers = (list) => list.length > 0 && (list[0].type !== 'start' || list[0].at <= snapshotAt);
const hasJournal = covers(local) || recoveredLists.some(covers);
// Restoring from the copy folder alone, the copies are only as recent as the last copy that worked.
// If copying was already failing when this snapshot was taken, they are known to be behind: treat
// them as missing. --reset-access does the same by choice.
const copyFailing = (() => { try { return JSON.parse(db.get("SELECT value FROM server_state WHERE key = 'journal_copy'")?.value || 'null')?.ok === false; } catch { return false; } })();
const copiesOnly = !covers(local);
const resetNow = !hasJournal || args.includes('--reset-access') || (copiesOnly && copyFailing);
if (resetNow) {
  const t = Date.now();
  // Recorded, so a later restore from an even older backup also keeps everything before now cancelled.
  entries.push({ type: 'resetAll', at: t });
  db.run('UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?)', t);
  db.run('DELETE FROM push_subscriptions');
  db.run('UPDATE invites SET revoked_at = COALESCE(revoked_at, ?) WHERE used_at IS NULL', t);
  db.run('UPDATE share_links SET revoked_at = COALESCE(revoked_at, ?)', t);
  db.run('UPDATE recovery_codes SET used_at = COALESCE(used_at, ?)', t);
}
// After a reset (now or recorded by an earlier restore) admins may have no working recovery code:
// give each one a new code so they can get back in.
if (entries.some((e) => e.type === 'resetAll')) {
  const t = Date.now();
  for (const m of db.all("SELECT id, name, household_id FROM members m WHERE role = 'admin' AND status = 'active' AND NOT EXISTS (SELECT 1 FROM recovery_codes r WHERE r.member_id = m.id AND r.used_at IS NULL)")) {
    newCodes.push({ name: m.name, code: issueRecoveryCode(db, m.household_id, m.id, t) });
  }
}
db.close();
writeRevocations(dataDir, entries);

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
// Keep the old database and its write-ahead files together, so nothing in them is lost.
for (const ext of ['', '-wal', '-shm']) if (existsSync(live + ext)) renameSync(live + ext, `${live}.before-restore-${stamp}${ext}`);
for (const ext of ['-wal', '-shm']) if (existsSync(staged + ext)) rmSync(staged + ext);
renameSync(staged, live);
console.log(`Restored ${src} -> ${live}`);
if (newCodes.length) {
  console.log(resetNow ? `${args.includes('--reset-access') ? 'As asked (--reset-access)' : copiesOnly && copyFailing && hasJournal ? 'The backup copy of the sign-out journal was already failing when this backup was taken, so it may be missing sign-outs' : local.length || recoveredLists.some((l) => l.length) ? 'Every sign-out journal found was started after this backup was taken' : 'No sign-out journal was found'}, so every phone was signed out and all invites, guest links and recovery codes were cancelled.` : 'An earlier restore signed everyone out, so the admins need new recovery codes.');
  console.log('Each admin signs in again with their new recovery code ("I have a recovery code"), then invites the others again:');
  for (const c of newCodes) console.log(`  ${c.name}: ${c.code}`);
} else {
  console.log(`Re-applied ${revoked} sign-out/removal record(s) made after the snapshot.`);
  if (copiesOnly) console.log('Only the journal copies in the backup folder were used: they hold sign-outs up to the last copy that worked. If the Team page showed the backup copy failing before the disk was lost, run this again with --reset-access.');
}
// Push keys: phones' reminder subscriptions only work with the keys they were made with. If this
// data folder lost them, bring back the encrypted copy kept beside the backups.
const keysFile = join(dataDir, 'vapid.json');
if (!existsSync(keysFile)) {
  const copy = [dirname(resolve(src)), journalArg && statSync(journalArg).isDirectory() ? journalArg : null].filter(Boolean).map((d) => join(d, 'vapid.json.enc')).find((f) => existsSync(f));
  if (copy && process.env.BACKUP_PASSPHRASE) {
    decryptFile(copy, keysFile, process.env.BACKUP_PASSPHRASE);
    console.log('Restored the push keys, so phones keep getting reminders.');
  } else {
    console.log('The push keys were not found, so new ones will be made. Each phone sets up reminders again by itself the next time the app is opened; check More › Team that every phone shows reminders working before resuming.');
  }
}
console.log(`Reminders are paused for ${households.length} household(s) until an admin resumes them in Settings.`);
