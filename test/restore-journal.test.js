// Restore and the sign-out journal copies (council round 4, Opus): a server started again on an
// empty disk must not overwrite the full journal copy, and restore must judge every journal it is
// given by whether it was being kept when the snapshot was taken.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readdirSync, mkdirSync, copyFileSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server/app.js';
import { backupNow, encryptFile } from '../src/server/backup.js';
import { openDb } from '../src/server/db.js';
import { household } from './helpers.js';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const PASS = 'correct horse battery';
const vapid = { publicKey: 'p', privateKey: 'x', subject: 'mailto:t@example.com' };

async function serve(app) {
  const server = createServer((req, res) => app.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    t: { app, client: () => client(base) },
    async close() { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); app.stop(); },
  };
}

function restore(snap, dataDir, journal) {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(repo, 'scripts/restore.js'), snap, '--data-dir', dataDir, ...(journal ? ['--journal', journal] : [])], { encoding: 'utf8', env: { ...process.env, BACKUP_PASSPHRASE: PASS } });
  return r.stdout + r.stderr;
}
const liveSessions = (dataDir) => {
  const db = openDb(join(dataDir, 'med-handoff.sqlite'));
  try { return db.get('SELECT COUNT(*) n FROM sessions WHERE revoked_at IS NULL').n; } finally { db.close(); }
};

test('restore makes a data folder that doesn’t exist yet', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mh-rn-'));
  try {
    const dataA = join(root, 'a');
    mkdirSync(dataA);
    const a = await serve(createApp({ dataDir: dataA, noBackups: true, vapid, log: () => {} }, { pushTransport: async () => ({ statusCode: 201 }) }));
    await household(a.t);
    const snap = join(root, 'snap.sqlite');
    copyFileSync(backupNow(a.t.app.db, join(dataA, 'backups')), snap);
    const enc = join(root, 'snap.sqlite.enc');
    encryptFile(snap, enc, PASS);
    await a.close();
    for (const [src, dir] of [[snap, join(root, 'new', 'plain')], [enc, join(root, 'new', 'encrypted')]]) {
      const out = restore(src, dir);
      assert.doesNotMatch(out, /ENOENT/, out);
      const db = openDb(join(dir, 'med-handoff.sqlite'));
      try { assert.equal(db.get('SELECT COUNT(*) n FROM households').n, 1, out); } finally { db.close(); }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a server restarted on an empty disk keeps the full journal copy, and restore uses it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mh-rj-'));
  const copyDir = join(root, 'nas');
  try {
    // The original server: a household, a snapshot, then Sam signs out (after the snapshot).
    const dataA = join(root, 'a');
    mkdirSync(dataA);
    const a = await serve(createApp({ dataDir: dataA, noBackups: false, backupCopyDir: copyDir, backupPassphrase: PASS, vapid, log: () => {} }, { pushTransport: async () => ({ statusCode: 201 }) }));
    const h = await household(a.t);
    const snap = join(root, 'snap', 'med-handoff-snapshot.sqlite');
    mkdirSync(dirname(snap));
    copyFileSync(backupNow(a.t.app.db, join(dataA, 'backups')), snap);
    assert.equal((await h.sam.post('/api/signout')).status, 200);
    await a.close();

    // The disk dies. A new server starts on an empty data folder with the same copy folder.
    await new Promise((r) => setTimeout(r, 1100)); // its journal starts after the snapshot's second
    const dataB = join(root, 'b');
    mkdirSync(dataB);
    const b = createApp({ dataDir: dataB, backupCopyDir: copyDir, backupPassphrase: PASS, vapid, log: () => {}, tickMs: 1e9 }, { pushTransport: async () => ({ statusCode: 201 }) });
    b.start(); // takes a snapshot and copies its (one-line) journal
    b.stop();
    const copies = readdirSync(copyDir).filter((f) => f.startsWith('revocations'));
    assert.equal(copies.length, 2, `both journals kept: ${copies}`);

    // Restore the old snapshot onto a fresh folder with the whole copy folder as --journal.
    const dataC = join(root, 'c');
    mkdirSync(dataC);
    const out = restore(snap, dataC, copyDir);
    assert.match(out, /Re-applied/);
    assert.doesNotMatch(out, /signed out/);
    assert.match(out, /push keys were not found/, 'says phones will set up reminders again');
    assert.equal(liveSessions(dataC), 1, 'Ana only: Sam’s sign-out was re-applied');

    // Given only the new server's journal (started after the snapshot), restore signs everyone out.
    const late = copies.map((f) => join(copyDir, f)).sort().at(-1);
    const dataD = join(root, 'd');
    mkdirSync(dataD);
    const out2 = restore(snap, dataD, late);
    assert.match(out2, /Every sign-out journal found was started after this backup/);
    assert.equal(liveSessions(dataD), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('restore brings back the push keys kept beside the snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mh-rk-'));
  try {
    const dataA = join(root, 'a');
    mkdirSync(dataA);
    const a = await serve(createApp({ dataDir: dataA, noBackups: true, vapid, log: () => {} }, { pushTransport: async () => ({ statusCode: 201 }) }));
    await household(a.t);
    const snapDir = join(root, 'nas');
    mkdirSync(snapDir);
    const snap = join(snapDir, 'med-handoff-snapshot.sqlite');
    copyFileSync(backupNow(a.t.app.db, join(dataA, 'backups')), snap);
    await a.close();
    writeFileSync(join(root, 'vapid.json'), JSON.stringify(vapid));
    encryptFile(join(root, 'vapid.json'), join(snapDir, 'vapid.json.enc'), PASS);
    const dataB = join(root, 'b');
    mkdirSync(dataB);
    const out = restore(snap, dataB);
    assert.match(out, /Restored the push keys/);
    assert.deepEqual(JSON.parse(readFileSync(join(dataB, 'vapid.json'), 'utf8')), vapid);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a snapshot taken while the journal copy was failing restores with everyone signed out', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mh-rf-'));
  try {
    const dataA = join(root, 'a');
    mkdirSync(dataA);
    const a = await serve(createApp({ dataDir: dataA, noBackups: true, vapid, log: () => {} }, { pushTransport: async () => ({ statusCode: 201 }) }));
    await household(a.t);
    a.t.app.db.run("INSERT OR REPLACE INTO server_state (key, value) VALUES ('journal_copy', ?)", JSON.stringify({ at: Date.now(), ok: false, error: 'NAS offline' }));
    const nas = join(root, 'nas');
    mkdirSync(nas);
    const snap = join(nas, 'med-handoff-snapshot.sqlite');
    copyFileSync(backupNow(a.t.app.db, join(dataA, 'backups')), snap);
    encryptFile(join(dataA, 'revocations.jsonl'), join(nas, 'revocations-1.jsonl.enc'), PASS); // an older, covering copy
    await a.close();
    const dataB = join(root, 'b');
    mkdirSync(dataB);
    const out = restore(snap, dataB, nas);
    assert.match(out, /already failing/);
    assert.equal(liveSessions(dataB), 0);
    // --reset-access does the same by choice, even when the copy was fine.
    const dataC = join(root, 'c');
    mkdirSync(dataC);
    const db = openDb(snap);
    db.run("DELETE FROM server_state WHERE key = 'journal_copy'");
    db.close();
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(repo, 'scripts/restore.js'), snap, '--data-dir', dataC, '--journal', nas, '--reset-access'], { encoding: 'utf8', env: { ...process.env, BACKUP_PASSPHRASE: PASS } });
    assert.match(r.stdout + r.stderr, /--reset-access/);
    assert.equal(liveSessions(dataC), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function client(base) {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-med-handoff': '1', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    return { status: res.status, data: type.includes('json') ? await res.json() : await res.text() };
  };
  return { get: (p) => call('GET', p), post: (p, b = {}) => call('POST', p, b) };
}
