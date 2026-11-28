// Members, devices, invites and household settings. Registered by ../api.js.

import QRCode from 'qrcode';
import { HttpError, isSecure } from '../http.js';
import { audit, bumpVersion } from '../store.js';
import { rateLimit, createInvite, issueRecoveryCode, requireRole } from '../auth.js';
import { isValidTimeZone } from '../../shared/time.js';
import { DEFAULT_SETTINGS } from '../../shared/engine.js';
import { str, sameHousehold, changed } from './helpers.js';

export function register(r, ctx) {
  const { db } = ctx;
  const now = () => ctx.now();

  // ---------- members & devices ----------
  r.post('/api/invites', async (req, res, { auth, body }) => {
    requireRole(auth, 'admin');
    const inv = createInvite(db, auth, body, now());
    // Without PUBLIC_URL, the link uses the address the admin is using, https when they are.
    const url = `${ctx.config.publicUrl || `${isSecure(req, ctx.config.trustProxy) ? 'https' : 'http'}://${req.headers.host}`}/#join=${encodeURIComponent(inv.code)}`;
    const qrSvg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    changed(ctx, auth.household.id);
    return { ...inv, url, qrSvg };
  });
  // A one-hour code to sign in on another app or phone as yourself. On iPhone the Home Screen
  // app keeps its own storage, so someone who joined in Safari needs this to move across.
  r.post('/api/me/device-code', (req, res, { auth }) => {
    requireRole(auth);
    rateLimit(db, `devcode:${auth.member.id}`, 5, 3600000, now());
    const inv = createInvite(db, auth, { memberId: auth.member.id, hours: 1 }, now());
    return { code: inv.code, expiresAt: inv.expiresAt };
  });
  r.delete('/api/invites/:id', (req, res, { auth, params }) => {
    requireRole(auth, 'admin');
    sameHousehold(db, 'invites', params.id, auth.household.id);
    db.revoked?.('invite', params.id); // journal first: if it can't be written, nothing changes
    db.run('UPDATE invites SET revoked_at = ? WHERE id = ?', now(), params.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });
  r.post('/api/members/:id/approve', (req, res, { auth, params }) => {
    requireRole(auth, 'admin');
    const m = sameHousehold(db, 'members', params.id, auth.household.id);
    if (m.status !== 'pending') throw new HttpError(400, 'Not waiting for approval');
    db.run("UPDATE members SET status = 'active' WHERE id = ?", m.id);
    audit(db, auth.household.id, auth.member.id, 'member.approve', m.id, {}, now());
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });
  r.post('/api/members/:id/reject', (req, res, { auth, params }) => {
    requireRole(auth, 'admin');
    const m = sameHousehold(db, 'members', params.id, auth.household.id);
    if (m.status !== 'pending') throw new HttpError(400, 'Not waiting for approval');
    removeMember(m.id, auth);
    return { ok: true };
  });
  function removeMember(memberId, auth) {
    db.tx(() => {
      db.run("UPDATE members SET status = 'removed' WHERE id = ?", memberId);
      db.revoked?.('member', memberId);
      for (const s of db.all('SELECT id FROM sessions WHERE member_id = ? AND revoked_at IS NULL', memberId)) revokeSession(s.id);
      db.run('UPDATE shifts SET ended_at = ? WHERE member_id = ? AND ended_at IS NULL', now(), memberId);
      audit(db, auth.household.id, auth.member.id, 'member.remove', memberId, {}, now());
      bumpVersion(db, auth.household.id);
    });
    changed(ctx, auth.household.id);
  }
  function revokeSession(sessionId) {
    db.revoked?.('session', sessionId); // journal first: if it can't be written, nothing changes
    db.run('UPDATE sessions SET revoked_at = ? WHERE id = ?', now(), sessionId);
    db.run('DELETE FROM push_subscriptions WHERE session_id = ?', sessionId);
    ctx.hub.dropSession(sessionId);
  }
  r.patch('/api/members/:id', (req, res, { auth, params, body }) => {
    const self = auth && params.id === auth.member.id;
    requireRole(auth, ...(self ? [] : ['admin']));
    const m = sameHousehold(db, 'members', params.id, auth.household.id);
    const u = {};
    if (body.name !== undefined) u.name = str(body.name, 60) || m.name;
    if (body.alwaysNotify !== undefined) u.always_notify = body.alwaysNotify ? 1 : 0;
    if (body.digest !== undefined) u.digest = body.digest ? 1 : 0;
    if (body.escalation !== undefined) {
      if (!['first', 'second', 'none'].includes(body.escalation)) throw new HttpError(400, 'Unknown escalation setting');
      u.escalation = body.escalation;
    }
    if (body.role !== undefined) {
      requireRole(auth, 'admin');
      if (!['admin', 'caregiver', 'viewer'].includes(body.role)) throw new HttpError(400, 'Unknown role');
      if (m.role === 'admin' && body.role !== 'admin') {
        const admins = db.get("SELECT COUNT(*) n FROM members WHERE household_id = ? AND role = 'admin' AND status = 'active'", auth.household.id).n;
        if (admins <= 1) throw new HttpError(400, 'The household needs at least one admin');
      }
      u.role = body.role;
    }
    if (body.status === 'removed') {
      requireRole(auth, 'admin');
      if (m.role === 'admin') {
        const admins = db.get("SELECT COUNT(*) n FROM members WHERE household_id = ? AND role = 'admin' AND status = 'active'", auth.household.id).n;
        if (admins <= 1) throw new HttpError(400, 'The household needs at least one admin');
      }
      removeMember(m.id, auth);
      return { ok: true };
    }
    if (u.role && u.role !== m.role) db.revoked?.('role', m.id, { role: u.role }); // journal first
    db.update('members', m.id, u);
    audit(db, auth.household.id, auth.member.id, 'member.update', m.id, Object.keys(u), now());
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });
  r.delete('/api/sessions/:id', (req, res, { auth, params }) => {
    requireRole(auth);
    const s = db.get('SELECT s.* FROM sessions s JOIN members m ON m.id = s.member_id WHERE s.id = ? AND m.household_id = ?', params.id, auth.household.id);
    if (!s) throw new HttpError(404, 'Device not found');
    if (s.member_id !== auth.member.id) requireRole(auth, 'admin');
    revokeSession(s.id);
    audit(db, auth.household.id, auth.member.id, 'device.revoke', s.id, {}, now());
    changed(ctx, auth.household.id);
    return { ok: true };
  });
  r.post('/api/recovery-code', (req, res, { auth }) => {
    requireRole(auth, 'admin');
    const code = issueRecoveryCode(db, auth.household.id, auth.member.id, now());
    audit(db, auth.household.id, auth.member.id, 'recovery.reissue', auth.member.id, {}, now());
    return { recoveryCode: code };
  });

  // ---------- household ----------
  r.patch('/api/household', (req, res, { auth, body }) => {
    requireRole(auth, 'admin');
    const u = {};
    if (body.name !== undefined) u.name = str(body.name, 80) || auth.household.name;
    if (body.tz !== undefined) {
      if (!isValidTimeZone(body.tz)) throw new HttpError(400, 'Unknown time zone');
      u.tz = body.tz;
    }
    if (body.settings) {
      const s = { ...auth.household.settings };
      const ints = { dueEarlyMin: [0, 240], overdueAfterMin: [5, 240], missedAfterMin: [15, 1440], recentGapMin: [15, 720], claimMinutes: [2, 60], shiftMaxHours: [2, 48], backdateHours: [1, 72] };
      for (const [k, [lo, hi]] of Object.entries(ints)) {
        if (body.settings[k] === undefined) continue;
        const v = Number(body.settings[k]);
        if (!Number.isInteger(v) || v < lo || v > hi) throw new HttpError(400, `${k} must be between ${lo} and ${hi}`);
        s[k] = v;
      }
      if (body.settings.lockScreen !== undefined) {
        if (!['full', 'person', 'none'].includes(body.settings.lockScreen)) throw new HttpError(400, 'Unknown lock-screen setting');
        s.lockScreen = body.settings.lockScreen;
      }
      if (body.settings.digestTime !== undefined) {
        if (body.settings.digestTime !== '' && !/^\d{2}:\d{2}$/.test(body.settings.digestTime)) throw new HttpError(400, 'Digest time must look like 09:00');
        s.digestTime = body.settings.digestTime;
      }
      if ((s.missedAfterMin ?? DEFAULT_SETTINGS.missedAfterMin) <= (s.overdueAfterMin ?? DEFAULT_SETTINGS.overdueAfterMin)) throw new HttpError(400, 'Missed must come after overdue');
      u.settings = s;
    }
    db.update('households', auth.household.id, u);
    audit(db, auth.household.id, auth.member.id, 'household.update', auth.household.id, Object.keys(u), now());
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });
  r.post('/api/household/resume-reminders', (req, res, { auth }) => {
    requireRole(auth, 'admin');
    db.run('UPDATE households SET reminders_paused_reason = NULL WHERE id = ?', auth.household.id);
    // Don't send a downtime summary for what came due while paused (this household only: the
    // server-wide last tick still tells other households about real downtime).
    db.run('INSERT OR REPLACE INTO server_state (key, value) VALUES (?, ?)', `resumed:${auth.household.id}`, String(now()));
    audit(db, auth.household.id, auth.member.id, 'reminders.resume', auth.household.id, {}, now());
    bumpVersion(db, auth.household.id);
    changed(ctx, auth.household.id);
    return { ok: true };
  });
}
