// Setup, joining, sign-in and the synced state. Registered by ../api.js.

import { cookie } from '../http.js';
import { loadState, map } from '../store.js';
import {
  SESSION_COOKIE, SECURE_SESSION_COOKIE, ensureSetupCode, rateLimit, setupHousehold, redeemInvite, redeemRecovery, requireRole,
} from '../auth.js';
import { DEFAULT_SETTINGS, settingsOf } from '../../shared/engine.js';
import { DAY, str, sameHousehold, setSessionCookie, changed } from './helpers.js';

export function register(r, ctx) {
  const { db } = ctx;
  const now = () => ctx.now();

  // ---------- public ----------
  r.get('/api/config', () => ({
    vapidPublicKey: ctx.pusher.publicKey,
    setupOpen: !!ensureSetupCode(db, ctx.config.dataDir, ctx.config.allowMoreHouseholds),
    serverTime: now(),
    appVersion: ctx.config.appVersion,
    sourceUrl: ctx.config.sourceUrl || null,
  }));

  r.post('/api/setup', (req, res, { body }) => {
    rateLimit(db, `setup:${ctx.ip(req)}`, 10, 3600000, now());
    const code = ensureSetupCode(db, ctx.config.dataDir, ctx.config.allowMoreHouseholds);
    const out = setupHousehold(db, body, code, now());
    ensureSetupCode(db, ctx.config.dataDir, ctx.config.allowMoreHouseholds); // closes setup
    setSessionCookie(ctx, req, res, out.session.token);
    ctx.log('setup: household created');
    return { ok: true, recoveryCode: out.recoveryCode };
  });

  r.post('/api/join', async (req, res, { body }) => {
    rateLimit(db, `join:${ctx.ip(req)}`, 10, 3600000, now());
    const out = redeemInvite(db, body, now());
    setSessionCookie(ctx, req, res, out.session.token);
    changed(ctx, out.householdId);
    if (out.pending) {
      const admins = db.all("SELECT id FROM members WHERE household_id = ? AND role = 'admin' AND status = 'active'", out.householdId).map((x) => x.id);
      await ctx.pusher.toMembers(admins, { type: 'info', tag: `join:${out.memberId}`, title: 'Someone wants to join', body: `${str(body.name, 60)} asked to join. Approve them in Members.`, url: '/#members' });
    }
    return { ok: true, pending: out.pending };
  });

  r.post('/api/recover', (req, res, { body }) => {
    rateLimit(db, `recover:${ctx.ip(req)}`, 5, 3600000, now());
    const out = redeemRecovery(db, body, now());
    setSessionCookie(ctx, req, res, out.session.token);
    return { ok: true, recoveryCode: out.recoveryCode };
  });

  // ---------- session ----------
  r.get('/api/me', (req, res, { auth }) => {
    if (!auth) return { signedIn: false };
    return { signedIn: true, member: auth.member, household: { id: auth.household.id, name: auth.household.name, tz: auth.household.tz }, session: auth.session };
  });

  r.post('/api/signout', (req, res, { auth }) => {
    if (auth) {
      db.revoked?.('session', auth.session.id); // journal first: if it can't be written, nothing changes
      db.run('UPDATE sessions SET revoked_at = ? WHERE id = ?', now(), auth.session.id);
      db.run('DELETE FROM push_subscriptions WHERE session_id = ?', auth.session.id);
      ctx.hub.dropSession(auth.session.id); // other tabs on this session stop getting live updates and clear
    }
    res.setHeader('Set-Cookie', [cookie(SESSION_COOKIE, '', { maxAge: 0 }), cookie(SECURE_SESSION_COOKIE, '', { maxAge: 0, secure: true })]);
    return { ok: true };
  });

  r.get('/api/state', (req, res, { auth }) => {
    requireRole(auth);
    const state = loadState(db, auth.household.id, now());
    const healthy = new Set();
    const subs = db.all(
      `SELECT p.member_id, p.session_id, p.last_ok_at, p.last_error, p.last_error_at, p.created_at FROM push_subscriptions p
       JOIN sessions s ON s.id = p.session_id WHERE s.revoked_at IS NULL AND p.member_id IN (SELECT id FROM members WHERE household_id = ?)`,
      auth.household.id,
    );
    const devices = db.all(
      `SELECT s.id, s.member_id, s.device_name, s.created_at, s.last_seen_at, s.clock_skew_ms FROM sessions s JOIN members m ON m.id = s.member_id
       WHERE m.household_id = ? AND s.revoked_at IS NULL ORDER BY s.last_seen_at DESC`,
      auth.household.id,
    ).map((d) => {
      const mine = subs.filter((p) => p.session_id === d.id);
      const ok = mine.some((p) => p.last_error_at == null || p.last_error_at < (p.last_ok_at ?? p.created_at));
      if (ok) healthy.add(d.member_id);
      return {
        id: d.id, memberId: d.member_id, deviceName: d.device_name, createdAt: d.created_at, lastSeenAt: d.last_seen_at, clockSkewMs: d.clock_skew_ms,
        push: mine.length ? { ok, lastOkAt: Math.max(0, ...mine.map((p) => p.last_ok_at ?? 0)) || null, lastError: mine.find((p) => p.last_error)?.last_error ?? null } : null,
        current: d.id === auth.session.id,
      };
    });
    const isAdmin = auth.member.role === 'admin';
    return {
      ...state,
      settings: settingsOf(state.household),
      defaults: DEFAULT_SETTINGS,
      me: { ...auth.member, sessionId: auth.session.id, clockSkewMs: auth.session.clockSkewMs },
      devices: isAdmin ? devices : devices.filter((d) => d.memberId === auth.member.id),
      pushHealthy: [...healthy],
      pending: isAdmin ? db.all("SELECT * FROM members WHERE household_id = ? AND status = 'pending'", auth.household.id).map(map.member) : [],
      invites: isAdmin ? db.all('SELECT id, role, member_id, created_at, expires_at FROM invites WHERE household_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?', auth.household.id, now()).map((i) => ({ id: i.id, role: i.role, memberId: i.member_id, createdAt: i.created_at, expiresAt: i.expires_at })) : [],
      shareLinks: isAdmin ? db.all('SELECT id, person_id, label, created_by, created_at, expires_at, revoked_at FROM share_links WHERE household_id = ? AND revoked_at IS NULL AND expires_at > ?', auth.household.id, now()).map((l) => {
        const a = db.get('SELECT COUNT(*) n, COUNT(DISTINCT ip_hash) places, MAX(at) last FROM share_access WHERE link_id = ?', l.id);
        return { ...map.shareLink(l), opens: a.n, places: a.places, lastOpenedAt: a.last };
      }) : [],
      server: serverHealth(),
    };
  });
  // "Reminders last checked at …": the scheduler's last run, the outside heartbeat and the last backup.
  function serverHealth() {
    const get = (k) => db.get('SELECT value FROM server_state WHERE key = ?', k)?.value;
    const parse = (v) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
    return { lastTickAt: Number(get('last_tick')) || null, heartbeat: ctx.config.heartbeatUrl ? parse(get('last_heartbeat')) || { at: null, ok: null } : null, backup: parse(get('last_backup')), journalCopy: parse(get('journal_copy')) };
  }

  r.get('/api/events', (req, res, { auth }) => {
    requireRole(auth);
    const v = db.get('SELECT version FROM households WHERE id = ?', auth.household.id).version;
    ctx.hub.attach(req, res, { householdId: auth.household.id, sessionId: auth.session.id, version: v });
    return undefined; // streaming
  });

  r.get('/api/history', (req, res, { auth, query }) => {
    requireRole(auth);
    const before = Number(query.before) || now() + 60000;
    const limitDays = Math.min(Number(query.days) || 7, 31);
    const after = before - limitDays * DAY;
    const hid = auth.household.id;
    const personFilter = query.personId ? ' AND person_id = ?' : '';
    const args = query.personId ? [hid, after, before, query.personId] : [hid, after, before];
    const olderArgs = query.personId ? [hid, after, query.personId] : [hid, after];
    return {
      before, after,
      doses: db.all(`SELECT * FROM doses WHERE household_id = ? AND at >= ? AND at < ?${personFilter} ORDER BY at DESC`, ...args).map(map.dose),
      // A removed reading (a mistyped 106°F) is gone from the history; the audit log keeps the removal.
      readings: db.all(`SELECT * FROM readings WHERE household_id = ? AND at >= ? AND at < ? AND deleted_at IS NULL${personFilter} ORDER BY at DESC`, ...args).map(map.reading),
      notes: db.all(`SELECT * FROM notes WHERE household_id = ? AND at >= ? AND at < ? AND deleted_at IS NULL${query.personId ? ' AND (person_id = ? OR person_id IS NULL)' : ''} ORDER BY at DESC`, ...args).map(map.note),
      routineEvents: db.all(`SELECT e.* FROM routine_events e${query.personId ? ' JOIN routines r ON r.id = e.routine_id' : ''} WHERE e.household_id = ? AND e.at >= ? AND e.at < ?${query.personId ? ' AND r.person_id = ?' : ''} ORDER BY e.at DESC`, ...args).map(map.routineEvent),
      stockEvents: db.all('SELECT * FROM stock_events WHERE household_id = ? AND at >= ? AND at < ? ORDER BY at DESC', hid, after, before).map(map.stockEvent),
      // "Show earlier" stays while anything older exists for this filter: readings, notes and care
      // tasks count, not only doses (a week with only notes mustn't end the log).
      hasMore: [
        db.get(`SELECT 1 FROM doses WHERE household_id = ? AND at < ?${personFilter} LIMIT 1`, ...olderArgs),
        db.get(`SELECT 1 FROM readings WHERE household_id = ? AND at < ? AND deleted_at IS NULL${personFilter} LIMIT 1`, ...olderArgs),
        db.get(`SELECT 1 FROM notes WHERE household_id = ? AND at < ? AND deleted_at IS NULL${query.personId ? ' AND (person_id = ? OR person_id IS NULL)' : ''} LIMIT 1`, ...olderArgs),
        db.get(`SELECT 1 FROM routine_events e${query.personId ? ' JOIN routines r ON r.id = e.routine_id' : ''} WHERE e.household_id = ? AND e.at < ? AND e.deleted_at IS NULL${query.personId ? ' AND r.person_id = ?' : ''} LIMIT 1`, ...olderArgs),
      ].some(Boolean),
    };
  });

  r.get('/api/doses/:id/revisions', (req, res, { auth, params }) => {
    requireRole(auth);
    sameHousehold(db, 'doses', params.id, auth.household.id);
    return db.all('SELECT * FROM dose_revisions WHERE dose_id = ? ORDER BY changed_at', params.id).map((x) => ({ id: x.id, changedBy: x.changed_by, changedAt: x.changed_at, before: JSON.parse(x.before), reason: x.reason }));
  });
}
