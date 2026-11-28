// Passwordless access: setup code -> first admin; invite codes -> pending members an admin
// approves; recovery codes -> admin access on a new phone. Sessions are long-lived cookies.

import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { newId, sha256, randomToken, humanCode, normalizeCode } from './db.js';
import { HttpError, parseCookies } from './http.js';
import { map, audit } from './store.js';
import { isValidTimeZone } from '../shared/time.js';

export const SESSION_COOKIE = 'mh_session';
// Over https the cookie gets the __Host- prefix: the browser then refuses to let anything else on
// the same host name (another port or subdomain) set or overwrite it.
export const SECURE_SESSION_COOKIE = '__Host-mh_session';
export const SESSION_MAX_AGE = 400 * 86400; // seconds

export const MEMBER_COLORS = ['#2563eb', '#db2777', '#059669', '#d97706', '#7c3aed', '#0891b2', '#dc2626', '#4d7c0f'];
export const PERSON_COLORS = ['#0f766e', '#9333ea', '#c2410c', '#1d4ed8', '#be185d', '#15803d'];

export function setupCodeFile(dataDir) {
  return join(dataDir, 'setup-code.txt');
}

/** Ensure a setup code exists while setup is open; returns it (or null if closed). */
export function ensureSetupCode(db, dataDir, allowMore) {
  const count = db.get('SELECT COUNT(*) n FROM households').n;
  const file = setupCodeFile(dataDir);
  if (count > 0 && !allowMore) {
    if (existsSync(file)) unlinkSync(file);
    return null;
  }
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  const code = humanCode(12);
  writeFileSync(file, code + '\n', { mode: 0o600 });
  return code;
}

export function rateLimit(db, key, max, windowMs, now = Date.now()) {
  const row = db.get('SELECT * FROM rate_limits WHERE key = ?', key);
  if (!row || row.reset_at <= now) {
    db.run('INSERT OR REPLACE INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)', key, now + windowMs);
    return;
  }
  if (row.count >= max) throw new HttpError(429, 'Too many attempts. Wait a while and try again.');
  db.run('UPDATE rate_limits SET count = count + 1 WHERE key = ?', key);
}

function cleanName(s, max = 60) {
  const v = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (!v) throw new HttpError(400, 'Name is required');
  return v.slice(0, max);
}

export function createSession(db, memberId, deviceName, now = Date.now()) {
  const token = randomToken();
  const id = newId();
  db.insert('sessions', {
    id, token_hash: sha256(token), member_id: memberId, device_name: String(deviceName || 'Phone').slice(0, 60),
    created_at: now, last_seen_at: now,
  });
  return { id, token };
}

/** Resolve the caller. Returns null when there is no cookie. Throws 401 {wipe} for revoked. */
export function resolveAuth(db, req, now = Date.now()) {
  const jar = parseCookies(req);
  const token = jar[SECURE_SESSION_COOKIE] || jar[SESSION_COOKIE];
  if (!token) return null;
  const session = db.get('SELECT * FROM sessions WHERE token_hash = ?', sha256(token));
  if (!session) throw new HttpError(401, 'Signed out', { wipe: true });
  if (session.revoked_at) throw new HttpError(401, 'This device was removed from the household', { wipe: true });
  const memberRow = db.get('SELECT * FROM members WHERE id = ?', session.member_id);
  if (!memberRow || memberRow.status === 'removed') throw new HttpError(401, 'You were removed from the household', { wipe: true });
  const household = map.household(db.get('SELECT * FROM households WHERE id = ?', memberRow.household_id));
  // Track last seen and the phone's clock skew (X-Device-Time header).
  const deviceTime = Number(req.headers['x-device-time']);
  const skew = Number.isFinite(deviceTime) && deviceTime > 0 ? deviceTime - now : null;
  if (now - session.last_seen_at > 60000 || (skew != null && Math.abs((session.clock_skew_ms ?? 0) - skew) > 30000)) {
    db.run('UPDATE sessions SET last_seen_at = ?, clock_skew_ms = ? WHERE id = ?', now, skew, session.id);
  }
  return { session: { id: session.id, deviceName: session.device_name, createdAt: session.created_at, clockSkewMs: skew }, member: map.member(memberRow), household };
}

export function setupHousehold(db, { setupCode, householdName, tz, yourName, deviceName, personName }, expectedCode, now = Date.now()) {
  if (!expectedCode) throw new HttpError(403, 'Setup is closed on this server. Ask your household admin for an invite.');
  if (normalizeCode(setupCode) !== normalizeCode(expectedCode)) throw new HttpError(403, 'Setup code is not right');
  if (!isValidTimeZone(tz)) throw new HttpError(400, 'Unknown time zone');
  return db.tx(() => {
    const householdId = newId();
    db.insert('households', { id: householdId, name: cleanName(householdName || 'Our household'), tz, settings: {}, created_at: now });
    const memberId = newId();
    db.insert('members', { id: memberId, household_id: householdId, name: cleanName(yourName), role: 'admin', status: 'active', color: MEMBER_COLORS[0], always_notify: 1, created_at: now });
    if (personName) {
      db.insert('people', { id: newId(), household_id: householdId, name: cleanName(personName), color: PERSON_COLORS[0], created_at: now });
    }
    const recovery = issueRecoveryCode(db, householdId, memberId, now);
    const session = createSession(db, memberId, deviceName, now);
    audit(db, householdId, memberId, 'household.create', householdId, {}, now);
    return { householdId, memberId, session, recoveryCode: recovery };
  });
}

export function issueRecoveryCode(db, householdId, memberId, now = Date.now()) {
  // Journal the old codes first, so restoring an older backup can't bring a replaced code back.
  for (const old of db.all('SELECT id FROM recovery_codes WHERE member_id = ? AND used_at IS NULL', memberId)) db.revoked?.('recovery', old.id);
  db.run('DELETE FROM recovery_codes WHERE member_id = ?', memberId);
  const code = humanCode(16);
  db.insert('recovery_codes', { id: newId(), household_id: householdId, member_id: memberId, code_hash: sha256(normalizeCode(code)), created_at: now });
  return code;
}

export function createInvite(db, auth, { role = 'caregiver', memberId = null, hours = 24 }, now = Date.now()) {
  if (!['admin', 'caregiver', 'viewer'].includes(role)) throw new HttpError(400, 'Unknown role');
  const h = Math.min(Math.max(Number(hours) || 24, 1), 24 * 7);
  if (memberId) {
    const m = db.get("SELECT * FROM members WHERE id = ? AND household_id = ? AND status = 'active'", memberId, auth.household.id);
    if (!m) throw new HttpError(404, 'Member not found');
    role = m.role;
  }
  const code = humanCode(8);
  const id = newId();
  db.insert('invites', {
    id, household_id: auth.household.id, code_hash: sha256(normalizeCode(code)), role, member_id: memberId,
    created_by: auth.member.id, created_at: now, expires_at: now + h * 3600000,
  });
  audit(db, auth.household.id, auth.member.id, 'invite.create', id, { role, forMember: memberId }, now);
  return { id, code, role, memberId, expiresAt: now + h * 3600000 };
}

export function redeemInvite(db, { code, name, deviceName }, now = Date.now()) {
  const invite = db.get('SELECT * FROM invites WHERE code_hash = ?', sha256(normalizeCode(code)));
  if (!invite || invite.revoked_at) throw new HttpError(404, 'That invite code was not found');
  if (invite.used_at) throw new HttpError(410, 'That invite was already used. Ask for a new one.');
  if (invite.expires_at <= now) throw new HttpError(410, 'That invite has expired. Ask for a new one.');
  return db.tx(() => {
    let memberId = invite.member_id;
    let pending = false;
    if (memberId) {
      const m = db.get("SELECT * FROM members WHERE id = ? AND status = 'active'", memberId);
      if (!m) throw new HttpError(410, 'That invite is no longer valid');
    } else {
      memberId = newId();
      const used = db.all('SELECT color FROM members WHERE household_id = ?', invite.household_id).map((r) => r.color);
      const color = MEMBER_COLORS.find((c) => !used.includes(c)) || MEMBER_COLORS[used.length % MEMBER_COLORS.length];
      db.insert('members', { id: memberId, household_id: invite.household_id, name: cleanName(name), role: invite.role, status: 'pending', color, created_at: now });
      pending = true;
    }
    db.run('UPDATE invites SET used_at = ?, used_by = ? WHERE id = ?', now, memberId, invite.id);
    db.revoked?.('invite', invite.id);
    const session = createSession(db, memberId, deviceName, now);
    audit(db, invite.household_id, memberId, pending ? 'member.request' : 'device.add', memberId, { invite: invite.id }, now);
    return { householdId: invite.household_id, memberId, session, pending };
  });
}

export function redeemRecovery(db, { code, deviceName }, now = Date.now()) {
  const row = db.get('SELECT * FROM recovery_codes WHERE code_hash = ?', sha256(normalizeCode(code)));
  if (!row || row.used_at) throw new HttpError(404, 'Recovery code not recognised');
  const m = db.get("SELECT * FROM members WHERE id = ? AND status = 'active' AND role = 'admin'", row.member_id);
  if (!m) throw new HttpError(404, 'Recovery code not recognised');
  return db.tx(() => {
    db.run('UPDATE recovery_codes SET used_at = ? WHERE id = ?', now, row.id);
    db.revoked?.('recovery', row.id);
    const session = createSession(db, m.id, deviceName, now);
    const next = issueRecoveryCode(db, row.household_id, m.id, now);
    audit(db, row.household_id, m.id, 'recovery.use', m.id, {}, now);
    return { householdId: row.household_id, memberId: m.id, session, recoveryCode: next };
  });
}

export function requireRole(auth, ...roles) {
  if (!auth) throw new HttpError(401, 'Sign in first');
  if (auth.member.status !== 'active') throw new HttpError(403, 'Waiting for an admin to approve you');
  if (roles.length && !roles.includes(auth.member.role)) {
    throw new HttpError(403, roles.includes('caregiver') ? 'Viewers can look but not record' : 'Only a household admin can do that');
  }
  return auth;
}
