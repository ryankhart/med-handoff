// Builds the HTTP handler and background jobs. server.js starts it; tests build it in memory.

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb } from './db.js';
import { createRouter, readJson, send, serveStatic, shellStamp, HttpError, clientIp } from './http.js';
import { resolveAuth, ensureSetupCode } from './auth.js';
import { registerApi } from './api.js';
import { createHub } from './sse.js';
import { createPusher, loadVapid } from './push.js';
import { createScheduler } from './scheduler.js';
import { createBackups } from './backup.js';
import { createRevocationLog } from './revocations.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');

export function createApp(config, { pushTransport, clock } = {}) {
  const log = config.log || ((m) => console.log(`${new Date().toISOString()} ${m}`));
  const db = openDb(config.dbFile || join(config.dataDir, 'med-handoff.sqlite'));
  const recordRevocation = createRevocationLog(config.dataDir, log); // survives restoring an older backup
  // Each revocation is also copied to the backup copy folder at once (not just hourly), so a dead
  // disk loses none of them.
  db.revoked = (...args) => { recordRevocation(...args); backups?.copyJournal(); };
  const vapid = config.vapid || loadVapid(config.dataDir, config.vapidSubject);
  const pusher = createPusher(db, vapid, pushTransport, { extraHosts: config.pushHostsExtra || [] });
  const hub = createHub();
  const now = clock || (() => Date.now());
  const ctx = { db, hub, pusher, config, log, now, ip: (req) => clientIp(req, config.trustProxy) };
  const router = createRouter();
  registerApi(router, ctx);
  const scheduler = createScheduler({ db, pusher, hub, log, heartbeatUrl: config.heartbeatUrl || null, fetchFn: config.fetchFn, clock: now });
  const backups = config.dataDir && !config.noBackups ? createBackups({ db, dir: join(config.dataDir, 'backups'), dataDir: config.dataDir, copyDir: config.backupCopyDir || null, passphrase: config.backupPassphrase || null, log }) : null;

  const mounts = [
    ['/vendor/htm/', join(root, 'node_modules', 'htm', 'preact')],
    ['/shared/', join(root, 'src', 'shared')],
    ['/', join(root, 'public')],
  ];

  // Worked out once per start (a release restarts the server).
  let stamp = null;
  const statics = () => ({ stamp: (stamp ??= shellStamp(mounts.map((m) => m[1]))) });

  let warnedProxy = false;
  // Whatever a request does, the server (and with it every reminder) keeps running: a request that
  // fails outside the normal error handling gets a 500 and a log line, never an unhandled rejection.
  function handle(req, res) {
    return handleRequest(req, res).catch((e) => {
      log(`error outside a request handler: ${redactPath(String(e?.stack || e?.message || e))}`);
      try {
        if (!res.headersSent) send(res, 500, { error: 'Something went wrong on the server' });
        else res.end();
      } catch { /* the connection is gone */ }
    });
  }
  async function handleRequest(req, res) {
    // Behind a tunnel or proxy without TRUST_PROXY, every visitor shares one address and one rate limit.
    if (!config.trustProxy && !warnedProxy && req.headers['x-forwarded-for']) {
      warnedProxy = true;
      log('warning: requests arrive through a proxy or tunnel (X-Forwarded-For) but TRUST_PROXY is off, so all visitors share one rate limit. Set TRUST_PROXY=1.');
    }
    // A malformed target ("//[") is the client's mistake: 400, not a crash.
    let url;
    try {
      url = new URL(req.url, 'http://x');
    } catch {
      send(res, 400, { error: 'Bad request' });
      return;
    }
    const path = url.pathname;
    try {
      const isApi = path.startsWith('/api/') || path === '/report' || path.startsWith('/share/');
      if (!isApi) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
        if (await serveStatic(req, res, mounts, statics())) return;
        // Single-page app: unknown paths get the shell.
        if (!path.includes('.') && (await serveStatic(Object.assign(Object.create(req), { url: '/index.html' }), res, mounts, statics()))) return;
        throw new HttpError(404, 'Not found');
      }
      const m = router.match(req.method, path);
      if (!m) throw new HttpError(404, 'Not found');
      const mutating = req.method !== 'GET' && req.method !== 'HEAD';
      // CSRF: state-changing requests must carry our header (cross-site forms can't set it).
      if (mutating && req.headers['x-med-handoff'] !== '1') throw new HttpError(403, 'Missing request header');
      let auth = null;
      try {
        auth = resolveAuth(db, req, now());
      } catch (e) {
        if (path === '/api/config' || path.startsWith('/share/') || path === '/api/signout') auth = null;
        else if (e instanceof HttpError && ['/api/join', '/api/recover', '/api/setup'].includes(path)) auth = null;
        else throw e;
      }
      const body = mutating ? await readJson(req) : {};
      const query = Object.fromEntries(url.searchParams);
      const out = await m.handler(req, res, { params: m.params, query, body, auth });
      if (out !== undefined && !res.headersSent) send(res, 200, out);
    } catch (e) {
      if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
      if (e instanceof HttpError) {
        send(res, e.status, { error: e.message, ...e.extra });
      } else {
        // Never the link's secret: a /share/<token> path is a working report credential.
        log(`error ${req.method} ${redactPath(path)}: ${redactPath(e.stack || e.message)}`);
        send(res, 500, { error: 'Something went wrong on the server' });
      }
    }
  }

  return {
    handle, db, hub, pusher, scheduler, ctx,
    setupCode: () => ensureSetupCode(db, config.dataDir, config.allowMoreHouseholds),
    start() {
      scheduler.start(config.tickMs ?? 20000);
      backups?.start();
    },
    stop() {
      scheduler.stop();
      backups?.stop();
      hub.close();
      db.close();
    },
  };
}

/** A path (or text holding one) with share-link and invite tokens replaced, safe to write to the log. */
export function redactPath(text) {
  return String(text).replace(/\/(share|join|invite)\/[^/\s?#]+/g, '/$1/[token]');
}
