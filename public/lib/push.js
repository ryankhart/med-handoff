// Notifications on this device: support checks, iPhone install guidance, subscribe/unsubscribe.

import { post } from './api.js';
import { store } from './store.js';

export function platform() {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const android = /Android/.test(ua);
  return { ios, android, standalone };
}

export function pushSupport() {
  const p = platform();
  if (!('serviceWorker' in navigator)) return { ok: false, why: 'This browser can’t show notifications.' };
  if (!window.isSecureContext) return { ok: false, why: 'Notifications need a secure (https) address.' };
  if (p.ios && !p.standalone) return { ok: false, why: 'ios-install' };
  if (!('PushManager' in window) || !('Notification' in window)) return { ok: false, why: p.ios ? 'Update your iPhone to iOS 16.4 or later for notifications.' : 'This browser can’t show notifications.' };
  if (Notification.permission === 'denied') return { ok: false, why: 'denied' };
  return { ok: true };
}

function keyToBytes(base64url) {
  const pad = '='.repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob((base64url + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

export async function currentSubscription() {
  if (!('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg?.pushManager ? reg.pushManager.getSubscription() : null;
}

// A subscription made with another server key (the server's keys were lost and remade, e.g. after
// restoring onto a new disk) can never receive anything: replace it.
function sameKey(sub) {
  const want = keyToBytes(store.config.vapidPublicKey);
  const have = sub?.options?.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
  if (!have) return true; // browser doesn't say; assume it matches
  return have.length === want.length && have.every((b, i) => b === want[i]);
}
async function freshSubscription(reg) {
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub)) {
    await sub.unsubscribe().catch(() => {});
    sub = null;
  }
  return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyToBytes(store.config.vapidPublicKey) });
}

export async function enablePush() {
  const sup = pushSupport();
  if (!sup.ok) throw new Error(sup.why);
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Notifications were not allowed.');
  const reg = await navigator.serviceWorker.ready;
  const sub = await freshSubscription(reg);
  await post('/api/push/subscribe', { subscription: sub.toJSON() });
  return sub;
}

export async function disablePush() {
  const sub = await currentSubscription();
  if (sub) {
    await post('/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  }
}

/** Re-send this device's subscription if the server lost it (e.g. after a restore). */
export async function resyncPush() {
  try {
    const old = await currentSubscription();
    if (!old || Notification.permission !== 'granted' || !store.config?.vapidPublicKey) return;
    // Re-made with the current server key if needed, then sent again.
    const sub = sameKey(old) ? old : await freshSubscription(await navigator.serviceWorker.ready);
    await post('/api/push/subscribe', { subscription: sub.toJSON() });
  } catch { /* ignore */ }
}
