// Keeping the server healthy: which backup snapshots are kept, encrypted copies, a backup run,
// the heartbeat ping to an outside monitor, and the "reminder checks last ran" time in state.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestApp, household } from './helpers.js';
import { toPrune, encryptFile, decryptFile, createBackups } from '../src/server/backup.js';
import { openDb } from '../src/server/db.js';
import { createScheduler } from '../src/server/scheduler.js';

describe('backups', () => {
  test('keep the newest 48 hourly snapshots plus the first of each of 14 days', () => {
    const files = [];
    for (let d = 1; d <= 20; d++) for (let hh = 0; hh < 24; hh++) files.push(`med-handoff-2026-06-${String(d).padStart(2, '0')}T${String(hh).padStart(2, '0')}-00-00.sqlite`);
    const del = new Set(toPrune([...files, 'notes.txt']));
    const kept = files.filter((f) => !del.has(f));
    assert.ok(kept.includes(files.at(-1)) && kept.includes(files.at(-48)));
    assert.ok(!kept.includes(files.at(-49)) || files.at(-49).includes('T00-'));
    assert.ok(kept.includes('med-handoff-2026-06-07T00-00-00.sqlite'), 'first of day 14 days back');
    assert.ok(!kept.includes('med-handoff-2026-06-06T00-00-00.sqlite'), 'older dailies go');
    assert.ok(!del.has('notes.txt'), 'other files are never touched');
  });

  test('encrypted copies round-trip with the passphrase and fail without it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mh-enc-'));
    try {
      writeFileSync(join(dir, 'a.sqlite'), 'SQLite format 3\u0000 hello');
      encryptFile(join(dir, 'a.sqlite'), join(dir, 'a.enc'), 'correct horse');
      assert.ok(!readFileSync(join(dir, 'a.enc')).includes('hello'));
      decryptFile(join(dir, 'a.enc'), join(dir, 'b.sqlite'), 'correct horse');
      assert.equal(readFileSync(join(dir, 'b.sqlite'), 'utf8'), 'SQLite format 3\u0000 hello');
      assert.throws(() => decryptFile(join(dir, 'a.enc'), join(dir, 'c.sqlite'), 'wrong'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a backup run writes a snapshot and an encrypted copy, and records it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mh-bk-'));
    const db = openDb(join(dir, 'live.sqlite'));
    try {
      const b = createBackups({ db, dir: join(dir, 'backups'), copyDir: join(dir, 'nas'), passphrase: 'pw' });
      b.run();
      assert.equal(readdirSync(join(dir, 'backups')).filter((f) => f.endsWith('.sqlite')).length, 1);
      assert.equal(readdirSync(join(dir, 'nas')).filter((f) => f.endsWith('.sqlite.enc')).length, 1);
      const last = JSON.parse(db.get("SELECT value FROM server_state WHERE key = 'last_backup'").value);
      assert.equal(last.ok, true);
      assert.equal(last.copied, true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a journal copy that fails is recorded for the Team page', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mh-bk-'));
    const db = openDb(join(dir, 'live.sqlite'));
    try {
      writeFileSync(join(dir, 'revocations.jsonl'), `${JSON.stringify({ type: 'start', at: 1 })}\n`);
      writeFileSync(join(dir, 'nas'), 'not a folder'); // the copy folder can't be written
      const b = createBackups({ db, dir: join(dir, 'backups'), dataDir: dir, copyDir: join(dir, 'nas'), passphrase: 'pw' });
      b.copyJournal();
      b.stop();
      const st = JSON.parse(db.get("SELECT value FROM server_state WHERE key = 'journal_copy'").value);
      assert.equal(st.ok, false);
      rmSync(join(dir, 'nas'));
      b.copyJournal();
      b.stop();
      assert.equal(JSON.parse(db.get("SELECT value FROM server_state WHERE key = 'journal_copy'").value).ok, true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a backup run also keeps an encrypted copy of the push keys', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mh-bk-'));
    const db = openDb(join(dir, 'live.sqlite'));
    try {
      writeFileSync(join(dir, 'vapid.json'), '{"publicKey":"pub","privateKey":"priv"}');
      createBackups({ db, dir: join(dir, 'backups'), dataDir: dir, copyDir: join(dir, 'nas'), passphrase: 'pw' }).run();
      decryptFile(join(dir, 'nas', 'vapid.json.enc'), join(dir, 'check.json'), 'pw');
      assert.equal(readFileSync(join(dir, 'check.json'), 'utf8'), '{"publicKey":"pub","privateKey":"priv"}');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('heartbeat', () => {
  test('pings the outside monitor at most once a minute and records the result', async () => {
    const db = openDb(':memory:');
    const calls = [];
    const s = createScheduler({ db, pusher: { toMembers: async () => ({ delivered: [], gone: [] }) }, hub: { publish() {} }, heartbeatUrl: 'https://hc.example/ping/x', fetchFn: async (url) => { calls.push(url); return { ok: true }; } });
    const t0 = Date.UTC(2026, 5, 1);
    await s.tick(t0);
    await s.tick(t0 + 20000);
    await s.tick(t0 + 61000);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.length, 2);
    const hb = JSON.parse(db.get("SELECT value FROM server_state WHERE key = 'last_heartbeat'").value);
    assert.equal(hb.ok, true);
    db.close();
  });
});

describe('last reminder check', () => {
  let t;
  let h;
  before(async () => {
    t = await startTestApp();
    h = await household(t);
  });
  after(() => t.close());

  test('state reports when reminder checks last ran', async () => {
    await t.app.scheduler.tick(t.now());
    const st = (await h.admin.get('/api/state')).data;
    assert.equal(st.server.lastTickAt, t.now());
    assert.equal(st.server.heartbeat, null, 'no outside alarm configured');
  });
});
