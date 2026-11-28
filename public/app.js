// Med Handoff — app shell, routing and status banners.

import { html, render, useEffect, useRef, useState } from '/vendor/htm/standalone.module.js';
import { computeToday } from '/shared/engine.js';
import { get, post, setWipeHandler, pref, wipeLocal, queue, dropQueued, cachedState, takeLostOnWipe, signedOut } from './lib/api.js';
import { store, subscribe, boot, refresh, connectLive, disconnectLive, patchStore, withPending, serverNow, dismissLost } from './lib/store.js';
import { ringingItems, ackAll, wasOnBeforeReload, forgetReload, unmute, patchAlarm } from './lib/bedside-alarm.js';
import { useAlarm } from './views/bedside.js';
import { Icon, ToastHost, toast, rel, clock, dateTime, fmtAmount, useTick } from './lib/ui.js';
import { pushSupport, resyncPush, currentSubscription } from './lib/push.js';
import { Welcome, Pending } from './views/onboarding.js';
import { TodayView } from './views/today.js';
import { LogView } from './views/log.js';
import { MedsView } from './views/meds.js';
import { ReadingsView } from './views/readings.js';
import { BedsideView } from './views/bedside.js';
import { MoreView, PickupView, TeamView, PeopleView, MembersView, NotificationsView, SettingsView, ReportsView, RoutinesView, EpisodesView, GroupsView } from './views/more.js';

export function applyLook() {
  const theme = pref('theme', 'system');
  const size = pref('size', 'normal');
  const root = document.documentElement;
  if (theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', theme);
  if (size === 'normal') root.removeAttribute('data-size');
  else root.setAttribute('data-size', size);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', getComputedStyle(root).getPropertyValue('--bg').trim() || '#f6f4ef');
}

function useStore() {
  const [, set] = useState(0);
  useEffect(() => subscribe(() => set((x) => x + 1)), []);
  return store;
}
function useHash() {
  const [h, set] = useState(location.hash);
  useEffect(() => {
    const on = () => { set(location.hash); window.scrollTo(0, 0); };
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return h;
}

const ROUTES = {
  '': TodayView, '#today': TodayView, '#log': LogView, '#meds': MedsView, '#more': MoreView, '#readings': ReadingsView,
  '#pickup': PickupView, '#team': TeamView, '#people': PeopleView, '#members': MembersView, '#notifications': NotificationsView,
  '#settings': SettingsView, '#reports': ReportsView, '#routines': RoutinesView, '#episodes': EpisodesView, '#groups': GroupsView, '#bedside': BedsideView,
};
const TAB_OF = { '#log': '#log', '#meds': '#meds', '#today': '#today', '': '#today' };

function App() {
  const s = useStore();
  const hash = useHash();
  const [phase, setPhase] = useState('loading');
  // Unsent doses this phone held when it was signed out (shown on the welcome screen, not lost silently).
  const [lost, setLost] = useState([]);
  const joinCode = hash.startsWith('#join=') ? decodeURIComponent(hash.slice(6)) : null;

  async function start() {
    try {
      const [config, me] = await Promise.all([get('/api/config'), get('/api/me')]);
      patchStore({ config, me });
      if (!me.signedIn) {
        // Signed out but this phone still holds someone's care data (e.g. a revoked phone): clear it.
        if (cachedState() || queue().length) wipeLocal();
        setLost((l) => [...l, ...takeLostOnWipe()]);
        return setPhase('welcome');
      }
      if (me.member.status === 'pending') return setPhase('pending');
      if (joinCode) history.replaceState(null, '', '#today');
      setPhase('app');
      await refresh();
      connectLive();
      resyncPush();
    } catch (e) {
      if (e.status === 401) { setLost((l) => [...l, ...takeLostOnWipe()]); return setPhase('welcome'); } // revoked: the wipe handler already cleared it
      // Offline: fall back to the cached snapshot if we have one, and keep trying to start properly
      // (settings, live updates, reminders), every 15 seconds and as soon as the phone is back online.
      if (store.state) {
        patchStore({ me: store.me || { signedIn: true }, failingSince: Date.now() });
        setPhase('app');
      } else setPhase('offline');
      retryStart();
    }
  }
  const retryTimer = useRef(null);
  function retryStart() {
    clearTimeout(retryTimer.current);
    const again = () => { window.removeEventListener('online', again); clearTimeout(retryTimer.current); start(); };
    window.addEventListener('online', again);
    retryTimer.current = setTimeout(again, 15000);
  }
  useEffect(() => {
    setWipeHandler((msg) => {
      disconnectLive();
      patchStore({ state: null, me: { signedIn: false } });
      setLost((l) => [...l, ...takeLostOnWipe()]);
      setPhase('welcome');
      toast(msg || 'Signed out');
    });
    // Signed out in another tab of this browser: its wipe removes the saved copy, and this tab
    // clears too instead of leaving the care record on screen.
    window.addEventListener('storage', (e) => { if (e.key === 'mh.state' && e.newValue == null && store.state) signedOut('Signed out in another tab.'); });
    boot();
    start();
  }, []);
  useEffect(() => { if (store.flash) { toast(store.flash); store.flash = null; } }, [s.flash]);

  if (phase === 'loading') return html`<div class="welcome"><p class="muted">Loading…</p></div>`;
  if (phase === 'offline') return html`<div class="welcome"><h1>Can’t reach the server</h1><p>Check your connection and try again.</p><button class="btn big primary" onClick=${start}>Try again</button></div>`;
  if (phase === 'welcome') return html`${lost.length > 0 && html`<div class="welcome" style="padding-bottom:0"><${LostDoses} list=${lost} title=${`This phone was signed out before ${lost.length > 1 ? `${lost.length} doses were` : 'a dose was'} sent`} help="The others never saw these. Write them on the paper log and tell whoever is caring now, then enter them again once you’re signed in." onDismiss=${() => setLost([])} />`}<${Welcome} config=${s.config} initialCode=${joinCode} onDone=${() => { history.replaceState(null, '', '#today'); start(); }} />`;
  if (phase === 'pending') return html`<${Pending} me=${s.me} onRefresh=${start} onSignOut=${async () => { await post('/api/signout').catch(() => {}); wipeLocal(); location.reload(); }} />`;
  if (!s.state) return html`<div class="welcome"><p class="muted">${s.error || 'Loading…'}</p></div>`;

  const View = ROUTES[hash.split('?')[0]] || TodayView;
  const tab = TAB_OF[hash] ?? '#more';
  const open = openCount(withPending(s.state));
  return html`<div class="app">
    <header class="topbar">
      <div class="title"><h1>${s.state.household.name}</h1><${SyncStatus} /></div>
      <a class="icon-btn" href="#team" aria-label="Care team contacts"><${Icon} name="phone" /></a>
    </header>
    <${BedsideStrip} />
    <${Banners} />
    <main id="main"><${View} key=${hash} /></main>
    <div class="tabs"><nav aria-label="Main">
      ${[['#today', 'today', 'Today', open], ['#log', 'log', 'Log'], ['#meds', 'meds', 'Medicines'], ['#more', 'more', 'More', s.state.pending?.length]].map(([href, icon, label, badge]) => html`<a href=${href} aria-current=${tab === href ? 'page' : undefined}><${Icon} name=${icon} /><span>${label}${badge ? html` <span class="badge" aria-label=${`${badge} need attention`}>${badge}</span>` : ''}</span></a>`)}
    </nav></div>
    <${ToastHost} />
  </div>`;
}

// The tab badge needs the open-item count on every update; compute it once per state and minute.
let badgeMemo = { state: null, minute: 0, n: 0 };
function openCount(state) {
  const minute = Math.floor(serverNow() / 60000);
  if (badgeMemo.state !== state || badgeMemo.minute !== minute) badgeMemo = { state, minute, n: computeToday(state, serverNow()).openItems.length };
  return badgeMemo.n;
}

// Bedside alarm on any screen: a strip saying it's on (and ringing, with "I'm on it"), or, after a
// reload turned it off, a warning with a way back.
function BedsideStrip() {
  const a = useAlarm();
  useTick(10000); // something can come due without any data changing
  const onBedside = location.hash === '#bedside';
  if (a.on && !onBedside) {
    const ringing = ringingItems();
    // Problems that stop the alarm from being heard show here too, not only on the bedside screen.
    const problems = [
      a.muted && html`<div class="banner bad" role="alert"><div><b>Bedside alarm sound is paused by the phone.</b></div><button class="btn small" onClick=${unmute}>Turn sound on</button></div>`,
      a.slept && html`<div class="banner bad" role="alert"><div><b>The screen turned off from ${clock(a.slept.from)} to ${clock(a.slept.to)}</b>, so the bedside alarm couldn’t ring. Check Today for anything that came due.</div><button class="btn small" onClick=${() => patchAlarm({ slept: null })}>OK</button></div>`,
      a.lockOk === false && html`<div class="banner offline"><div>This browser couldn’t keep the screen on, so the bedside alarm may not ring. Set the screen to stay on while charging.</div></div>`,
    ].filter(Boolean);
    return html`${ringing.length
      ? html`<div class="banner bad" role="alert"><div><b>Alarm:</b> ${ringing.map((i) => i.title).join(', ')}</div><button class="btn small" onClick=${ackAll}>I’m on it</button></div>`
      : html`<a class="banner info" href="#bedside" style="text-decoration:none;color:inherit"><${Icon} name="bell" /><div>Bedside alarm is on. <u>Back to bedside</u></div></a>`}${problems}`;
  }
  if (wasOnBeforeReload() && !onBedside) {
    return html`<div class="banner bad" role="alert"><div><b>Bedside alarm is off</b> — the app restarted, so it can’t ring.</div><a class="btn small" href="#bedside">Turn back on</a><button class="btn small" onClick=${() => { forgetReload(); patchStore({}); }}>Dismiss</button></div>`;
  }
  return null;
}

function SyncStatus() {
  const s = store;
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 20000); return () => clearInterval(t); }, []);
  const ok = s.online && !s.failingSince && s.sseOpen;
  return html`<div class="small" style=${`color:${ok ? 'var(--ok)' : 'var(--warn)'}`} aria-live="polite">
    ${ok ? `● Live · updated ${s.lastSyncAt ? rel(s.lastSyncAt) : ''}` : `● ${s.online ? 'Reconnecting' : 'Offline'} · last update ${s.lastSyncAt ? `${clock(s.lastSyncAt)} (${rel(s.lastSyncAt)})` : 'never'}`}
    ${s.queued ? ` · ${s.queued} waiting to send` : ''}
  </div>`;
}

const STATUS_WORD = { skipped: 'skipped', refused: 'refused', notGiven: 'not given' };
function LostDoses({ list, title, help, onDismiss, onDismissOne }) {
  return html`<div class="banner bad" role="alert"><div>
    <b>${title}</b>
    <ul style="margin:6px 0 6px 18px;padding:0">${list.map((d) => html`<li class="row" style="gap:8px;margin:4px 0"><span class="grow">${d.med} ${d.status === 'given' ? fmtAmount(d.amount, d.unit) : STATUS_WORD[d.status] || d.status} · ${dateTime(d.at)}${d.by ? ` · ${d.by}` : ''}</span>${onDismissOne && html`<button class="btn small" onClick=${() => onDismissOne(d.id)}>Dealt with</button>`}</li>`)}</ul>
    <div>${help}</div>
    <button class="btn small" style="margin-top:8px" onClick=${onDismiss}>I’ve written them down</button>
  </div></div>`;
}

function Banners() {
  const s = store;
  const st = s.state;
  const [pushOn, setPushOn] = useState(true);
  useEffect(() => { currentSubscription().then((x) => setPushOn(!!x)).catch(() => {}); }, [st.household.version]);
  const out = [];
  const stale = !s.online || (s.failingSince && Date.now() - s.failingSince > 30000);
  if (stale) out.push(html`<div class="banner offline" role="alert"><${Icon} name="wifi" /><div>Not connected since ${clock(s.failingSince || s.lastSyncAt || Date.now())}. Doses given by others may not show. Check with them before giving anything.</div></div>`);
  const q = queue();
  const waiting = q.filter((x) => !x.rejected && x.path === '/api/doses').length;
  const rejected = q.filter((x) => x.rejected);
  if (waiting) out.push(html`<div class="banner bad" role="alert"><${Icon} name="wifi" /><div><b>${waiting} dose${waiting > 1 ? 's' : ''} not yet sent.</b> The others can’t see ${waiting > 1 ? 'them' : 'it'} yet. Keep this app open while you have signal${s.online ? '' : ', or tell them directly'}.</div></div>`);
  // Refused offline entries stay until someone dismisses each one (no silent expiry).
  for (const r of rejected) {
    const med = st.medicines.find((m) => m.id === r.body?.medicineId);
    const what = r.path === '/api/doses' ? `${med?.name ?? 'A dose'}${r.body?.status === 'given' || !r.body?.status ? ` ${fmtAmount(r.body?.amount, med?.orders?.at(-1)?.unit)}` : ` (${STATUS_WORD[r.body?.status] || r.body?.status})`}` : r.path === '/api/readings' ? 'A reading' : 'An entry';
    const when = r.body?.at ?? r.body?.deviceAt ?? r.queuedAt;
    out.push(html`<div class="banner bad" role="alert"><div><b>Not saved: ${what} at ${dateTime(when)}.</b> ${r.rejected}. Record it again or tell an admin.</div><button class="btn small" onClick=${() => { dropQueued(r.body?.id); patchStore({ queued: queue().length }); }}>Dismiss</button></div>`);
  }
  if (s.lostAfterRestore?.length) out.push(html`<${LostDoses} list=${s.lostAfterRestore} title=${`The server was restored from a backup and no longer has ${s.lostAfterRestore.length > 1 ? `${s.lostAfterRestore.length} doses` : 'a dose'} this phone saw`} help="Check each one with the person who gave it, then record it again (Give › Earlier) so everyone sees it. This list stays on this phone until each one is dealt with." onDismiss=${() => dismissLost(s.lostAfterRestore.map((l) => l.id))} onDismissOne=${(id) => dismissLost([id])} />`);
  if (s.updateReady) out.push(html`<div class="banner info" role="status"><div><b>An update is ready.</b> Reload when you’re not in the middle of something.</div><button class="btn small" onClick=${() => location.reload()}>Reload</button></div>`);
  if (st.household.remindersPausedReason) out.push(html`<div class="banner bad" role="alert">Reminders are paused: ${st.household.remindersPausedReason}. <a href="#settings">Details</a></div>`);
  const skew = st.me?.clockSkewMs;
  if (skew && Math.abs(skew) > 120000) out.push(html`<div class="banner offline">This phone’s clock is ${Math.round(Math.abs(skew) / 60000)} minutes ${skew > 0 ? 'ahead' : 'behind'}. Set it to automatic time so dose times are right.</div>`);
  const sup = pushSupport();
  if (!pushOn && (st.me.role !== 'viewer') && location.hash !== '#notifications') out.push(html`<a class="banner info" href="#notifications" style="text-decoration:none;color:inherit"><${Icon} name="bell" /><div>${sup.why === 'ios-install' ? 'To get reminders on iPhone, add this app to your Home Screen.' : 'Turn on reminders for this phone.'} <u>Set up</u></div></a>`);
  return out;
}

applyLook();
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', applyLook);
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  // A new release took over: this screen still runs the old one (all of it, consistently). Offer a
  // reload rather than doing it mid-dose.
  const hadWorker = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadWorker) patchStore({ updateReady: true }); });
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'refresh') refresh();
    if (e.data?.type === 'go' && typeof e.data.url === 'string') {
      const u = new URL(e.data.url, location.origin);
      if (u.origin === location.origin && u.hash !== location.hash) location.hash = u.hash;
    }
  });
}
render(html`<${App} />`, document.getElementById('root'));
window.__mhBooted = true; // boot.js: the app started
