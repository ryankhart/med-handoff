// Service worker: caches only the app shell (never health data), shows push notifications,
// handles notification taps and the Snooze action.

const VERSION = 'mh-shell-v5';
const SHELL = [
  '/', '/index.html', '/styles.css', '/boot.js', '/app.js', '/manifest.webmanifest',
  '/lib/api.js', '/lib/store.js', '/lib/ui.js', '/lib/push.js', '/lib/bedside-alarm.js',
  '/views/today.js', '/views/give.js', '/views/shift.js', '/views/readings.js', '/views/meds.js', '/views/log.js', '/views/more.js', '/views/onboarding.js', '/views/bedside.js',
  '/shared/engine.js', '/shared/schedule.js', '/shared/as-needed.js', '/shared/time.js', '/shared/units.js',
  '/vendor/htm/standalone.module.js', '/icons/icon.svg', '/icons/icon-192.png', '/icons/badge-72.png', '/icons/apple-touch-icon.png',
];

// The server writes a fingerprint of the app's files into VERSION, so every release is a new worker.
// It fetches the whole shell fresh (bypassing the HTTP cache) before it takes over; if that fails on
// a weak signal, the old worker and its complete old shell stay in charge.
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL.map((p) => new Request(p, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
// Whether the server is still on this worker's release (its sw.js carries the same fingerprint).
async function sameRelease() {
  const res = await fetch(new Request('/sw.js', { cache: 'reload' }));
  return res.ok && (await res.text()).includes(`'${VERSION}'`);
}
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // Never cache API, reports or share links.
  if (url.pathname.startsWith('/api/') || url.pathname === '/report' || url.pathname.startsWith('/share/')) return;
  // App shell files come from this worker's own cache, all from one release: never a fresh module
  // mixed with an old one. Updates arrive as a new worker (above).
  const path = url.pathname === '/' ? '/index.html' : url.pathname;
  if (SHELL.includes(path) || e.request.mode === 'navigate') {
    e.respondWith((async () => {
      const c = await caches.open(VERSION);
      const key = e.request.mode === 'navigate' ? '/index.html' : path;
      const hit = await c.match(key, { ignoreSearch: true });
      if (hit) return hit;
      // Missing from this release's cache (cleared by the browser): fetch it. Only put it back when the
      // server still runs this same release, so the cache never holds files from two releases; then
      // refill everything else that's missing too, so the next offline launch works. If the server
      // has moved on, the file served now may not fit the rest: ask for the new worker at once. When
      // it takes over, the app offers "Reload", or (if it couldn't start) boot.js reloads by itself.
      try {
        const res = await fetch(new Request(key, { cache: 'reload' }));
        if (res.ok && SHELL.includes(key)) {
          const copy = res.clone();
          e.waitUntil(sameRelease().then(async (same) => {
            if (!same) return self.registration.update().catch(() => {});
            await c.put(key, copy);
            for (const p of SHELL) if (!(await c.match(p))) await c.add(new Request(p, { cache: 'reload' })).catch(() => {});
          }).catch(() => {}));
        }
        return res;
      } catch {
        return Response.error();
      }
    })());
    return;
  }
  // Anything else (icons not in the shell…): network first, cache as fallback when offline. A weak
  // signal can leave a request hanging for a minute, so give up on the network after 4 seconds when
  // a cached copy exists.
  const cached = () => caches.match(e.request, { ignoreSearch: true });
  const net = fetch(e.request).then(async (res) => {
    // A tunnel or proxy answering 502/503/504 (the server is down) is no better than no network:
    // use the cached app instead of showing its error page.
    if (res.status >= 500) {
      const hit = (await cached()) || (e.request.mode === 'navigate' ? await caches.match('/index.html') : null);
      if (hit) return hit;
    }
    return res;
  });
  e.respondWith((async () => {
    const slow = new Promise((r) => setTimeout(r, 4000)).then(cached);
    try {
      const first = await Promise.race([net, slow]);
      if (first) return first;
      return await net;
    } catch {
      const hit = await cached();
      if (hit) return hit;
      if (e.request.mode === 'navigate') return (await caches.match('/index.html')) || Response.error();
      return Response.error();
    }
  })());
});

self.addEventListener('push', (e) => {
  let msg = {};
  try { msg = e.data ? e.data.json() : {}; } catch { msg = { title: 'Med Handoff', body: e.data?.text() }; }
  const tag = msg.tag || 'med-handoff';
  const opts = {
    body: msg.body || '',
    tag,
    renotify: msg.type !== 'resolved',
    silent: msg.type === 'resolved',
    requireInteraction: msg.type === 'reminder' || msg.type === 'conflict',
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-72.png',
    data: { url: msg.url || '/#today', occurrenceId: msg.occurrenceId || null, type: msg.type },
    actions: msg.actions || [],
  };
  e.waitUntil((async () => {
    // A "resolved" message replaces the reminder with the same tag (close it first for Android).
    if (msg.type === 'resolved') {
      const existing = await self.registration.getNotifications({ tag });
      existing.forEach((n) => n.close());
    }
    await self.registration.showNotification(msg.title || 'Med Handoff', opts);
    const clients = await self.clients.matchAll({ type: 'window' });
    clients.forEach((c) => c.postMessage({ type: 'refresh' }));
  })());
});

self.addEventListener('notificationclick', (e) => {
  const data = e.notification.data || {};
  e.notification.close();
  if (e.action === 'snooze' && data.occurrenceId) {
    // Say what the snooze did (as the in-app Snooze does), and if it didn't work, put the reminder back.
    const tag = e.notification.tag;
    const title = e.notification.title;
    const body = e.notification.body;
    e.waitUntil((async () => {
      try {
        const res = await fetch('/api/snooze', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json', 'x-med-handoff': '1' },
          body: JSON.stringify({ occurrenceId: data.occurrenceId, minutes: 10 }),
        });
        if (res.status === 401 || res.status === 403) {
          await self.registration.showNotification('Couldn’t snooze from this phone', { tag, silent: true, icon: '/icons/icon-192.png', badge: '/icons/badge-72.png', data: { url: '/#today' }, body: 'This phone is signed out or can’t record doses. Open the app.' });
          return;
        }
        if (!res.ok) throw new Error(String(res.status));
        const out = await res.json();
        if (out.resolved) {
          await self.registration.showNotification('Done', { tag, silent: true, icon: '/icons/icon-192.png', badge: '/icons/badge-72.png', data: { url: '/#today' }, body: out.text });
          return;
        }
        const at = new Date(out.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        await self.registration.showNotification(`Snoozed until ${at}`, {
          tag, silent: true, icon: '/icons/icon-192.png', badge: '/icons/badge-72.png', data: { url: '/#today' },
          body: out.othersReminded ? 'The others on shift are still reminded on time.' : 'Nobody else is on shift, so nobody else is reminded before it’s overdue.',
        });
      } catch (err) {
        const offline = !(err instanceof Error && /^\d+$/.test(err.message));
        await self.registration.showNotification(title, {
          tag, renotify: true, requireInteraction: true, icon: '/icons/icon-192.png', badge: '/icons/badge-72.png', data,
          body: `Couldn’t snooze (${offline ? 'no connection to the server' : 'the server had a problem'}). ${body || ''}`.trim(),
        });
      }
    })());
    return;
  }
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const target = new URL(data.url || '/#today', location.origin).href;
    for (const c of all) {
      if (new URL(c.url).origin === location.origin) {
        await c.focus();
        // Switch screens inside the open app instead of reloading it: a reload would turn off a
        // running bedside alarm (sound can only restart after a tap).
        c.postMessage({ type: 'go', url: target });
        c.postMessage({ type: 'refresh' });
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});
