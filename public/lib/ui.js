// Shared UI pieces: icons, sheet, fields, toast, formatting helpers.

import { html, render, useEffect, useRef, useState } from '/vendor/htm/standalone.module.js';
import { fmtAmount, humanGap } from '/shared/engine.js';
import { store, serverNow } from './store.js';

export { html };

// ---- formatting in the household's time zone ----
export function tz() {
  return store.state?.household?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone;
}
const fmtCache = new Map();
function fmt(opts) {
  const key = tz() + JSON.stringify(opts);
  let f = fmtCache.get(key);
  if (!f) fmtCache.set(key, (f = new Intl.DateTimeFormat(undefined, { timeZone: tz(), ...opts })));
  return f;
}
// A bad time (null, Infinity) shows as "—" rather than throwing and blanking the whole screen.
const safe = (opts) => (ms) => (Number.isFinite(ms) ? fmt(opts).format(new Date(ms)) : '—');
export const clock = safe({ hour: 'numeric', minute: '2-digit' });
export const dayLabel = safe({ weekday: 'long', month: 'short', day: 'numeric' });
export const shortDay = safe({ weekday: 'short', month: 'short', day: 'numeric' });
export const dateTime = safe({ weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
export function sameLocalDay(a, b) {
  const f = fmt({ year: 'numeric', month: 'numeric', day: 'numeric' });
  return f.format(new Date(a)) === f.format(new Date(b));
}
/** "8:05 pm", or "yesterday 8:05 pm", or "Tue 8:05 pm" */
export function when(ms, now = serverNow()) {
  if (sameLocalDay(ms, now)) return clock(ms);
  if (sameLocalDay(ms, now - 86400000)) return `yesterday ${clock(ms)}`;
  if (sameLocalDay(ms, now + 86400000)) return `tomorrow ${clock(ms)}`;
  return `${fmt({ weekday: 'short' }).format(new Date(ms))} ${clock(ms)}`;
}
export function rel(ms, now = serverNow()) {
  if (!Number.isFinite(ms)) return '';
  const d = ms - now;
  if (Math.abs(d) < 60000) return 'now';
  return d > 0 ? `in ${humanGap(d)}` : `${humanGap(-d)} ago`;
}
export { fmtAmount, humanGap };
/** Local "YYYY-MM-DD" and "HH:MM" for an instant (for date/time inputs). */
export function localParts(ms) {
  const p = Object.fromEntries(fmt({ year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

export const memberName = (id) => store.state?.members?.find((m) => m.id === id)?.name || 'Someone';
export const personOf = (id) => store.state?.people?.find((p) => p.id === id);
export const medOf = (id) => store.state?.medicines?.find((m) => m.id === id);

// ---- icons (simple strokes, original) ----
const paths = {
  today: 'M12 7v5l3 2 M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18',
  log: 'M5 5h14 M5 10h14 M5 15h9 M5 20h6',
  meds: 'M8.5 15.5l7-7 M10 4.5a4.95 4.95 0 0 1 7 0l2.5 2.5a4.95 4.95 0 0 1 0 7L14 19.5a4.95 4.95 0 0 1-7 0L4.5 17a4.95 4.95 0 0 1 0-7z',
  more: 'M5 12h.01 M12 12h.01 M19 12h.01',
  close: 'M6 6l12 12 M18 6L6 18',
  back: 'M15 5l-7 7 7 7',
  phone: 'M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2',
  plus: 'M12 5v14 M5 12h14',
  check: 'M5 12.5l4.5 4.5L19 7',
  alert: 'M12 4l9 16H3z M12 10v4 M12 17h.01',
  bell: 'M6 16V11a6 6 0 0 1 12 0v5l2 2H4z M10 20a2 2 0 0 0 4 0',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M4 21a8 8 0 0 1 16 0',
  heart: 'M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.5-7 10-7 10',
  cart: 'M4 5h2l2 10h10l2-7H7 M9 19h.01 M17 19h.01',
  print: 'M7 9V4h10v5 M6 18H4v-7h16v7h-2 M7 14h10v6H7z',
  wifi: 'M2 9a15 15 0 0 1 20 0 M5 12.5a10 10 0 0 1 14 0 M8.5 16a5 5 0 0 1 7 0 M12 19.5h.01',
  edit: 'M4 20h4L19 9l-4-4L4 16z',
  clock: 'M12 7v5l3 2 M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18',
};
export function Icon({ name, label }) {
  return html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden=${label ? undefined : 'true'} role=${label ? 'img' : undefined} aria-label=${label}><path d=${paths[name]} /></svg>`;
}

// ---- sheet (bottom modal) ----
// Open sheets, newest last. The phone's Back closes the newest one; a Back the app made itself (to
// take a closed sheet's entry off the history) is ignored, even if another sheet opened meanwhile.
const sheetStack = [];
let ownBacks = 0;
addEventListener('popstate', () => {
  if (ownBacks > 0) { ownBacks -= 1; return; }
  const top = sheetStack.at(-1);
  if (top && history.state?.mhSheet !== top.mark) { top.popped = true; top.close(); }
});
export function Sheet({ title, onClose, children, label }) {
  const ref = useRef();
  // Escape must call the latest onClose (e.g. one that releases a claim made after opening).
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    // A message left over from the last action must not sit over this sheet's fields.
    toastSet?.(null);
    const prev = document.activeElement;
    const el = ref.current;
    el?.querySelector('[data-autofocus]')?.focus() || el?.focus();
    // Everything outside the sheet is inert while it is open, so keyboard, switch and screen-reader
    // users can't wander onto the screen underneath. Toasts stay announced.
    const made = [];
    for (let node = el?.parentElement; node && node !== document.body; node = node.parentElement) {
      for (const sib of node.parentElement?.children || []) {
        if (sib === node || sib.inert || sib.matches('.toast, [aria-live], script')) continue;
        sib.inert = true;
        made.push(sib);
      }
    }
    // Fallback trap for browsers without `inert`: keep Tab inside the sheet.
    const onKey = (e) => {
      if (e.key === 'Escape') return closeRef.current?.();
      if (e.key !== 'Tab' || !el) return;
      const f = [...el.querySelectorAll('button, [href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])')].filter((x) => !x.disabled && x.offsetParent !== null);
      if (!f.length) return;
      const [a, z] = [f[0], f[f.length - 1]];
      if (!el.contains(document.activeElement)) { e.preventDefault(); a.focus(); }
      else if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); }
      else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
    };
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    // The phone's Back button (or gesture) closes the sheet, the way it would on any app, instead of
    // leaving the screen with the sheet's work half done (a claim left open on the Give sheet).
    const entry = { mark: `sheet-${Math.random().toString(36).slice(2)}`, popped: false, close: () => closeRef.current?.() };
    sheetStack.push(entry);
    try { history.pushState({ ...(history.state || {}), mhSheet: entry.mark }, ''); } catch { /* ignore */ }
    return () => {
      document.removeEventListener('keydown', onKey);
      sheetStack.splice(sheetStack.indexOf(entry), 1);
      // Closed some other way (Cancel, Escape, saved): take its Back entry off again.
      if (!entry.popped && history.state?.mhSheet === entry.mark) { ownBacks += 1; try { history.back(); } catch { ownBacks -= 1; } }
      document.body.style.overflow = '';
      made.forEach((n) => { n.inert = false; });
      prev?.focus?.();
    };
  }, []);
  return html`<div class="sheet-backdrop" onClick=${(e) => e.target === e.currentTarget && onClose?.()}>
    <div class="sheet" role="dialog" aria-modal="true" aria-label=${label || title} tabindex="-1" ref=${ref}>
      <div class="sheet-head">
        <h2>${title}</h2>
        ${onClose && html`<button class="icon-btn" onClick=${onClose} aria-label="Close"><${Icon} name="close" /></button>`}
      </div>
      ${children}
    </div>
  </div>`;
}

// A tap on a <label>'s text, help line or a gap "clicks" its first control. With a group of buttons
// inside (reason presets, the pain grid, Now/Earlier) that silently picks an answer, so in a field
// with more than one control, taps that don't land on a control do nothing.
function guardLabelTap(e) {
  if (e.target.closest('input, select, textarea, button, a, summary')) return;
  if (e.currentTarget.querySelectorAll('input, select, textarea, button').length > 1) e.preventDefault();
}
export function Field({ label, help, children }) {
  return html`<label class="field" onClick=${guardLabelTap}><span>${label}</span>${children}${help && html`<div class="help">${help}</div>`}</label>`;
}

// On the night clocks go back, 1:00–1:59 happens twice. When a typed time is one of those, ask which.
// Nothing is picked until the caregiver answers (unless the sheet opened with an exact time), and
// the forms using this refuse to save until then.
export function WhichHour({ instants, value, onChange }) {
  if (!instants || instants.length < 2) return null;
  const answered = instants.includes(value);
  return html`<div class="stack" style="margin-top:8px">
    <div class=${answered ? 'help' : 'help state-bad'} style=${answered ? '' : 'font-weight:700'}>This time happened twice that night (clocks went back). Which one?</div>
    <${Seg} label="Which time" value=${answered ? value : null} options=${[{ value: instants[0], label: 'First (before clocks went back)' }, { value: instants[1], label: 'Second (after)' }]} onChange=${onChange} />
  </div>`;
}

export function PersonChip({ person }) {
  if (!person) return null;
  return html`<span class="chip" style=${`--c:${person.color}`}><span class="dot"></span>${person.name}</span>`;
}

export function Seg({ value, options, onChange, label }) {
  return html`<div class="seg" role="group" aria-label=${label}>
    ${options.map((o) => html`<button type="button" aria-pressed=${String(value === o.value)} onClick=${() => onChange(o.value)}>${o.label}</button>`)}
  </div>`;
}

export function Scores({ value, onChange, label = 'Score' }) {
  return html`<div class="scores" role="group" aria-label=${label}>
    ${[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => html`<button type="button" aria-pressed=${String(value === n)} onClick=${() => onChange(value === n ? null : n)}>${n}</button>`)}
  </div>`;
}

export function Issues({ issues }) {
  if (!issues?.length) return null;
  const icon = { error: '⛔', block: '⚠️', warn: '⚠️', info: 'ℹ️' };
  return html`<ul class="issues" aria-live="polite">${issues.map((i) => html`<li class=${i.severity}><span aria-hidden="true">${icon[i.severity]}</span><span>${i.text}</span></li>`)}</ul>`;
}

// ---- toast ----
let toastSet = null;
export function toast(msg) { toastSet?.(msg); }
export function ToastHost() {
  const [msg, setMsg] = useState(null);
  useEffect(() => {
    toastSet = (m) => {
      setMsg(m);
      clearTimeout(toastSet.t);
      toastSet.t = setTimeout(() => setMsg(null), 3500);
    };
    return () => (toastSet = null);
  }, []);
  return msg ? html`<div class="toast" role="status">${msg}</div>` : null;
}

/** Re-render every `ms` (for countdowns). */
export function useTick(ms = 15000) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

export function canRecord() {
  const r = store.state?.me?.role;
  return r === 'admin' || r === 'caregiver';
}
export function isAdmin() {
  return store.state?.me?.role === 'admin';
}

/**
 * A question in the app's own theme (not the browser's bright system dialog, which ignores Night
 * mode): resolves true for the main button, false for Cancel, Back or Escape. Without `cancel` it is
 * a notice with one button.
 */
export function ask({ title, text, ok = 'OK', cancel = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    const host = document.createElement('div');
    document.body.append(host);
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      render(null, host);
      host.remove();
      resolve(v);
    };
    render(html`<${Sheet} title=${title} onClose=${() => done(false)}>
      <div class="stack">
        ${String(text).split(/\n\n/).map((para) => html`<p style="white-space:pre-line;margin:0">${para}</p>`)}
        <button class=${`btn big ${danger ? 'danger' : 'primary'}`} data-autofocus onClick=${() => done(true)}>${ok}</button>
        ${cancel && html`<button class="btn block ghost" onClick=${() => done(false)}>${cancel}</button>`}
      </div>
    <//>`, host);
  });
}
