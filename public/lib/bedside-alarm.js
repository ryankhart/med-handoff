// The bedside alarm, kept outside any screen so it keeps running when the caregiver opens Today to
// give the dose (or taps a notification). It only stops when someone taps Stop. If the app reloads
// while it was on, a banner says the alarm is off and offers to turn it back on (sound needs a tap).

import { computeToday, fmtAmount } from '/shared/engine.js';
import { store, withPending, serverNow, subscribe } from './store.js';
import { pref, setPref } from './api.js';

const REARM_MS = 10 * 60000;
const RING_MS = 2500;

export const alarm = {
  on: false,
  startedAt: 0,
  acked: new Map(), // item id -> when someone tapped "I'm on it"; rings again 10 minutes later
  heard: null, // answer to "did you hear three beeps?"
  lockOk: null,
  slept: null, // {from, to} when the screen went dark or the page froze
  muted: false,
  audio: null,
  lock: null,
};
const listeners = new Set();
export function subscribeAlarm(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit() { for (const fn of listeners) fn(alarm); }
export function patchAlarm(p) { Object.assign(alarm, p); emit(); }

/** What should ring now, and what is next. */
export function alarmItems(s = withPending(store.state), now = serverNow()) {
  if (!s) return { items: [], next: null };
  const t = computeToday(s, now);
  // Ring at the actual due time (not Today's early window). A dose that turned "missed" while the
  // alarm was on keeps ringing until someone answers it.
  const due = [...t.scheduled, ...t.routines].filter((o) => o.at <= now && (o.state === 'due' || o.state === 'overdue' || (o.state === 'missed' && alarm.on && o.at >= alarm.startedAt - 30 * 60000)));
  const followups = t.openItems.filter((i) => i.kind === 'followup' || i.kind === 'unconfirmed' || i.kind === 'conflict');
  const next = [...t.scheduled, ...t.routines].filter((o) => o.state === 'upcoming' || (o.state === 'due' && o.at > now)).sort((a, b) => a.at - b.at)[0] || null;
  const items = [
    ...due.map((o) => ({ id: o.id, at: o.at, overdue: o.state !== 'due', title: o.med ? o.med.name : o.routine.label, detail: o.med ? `${fmtAmount(o.order.doseAmount ?? o.order.doseMin, o.order.unit)} · ${o.person.name}` : o.person.name })),
    ...followups.map((i) => ({ id: i.id, at: i.at, overdue: false, title: i.kind === 'followup' ? `Check-in: ${i.followup.text}` : i.kind === 'unconfirmed' ? 'A dose was started but not recorded' : 'Possible double dose — check', detail: '' })),
  ].sort((a, b) => a.at - b.at);
  return { items, next };
}
export const quietFor = (i, now = Date.now()) => alarm.acked.has(i.id) && now - alarm.acked.get(i.id) < REARM_MS;
export function ringingItems() {
  if (!alarm.on) return [];
  return alarmItems().items.filter((i) => !quietFor(i));
}

async function keepAwake() {
  try {
    alarm.lock = await navigator.wakeLock?.request('screen');
    patchAlarm({ lockOk: !!alarm.lock });
  } catch {
    patchAlarm({ lockOk: false });
  }
}

let ringTimer = null;
let beatTimer = null;
let hiddenAt = null;
let lastBeat = 0;
function onVisibility() {
  if (!alarm.on) return;
  if (document.visibilityState === 'hidden') hiddenAt = Date.now();
  else {
    if (hiddenAt && Date.now() - hiddenAt > 20000) patchAlarm({ slept: { from: hiddenAt, to: Date.now() } });
    hiddenAt = null;
    keepAwake();
    alarm.audio?.resume?.().catch(() => {});
  }
}

/** Start (the tap browsers require before sound). */
export function startAlarm() {
  try {
    // iPhone: "playback" audio keeps playing when the ring/silent switch is on silent (Safari 17+).
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    const Ctx = window.AudioContext || window.webkitAudioContext;
    alarm.audio = new Ctx();
    beep(alarm.audio, 0.6); // full-volume test, so a silenced phone is noticed now, not at 3 am
  } catch { alarm.audio = null; }
  const startedAt = serverNow();
  // Don't ring at once for things already showing when it starts.
  const acked = new Map(alarmItems(withPending(store.state), startedAt).items.map((i) => [i.id, Date.now()]));
  patchAlarm({ on: true, startedAt, acked, heard: null, slept: null, muted: false });
  setPref('bedsideOn', true);
  keepAwake();
  document.addEventListener('visibilitychange', onVisibility);
  lastBeat = Date.now();
  clearInterval(ringTimer);
  ringTimer = setInterval(ringIfDue, RING_MS);
  clearInterval(beatTimer);
  // A frozen page sends no event: a heartbeat that comes back late shows the gap.
  beatTimer = setInterval(() => {
    const t = Date.now();
    if (document.visibilityState === 'visible' && t - lastBeat > 20000) patchAlarm({ slept: { from: lastBeat, to: t } });
    lastBeat = t;
    if (alarm.audio) { const m = alarm.audio.state !== 'running'; if (m !== alarm.muted) patchAlarm({ muted: m }); }
  }, 5000);
}
export function stopAlarm() {
  clearInterval(ringTimer);
  clearInterval(beatTimer);
  document.removeEventListener('visibilitychange', onVisibility);
  alarm.lock?.release?.().catch(() => {});
  alarm.audio?.close?.().catch(() => {});
  patchAlarm({ on: false, lock: null, audio: null, acked: new Map() });
  setPref('bedsideOn', false);
}
export function ackAll() {
  const acked = new Map(alarm.acked);
  for (const i of alarmItems().items) acked.set(i.id, Date.now());
  patchAlarm({ acked });
}
export function unmute() {
  alarm.audio?.resume?.().then(() => patchAlarm({ muted: alarm.audio?.state !== 'running' })).catch(() => {});
  beep(alarm.audio, 0.6);
}
/** The app reloaded while the alarm was on: it is off now and needs a tap to come back. */
export const wasOnBeforeReload = () => !alarm.on && pref('bedsideOn', false);
export const forgetReload = () => setPref('bedsideOn', false);

function ringIfDue() {
  if (!alarm.on || !alarm.audio) return;
  if (!ringingItems().length) return;
  alarm.audio.resume?.().catch(() => {});
  beep(alarm.audio, 0.6);
  navigator.vibrate?.([300, 150, 300]);
}
// Re-render banners when data changes (a dose recorded elsewhere stops the ringing).
subscribe(() => { if (alarm.on) emit(); });

export function beep(ctx, volume) {
  if (!ctx) return;
  const t0 = ctx.currentTime;
  for (let k = 0; k < 3; k++) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'square';
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0, t0 + k * 0.3);
    gain.gain.linearRampToValueAtTime(volume, t0 + k * 0.3 + 0.01);
    gain.gain.setValueAtTime(volume, t0 + k * 0.3 + 0.18);
    gain.gain.linearRampToValueAtTime(0, t0 + k * 0.3 + 0.2);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t0 + k * 0.3);
    osc.stop(t0 + k * 0.3 + 0.22);
  }
}
