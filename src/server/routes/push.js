// Push subscriptions and the test notification. Registered by ../api.js.

import { newId } from '../db.js';
import { HttpError } from '../http.js';
import { requireRole } from '../auth.js';
import { fmtClock } from '../../shared/engine.js';
import { changed } from './helpers.js';
import { pushEndpointOk } from '../push.js';

export function register(r, ctx) {
  const { db } = ctx;
  const now = () => ctx.now();

  // ---------- push ----------
  r.post('/api/push/subscribe', (req, res, { auth, body }) => {
    requireRole(auth);
    const s = body.subscription;
    if (!s?.endpoint || !s.keys?.p256dh || !s.keys?.auth) throw new HttpError(400, 'Bad subscription');
    if (!pushEndpointOk(s.endpoint, ctx.config.pushHostsExtra || [])) throw new HttpError(400, 'This browser’s notification service isn’t supported. Try Chrome, Safari, Firefox or Edge.');
    // The same phone registering again (each time the app opens) keeps its id, so a "done" message
    // still waiting to reach it isn't lost.
    const same = db.get('SELECT id FROM push_subscriptions WHERE endpoint = ? AND member_id = ?', s.endpoint, auth.member.id);
    if (same) {
      db.run('UPDATE push_subscriptions SET session_id = ?, keys = ? WHERE id = ?', auth.session.id, JSON.stringify({ p256dh: s.keys.p256dh, auth: s.keys.auth }), same.id);
    } else {
      db.run('DELETE FROM push_subscriptions WHERE endpoint = ?', s.endpoint);
      db.insert('push_subscriptions', { id: newId(), session_id: auth.session.id, member_id: auth.member.id, endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, created_at: now() });
    }
    changed(ctx, auth.household.id);
    return { ok: true };
  });
  r.post('/api/push/unsubscribe', (req, res, { auth, body }) => {
    requireRole(auth);
    db.run('DELETE FROM push_subscriptions WHERE session_id = ? AND (endpoint = ? OR ? IS NULL)', auth.session.id, body.endpoint ?? null, body.endpoint ?? null);
    changed(ctx, auth.household.id);
    return { ok: true };
  });
  r.post('/api/push/test', async (req, res, { auth, body }) => {
    requireRole(auth);
    let sessionId = auth.session.id;
    if (body.sessionId && body.sessionId !== sessionId) {
      requireRole(auth, 'admin');
      const s = db.get('SELECT s.id FROM sessions s JOIN members m ON m.id = s.member_id WHERE s.id = ? AND m.household_id = ?', body.sessionId, auth.household.id);
      if (!s) throw new HttpError(404, 'Device not found');
      sessionId = s.id;
    }
    const out = await ctx.pusher.toSession(sessionId, { type: 'test', tag: `test:${sessionId}`, title: 'Test notification', body: `Notifications work on this device (${fmtClock(now(), auth.household.tz)}).`, url: '/#settings' });
    changed(ctx, auth.household.id);
    if (!out.sent) throw new HttpError(400, 'Notifications are not turned on for that device');
    if (!out.ok) throw new HttpError(502, 'The push service refused the test. Turn notifications off and on for that device, then try again.');
    return out;
  });
}
