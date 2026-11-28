// Reports, CSV, guest links and the audit log. Registered by ../api.js.

import { newId, sha256, randomToken } from '../db.js';
import { audit } from '../store.js';
import { rateLimit, requireRole } from '../auth.js';
import { isSecure } from '../http.js';
import { partsInZone, formatDate, addDays } from '../../shared/time.js';
import { renderReport, renderCsv, renderPaperLog } from '../reports.js';
import { DAY, str, sameHousehold, changed } from './helpers.js';

export function register(r, ctx) {
  const { db } = ctx;
  const now = () => ctx.now();

  // ---------- reports & sharing ----------
  r.get('/api/export.csv', (req, res, { auth, query }) => {
    requireRole(auth);
    const { csv, filename } = renderCsv(db, auth.household.id, query, now());
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}"`, 'Cache-Control': 'no-store' });
    res.end(csv);
    return undefined;
  });
  r.get('/report', (req, res, { auth, query }) => {
    requireRole(auth);
    if (query.paper === '1') return htmlResponse(res, renderPaperLog(db, auth.household.id, query, now()));
    return htmlResponse(res, renderReport(db, auth.household.id, query, now(), { viewer: auth.member.name }));
  });
  r.post('/api/share-links', (req, res, { auth, body }) => {
    requireRole(auth, 'admin');
    sameHousehold(db, 'people', body.personId, auth.household.id);
    const days = Math.min(Math.max(Number(body.days) || 7, 1), 30);
    const token = randomToken(24);
    const id = newId();
    const link = { id, household_id: auth.household.id, person_id: body.personId, token_hash: sha256(token), label: str(body.label, 60), created_by: auth.member.id, created_at: now(), expires_at: now() + days * DAY, days };
    // The report is saved as it is now; the guest always gets this copy.
    link.snapshot = guestReport(link);
    db.insert('share_links', link);
    audit(db, auth.household.id, auth.member.id, 'share.create', id, { days }, now());
    changed(ctx, auth.household.id);
    // Without PUBLIC_URL, the link uses the address the admin is using, https when they are.
    const base = ctx.config.publicUrl || `${isSecure(req, ctx.config.trustProxy) ? 'https' : 'http'}://${req.headers.host}`;
    return { id, url: `${base}/share/${token}`, expiresAt: now() + days * DAY, publicUrlSet: !!ctx.config.publicUrl };
  });
  r.post('/api/share-links/:id/revoke', (req, res, { auth, params }) => {
    requireRole(auth, 'admin');
    sameHousehold(db, 'share_links', params.id, auth.household.id);
    db.revoked?.('share', params.id); // journal first: if it can't be written, nothing changes
    db.run('UPDATE share_links SET revoked_at = ? WHERE id = ?', now(), params.id);
    audit(db, auth.household.id, auth.member.id, 'share.revoke', params.id, {}, now());
    changed(ctx, auth.household.id);
    return { ok: true };
  });
  r.get('/share/:token', (req, res, { params, query }) => {
    rateLimit(db, `share:${ctx.ip(req)}`, 60, 3600000, now());
    const link = db.get('SELECT * FROM share_links WHERE token_hash = ?', sha256(params.token));
    if (!link || link.revoked_at || link.expires_at <= now()) {
      return htmlResponse(res, '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Link expired</title><p style="font-family:system-ui;padding:24px">This report link has expired or was turned off. Ask the family for a new one.</p>', 410);
    }
    // Access log so the family can see when (and roughly from how many places) a link was opened.
    db.insert('share_access', { id: newId(), link_id: link.id, household_id: link.household_id, at: now(), ip_hash: sha256(`${link.household_id}:${ctx.ip(req)}`).slice(0, 16), agent: String(req.headers['user-agent'] || '').slice(0, 120) });
    // The copy saved when the link was made (links from before v5 are rendered with the same limits).
    return htmlResponse(res, link.snapshot || guestReport(link));
  });

  /**
   * The guest's report: this person, the N days up to the moment the link was made, records up to
   * that moment. Dates or episodes in the address are ignored.
   */
  function guestReport(link) {
    const tz = db.get('SELECT tz FROM households WHERE id = ?', link.household_id).tz;
    const madeOn = partsInZone(link.created_at, tz);
    const scope = { personId: link.person_id, from: formatDate(addDays(madeOn, -((link.days || 7) - 1))), to: formatDate(madeOn), until: link.created_at };
    return renderReport(db, link.household_id, scope, link.created_at, { guest: true, expiresAt: link.expires_at });
  }

  r.get('/api/audit', (req, res, { auth, query }) => {
    requireRole(auth, 'admin');
    const before = Number(query.before) || now() + 1;
    return db.all('SELECT * FROM audit_log WHERE household_id = ? AND at < ? ORDER BY at DESC LIMIT 200', auth.household.id, before).map((a) => ({ id: a.id, memberId: a.member_id, at: a.at, action: a.action, target: a.target, detail: JSON.parse(a.detail) }));
  });
}

function htmlResponse(res, html, status = 200) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
  });
  res.end(html);
  return undefined;
}
