// First run: create a household, join with an invite, recover admin access, wait for approval.

import { html, useState } from '/vendor/htm/standalone.module.js';
import { post } from '../lib/api.js';
import { Field } from '../lib/ui.js';

const logo = html`<svg class="logo" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="16" fill="#1f5f8b"/><circle cx="32" cy="34" r="17" fill="none" stroke="#fff" stroke-width="5"/><path d="M32 24v11l7 5" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round"/><path d="M24 9h16" stroke="#f0a500" stroke-width="5" stroke-linecap="round"/></svg>`;

function deviceGuess() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android phone';
  return 'Computer';
}

export function Welcome({ config, initialCode, onDone }) {
  const [mode, setMode] = useState(initialCode ? 'join' : config?.setupOpen ? 'choose' : 'join');
  return html`<div class="welcome">
    ${logo}
    <h1 style="margin-top:12px">Med Handoff</h1>
    <p class="muted">Shared medicine timers for families caring in shifts.</p>
    ${mode === 'choose' && html`<div class="stack" style="margin-top:20px">
      <button class="btn big primary" onClick=${() => setMode('setup')}>Set up a new household</button>
      <button class="btn big" onClick=${() => setMode('join')}>I have an invite code</button>
    </div>`}
    ${mode === 'setup' && html`<${Setup} onDone=${onDone} onBack=${() => setMode('choose')} />`}
    ${mode === 'join' && html`<${Join} initialCode=${initialCode} onDone=${onDone} onRecover=${() => setMode('recover')} onBack=${config?.setupOpen ? () => setMode('choose') : null} />`}
    ${mode === 'recover' && html`<${Recover} onDone=${onDone} onBack=${() => setMode('join')} />`}
  </div>`;
}

function Setup({ onDone, onBack }) {
  const [setupCode, setSetupCode] = useState('');
  const [householdName, setHouseholdName] = useState('');
  const [yourName, setYourName] = useState('');
  const [personName, setPersonName] = useState('');
  const [err, setErr] = useState(null);
  const [recovery, setRecovery] = useState(null);
  const [busy, setBusy] = useState(false);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  async function go() {
    setBusy(true);
    setErr(null);
    try {
      const r = await post('/api/setup', { setupCode, householdName: householdName || `${yourName}'s household`, tz, yourName, personName, deviceName: deviceGuess() });
      setRecovery(r.recoveryCode);
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }
  if (recovery) {
    return html`<div class="stack" style="margin-top:20px">
      <div class="card ok"><h2>Household created</h2><p>This is your <b>recovery code</b>. If you lose this phone, it gets you back in as admin.</p><div class="code" style="margin:10px 0">${recovery}</div><p>Write it down or save it in your password manager now. It won’t be shown again.</p></div>
      <button class="btn big primary" onClick=${onDone}>I’ve saved it — continue</button>
    </div>`;
  }
  return html`<div class="stack" style="margin-top:20px">
    <${Field} label="Setup code" help="Printed by the server when it first starts (also in its data folder, setup-code.txt)."><input type="text" value=${setupCode} onInput=${(e) => setSetupCode(e.target.value)} autocapitalize="characters" autocomplete="off" data-autofocus /><//>
    <${Field} label="Your name"><input type="text" value=${yourName} onInput=${(e) => setYourName(e.target.value)} autocomplete="given-name" /><//>
    <${Field} label="Who are you caring for?" help="The name everyone will see, e.g. “Mom”. You can add more people later."><input type="text" value=${personName} onInput=${(e) => setPersonName(e.target.value)} /><//>
    <${Field} label="Household name (optional)"><input type="text" value=${householdName} onInput=${(e) => setHouseholdName(e.target.value)} placeholder="The Garcia family" /><//>
    <p class="muted small">Time zone: ${tz}</p>
    ${err && html`<p class="error-text" role="alert">${err}</p>`}
    <button class="btn big primary" disabled=${busy || !setupCode || !yourName || !personName} onClick=${go}>Create household</button>
    ${onBack && html`<button class="btn block ghost" onClick=${onBack}>Back</button>`}
  </div>`;
}

// On iPhone, Safari and the Home Screen app keep separate sign-ins. Joining in Safari would spend
// the single-use invite where reminders can't work, so we send people to install first.
function iosInSafari() {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  return ios && !standalone;
}

function IosJoinFirst({ code, onAnyway }) {
  return html`<div class="stack" style="margin-top:20px">
    <div class="card info stack">
      <p style="margin:0"><b>On iPhone, add the app to your Home Screen before joining.</b> Reminders only work there, and the Home Screen app signs in separately from Safari.</p>
      <ol style="margin:0;padding-left:22px"><li>Tap <b>Share</b> (square with an arrow) at the bottom of Safari.</li><li>Choose <b>Add to Home Screen</b>, then <b>Add</b>.</li><li>Open <b>Med Handoff</b> from your Home Screen and type this code:</li></ol>
      ${code ? html`<div class="code" style="text-align:center">${code}</div><p class="muted small" style="margin:0">Write it down or take a screenshot. It works once.</p>` : html`<p class="muted small" style="margin:0">Use the invite code you were sent.</p>`}
    </div>
    <button class="btn block ghost" onClick=${onAnyway}>Join here in Safari instead (no reminders)</button>
  </div>`;
}

function Join({ initialCode, onDone, onRecover, onBack }) {
  const [anyway, setAnyway] = useState(false);
  if (iosInSafari() && !anyway) return html`<${IosJoinFirst} code=${initialCode} onAnyway=${() => setAnyway(true)} />`;
  return html`<${JoinForm} initialCode=${initialCode} onDone=${onDone} onRecover=${onRecover} onBack=${onBack} />`;
}

function JoinForm({ initialCode, onDone, onRecover, onBack }) {
  const [code, setCode] = useState(initialCode || '');
  const [name, setName] = useState('');
  const [deviceName, setDeviceName] = useState(deviceGuess());
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  async function go() {
    setBusy(true);
    setErr(null);
    try {
      await post('/api/join', { code, name, deviceName });
      onDone();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }
  return html`<div class="stack" style="margin-top:20px">
    <${Field} label="Invite code"><input type="text" value=${code} onInput=${(e) => setCode(e.target.value)} placeholder="ABCD-EFGH" autocapitalize="characters" autocomplete="off" data-autofocus /><//>
    <${Field} label="Your name" help="If this is a new phone for someone already in the household, use their name."><input type="text" value=${name} onInput=${(e) => setName(e.target.value)} autocomplete="given-name" /><//>
    <${Field} label="Name for this phone"><input type="text" value=${deviceName} onInput=${(e) => setDeviceName(e.target.value)} /><//>
    ${err && html`<p class="error-text" role="alert">${err}</p>`}
    <button class="btn big primary" disabled=${busy || !code || !name} onClick=${go}>Join</button>
    <button class="btn block ghost" onClick=${onRecover}>I’m an admin with a recovery code</button>
    ${onBack && html`<button class="btn block ghost" onClick=${onBack}>Back</button>`}
  </div>`;
}

function Recover({ onDone, onBack }) {
  const [code, setCode] = useState('');
  const [err, setErr] = useState(null);
  const [next, setNext] = useState(null);
  async function go() {
    setErr(null);
    try {
      const r = await post('/api/recover', { code, deviceName: deviceGuess() });
      setNext(r.recoveryCode);
    } catch (e) {
      setErr(e.message);
    }
  }
  if (next) {
    return html`<div class="stack" style="margin-top:20px"><div class="card ok"><p>You’re back in. Your old recovery code no longer works. Your <b>new</b> recovery code is:</p><div class="code" style="margin:10px 0">${next}</div><p>Save it somewhere safe.</p></div><button class="btn big primary" onClick=${onDone}>Continue</button></div>`;
  }
  return html`<div class="stack" style="margin-top:20px">
    <${Field} label="Recovery code"><input type="text" value=${code} onInput=${(e) => setCode(e.target.value)} autocapitalize="characters" autocomplete="off" data-autofocus /><//>
    ${err && html`<p class="error-text" role="alert">${err}</p>`}
    <button class="btn big primary" disabled=${!code} onClick=${go}>Sign in</button>
    <button class="btn block ghost" onClick=${onBack}>Back</button>
  </div>`;
}

export function Pending({ me, onRefresh, onSignOut }) {
  return html`<div class="welcome">${logo}
    <h1 style="margin-top:12px">Waiting for approval</h1>
    <p>Hi ${me?.member?.name}. An admin of <b>${me?.household?.name}</b> needs to approve you before you can see anything. They’ve been notified.</p>
    <div class="stack" style="margin-top:16px"><button class="btn big primary" onClick=${onRefresh}>Check again</button><button class="btn block ghost" onClick=${onSignOut}>Cancel</button></div>
  </div>`;
}
