// Bedside mode: for overnight shifts. The phone stays awake on its charger (screen wake lock) and
// plays a real alarm sound when something becomes due, because push notifications can be
// silenced by Sleep/Focus modes. Starting it is the tap that browsers require before playing sound.
// The alarm itself lives in lib/bedside-alarm.js, so it keeps going while Today is open.

import { html, useEffect, useState } from '/vendor/htm/standalone.module.js';
import { alarm, alarmItems, quietFor, startAlarm, stopAlarm, ackAll, unmute, patchAlarm, subscribeAlarm, forgetReload } from '../lib/bedside-alarm.js';
import { serverNow } from '../lib/store.js';
import { clock, rel, useTick } from '../lib/ui.js';

// Home Screen web apps on iOS before 18.4 accept the screen wake lock but let Auto-Lock win anyway,
// so iPhones always get the Auto-Lock step.
const IS_IPHONE = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export function useAlarm() {
  const [, set] = useState(0);
  useEffect(() => subscribeAlarm(() => set((x) => x + 1)), []);
  return alarm;
}

export function BedsideView() {
  useTick(10000);
  const a = useAlarm();
  const now = serverNow();
  const { items, next } = alarmItems(undefined, now);
  const ringing = a.on && items.some((i) => !quietFor(i));
  useEffect(() => { forgetReload(); }, []);

  return html`<div class="bedside">
    <div class="row"><h1 class="grow">Bedside mode</h1>${a.on ? html`<button class="btn" onClick=${stopAlarm}>Stop</button>` : html`<a class="btn" href="#today">Back</a>`}</div>
    ${!a.on ? html`<div class="card stack" style="margin-top:12px">
      <p style="margin:0">Leave this phone on its charger with this app open. It stays awake and plays an alarm when a dose or check-in is due, even if Sleep or Focus mode would silence notifications. The alarm keeps working while you use Today; only Stop turns it off.</p>
      <p class="muted small" style="margin:0">Turn the volume up. The alarm uses the media volume.</p>
      <button class="btn big primary" onClick=${startAlarm}>Start bedside mode</button>
    </div>` : html`
      <div class=${`bedside-clock ${ringing ? 'ringing' : ''}`}>${clock(now)}</div>
      <div class="sr-only" role="alert">${ringing ? `Alarm: ${items.filter((i) => !quietFor(i)).map((i) => i.title).join(', ')}` : ''}</div>
      ${a.heard === null && html`<div class="card info stack" style="margin-top:8px"><div><b>Did you hear three beeps?</b></div>
        <div class="grid2"><button class="btn" onClick=${() => patchAlarm({ heard: true })}>Yes</button><button class="btn" onClick=${() => patchAlarm({ heard: false })}>No</button></div></div>`}
      ${a.heard === false && html`<div class="banner offline" style="margin-top:8px"><div>Turn the media volume up. On iPhone, also check the ring/silent switch on the side and turn off Silent mode. Then tap Stop and start again.</div></div>`}
      ${a.slept && html`<div class="banner bad" role="alert" style="margin-top:8px"><div><b>The screen turned off from ${clock(a.slept.from)} to ${clock(a.slept.to)}</b>, so bedside alarms couldn’t ring. Check Today for anything that came due. To stop this, set Auto-Lock to Never while charging (iPhone: Settings › Display & Brightness).</div><button class="btn small" onClick=${() => patchAlarm({ slept: null })}>OK</button></div>`}
      ${a.muted && html`<div class="banner bad" role="alert" style="margin-top:8px"><div><b>Sound is paused by the phone.</b> Tap to turn the alarm sound back on.</div><button class="btn small" onClick=${unmute}>Turn sound on</button></div>`}
      ${a.lockOk === false && html`<div class="banner offline" style="margin-top:8px">This browser couldn’t keep the screen on. Set the screen to stay on while charging, or keep tapping it.</div>`}
      ${a.on && IS_IPHONE && html`<div class="banner info" role="note" style="margin-top:8px"><div><b>iPhone: set Auto-Lock to Never</b> while bedside mode is on (Settings › Display &amp; Brightness › Auto-Lock). Older iPhones let the screen lock even when this app asks it not to, and then the alarm can’t ring.</div></div>`}
      ${items.length === 0 ? html`<div class="card empty" style="margin-top:12px">Nothing due.${next ? html`<br/>Next: <b>${next.med?.name ?? next.routine?.label}</b> at ${clock(next.at)} (${rel(next.at, now)})` : ''}</div>`
      : html`<div class="stack" style="margin-top:12px">${items.map((i) => html`<div class=${`card ${i.overdue ? 'alert' : 'warn'}`}>
          <div class="name">${i.title}</div>
          ${i.detail && html`<div>${i.detail}</div>`}
          <div class=${i.overdue ? 'state-bad' : 'state-wait'}>${i.overdue ? `Overdue — due ${clock(i.at)}` : `Due ${clock(i.at)}`}</div>
        </div>`)}</div>`}
      ${ringing ? html`<button class="btn big primary" style="margin-top:12px" onClick=${ackAll}>I’m on it — stop the alarm</button>` : null}
      <a class="btn block" style="margin-top:10px" href="#today">Open Today to give or record</a>
      <p class="muted small" style="margin-top:10px">The alarm stops when you tap “I’m on it”. If it still isn’t recorded 10 minutes later, it rings again. It keeps ringing for a dose nobody answered, and for the next thing that comes due — on any screen of the app.</p>
    `}
  </div>`;
}
