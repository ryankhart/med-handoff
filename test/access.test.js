// Who can get in: setup, invites, joining and approval, roles, device codes, recovery codes,
// sign-out and removed phones, guest share links, the CSRF header, session cookies, proxy addresses,
// and the sign-out journal that keeps revoked access revoked after a restore.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestApp, household } from './helpers.js';
import { zonedToUtc } from '../src/shared/time.js';
import { openDb } from '../src/server/db.js';
import { readRevocations, applyRevocations, mergeRevocations, REVOCATIONS_FILE } from '../src/server/revocations.js';
import { clientIp } from '../src/server/http.js';
import { createApp } from '../src/server/app.js';
import { decryptFile } from '../src/server/backup.js';

const MIN = 60000;
const H = 3600000;
const LA = 'America/Los_Angeles';
const at = (d, hh, mm) => zonedToUtc({ y: 2026, m: 6, d, hh, mm }, LA);

describe('access', () => {
  let t;
  before(async () => { t = await startTestApp(); });
  after(() => t.close());

  test('setup needs the code, then closes', async () => {
    const c = t.client();
    const bad = await c.post('/api/setup', { setupCode: 'WRONG', householdName: 'X', tz: LA, yourName: 'A' });
    assert.equal(bad.status, 403);
    const { admin } = await household(t);
    const again = await t.client().post('/api/setup', { setupCode: 'ANY', householdName: 'X', tz: LA, yourName: 'B' });
    assert.equal(again.status, 403);
    const me = await admin.get('/api/me');
    assert.equal(me.data.member.role, 'admin');
  });

  test('requests without the CSRF header are refused', async () => {
    const r = await fetch(t.base + '/api/signout', { method: 'POST' });
    assert.equal(r.status, 403);
  });

  test('invites are single use, joiners wait for approval, revoked devices are told to wipe', async () => {
    const admin = t.client();
    const rc = await t.client().post('/api/recover', { code: 'NOPE-NOPE', deviceName: 'x' });
    assert.equal(rc.status, 404);
    // Get an admin session through a fresh recovery code.
    const memberId = t.app.db.get("SELECT id FROM members WHERE role = 'admin'").id;
    const { issueRecoveryCode } = await import('../src/server/auth.js');
    const householdId = t.app.db.get('SELECT household_id FROM members WHERE id = ?', memberId).household_id;
    const code = issueRecoveryCode(t.app.db, householdId, memberId);
    const rec = await admin.post('/api/recover', { code, deviceName: 'New phone' });
    assert.equal(rec.status, 200);
    assert.ok(rec.data.recoveryCode);
    const inv = await admin.post('/api/invites', { role: 'caregiver' });
    const joe = t.client();
    const j = await joe.post('/api/join', { code: inv.data.code.toLowerCase(), name: 'Joe', deviceName: 'Joe phone' });
    assert.equal(j.data.pending, true);
    const reuse = await t.client().post('/api/join', { code: inv.data.code, name: 'Eve', deviceName: 'x' });
    assert.equal(reuse.status, 410);
    const pendingState = await joe.get('/api/state');
    assert.equal(pendingState.status, 403);
    const st = (await admin.get('/api/state')).data;
    const joeId = st.pending.find((p) => p.name === 'Joe').id;
    await admin.post(`/api/members/${joeId}/approve`);
    assert.equal((await joe.get('/api/state')).status, 200);
    // Revoke Joe's device.
    const st2 = (await admin.get('/api/state')).data;
    const dev = st2.devices.find((d) => d.memberId === joeId);
    await admin.del(`/api/sessions/${dev.id}`);
    const after = await joe.get('/api/state');
    assert.equal(after.status, 401);
    assert.equal(after.data.wipe, true);
  });

  test('viewer cannot record', async () => {
    const admin = t.client();
    const memberId = t.app.db.get("SELECT id FROM members WHERE role = 'admin'").id;
    const { issueRecoveryCode } = await import('../src/server/auth.js');
    const householdId = t.app.db.get('SELECT household_id FROM members WHERE id = ?', memberId).household_id;
    await admin.post('/api/recover', { code: issueRecoveryCode(t.app.db, householdId, memberId), deviceName: 'x' });
    const inv = await admin.post('/api/invites', { role: 'viewer' });
    const v = t.client();
    await v.post('/api/join', { code: inv.data.code, name: 'Aunt', deviceName: 'x' });
    const st = (await admin.get('/api/state')).data;
    await admin.post(`/api/members/${st.pending.find((p) => p.name === 'Aunt').id}/approve`);
    const r = await v.post('/api/shifts/start');
    assert.equal(r.status, 403);
  });
});

// The last test removes Sam, so it stays at the end.
describe('devices, recovery codes and revocations', () => {
  let t;
  let h;
  before(async () => {
    t = await startTestApp();
    h = await household(t);
  });
  after(() => t.close());

  test('a replaced recovery code is written to the sign-out journal', async () => {
    const before1 = t.app.db.get('SELECT id FROM recovery_codes WHERE used_at IS NULL');
    const r = await h.admin.post('/api/recovery-code');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const lines = readFileSync(join(t.dataDir, REVOCATIONS_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(lines.some((e) => e.type === 'recovery' && e.id === before1.id));
  });

  test('a device code signs you in as yourself on another app, once', async () => {
    const r = await h.sam.post('/api/me/device-code');
    assert.equal(r.status, 200);
    const home = t.client();
    const j = await home.post('/api/join', { code: r.data.code, name: 'ignored', deviceName: 'Sam Home Screen app' });
    assert.equal(j.status, 200);
    const me = (await home.get('/api/me')).data;
    assert.equal(me.member.name, 'Sam');
    assert.equal(me.member.status, 'active', 'no second approval needed');
    assert.equal((await t.client().post('/api/join', { code: r.data.code, name: 'x', deviceName: 'y' })).status, 410);
  });

  test('a removed phone is told to wipe its data even from the sign-in check', async () => {
    const st = (await h.admin.get('/api/state')).data;
    const sam = st.members.find((m) => m.name === 'Sam');
    const extra = t.client();
    const code = await h.sam.post('/api/me/device-code');
    await extra.post('/api/join', { code: code.data.code, name: 'Sam', deviceName: 'Sam tablet' });
    const devices = t.app.db.all('SELECT id FROM sessions WHERE member_id = ? AND revoked_at IS NULL', sam.id);
    assert.ok(devices.length >= 2);
    const tabletSession = t.app.db.get("SELECT id FROM sessions WHERE member_id = ? AND device_name = 'Sam tablet'", sam.id);
    await h.admin.del(`/api/sessions/${tabletSession.id}`);
    const me = await extra.get('/api/me');
    assert.equal(me.status, 401);
    assert.equal(me.data.wipe, true);
  });

  test('access taken away stays away after restoring an older snapshot', async () => {
    const link = await h.admin.post('/api/share-links', { personId: h.person.id, days: 3 });
    const samState = (await h.admin.get('/api/state')).data;
    const sam = samState.members.find((m) => m.name === 'Sam');
    const snap = join(t.dataDir, 'snap.sqlite');
    t.app.db.run(`VACUUM INTO '${snap.replace(/'/g, "''")}'`);
    // After the snapshot: Ana turns the link off and removes Sam.
    await h.admin.post(`/api/share-links/${link.data.id}/revoke`);
    assert.equal((await h.admin.patch(`/api/members/${sam.id}`, { status: 'removed' })).status, 200);
    const restored = openDb(snap);
    assert.equal(restored.get('SELECT revoked_at FROM share_links WHERE id = ?', link.data.id).revoked_at, null, 'snapshot predates the revoke');
    const n = applyRevocations(restored, readRevocations(t.dataDir));
    assert.ok(n >= 2);
    assert.ok(restored.get('SELECT revoked_at FROM share_links WHERE id = ?', link.data.id).revoked_at);
    assert.equal(restored.get('SELECT status FROM members WHERE id = ?', sam.id).status, 'removed');
    assert.equal(restored.get('SELECT COUNT(*) n FROM sessions WHERE member_id = ? AND revoked_at IS NULL', sam.id).n, 0);
    restored.close();
  });
});

describe('guest share links', () => {
  let t;
  let h;
  before(async () => {
    t = await startTestApp();
    h = await household(t);
  });
  after(() => t.close());

  test('guest links show only their person and their days, whatever the address says', async () => {
    const r = await h.admin.post('/api/share-links', { personId: h.person.id, days: 1 });
    const path = new URL(r.data.url).pathname;
    const html = await (await fetch(`${t.base}${path}?from=2020-01-01&to=2030-01-01&personId=x`)).text();
    assert.doesNotMatch(html, /Jan \d+, 2020|2020-01-01/);
    assert.match(html, /Jun 1, 2026/);
    await h.admin.post('/api/notes', { text: 'General household note about the cat', personId: null });
    const again = await (await fetch(`${t.base}${path}`)).text();
    assert.doesNotMatch(again, /about the cat/);
  });

  // Moves the clock 25 hours on, so it runs after the test above.
  test('guest share link is read-only and expires', async () => {
    const r = await h.admin.post('/api/share-links', { personId: h.person.id, days: 1 });
    const path = new URL(r.data.url).pathname;
    const ok = await fetch(t.base + path);
    assert.equal(ok.status, 200);
    t.advance(25 * H);
    const gone = await fetch(t.base + path);
    assert.equal(gone.status, 410);
  });

  // Runs last here: it moves the clock on.
  test('a guest link shows what existed when it was made, not records added later', async () => {
    const r = await h.admin.post('/api/share-links', { personId: h.person.id, days: 3 });
    const path = new URL(r.data.url).pathname;
    t.advance(2 * MIN);
    assert.equal((await h.admin.post('/api/notes', { text: 'Added after sharing: new bruise on left arm', personId: h.person.id })).status, 200);
    const html = await (await fetch(t.base + path)).text();
    assert.doesNotMatch(html, /new bruise/);
    assert.match(html, /with records up to/);
    // Entered later but dated before the link was made: still not shown.
    const back = await h.admin.post('/api/readings', { id: 'backdated-temp-1', personId: h.person.id, type: 'temperature', value: 103.9, unit: '°F', at: t.now() - 60 * MIN, atSource: 'typed' });
    assert.equal(back.status, 200, JSON.stringify(back.data));
    assert.match((await h.admin.get(`/report?personId=${h.person.id}`)).data, /103\.9/, 'the family’s own report shows it');
    assert.doesNotMatch(await (await fetch(t.base + path)).text(), /103\.9/);
  });
});

describe('sign-out journal', () => {
  test('restore keeps every role change: viewer → admin → viewer ends as viewer', () => {
    const merged = mergeRevocations(
      [{ type: 'role', id: 'm2', role: 'viewer', at: 1 }, { type: 'role', id: 'm2', role: 'admin', at: 2 }, { type: 'role', id: 'm2', role: 'viewer', at: 3 }],
      [{ type: 'role', id: 'm2', role: 'viewer', at: 1 }], // the same first event, also in the backup copy
    );
    assert.deepEqual(merged.map((e) => e.role), ['viewer', 'admin', 'viewer']);
  });

  test('the app tells phones where its source code is, when the server is given an address', async () => {
    for (const sourceUrl of [undefined, 'https://example.org/our-copy']) {
      const dataDir = mkdtempSync(join(tmpdir(), 'mh-source-'));
      const app = createApp({ dataDir, dbFile: ':memory:', noBackups: true, sourceUrl, vapid: { publicKey: 'p', privateKey: 'x', subject: 'mailto:t@example.com' }, log: () => {} }, { pushTransport: async () => ({ statusCode: 201 }) });
      const server = createServer((req, res) => app.handle(req, res));
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      try {
        const cfg = await (await fetch(`http://127.0.0.1:${server.address().port}/api/config`)).json();
        assert.equal(cfg.sourceUrl, sourceUrl ?? null, 'no address, no link');
      } finally {
        server.closeAllConnections?.();
        await new Promise((r) => server.close(r));
        app.stop();
        rmSync(dataDir, { recursive: true, force: true });
      }
    }
  });

  test('each revocation is copied to the backup folder at once', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'mh-journal-'));
    const copyDir = join(dataDir, 'copy');
    let now = at(1, 9, 0);
    const app = createApp(
      { dataDir, dbFile: ':memory:', backupCopyDir: copyDir, backupPassphrase: 'correct horse battery', vapid: { publicKey: 'p', privateKey: 'x', subject: 'mailto:t@example.com' }, log: () => {} },
      { pushTransport: async () => ({ statusCode: 201 }), clock: () => now },
    );
    const server = createServer((req, res) => app.handle(req, res));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const t = { app, now: () => now, client: () => client(`http://127.0.0.1:${server.address().port}`) };
      const h = await household(t);
      now += MIN;
      assert.equal((await h.sam.post('/api/signout')).status, 200);
      const copies = existsSync(copyDir) ? readdirSync(copyDir).filter((f) => /^revocations-\d+\.jsonl\.enc$/.test(f)) : [];
      assert.equal(copies.length, 1, 'copied right after the sign-out, named after the journal’s start');
      const enc = join(copyDir, copies[0]);
      const out = join(dataDir, 'check.jsonl');
      decryptFile(enc, out, 'correct horse battery');
      assert.ok(readFileSync(out, 'utf8').includes('"session"'), 'the copy has the sign-out');
    } finally {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      app.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('if the journal can’t be written, signing out fails and the phone stays signed in', async () => {
    const t = await startTestApp();
    try {
      const h = await household(t);
      const file = join(t.dataDir, REVOCATIONS_FILE);
      rmSync(file, { force: true });
      mkdirSync(file); // writes to the journal now fail
      const r = await h.sam.post('/api/signout');
      assert.equal(r.status, 503, JSON.stringify(r.data));
      assert.equal((await h.sam.get('/api/state')).status, 200, 'still signed in: nothing changed');
    } finally {
      rmSync(join(t.dataDir, REVOCATIONS_FILE), { recursive: true, force: true });
      await t.close();
    }
  });
});

describe('cookies and client addresses', () => {
  test('uses the __Host- prefix when cookies are secure, and is accepted back', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'mh-cookie-'));
    const app = createApp({ dataDir, dbFile: ':memory:', noBackups: true, secureCookies: true, vapid: { publicKey: 'k', privateKey: 'x', subject: 'mailto:t@example.com' }, log: () => {} }, { pushTransport: async () => ({ statusCode: 201 }) });
    const server = createServer((req, res) => app.handle(req, res));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const r = await fetch(base + '/api/setup', { method: 'POST', headers: { 'content-type': 'application/json', 'x-med-handoff': '1' }, body: JSON.stringify({ setupCode: app.setupCode(), householdName: 'H', tz: 'UTC', yourName: 'A', personName: 'P' }) });
      const set = r.headers.get('set-cookie');
      assert.match(set, /^__Host-mh_session=/);
      assert.match(set, /; Secure/);
      assert.match(set, /Path=\//);
      assert.doesNotMatch(set, /Domain=/i);
      const me = await fetch(base + '/api/me', { headers: { cookie: set.split(';')[0] } }).then((x) => x.json());
      assert.equal(me.signedIn, true);
    } finally {
      server.closeAllConnections?.();
      server.close();
      app.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('behind one proxy the client address is the one the proxy added, not one the client wrote', () => {
    const req = { headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' }, socket: { remoteAddress: '127.0.0.1' } };
    assert.equal(clientIp(req, 1), '203.0.113.9');
    assert.equal(clientIp(req, 2), '6.6.6.6');
    assert.equal(clientIp(req, 0), '127.0.0.1');
  });
});

// A plain client without the phone-clock header, for servers started by hand in this file.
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
