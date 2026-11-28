// Minimal HTTP plumbing: routing, JSON bodies, cookies, security headers, static files.

import { readFile, stat } from 'node:fs/promises';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { extname, join, normalize, sep } from 'node:path';

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function createRouter() {
  const routes = [];
  const add = (method, pattern, handler) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    routes.push({ method, re, keys, handler });
  };
  return {
    get: (p, h) => add('GET', p, h),
    post: (p, h) => add('POST', p, h),
    put: (p, h) => add('PUT', p, h),
    patch: (p, h) => add('PATCH', p, h),
    delete: (p, h) => add('DELETE', p, h),
    match(method, path) {
      for (const r of routes) {
        if (r.method !== method) continue;
        const m = r.re.exec(path);
        if (m) {
          const params = {};
          try {
            r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
          } catch {
            throw new HttpError(400, 'Bad address');
          }
          return { handler: r.handler, params };
        }
      }
      return null;
    },
  };
}

export async function readJson(req, limit = 256 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'Request too large');
    chunks.push(c);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

export function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    // One malformed cookie (from anything else on this host name) must not break every request.
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* skip it */ }
  }
  return out;
}

export function cookie(name, value, { maxAge, secure, httpOnly = true, path = '/' } = {}) {
  let c = `${name}=${encodeURIComponent(value)}; Path=${path}; SameSite=Lax`;
  if (httpOnly) c += '; HttpOnly';
  if (secure) c += '; Secure';
  if (maxAge != null) c += `; Max-Age=${maxAge}`;
  return c;
}

export const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; manifest-src 'self'; worker-src 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

export function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const isStr = typeof body === 'string';
  const payload = isBuf || isStr ? body : JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': isBuf || isStr ? headers['Content-Type'] || 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
};

/**
 * A fingerprint of every file the app is served from. It is written into sw.js as its cache name,
 * so each release installs a new service worker that fetches the whole app shell at once: a phone
 * never runs one new module with an old one beside it.
 */
export function shellStamp(roots) {
  const h = createHash('sha256');
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const f = join(dir, name);
      const st = statSync(f);
      if (st.isDirectory()) walk(f);
      else h.update(`${f.slice(dir.length)}|`).update(readFileSync(f));
    }
  };
  for (const r of roots) walk(r);
  return h.digest('hex').slice(0, 12);
}

/** Serve a file from one of the mounted roots; returns false if not found. */
export async function serveStatic(req, res, mounts, { stamp = null } = {}) {
  const url = new URL(req.url, 'http://x');
  let path;
  try { path = decodeURIComponent(url.pathname); } catch { return false; }
  for (const [prefix, root] of mounts) {
    if (!path.startsWith(prefix)) continue;
    let rel = path.slice(prefix.length) || 'index.html';
    const full = normalize(join(root, rel));
    if (!full.startsWith(normalize(root + sep)) && full !== normalize(root)) return false;
    try {
      const st = await stat(full);
      if (!st.isFile()) continue;
      let data = await readFile(full);
      if (stamp && full.endsWith(`${sep}sw.js`)) data = Buffer.from(data.toString('utf8').replace(/const VERSION = '[^']*';/, `const VERSION = 'mh-shell-${stamp}';`));
      const type = TYPES[extname(full)] || 'application/octet-stream';
      const noCache = full.endsWith('sw.js') || full.endsWith('.html') || full.endsWith('.webmanifest');
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': type,
        'Cache-Control': noCache ? 'no-cache' : 'public, max-age=300',
        ...(full.endsWith('sw.js') ? { 'Service-Worker-Allowed': '/' } : {}),
      });
      res.end(req.method === 'HEAD' ? undefined : data);
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * The caller's address. Behind N trusted proxies, each appends the address it saw to
 * X-Forwarded-For, so the real client is the Nth entry from the right. Entries further left were
 * written by the client itself and can't be trusted (that would let anyone dodge rate limits).
 */
export function clientIp(req, trustProxy) {
  const hops = trustProxy === true ? 1 : Number(trustProxy) || 0;
  if (hops > 0) {
    const list = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (list.length) return list[Math.max(0, list.length - hops)];
  }
  return req.socket.remoteAddress || 'unknown';
}

export function isSecure(req, trustProxy) {
  if (req.socket.encrypted) return true;
  return trustProxy && String(req.headers['x-forwarded-proto'] || '').startsWith('https');
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
