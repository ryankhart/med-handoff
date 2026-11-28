// App-wide state: the household snapshot, connection status, and live updates.

import { get, authGeneration, sentNotSeen, pruneSent, cachedState, cacheState, flushQueue, queue, waiting, ApiError, pref, setPref, lostDoses, saveLostDoses, signedOut } from './api.js';
import { orderAt, currentOrder } from '/shared/engine.js';

let clockOffset = Number(pref('clockOffset', 0)) || 0;
/** The server's idea of "now" (this phone's clock, corrected by the last measured offset). */
export const serverNow = () => Date.now() + clockOffset;
// Whether the offset has ever been measured. Until it has, serverNow() is just this phone's clock.
let clockMeasured = pref('clockOffset', null) != null;
export const clockSource = () => (clockMeasured ? 'server' : 'device');

const listeners = new Set();
export const store = {
  state: null,          // household snapshot from /api/state
  me: null,             // /api/me
  config: null,         // /api/config
  lastSyncAt: null,     // when state was last fetched successfully
  online: navigator.onLine,
  sseOpen: false,
  failingSince: null,   // first failed fetch since last success
  queued: 0,
  error: null,
};

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function emit() {
  for (const fn of listeners) fn(store);
}
export function patchStore(p) {
  Object.assign(store, p);
  emit();
}

let refreshing = null;
let refreshAgain = false;
/**
 * Fetch the latest state (sending queued offline entries first). A call made while one is already
 * running (say the phone came back online during a refresh that is failing) runs one more pass
 * after it, and resolves when that pass is done, instead of getting the old, failing answer.
 */
export function refresh() {
  if (refreshing) {
    refreshAgain = true;
    return refreshing.then(() => refreshing);
  }
  refreshing = doRefresh().finally(() => {
    refreshing = null;
    if (refreshAgain) { refreshAgain = false; refresh(); }
  });
  return refreshing;
}
async function doRefresh() {
  const gen = authGeneration();
  try {
    if (waiting().length) {
      const r = await flushQueue();
      store.queued = waiting().length;
      if (r.conflicts) store.flash = `${r.conflicts} offline entr${r.conflicts > 1 ? 'ies' : 'y'} may overlap other doses — please check`;
    }
    const sent = Date.now();
    const s = await get('/api/state');
    // Signed out (or someone else signed in) while this was loading: drop the answer.
    if (gen !== authGeneration()) return;
    // How far this phone's clock is from the server's, measured on every fetch (half the round
    // trip is assumed to be the way back). Guards and countdowns run on the server's time, so a
    // phone 20 minutes fast doesn't show "Can give now" 20 minutes early.
    if (Number.isFinite(s.serverTime)) {
      const got = Date.now();
      clockOffset = s.serverTime - (sent + got) / 2;
      setPref('clockOffset', Math.round(clockOffset));
      clockMeasured = true;
    }
    // The server went back in time (restored from a backup): before replacing this phone's copy,
    // keep the doses it knew about that the server no longer has, so they can be entered again.
    // Doses are never hard-deleted, so one from the last day missing from the server means a restore.
    const old = store.state;
    if (old && old.household?.id === s.household?.id) {
      const have = new Set(s.doses.map((d) => d.id));
      const lost = old.doses.filter((d) => !have.has(d.id) && !d.deletedAt && !d.pending && d.at > Date.now() - 86400000 && !(store.lostAfterRestore || []).some((l) => l.id === d.id)).map((d) => {
        const med = old.medicines.find((m) => m.id === d.medicineId);
        return { id: d.id, med: med?.name || 'A medicine', unit: med?.orders?.find((o) => o.id === d.orderId)?.unit || '', amount: d.amount, status: d.status, at: d.at, by: old.members.find((m) => m.id === d.memberId)?.name || '' };
      });
      if (lost.length) store.lostAfterRestore = [...(store.lostAfterRestore || []), ...lost];
    }
    // One that reached the server again (re-sent from a queue) is dealt with.
    if (store.lostAfterRestore?.length) {
      const have = new Set(s.doses.map((d) => d.id));
      store.lostAfterRestore = store.lostAfterRestore.filter((l) => !have.has(l.id));
    }
    // Saved before this phone's copy of the old data is replaced, so closing the app to check the
    // paper log doesn't lose the list.
    saveLostDoses(store.lostAfterRestore || []);
    pruneSent(new Set(s.doses.map((d) => d.id)));
    cacheState(s);
    patchStore({ state: s, lastSyncAt: Date.now(), failingSince: null, error: null, queued: waiting().length });
  } catch (e) {
    if (e instanceof ApiError && e.status === 403) {
      patchStore({ error: e.message });
    } else if (e instanceof ApiError && e.status === 401) {
      // Not signed in any more (signed out in another tab, or the cookie is gone): nothing of the
      // care record stays on screen or in memory.
      if (!e.data?.wipe && store.state) signedOut('You were signed out.');
    } else {
      patchStore({ failingSince: store.failingSince ?? Date.now(), queued: waiting().length });
    }
  }
}

/** Load cached state immediately so the app works offline, then refresh. */
/** Mark doses from the restore list as dealt with (recorded again, or checked and not needed). */
export function dismissLost(ids) {
  const list = (store.lostAfterRestore || []).filter((l) => !ids.includes(l.id));
  saveLostDoses(list);
  patchStore({ lostAfterRestore: list });
}

export function boot() {
  const c = cachedState();
  if (c?.state) {
    store.state = c.state;
    store.lastSyncAt = c.savedAt;
  }
  store.queued = waiting().length;
  store.lostAfterRestore = lostDoses();
  // Ask the browser not to evict saved offline entries (iPhone can clear storage otherwise).
  navigator.storage?.persist?.().catch(() => {});
  emit();
}

let es = null;
let retryTimer = null;
export function connectLive() {
  if (es) return;
  try {
    es = new EventSource('/api/events');
  } catch {
    return;
  }
  es.addEventListener('hello', () => {
    patchStore({ sseOpen: true });
    refresh();
  });
  es.addEventListener('changed', () => refresh());
  es.addEventListener('revoked', () => {
    disconnectLive();
    refresh();
  });
  es.onerror = () => {
    patchStore({ sseOpen: false });
    if (es && es.readyState === EventSource.CLOSED) {
      es = null;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(connectLive, 5000);
    }
  };
}
export function disconnectLive() {
  es?.close();
  es = null;
  patchStore({ sseOpen: false });
}

// Phones pause background tabs: refetch whenever the app comes back.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && store.me?.signedIn) {
    refresh();
    connectLive();
  }
});
window.addEventListener('online', () => {
  patchStore({ online: true });
  if (store.me?.signedIn) refresh();
});
window.addEventListener('offline', () => patchStore({ online: false }));
setInterval(() => {
  if (store.me?.signedIn && document.visibilityState === 'visible' && (!store.sseOpen || waiting().length || Date.now() - (store.lastSyncAt || 0) > 60000)) refresh();
}, 30000);

/**
 * The household snapshot plus doses saved on this phone that haven't reached the server yet.
 * Without them, the phone's own "too soon" check, the as-needed card and Today would ignore a dose
 * this phone recorded a minute ago. They are marked `pending` ("waiting to send").
 */
let pendingMemo = { state: null, key: '', out: null };
export function withPending(state) {
  if (!state) return state;
  const q = queue().filter((x) => x.path === '/api/doses' && !x.rejected && x.body?.medicineId);
  const sent = sentNotSeen();
  const key = [...q.map((x) => x.body.id), ...sent.map((x) => x.dose.id)].join(',');
  if (pendingMemo.state === state && pendingMemo.key === key) return pendingMemo.out;
  let out = state;
  if (q.length || sent.length) {
    const known = new Set(state.doses.map((d) => d.id));
    // Confirmed by the server but not in this copy yet: shown as the server saved it.
    const confirmed = sent.map((x) => x.dose).filter((d) => !known.has(d.id));
    for (const d of confirmed) known.add(d.id);
    const extra = q.filter((x) => !known.has(x.body.id)).map((x) => {
      const b = x.body;
      const med = state.medicines.find((m) => m.id === b.medicineId);
      const at = Number.isFinite(b.at) ? b.at : Number.isFinite(b.deviceAt) ? b.deviceAt : x.queuedAt;
      // The instructions the caregiver read, as the server will keep them.
      const order = med && (med.orders.find((o) => o.id === b.orderId) || orderAt(med, at) || currentOrder(med, at));
      return {
        id: b.id, medicineId: b.medicineId, personId: med?.personId, orderId: order?.id, slotKey: order?.type === 'prn' ? null : b.slotKey || null,
        status: b.status || 'given', amount: b.status === 'given' || !b.status ? b.amount : null, at, loggedAt: x.queuedAt,
        memberId: state.me?.id, note: b.note || '', overrideReason: b.overrideReason || '', painBefore: b.painBefore ?? null,
        offline: true, pending: !x.acked, revision: 1,
      };
    }).filter((d) => d.personId);
    if (extra.length || confirmed.length) out = { ...state, doses: [...state.doses, ...confirmed, ...extra].sort((a, b) => a.at - b.at) };
  }
  pendingMemo = { state, key, out };
  return out;
}

/** Data is "fresh" if fetched in the last 2 minutes while online. */
export function isFresh() {
  return store.online && store.lastSyncAt && Date.now() - store.lastSyncAt < 120000 && !store.failingSince;
}
