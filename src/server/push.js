// Web Push delivery with per-device health tracking.

import * as webpush from 'web-push';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const SEND_TIMEOUT_MS = 10000;

// The server posts to whatever address a phone's browser gives it, so only the browsers' real push
// services are allowed (Chrome/Android/Samsung, Apple, Firefox, Edge/Windows). Otherwise a signed-in
// account could make this computer send requests to other machines on the home network.
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/,
  /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)*notify\.windows\.com$/,
];
export function pushEndpointOk(endpoint, extraHosts = []) {
  let u;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
  const host = u.hostname.toLowerCase();
  return PUSH_HOSTS.some((re) => re.test(host)) || extraHosts.includes(host);
}

export function loadVapid(dataDir, subject) {
  const file = join(dataDir, 'vapid.json');
  let keys;
  if (existsSync(file)) keys = JSON.parse(readFileSync(file, 'utf8'));
  else {
    keys = webpush.generateVAPIDKeys();
    writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600 });
  }
  return { ...keys, subject };
}

/**
 * @param db
 * @param vapid {publicKey, privateKey, subject}
 * @param transport optional fake for tests: async (sub, payload, options) => {statusCode}
 */
export function createPusher(db, vapid, transport, { timeoutMs = SEND_TIMEOUT_MS, extraHosts = [] } = {}) {
  const sendFn = transport || ((sub, payload, options) => webpush.sendNotification(sub, payload, options));
  if (!transport) webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);

  async function sendToSub(row, message, ttlSeconds) {
    // Checked again at send time, for subscriptions saved before the check existed.
    if (!pushEndpointOk(row.endpoint, extraHosts)) {
      db.run('DELETE FROM push_subscriptions WHERE id = ?', row.id);
      return { ok: false, gone: true, memberId: row.member_id };
    }
    const sub = { endpoint: row.endpoint, keys: JSON.parse(row.keys) };
    try {
      // A half-open connection (e.g. after the computer wakes from sleep) must not hang the
      // scheduler: give each send 10 seconds, then count it as a temporary failure to retry.
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('push send timed out')), timeoutMs + 2000); });
      try {
        await Promise.race([sendFn(sub, JSON.stringify(message), { TTL: ttlSeconds, urgency: message.urgency || 'high', topic: topicOf(message.tag), timeout: timeoutMs }), timeout]);
      } finally {
        clearTimeout(timer);
      }
      db.run('UPDATE push_subscriptions SET last_ok_at = ?, last_error = NULL WHERE id = ?', Date.now(), row.id);
      return { ok: true };
    } catch (e) {
      const code = e?.statusCode;
      if (code === 404 || code === 410) {
        db.run('DELETE FROM push_subscriptions WHERE id = ?', row.id);
        return { ok: false, gone: true, memberId: row.member_id };
      }
      db.run('UPDATE push_subscriptions SET last_error = ?, last_error_at = ? WHERE id = ?', String(code || e?.message || 'error').slice(0, 200), Date.now(), row.id);
      return { ok: false };
    }
  }

  return {
    publicKey: vapid.publicKey,
    /** Send to every device of the given members. Returns per-member delivery summary. */
    async toMembers(memberIds, message, ttlSeconds = 1800) {
      if (!memberIds.length) return { delivered: [], gone: [], failed: 0, failedMembers: [] };
      const rows = db.all(
        `SELECT p.* FROM push_subscriptions p JOIN sessions s ON s.id = p.session_id
         WHERE s.revoked_at IS NULL AND p.member_id IN (${memberIds.map(() => '?').join(',')})`,
        ...memberIds,
      );
      const results = await Promise.all(rows.map((r) => sendToSub(r, message, ttlSeconds).then((x) => ({ ...x, memberId: r.member_id, subId: r.id }))));
      const delivered = [...new Set(results.filter((r) => r.ok).map((r) => r.memberId))];
      return {
        delivered,
        // Devices that failed for a temporary reason (for retrying just those).
        failedSubs: results.filter((r) => !r.ok && !r.gone).map((r) => r.subId),
        gone: [...new Set(results.filter((r) => r.gone).map((r) => r.memberId))],
        failed: results.filter((r) => !r.ok && !r.gone).length, // temporary failures, worth retrying
        // People none of whose devices got it, at least one for a temporary reason.
        failedMembers: [...new Set(results.filter((r) => !r.ok && !r.gone && !delivered.includes(r.memberId)).map((r) => r.memberId))],
      };
    },
    /**
     * Send to particular devices (still signed in). Returns the ones that failed temporarily, and
     * the people one of whose devices turned out to have expired for good.
     */
    async toSubs(subIds, message, ttlSeconds = 1800) {
      if (!subIds.length) return { failedSubs: [], gone: [] };
      const rows = db.all(`SELECT p.* FROM push_subscriptions p JOIN sessions s ON s.id = p.session_id WHERE s.revoked_at IS NULL AND p.id IN (${subIds.map(() => '?').join(',')})`, ...subIds);
      const results = await Promise.all(rows.map((r) => sendToSub(r, message, ttlSeconds).then((x) => ({ ...x, subId: r.id, memberId: r.member_id }))));
      return {
        failedSubs: results.filter((r) => !r.ok && !r.gone).map((r) => r.subId),
        gone: [...new Set(results.filter((r) => r.gone).map((r) => r.memberId))],
      };
    },
    async toSession(sessionId, message) {
      const rows = db.all('SELECT * FROM push_subscriptions WHERE session_id = ?', sessionId);
      const results = await Promise.all(rows.map((r) => sendToSub(r, message, 600)));
      return { sent: rows.length, ok: results.filter((r) => r.ok).length };
    },
  };
}

// Push "topic" lets a newer message replace an undelivered older one with the same topic (so
// "Done" replaces a waiting "Due now" for the same slot). It is a hash of the whole tag: two
// different slots of one medicine must never share a topic. Max 32 URL-safe characters.
export function topicOf(tag) {
  if (!tag) return undefined;
  return createHash('sha256').update(String(tag)).digest('base64url').slice(0, 32);
}

/** Members whose devices can currently receive push (subscription that worked or is new). */
export function healthyMembers(db, householdId, now = Date.now()) {
  const rows = db.all(
    `SELECT p.member_id, p.last_ok_at, p.last_error_at, p.created_at FROM push_subscriptions p
     JOIN sessions s ON s.id = p.session_id JOIN members m ON m.id = p.member_id
     WHERE m.household_id = ? AND s.revoked_at IS NULL`,
    householdId,
  );
  const ok = new Set();
  for (const r of rows) {
    const lastGood = r.last_ok_at ?? r.created_at;
    if (r.last_error_at == null || r.last_error_at < lastGood) ok.add(r.member_id);
  }
  return ok;
}
