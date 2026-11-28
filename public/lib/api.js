// Talking to the server: JSON requests, the offline queue, and local storage wiping.

const QUEUE_KEY = 'mh.queue';
const STATE_KEY = 'mh.state';
const LOST_KEY = 'mh.lostAfterRestore';
// Doses the server confirmed from the queue but that this phone's saved copy doesn't show yet (the
// refresh after sending failed): kept, and counted in this phone's checks, until a copy includes them.
const SENT_KEY = 'mh.sentNotSeen';

export class ApiError extends Error {
  constructor(status, data) {
    super(data?.error || `Request failed (${status})`);
    this.status = status;
    this.data = data || {};
  }
}

let onWipe = () => {};
export function setWipeHandler(fn) { onWipe = fn; }

export async function api(method, path, body, { timeoutMs = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-med-handoff': '1', 'x-device-time': String(Date.now()) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
      cache: 'no-store',
    });
  } catch (e) {
    throw new ApiError(0, { error: 'Can’t reach the server', offline: true });
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  const type = res.headers.get('content-type') || '';
  if (type.includes('json')) data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && data?.wipe) {
      wipeLocal();
      onWipe(data.error);
    }
    throw new ApiError(res.status, data);
  }
  return data;
}

export const get = (p) => api('GET', p);
export const post = (p, b = {}) => api('POST', p, b);
export const patch = (p, b = {}) => api('PATCH', p, b);
export const del = (p, b) => api('DELETE', p, b);

export function uid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// ---- local storage (wrapped: private mode or blocked storage must not break the app) ----
function read(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
}
function write(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; /* storage full or blocked */ }
}

export function cachedState() { return read(STATE_KEY, null); }
// Doses this phone saw that a restored server no longer has: kept until each is dealt with.
export function lostDoses() { return read(LOST_KEY, []); }
export function saveLostDoses(list) { return write(LOST_KEY, list); }
export function cacheState(s) { write(STATE_KEY, { savedAt: Date.now(), state: s }); }

export function queue() { return read(QUEUE_KEY, []); }
/** Save an entry to send later. Returns false if this phone couldn't store it (then nothing was saved). */
export function enqueue(item) {
  const q = queue();
  q.push({ ...item, queuedAt: Date.now() });
  if (!write(QUEUE_KEY, q)) return false;
  return queue().some((x) => x.body?.id === item.body?.id);
}
function setQueue(q) { write(QUEUE_KEY, q); }
/** Entries still waiting to reach the server (not ones it confirmed and this phone kept, below). */
export function waiting() { return queue().filter((x) => !x.acked); }
// Doses the server confirmed but this phone's copy doesn't include yet. Kept in memory as well as in
// storage, so a full or blocked storage can't make one vanish from this phone's checks.
let memSent = [];
export function sentNotSeen() {
  const stored = read(SENT_KEY, []);
  const ids = new Set(stored.map((x) => x.dose.id));
  return [...stored, ...memSent.filter((x) => !ids.has(x.dose.id))];
}
/**
 * Forget confirmed doses that the server's latest copy (`doseIds`) now includes, or older than 2
 * days; and confirmed entries kept in the queue (storage was full when they were confirmed).
 */
export function pruneSent(doseIds) {
  const fresh = (x) => !doseIds.has(x.dose.id) && Date.now() - x.sentAt < 2 * 86400000;
  memSent = memSent.filter(fresh);
  const list = read(SENT_KEY, []);
  const keep = list.filter(fresh);
  if (keep.length !== list.length) write(SENT_KEY, keep);
  const q = queue();
  const left = q.filter((x) => !(x.acked && (doseIds.has(x.body?.id) || Date.now() - x.queuedAt > 2 * 86400000)));
  if (left.length !== q.length) setQueue(left);
}
const keyOf = (x) => x.body?.id || `${x.path}@${x.queuedAt}`;

let flushing = null;
let flushAgain = false;
/**
 * Send queued offline entries. Each keeps its client id so a retry can't double-record.
 * Entries the server refused for good stay visible (not re-sent) until someone dismisses them.
 * Entries added while this runs are kept: results are merged into the latest stored queue by id.
 * Returns { sent, failed, conflicts }.
 */
export function flushQueue() {
  // Called again while a flush runs (an entry was added, or the phone came back online): run once
  // more afterwards, so the new entry or the restored connection isn't left for the 30 s timer.
  if (flushing) {
    flushAgain = true;
    return flushing.then(() => flushing || { sent: 0, failed: 0, conflicts: 0 });
  }
  flushing = doFlush().finally(() => {
    flushing = null;
    if (flushAgain) { flushAgain = false; flushQueue(); }
  });
  return flushing;
}
async function doFlush() {
  const pending = queue().filter((x) => !x.rejected && !x.acked);
  if (!pending.length) return { sent: 0, failed: 0, conflicts: 0 };
  // Signed out (or someone else signed in) while this ran: the previous person's doses must not be
  // written back to this phone, and nothing more is sent for them.
  const gen = authGen;
  const wiped = () => gen !== authGen;
  const done = new Set();
  const acked = new Set(); // confirmed, but this phone couldn't note it: stays in the queue, marked
  const rejected = new Map();
  let conflicts = 0;
  let failed = 0;
  for (const item of pending) {
    if (wiped()) break;
    try {
      const out = await api('POST', item.path, item.body);
      if (wiped()) break;
      if (out?.conflict) conflicts++;
      if (item.path === '/api/doses' && out?.dose?.id) {
        // Until a copy from the server that includes it is saved, the dose stays on this phone:
        // in memory, and in storage (the sent list, or failing that, the queue entry itself).
        const rec = { dose: out.dose, sentAt: Date.now() };
        memSent = [...memSent.filter((x) => x.dose.id !== out.dose.id), rec];
        if (write(SENT_KEY, [...read(SENT_KEY, []).filter((x) => x.dose.id !== out.dose.id), rec])) done.add(keyOf(item));
        else acked.add(keyOf(item));
      } else done.add(keyOf(item));
    } catch (e) {
      if (wiped()) break;
      if (e.status === 0 || e.status >= 500 || e.status === 429) failed++;
      else rejected.set(keyOf(item), { rejected: e.message, rejectedAt: Date.now() });
    }
  }
  if (wiped()) return { sent: 0, failed: 0, conflicts: 0, wiped: true };
  const latest = queue()
    .filter((x) => !done.has(keyOf(x)))
    .map((x) => (rejected.has(keyOf(x)) ? { ...x, ...rejected.get(keyOf(x)) } : acked.has(keyOf(x)) ? { ...x, acked: true } : x));
  setQueue(latest);
  return { sent: done.size + acked.size, failed: failed + rejected.size, conflicts };
}

export function dropQueued(id) {
  setQueue(queue().filter((x) => x.body?.id !== id));
}

// Doses that were saved on this phone but never reached the server, kept in memory when the phone
// is wiped (signed out, removed) so the person can write them on the paper log instead of losing
// them without a word.
let lostOnWipe = [];
export function unsentDoses(state = cachedState()?.state) {
  const name = (id) => state?.medicines?.find((m) => m.id === id)?.name || 'A medicine';
  const unit = (id) => state?.medicines?.find((m) => m.id === id)?.orders?.at(-1)?.unit || '';
  return waiting().filter((x) => x.path === '/api/doses' && x.body?.medicineId).map((x) => ({
    id: x.body.id, med: name(x.body.medicineId), unit: unit(x.body.medicineId), amount: x.body.amount, status: x.body.status || 'given',
    at: Number.isFinite(x.body.at) ? x.body.at : x.body.deviceAt ?? x.queuedAt,
  }));
}
export function takeLostOnWipe() { const l = lostOnWipe; lostOnWipe = []; return l; }

// Goes up every time this phone's data is wiped (sign-out, another person signing in). A fetch that
// started before a wipe must not write the previous person's data back afterwards.
let authGen = 0;
export function authGeneration() { return authGen; }
export function wipeLocal() {
  authGen += 1;
  memSent = [];
  const unsent = unsentDoses();
  if (unsent.length) lostOnWipe = [...lostOnWipe, ...unsent.filter((u) => !lostOnWipe.some((l) => l.id === u.id))];
  try {
    localStorage.removeItem(STATE_KEY);
    localStorage.removeItem(QUEUE_KEY);
    localStorage.removeItem(LOST_KEY);
    localStorage.removeItem(SENT_KEY);
  } catch { /* ignore */ }
  // The service worker's cache holds only the app's own files (never care data), so it stays: the
  // next person to sign in on this phone can still open the app offline.
}
/** This browser is no longer signed in (another tab signed out, or the server says so): clear it. */
export function signedOut(message) {
  wipeLocal();
  onWipe(message);
}

export function pref(key, fallback) { return read(`mh.pref.${key}`, fallback); }
export function setPref(key, value) { write(`mh.pref.${key}`, value); }
