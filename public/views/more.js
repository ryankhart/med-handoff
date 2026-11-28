// More: people & care team, members & devices, notifications, settings, reports, pick-up list,
// routines, episodes, shared ingredients.

import { html, useEffect, useState } from '/vendor/htm/standalone.module.js';
import { fmtAmount, currentOrder, DEFAULT_SETTINGS } from '/shared/engine.js';
import { describeSchedule, validateSchedule } from '/shared/schedule.js';
import { post, patch, del, pref, setPref, wipeLocal, queue, flushQueue, unsentDoses } from '../lib/api.js';
import { store, refresh, disconnectLive, serverNow } from '../lib/store.js';
import { enablePush, disablePush, pushSupport, platform, currentSubscription } from '../lib/push.js';
import { Sheet, Field, Seg, PersonChip, Icon, clock, shortDay, rel, when, memberName, personOf, localParts, toast, isAdmin, canRecord, dateTime, ask } from '../lib/ui.js';
import { applyLook } from '../app.js';

export function MoreView() {
  const s = store.state;
  const admin = isAdmin();
  const pendingCount = s.pending?.length || 0;
  const pickupCount = s.pickup.filter((p) => !p.doneAt).length;
  const links = [
    ['#pickup', 'cart', 'To pick up', pickupCount || null],
    ['#readings', 'heart', 'Readings and trends'],
    ['#team', 'phone', 'Care team contacts'],
    ['#reports', 'print', 'Reports for the nurse'],
    ['#notifications', 'bell', 'Notifications on this phone'],
    ['#bedside', 'clock', 'Bedside mode (overnight alarm)'],
    ['#members', 'user', 'Family and helpers', pendingCount || null],
    ['#people', 'heart', 'People cared for'],
    ['#routines', 'clock', 'Care routines'],
    ['#episodes', 'log', 'Episodes'],
    ...(admin ? [['#groups', 'meds', 'Shared ingredient limits']] : []),
    ['#settings', 'edit', 'Settings'],
  ];
  return html`<h1>More</h1>
    <div class="card tight" style="margin-top:12px"><ul class="list">${links.map(([href, icon, label, badge]) => html`<li><a href=${href} class="row" style="text-decoration:none;color:inherit;min-height:44px"><span class="icon-btn" style="border:0" aria-hidden="true"><${Icon} name=${icon} /></span><span class="grow">${label}</span>${badge ? html`<span class="badge">${badge}</span>` : ''}</a></li>`)}</ul></div>
    <p class="muted" style="margin-top:16px">Signed in as <b>${s.me.name}</b> (${s.me.role}) on “${s.devices.find((d) => d.current)?.deviceName ?? 'this device'}”. ${s.household.name}.</p>
    <button class="btn block" style="margin-top:8px" onClick=${signOut}>Sign out of this phone</button>
    <p class="muted small" style="margin-top:16px">Med Handoff ${store.config?.appVersion ?? ''}. This app helps a household keep track; it doesn’t replace instructions from the hospice team. If in doubt, call them.${store.config?.sourceUrl ? html` Free, open-source software: <a href=${store.config.sourceUrl} target="_blank" rel="noopener noreferrer">source code</a>.` : ''}</p>`;
}

async function signOut() {
  if (!(await ask({ title: 'Sign out?', text: 'Sign out of this phone? You’ll need a new invite code to sign back in.', ok: 'Sign out', danger: true }))) return;
  // Doses saved on this phone but not sent yet would be lost: try to send them first, and if that
  // fails, list them so they go on the paper log before anything is cleared.
  if (queue().length) await flushQueue().catch(() => {});
  const unsent = unsentDoses(store.state);
  if (unsent.length) {
    const list = unsent.map((d) => `• ${d.med} ${d.status === 'given' ? fmtAmount(d.amount, d.unit) : d.status} at ${dateTime(d.at)}`).join('\n');
    if (!(await ask({ title: 'Not sent yet', text: `${unsent.length} dose${unsent.length > 1 ? 's haven’t' : ' hasn’t'} reached the others yet:\n${list}\n\nSigning out deletes ${unsent.length > 1 ? 'them' : 'it'} from this phone. Write ${unsent.length > 1 ? 'them' : 'it'} on the paper log first.`, ok: 'Sign out anyway', cancel: 'Stay signed in', danger: true }))) return;
  }
  // Only clear the phone once the server has really ended the session; otherwise the phone would
  // look signed out while its sign-in still works.
  try {
    await post('/api/signout');
  } catch (e) {
    await ask({ title: 'Still signed in', text: e.status === 0 ? 'Can’t reach the server, so this phone is still signed in. Try again when you have signal, or ask an admin to sign out this device from Family and helpers.' : e.message, cancel: null });
    return;
  }
  await disablePush().catch(() => {});
  wipeLocal();
  disconnectLive();
  location.hash = '';
  location.reload();
}

const Back = () => html`<a href="#more" class="btn small ghost" style="padding-left:0"><${Icon} name="back" /> More</a>`;

// ---------- To pick up ----------
export function PickupView() {
  const s = store.state;
  const [text, setText] = useState('');
  const open = s.pickup.filter((p) => !p.doneAt);
  const done = s.pickup.filter((p) => p.doneAt);
  const lowMeds = s.medicines.filter((m) => m.status === 'active' && m.stockQty != null && m.stockLow != null && m.stockQty <= m.stockLow);
  async function add() {
    try { await post('/api/pickup', { text }); setText(''); refresh(); } catch (e) { toast(e.message); }
  }
  // The list redraws from the server's answer, so a refused tick never stays checked.
  // (a refused tick remounts the checkbox, unchecked)
  const [fails, setFails] = useState(0);
  const tick = (p, done) => patch(`/api/pickup/${p.id}`, { done }).then(refresh).catch((e) => { toast(e.message); setFails((n) => n + 1); });
  const stillLow = (p) => p.auto && lowMeds.some((m) => m.id === p.medicineId);
  return html`<${Back} /><h1>To pick up</h1>
    ${canRecord() && html`<div class="row" style="margin-top:12px"><input type="text" value=${text} onInput=${(e) => setText(e.target.value)} placeholder="e.g. Morphine refill, mouth swabs" onKeyDown=${(e) => e.key === 'Enter' && text.trim() && add()} aria-label="Item" /><button class="btn primary" disabled=${!text.trim()} onClick=${add}>Add</button></div>`}
    ${lowMeds.length > 0 && html`<div class="card warn" style="margin-top:12px">Running low: ${lowMeds.map((m) => `${m.name} (${fmtAmount(m.stockQty, currentOrder(m, Date.now())?.unit)})`).join(', ')}</div>`}
    <div class="card tight" style="margin-top:12px">${open.length === 0 ? html`<div class="empty">Nothing to pick up.</div>` : html`<ul class="list">${open.map((p) => html`<li>${stillLow(p)
      ? html`<div class="row"><span class="grow">${p.text} <span class="pill muted">auto</span><div class="muted small">Comes off the list when the refill is recorded · ${shortDay(p.addedAt)}</div></span>${canRecord() && html`<a class="btn small" href="#meds">Record refill</a>`}</div>`
      : html`<label class="check"><input type="checkbox" key=${`${p.id}:${fails}`} onChange=${() => tick(p, true)} disabled=${!canRecord()} /><span class="grow">${p.text}${p.auto ? html` <span class="pill muted">auto</span>` : ''}<div class="muted small">${p.addedBy ? memberName(p.addedBy) : 'Low stock'} · ${shortDay(p.addedAt)}</div></span></label>`}</li>`)}</ul>`}</div>
    ${done.length > 0 && html`<details style="margin-top:12px"><summary>Picked up (last 7 days)</summary><ul class="list">${done.map((p) => html`<li class="row"><s class="grow">${p.text}</s><span class="muted small">${memberName(p.doneBy)} ${shortDay(p.doneAt)}</span>${canRecord() && html`<button class="btn small" onClick=${() => tick(p, false)}>Undo</button>`}</li>`)}</ul></details>`}
    <p class="muted" style="margin-top:12px">Refills on a stock-tracked medicine: use Medicines → Stock → Refill so the count stays right.</p>`;
}

// ---------- Care team ----------
export function TeamView() {
  const s = store.state;
  const [edit, setEdit] = useState(null);
  return html`<${Back} /><h1>Care team</h1>
    ${s.people.filter((p) => p.status !== 'archived').map((p) => html`<div class="section"><${PersonChip} person=${p} />${isAdmin() && html`<button class="btn small" onClick=${() => setEdit(p)}>Edit</button>`}</div>
      <div class="card tight">${p.careTeam.length === 0 ? html`<div class="empty">No contacts yet.${isAdmin() ? ' Add the hospice on-call number first.' : ''}</div>` : html`<ul class="list">${p.careTeam.map((c) => html`<li class="row"><div class="grow"><b>${c.label}</b> ${c.name}${c.note && html`<div class="muted small">${c.note}</div>`}</div>${c.phone && html`<a class="btn primary" href=${`tel:${c.phone.replace(/[^\d+#*]/g, '')}`} aria-label=${`Call ${c.label} ${c.name}`}><${Icon} name="phone" /> Call</a>`}</li>`)}</ul>`}</div>
      ${p.notes && html`<div class="card tight muted" style="margin-top:8px">${p.notes}</div>`}`)}
    ${edit && html`<${TeamEditor} person=${edit} onClose=${() => setEdit(null)} />`}`;
}
function TeamEditor({ person, onClose }) {
  const [list, setList] = useState(person.careTeam.length ? person.careTeam : [{ label: 'Hospice on-call', name: '', phone: '', note: '' }]);
  const [notes, setNotes] = useState(person.notes);
  const up = (i, k, v) => setList(list.map((c, j) => (j === i ? { ...c, [k]: v } : c)));
  async function save() {
    try { await patch(`/api/people/${person.id}`, { careTeam: list, notes }); toast('Saved'); refresh(); onClose(); } catch (e) { toast(e.message); }
  }
  return html`<${Sheet} title=${`Care team for ${person.name}`} onClose=${onClose}><div class="stack">
    ${list.map((c, i) => html`<div class="card stack">
      <div class="grid2"><${Field} label="Role"><input type="text" value=${c.label} onInput=${(e) => up(i, 'label', e.target.value)} placeholder="Hospice nurse" /><//><${Field} label="Name"><input type="text" value=${c.name} onInput=${(e) => up(i, 'name', e.target.value)} /><//></div>
      <${Field} label="Phone"><input type="tel" value=${c.phone} onInput=${(e) => up(i, 'phone', e.target.value)} /><//>
      <${Field} label="Note"><input type="text" value=${c.note} onInput=${(e) => up(i, 'note', e.target.value)} placeholder="24 hours; ask for the on-call nurse" /><//>
      <button class="btn small danger" onClick=${() => setList(list.filter((_, j) => j !== i))}>Remove</button>
    </div>`)}
    <button class="btn" onClick=${() => setList([...list, { label: '', name: '', phone: '', note: '' }])}>Add contact</button>
    <${Field} label=${`Notes about ${person.name}`} help="Allergies, wishes, what helps — shown on the care team page and the report."><textarea value=${notes} onInput=${(e) => setNotes(e.target.value)}></textarea><//>
    <button class="btn big primary" onClick=${save}>Save</button>
  </div><//>`;
}

// ---------- People ----------
export function PeopleView() {
  const s = store.state;
  const [name, setName] = useState('');
  const admin = isAdmin();
  async function add() {
    try { await post('/api/people', { name }); setName(''); toast('Added'); refresh(); } catch (e) { toast(e.message); }
  }
  async function setStatus(p, status) {
    const msg = { paused: `Pause all reminders for ${p.name}? Use this if they’re in hospital or care is on hold.`, archived: `Archive ${p.name}? Reminders stop and they’re hidden from Today. Their records stay available for reports.`, active: `Turn reminders back on for ${p.name}?` }[status];
    if (!(await ask({ title: { paused: 'Pause reminders?', archived: 'Archive?', active: 'Turn reminders on?' }[status], text: msg, ok: { paused: 'Pause', archived: 'Archive', active: 'Turn on' }[status], danger: status !== 'active' }))) return;
    try { await patch(`/api/people/${p.id}`, { status }); refresh(); } catch (e) { toast(e.message); }
  }
  return html`<${Back} /><h1>People cared for</h1>
    <div class="stack" style="margin-top:12px">${s.people.map((p) => html`<div class="card row"><div class="grow"><${PersonChip} person=${p} /> ${p.status !== 'active' && html`<span class="pill warn">${p.status === 'paused' ? 'Reminders paused' : 'Archived'}</span>`}</div>
      ${admin && html`<div class="row">${p.status === 'active' ? html`<button class="btn small" onClick=${() => setStatus(p, 'paused')}>Pause</button><button class="btn small" onClick=${() => setStatus(p, 'archived')}>Archive</button>` : html`<button class="btn small" onClick=${() => setStatus(p, 'active')}>Reactivate</button>`}</div>`}</div>`)}</div>
    ${admin && html`<div class="row" style="margin-top:12px"><input type="text" value=${name} onInput=${(e) => setName(e.target.value)} placeholder="Name, e.g. Mom" aria-label="Name" /><button class="btn primary" disabled=${!name.trim()} onClick=${add}>Add</button></div>`}`;
}

// ---------- Members ----------
export function MembersView() {
  const s = store.state;
  const admin = isAdmin();
  const [invite, setInvite] = useState(null);
  const [recovery, setRecovery] = useState(null);
  async function makeInvite(role, memberId) {
    try { setInvite(await post('/api/invites', { role, memberId, hours: 24 })); refresh(); } catch (e) { toast(e.message); }
  }
  const act = (fn) => fn().then(refresh).catch((e) => toast(e.message));
  return html`<${Back} /><h1>Family and helpers</h1>
    ${admin && s.pending.length > 0 && html`<div class="section"><h2>Waiting for approval</h2></div><div class="stack">${s.pending.map((m) => html`<div class="card warn row"><div class="grow"><b>${m.name}</b> wants to join as ${m.role}<div class="muted small">${rel(m.createdAt)}. Only approve people you invited.</div></div>
      <button class="btn small primary" onClick=${() => act(() => post(`/api/members/${m.id}/approve`))}>Approve</button><button class="btn small" onClick=${() => act(() => post(`/api/members/${m.id}/reject`))}>Reject</button></div>`)}</div>`}
    <div class="section"><h2>Members</h2></div>
    <div class="stack">${s.members.filter((m) => m.status === 'active').map((m) => html`<${MemberCard} m=${m} onDeviceInvite=${() => makeInvite(m.role, m.id)} />`)}</div>
    ${admin && html`<div class="section"><h2>Invite someone</h2></div>
      <div class="card stack"><p>Each invite works once and expires in 24 hours. New people wait until you approve them.</p>
        <div class="grid3"><button class="btn" onClick=${() => makeInvite('caregiver')}>Caregiver</button><button class="btn" onClick=${() => makeInvite('viewer')}>Viewer</button><button class="btn" onClick=${() => makeInvite('admin')}>Admin</button></div>
        <p class="muted small">Caregivers give and record doses. Viewers can only look. Admins also manage medicines and people.</p>
        ${s.invites.length > 0 && html`<div class="muted small">Unused invites: ${s.invites.map((i) => html`<span>${i.role}${i.memberId ? ` (device for ${memberName(i.memberId)})` : ''}, expires ${when(i.expiresAt)} <button class="btn small ghost" onClick=${() => act(() => del(`/api/invites/${i.id}`))}>Cancel</button></span>`)}</div>`}
      </div>
      <div class="section"><h2>Your recovery code</h2></div>
      <div class="card"><p>If you lose your phone, a recovery code gets you back in as admin. Making a new one cancels the old one.</p>
        ${recovery ? html`<div class="code">${recovery}</div><p class="muted">Write it down and keep it somewhere safe. It won’t be shown again.</p>` : html`<button class="btn" onClick=${() => post('/api/recovery-code').then((r) => setRecovery(r.recoveryCode)).catch((e) => toast(e.message))}>Make a new recovery code</button>`}
      </div>`}
    ${invite && html`<${InviteSheet} invite=${invite} onClose=${() => setInvite(null)} />`}`;
}

function MemberCard({ m, onDeviceInvite }) {
  const s = store.state;
  const admin = isAdmin();
  const self = m.id === s.me.id;
  const devices = s.devices.filter((d) => d.memberId === m.id);
  const pushOk = s.pushHealthy.includes(m.id);
  const act = (fn) => fn().then(refresh).catch((e) => toast(e.message));
  async function remove() {
    if (!(await ask({ title: `Remove ${m.name}?`, text: `Remove ${m.name} from the household? Their devices are signed out right away. Their past entries stay.`, ok: 'Remove', danger: true }))) return;
    act(() => patch(`/api/members/${m.id}`, { status: 'removed' }));
  }
  return html`<div class="card">
    <div class="row"><span class="dot" style=${`--c:${m.color};width:20px;height:20px`}></span><div class="grow"><b>${m.name}</b>${self ? ' (you)' : ''} <span class="muted">· ${m.role}</span>${m.onShift && html` <span class="pill ok">on shift</span>`}</div>
      <span class=${`pill ${pushOk ? 'ok' : 'bad'}`}>${pushOk ? 'notifications on' : 'no notifications'}</span></div>
    ${(admin || self) && devices.length > 0 && html`<ul class="list" style="margin-top:6px">${devices.map((d) => html`<li class="row small"><div class="grow">${d.deviceName}${d.current ? ' (this phone)' : ''}<div class="muted">seen ${rel(d.lastSeenAt)}${d.push ? d.push.ok ? ` · last notification accepted by the push service ${d.push.lastOkAt ? rel(d.push.lastOkAt) : 'not yet'}` : ` · notifications failing (${d.push.lastError})` : ' · notifications off'}${d.clockSkewMs && Math.abs(d.clockSkewMs) > 120000 ? ` · clock off by ${Math.round(Math.abs(d.clockSkewMs) / 60000)} min` : ''}</div></div>
      ${d.push && admin && html`<button class="btn small" onClick=${() => act(() => post('/api/push/test', { sessionId: d.id }).then(() => toast('Test sent')))}>Test</button>`}
      ${!d.current && html`<button class="btn small danger" onClick=${async () => (await ask({ title: 'Sign out this device?', text: `Sign out “${d.deviceName}”? Its saved data is wiped next time it connects.`, ok: 'Sign out', danger: true })) && act(() => del(`/api/sessions/${d.id}`))}>Sign out</button>`}</li>`)}</ul>`}
    ${admin && html`<div class="row wrap" style="margin-top:8px">
      <button class="btn small" onClick=${onDeviceInvite}>Add a device for ${self ? 'me' : m.name}</button>
      ${!self && html`<select class="btn small" style="width:auto;min-height:38px" value=${m.role} onChange=${(e) => act(() => patch(`/api/members/${m.id}`, { role: e.target.value }))} aria-label="Role"><option value="caregiver">caregiver</option><option value="viewer">viewer</option><option value="admin">admin</option></select>`}
      ${!self && html`<button class="btn small danger" onClick=${remove}>Remove</button>`}
    </div>`}
  </div>`;
}

function InviteSheet({ invite, onClose }) {
  const [copied, setCopied] = useState(false);
  async function share() {
    const text = `Join our Med Handoff household: ${invite.url} (code ${invite.code}, works once, expires in 24 hours)`;
    try {
      if (navigator.share) await navigator.share({ title: 'Med Handoff invite', text, url: invite.url });
      else { await navigator.clipboard.writeText(text); setCopied(true); }
    } catch { /* cancelled */ }
  }
  return html`<${Sheet} title=${invite.memberId ? `Add a device for ${memberName(invite.memberId)}` : `Invite a ${invite.role}`} onClose=${onClose}><div class="stack" style="text-align:center">
    <p>Scan with the new phone’s camera, or open the app there and type the code.</p>
    <div class="qr" dangerouslySetInnerHTML=${{ __html: invite.qrSvg }}></div>
    <div class="code">${invite.code}</div>
    <p class="muted">Works once. Expires ${when(invite.expiresAt)}.${invite.memberId ? '' : ' You’ll need to approve them after they join.'}</p>
    <button class="btn big primary" onClick=${share}>${copied ? 'Copied' : 'Share invite link'}</button>
    <p class="muted small">Send it only to the person it’s for — anyone with the link can ask to join.</p>
  </div><//>`;
}

// ---------- Notifications ----------
export function NotificationsView() {
  const s = store.state;
  const me = s.members.find((m) => m.id === s.me.id);
  const [sub, setSub] = useState(undefined);
  const [busy, setBusy] = useState(false);
  const sup = pushSupport();
  const p = platform();
  const device = s.devices.find((d) => d.current);
  useEffect(() => { currentSubscription().then(setSub).catch(() => setSub(null)); }, [s.household.version]);
  async function on() {
    setBusy(true);
    try { await enablePush(); setSub(await currentSubscription()); toast('Notifications are on'); refresh(); } catch (e) { toast(e.message === 'denied' ? 'Notifications are blocked in this browser’s settings' : e.message); } finally { setBusy(false); }
  }
  async function off() { await disablePush(); setSub(null); refresh(); }
  async function test() {
    // "Accepted" means the push service took it; whether the phone shows it is up to the phone.
    try { await post('/api/push/test'); toast('The push service accepted the test. If nothing shows on this phone within a minute, check the settings below.'); setTimeout(refresh, 4000); } catch (e) { toast(e.message); }
  }
  const prefs = (k, v) => patch(`/api/members/${s.me.id}`, { [k]: v }).then(refresh).catch((e) => toast(e.message));
  return html`<${Back} /><h1>Notifications</h1>
    <div class="card stack" style="margin-top:12px">
      ${sup.why === 'ios-install' ? html`<${IosInstall} />` : sup.why === 'denied' ? html`<p class="error-text">Notifications are blocked for this site. Open your browser’s site settings, allow notifications, then come back.</p>` : !sup.ok ? html`<p class="error-text">${sup.why}</p>` : sub ? html`
        <p class="state-ok">On for this phone.</p>
        <div class="muted">${device?.push?.ok ? device.push.lastOkAt ? `The push service last accepted a notification for this phone ${rel(device.push.lastOkAt)}. Whether it rang depends on the phone’s settings below.` : 'No notification sent to this phone yet.' : device?.push ? 'The last notification to this phone failed. Try turning them off and on.' : ''}</div>
        <div class="grid2"><button class="btn" onClick=${test}>Send a test</button><button class="btn" onClick=${off}>Turn off</button></div>`
      : html`<p>Turn on notifications so this phone rings when a dose is due.</p><button class="btn big primary" disabled=${busy} onClick=${on}>Turn on notifications</button>`}
    </div>
    <${ServerHealth} />
    <div class="section"><h2>Make sure it can ring</h2></div>
    <div class="card stack">
      <p style="margin:0">Phones on <b>Do Not Disturb</b>, <b>Sleep</b>, <b>Focus</b> or <b>battery saver</b> can stay silent overnight. Check these once on each phone:</p>
      <ol style="margin:0;padding-left:22px">
        ${p.ios ? html`<li>Settings → Focus → Sleep (and Do Not Disturb) → Apps → add <b>Med Handoff</b>.</li><li>Settings → Notifications → Med Handoff → allow, with <b>Sounds</b> and <b>Time Sensitive</b> on.</li>`
        : p.android ? html`<li>Settings → Notifications → Do Not Disturb → Apps → allow your browser (or the installed app).</li><li>Settings → Apps → your browser → Battery → <b>Unrestricted</b>.</li><li>Long-press a reminder → make sure it’s set to <b>Alert</b> with sound.</li>`
        : html`<li>Allow this site to show notifications, and turn off Focus/Do Not Disturb while on shift.</li>`}
        <li>Lock the screen, then use <b>Send a test</b> above from another phone or ask someone to — and check it rings.</li>
      </ol>
      <p class="muted small" style="margin:0">If a dose isn’t recorded, reminders go to everyone after ${s.settings.overdueAfterMin} minutes. For overnight shifts, <b>bedside mode</b> keeps this phone awake on its charger and plays a loud alarm sound when something is due.</p>
      <a class="btn" href="#bedside">Open bedside mode</a>
    </div>
    <div class="section"><h2>Who gets what</h2></div>
    <div class="card stack">
      <label class="check"><input type="checkbox" checked=${me.alwaysNotify} onChange=${(e) => prefs('alwaysNotify', e.target.checked)} /> Always notify me, even when I’m not on shift</label>
      <${Field} label="When a dose is overdue" help="Reminders go first to whoever is on shift (or everyone, if no one is).">
        <select value=${me.escalation} onChange=${(e) => prefs('escalation', e.target.value)}>
          <option value="first">Tell me at the first overdue reminder</option><option value="second">Only if it’s still not given after the second</option><option value="none">Don’t tell me about overdue doses</option>
        </select>
      <//>
      <label class="check"><input type="checkbox" checked=${me.digest} onChange=${(e) => prefs('digest', e.target.checked)} /> Daily “to pick up” summary</label>
    </div>`;
}

// "Reminders last checked at …": warns when the server's reminder loop has stopped.
function ServerHealth() {
  const sv = store.state.server;
  if (!sv) return null;
  const now = Date.now();
  const stale = !sv.lastTickAt || now - sv.lastTickAt > 2 * 60000;
  return html`<div class=${`card ${stale ? 'alert' : ''}`} style="margin-top:12px">
    <div class=${stale ? 'state-bad' : 'state-ok'}>${sv.lastTickAt ? `Reminder checks last ran ${rel(sv.lastTickAt)} (${clock(sv.lastTickAt)})` : 'Reminder checks have not run yet'}</div>
    ${stale && html`<div>The server may be asleep or stopped. No reminders will be sent until it’s back — use phone alarms meanwhile and tell whoever runs the server.</div>`}
    ${sv.journalCopy && !sv.journalCopy.ok && html`<div class="state-bad" style="margin-top:6px">The backup copy of sign-outs and removed people failed (${clock(sv.journalCopy.at)}); it is retried every minute. Until it works, a restore from the backup folder alone could let a signed-out phone back in. Tell whoever runs the server.</div>`}
    ${sv.backup && html`<div class=${`small ${sv.backup.ok ? 'muted' : 'state-bad'}`}>${sv.backup.ok ? `Last backup ${rel(sv.backup.at)}${sv.backup.copied ? ', with a copy in the backup folder' : ''}.` : `The last backup failed ${rel(sv.backup.at)}. Tell whoever runs the server.`}</div>`}
    <div class="muted small">${sv.heartbeat ? (sv.heartbeat.ok ? `Outside alarm: on (last ping ${rel(sv.heartbeat.at)}). It alerts the admin if the server goes quiet.` : sv.heartbeat.at ? 'Outside alarm: the last ping failed.' : 'Outside alarm: set, waiting for the first ping.') : 'Outside alarm: not set up (HEARTBEAT_URL). Ask whoever runs the server.'}</div>
  </div>`;
}

export function IosInstall() {
  const [code, setCode] = useState(null);
  const [err, setErr] = useState(null);
  async function getCode() {
    try { setCode(await post('/api/me/device-code')); } catch (e) { setErr(e.message); }
  }
  return html`<div class="stack"><p><b>On iPhone, notifications only work after you add this app to your Home Screen.</b></p>
    <ol style="margin:0;padding-left:22px"><li>Tap the <b>Share</b> button (square with an arrow) at the bottom of Safari.</li><li>Choose <b>Add to Home Screen</b>, then <b>Add</b>.</li><li>Open <b>Med Handoff</b> from your Home Screen. It signs in separately, so type a sign-in code there.</li></ol>
    ${code ? html`<div class="code" style="text-align:center">${code.code}</div><p class="muted small" style="margin:0">Type this in the Home Screen app under “I have an invite code”. It works once and expires ${when(code.expiresAt)}.</p>` : html`<button class="btn" onClick=${getCode}>Get a sign-in code for the Home Screen app</button>`}
    ${err && html`<p class="error-text">${err}</p>`}
    <p class="muted small">Needs iOS 16.4 or later.</p></div>`;
}

// ---------- Settings ----------
export function SettingsView() {
  const s = store.state;
  const admin = isAdmin();
  const set = s.settings;
  const [theme, setTheme] = useState(pref('theme', 'system'));
  const [size, setSize] = useState(pref('size', 'normal'));
  const [hh, setHh] = useState({ name: s.household.name, tz: s.household.tz, ...set });
  const up = (k, v) => setHh((x) => ({ ...x, [k]: v }));
  function look(k, v) {
    setPref(k, v);
    k === 'theme' ? setTheme(v) : setSize(v);
    applyLook();
  }
  async function save() {
    const settings = {};
    for (const k of Object.keys(DEFAULT_SETTINGS)) settings[k] = typeof DEFAULT_SETTINGS[k] === 'number' ? Number(hh[k]) : hh[k];
    try { await patch('/api/household', { name: hh.name, tz: hh.tz, settings }); toast('Saved'); refresh(); } catch (e) { toast(e.message); }
  }
  const zones = Intl.supportedValuesOf ? Intl.supportedValuesOf('timeZone') : [s.household.tz];
  return html`<${Back} /><h1>Settings</h1>
    <div class="section"><h2>This phone</h2></div>
    <div class="card stack">
      <${Field} label="Look"><${Seg} label="Theme" value=${theme} options=${[{ value: 'system', label: 'Auto' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }, { value: 'night', label: 'Night' }, { value: 'contrast', label: 'High contrast' }]} onChange=${(v) => look('theme', v)} /><//>
      <p class="muted small">Night is a dim amber look for checking doses in a dark room.</p>
      <${Field} label="Text size"><${Seg} label="Text size" value=${size} options=${[{ value: 'normal', label: 'Normal' }, { value: 'large', label: 'Large' }, { value: 'xlarge', label: 'Extra large' }]} onChange=${(v) => look('size', v)} /><//>
    </div>
    ${s.household.remindersPausedReason && admin && html`<div class="card alert" style="margin-top:12px"><b>Reminders are paused:</b> ${s.household.remindersPausedReason}<div style="margin-top:8px"><button class="btn primary" onClick=${() => post('/api/household/resume-reminders').then(refresh)}>I’ve checked recent doses — resume reminders</button></div></div>`}
    <div class="section"><h2>Household</h2></div>
    <div class="card stack">
      <${Field} label="Name"><input type="text" value=${hh.name} disabled=${!admin} onInput=${(e) => up('name', e.target.value)} /><//>
      <${Field} label="Time zone" help="Dose times follow this zone. Change it only if the household moves."><select value=${hh.tz} disabled=${!admin} onChange=${(e) => up('tz', e.target.value)}>${zones.map((z) => html`<option value=${z} selected=${z === hh.tz}>${z}</option>`)}</select><//>
      <${Field} label="What notifications show on the lock screen"><select value=${hh.lockScreen} disabled=${!admin} onChange=${(e) => up('lockScreen', e.target.value)}><option value="person">The person’s name only (“Dose for Mom”)</option><option value="full">Person and medicine</option><option value="none">Nothing personal (“A dose is due”)</option></select><//>
      <div class="grid2">
        <${Field} label="Show as due (min before)"><input type="number" inputmode="numeric" value=${hh.dueEarlyMin} disabled=${!admin} onInput=${(e) => up('dueEarlyMin', e.target.value)} /><//>
        <${Field} label="Overdue after (min)"><input type="number" inputmode="numeric" value=${hh.overdueAfterMin} disabled=${!admin} onInput=${(e) => up('overdueAfterMin', e.target.value)} /><//>
        <${Field} label="Missed after (min)"><input type="number" inputmode="numeric" value=${hh.missedAfterMin} disabled=${!admin} onInput=${(e) => up('missedAfterMin', e.target.value)} /><//>
        <${Field} label="Warn if same medicine given within (min)"><input type="number" inputmode="numeric" min="15" max="720" value=${hh.recentGapMin} disabled=${!admin} onInput=${(e) => up('recentGapMin', e.target.value)} /><//>
        <${Field} label="Shifts end automatically after (h)"><input type="number" inputmode="numeric" value=${hh.shiftMaxHours} disabled=${!admin} onInput=${(e) => up('shiftMaxHours', e.target.value)} /><//>
        <${Field} label="Caregivers can backdate up to (h)"><input type="number" inputmode="numeric" value=${hh.backdateHours} disabled=${!admin} onInput=${(e) => up('backdateHours', e.target.value)} /><//>
        <${Field} label="“I’m giving this” lasts (min)"><input type="number" inputmode="numeric" value=${hh.claimMinutes} disabled=${!admin} onInput=${(e) => up('claimMinutes', e.target.value)} /><//>
        <${Field} label="Daily pick-up summary at"><input type="time" value=${hh.digestTime} disabled=${!admin} onInput=${(e) => up('digestTime', e.target.value)} /><//>
      </div>
      ${admin && html`<button class="btn big primary" onClick=${save}>Save household settings</button>`}
    </div>`;
}

// ---------- Reports ----------
export function ReportsView() {
  const s = store.state;
  const people = s.people;
  const lp = localParts(Date.now());
  const weekAgo = localParts(Date.now() - 6 * 86400000);
  const [pid, setPid] = useState(people[0]?.id);
  const [from, setFrom] = useState(weekAgo.date);
  const [to, setTo] = useState(lp.date);
  const [episode, setEpisode] = useState('');
  const [link, setLink] = useState(null);
  const q = new URLSearchParams({ personId: pid || '', from, to, ...(episode ? { episodeId: episode } : {}) }).toString();
  const eps = s.episodes.filter((e) => e.personId === pid);
  // An episode belongs to one person: changing the person clears it.
  useEffect(() => { if (episode && !eps.some((e) => e.id === episode)) setEpisode(''); }, [pid, episode, eps.length]);
  async function share() {
    try { setLink(await post('/api/share-links', { personId: pid, days: 7, label: 'Hospice nurse' })); refresh(); } catch (e) { toast(e.message); }
  }
  return html`<${Back} /><h1>Reports</h1>
    <div class="card stack" style="margin-top:12px">
      ${people.length > 1 && html`<${Seg} label="Person" value=${pid} options=${people.map((p) => ({ value: p.id, label: p.name }))} onChange=${setPid} />`}
      ${eps.length > 0 && html`<${Field} label="Episode (optional)"><select value=${episode} onChange=${(e) => setEpisode(e.target.value)}><option value="">Use dates below</option>${eps.map((e) => html`<option value=${e.id}>${e.title}</option>`)}</select><//>`}
      ${!episode && html`<div class="grid2 dates"><${Field} label="From"><input type="date" value=${from} onInput=${(e) => setFrom(e.target.value)} /><//><${Field} label="To"><input type="date" value=${to} onInput=${(e) => setTo(e.target.value)} /><//></div>`}
      <a class="btn big primary" href=${`/report?${q}`} target="_blank" rel="noopener">Open printable report</a>
      <a class="btn block" href=${`/api/export.csv?${q}`} download>Download spreadsheet (CSV)</a>
      <p class="muted small">The report has every dose with who gave it, override reasons, corrections, readings, notes, and a day-by-day administration grid.</p>
    </div>
    <div class="card stack" style="margin-top:12px">
      <div><b>Paper backup</b></div>
      <p class="muted small" style="margin:0">A blank log with the current medicines, to keep by the bed in case phones or the server are down.</p>
      <a class="btn block" href=${`/report?paper=1&personId=${encodeURIComponent(pid || '')}`} target="_blank" rel="noopener">Print a blank paper log</a>
    </div>
    ${isAdmin() && html`<div class="section"><h2>Share with the nurse</h2></div>
      <div class="card stack"><p>A read-only link to the last 7 days as they are right now; entries made later aren’t added. It stops working after 7 days, or when you turn it off.</p>
        <button class="btn" onClick=${share}>Make a link</button>
        ${link && html`<div class="card info small" style="word-break:break-all">${link.url}</div>${!link.publicUrlSet && link.url.startsWith('http:') && html`<p class="error-text small">This link isn’t encrypted (http). Set PUBLIC_URL to the app’s https address before sharing it outside this network.</p>`}<button class="btn small" onClick=${() => (navigator.share ? navigator.share({ url: link.url, title: 'Medication record' }) : navigator.clipboard.writeText(link.url).then(() => toast('Copied'))).catch(() => {})}>Share link</button>`}
        ${s.shareLinks.length > 0 && html`<ul class="list">${s.shareLinks.map((l) => html`<li class="row"><span class="grow">${personOf(l.personId)?.name} · ${l.label || 'link'} · until ${shortDay(l.expiresAt)}<br/><span class="muted small">${l.opens ? `Opened ${l.opens}× from ${l.places} place${l.places > 1 ? 's' : ''}, last ${when(l.lastOpenedAt)}` : 'Not opened yet'}</span></span><button class="btn small danger" onClick=${() => post(`/api/share-links/${l.id}/revoke`).then(refresh)}>Turn off</button></li>`)}</ul>`}
      </div>`}`;
}

// ---------- Routines ----------
export function RoutinesView() {
  const s = store.state;
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(null);
  return html`<${Back} /><div class="row"><h1 class="grow">Care routines</h1>${isAdmin() && html`<button class="btn primary" onClick=${() => setAdding(true)}>Add</button>`}</div>
    <p class="muted">Regular care that isn’t a medicine: turning, mouth care, checking temperature. They appear in Today when due.</p>
    <div class="stack" style="margin-top:12px">${s.routines.length === 0 ? html`<div class="card empty">No routines yet.</div>` : s.routines.map((r) => html`<div class="card row"><div class="grow"><b>${r.label}</b> <span class="muted">· ${personOf(r.personId)?.name}</span><div class="muted">${describeSchedule(r.schedule, (hm) => new Date(2000, 0, 1, +hm.slice(0, 2), +hm.slice(3, 5)).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })).replace('after the last dose', 'after it was last done')}${r.readingType ? ` · records ${r.readingType}` : ''}</div>${r.status !== 'active' && html`<span class="pill warn">${r.status}</span>`}</div>
      ${isAdmin() && html`<div class="row"><button class="btn small" onClick=${() => patch(`/api/routines/${r.id}`, { status: r.status === 'active' ? 'paused' : 'active' }).then(refresh)}>${r.status === 'active' ? 'Pause' : 'Resume'}</button><button class="btn small" onClick=${() => setEditing(r)}>Change</button><button class="btn small danger" onClick=${async () => (await ask({ title: 'Delete this routine?', text: `“${r.label}” stops coming due. What was already recorded stays in the log.`, ok: 'Delete', danger: true })) && patch(`/api/routines/${r.id}`, { status: 'deleted' }).then(refresh)}>Delete</button></div>`}</div>`)}</div>
    ${adding && html`<${RoutineEditor} onClose=${() => setAdding(false)} />`}
    ${editing && html`<${RoutineEditor} routine=${editing} onClose=${() => setEditing(null)} />`}`;
}
// Add or change a routine: at set times of day, or every few hours counted from when it was last done.
function RoutineEditor({ routine = null, onClose }) {
  const s = store.state;
  const people = s.people.filter((p) => p.status !== 'archived');
  const sch = routine?.schedule;
  const [pid, setPid] = useState(routine?.personId ?? people[0]?.id);
  const [label, setLabel] = useState(routine?.label ?? '');
  const [kind, setKind] = useState(sch?.kind === 'times' ? 'times' : 'after');
  const [every, setEvery] = useState(sch?.kind === 'interval' ? sch.everyMinutes : 120);
  const [times, setTimes] = useState(sch?.kind === 'times' ? sch.times : ['08:00', '20:00']);
  const [readingType, setReadingType] = useState(routine?.readingType ?? '');
  const [err, setErr] = useState(null);
  const setTime = (i, v) => setTimes(times.map((t, j) => (j === i ? v : t)));
  async function save() {
    try {
      const schedule = kind === 'times'
        ? { kind: 'times', times: [...new Set(times.filter(Boolean))].sort(), weekdays: null, everyNDays: 1, startDate: sch?.kind === 'times' ? sch.startDate : localParts(serverNow()).date, endDate: null }
        : { kind: 'interval', everyMinutes: Number(every), firstDueAt: sch?.kind === 'interval' ? sch.firstDueAt : serverNow() + Number(every) * 60000, endAt: null, anchor: 'lastDose' };
      if (validateSchedule(schedule).length) throw new Error(validateSchedule(schedule)[0]);
      if (routine) await patch(`/api/routines/${routine.id}`, { label, readingType: readingType || null, schedule });
      else await post('/api/routines', { personId: pid, label, readingType: readingType || null, schedule });
      toast(routine ? 'Routine changed' : 'Routine added');
      refresh();
      onClose();
    } catch (e) { setErr(e.message); }
  }
  return html`<${Sheet} title=${routine ? 'Change routine' : 'Add a routine'} onClose=${onClose}><div class="stack">
    ${!routine && people.length > 1 && html`<${Seg} label="Person" value=${pid} options=${people.map((p) => ({ value: p.id, label: p.name }))} onChange=${setPid} />`}
    <${Field} label="What"><input type="text" value=${label} onInput=${(e) => setLabel(e.target.value)} placeholder="Turn and reposition" data-autofocus /><//>
    ${!routine && html`<div class="row wrap">${['Turn and reposition', 'Mouth care', 'Check temperature', 'Offer sips of water', 'Check skin'].map((t) => html`<button type="button" class="btn small" onClick=${() => { setLabel(t); if (t === 'Check temperature') setReadingType('temperature'); }}>${t}</button>`)}</div>`}
    <${Field} label="When"><${Seg} label="When" value=${kind} options=${[{ value: 'after', label: 'Every few hours' }, { value: 'times', label: 'At set times' }]} onChange=${setKind} /><//>
    ${kind === 'after'
      ? html`<${Field} label="Every" help="Counted from when it was last done."><select value=${every} onChange=${(e) => setEvery(e.target.value)}>${[60, 120, 180, 240, 360, 480, 720, 1440].map((m) => html`<option value=${m} selected=${Number(every) === m}>${m < 1440 ? `${m / 60} hour${m === 60 ? '' : 's'}` : 'day'}</option>`)}</select><//>`
      : html`<${Field} label="Times each day">
          <div class="stack">${times.map((t, i) => html`<div class="row"><input type="time" class="grow" value=${t} onInput=${(e) => setTime(i, e.target.value)} aria-label=${`Time ${i + 1}`} />${times.length > 1 && html`<button type="button" class="btn small" onClick=${() => setTimes(times.filter((_, j) => j !== i))} aria-label=${`Remove time ${i + 1}`}>Remove</button>`}</div>`)}</div>
          <button type="button" class="btn small" style="margin-top:8px" onClick=${() => setTimes([...times, '12:00'])}>Add a time</button>
        <//>`}
    <${Field} label="Record a reading when done (optional)"><select value=${readingType} onChange=${(e) => setReadingType(e.target.value)}><option value="">No</option><option value="temperature">Temperature</option><option value="pain">Pain</option><option value="breathing">Breathing</option><option value="bowel">Bowel movement</option><option value="intake">Eating/drinking</option></select><//>
    ${err && html`<p class="error-text" role="alert">${err}</p>`}
    <button class="btn big primary" disabled=${!label.trim()} onClick=${save}>Save</button>
  </div><//>`;
}

// ---------- Episodes ----------
export function EpisodesView() {
  const s = store.state;
  const people = s.people.filter((p) => p.status !== 'archived');
  const [title, setTitle] = useState('');
  const [pid, setPid] = useState(people[0]?.id);
  async function add() {
    try { await post('/api/episodes', { personId: pid, title }); setTitle(''); refresh(); } catch (e) { toast(e.message); }
  }
  return html`<${Back} /><h1>Episodes</h1>
    <p class="muted">Name a stretch of time — “Chest infection”, “Respite week” — to keep notes together and print a report for just that period.</p>
    ${canRecord() && html`<div class="card stack" style="margin-top:12px">${people.length > 1 && html`<${Seg} label="Person" value=${pid} options=${people.map((p) => ({ value: p.id, label: p.name }))} onChange=${setPid} />`}
      <div class="row"><input type="text" value=${title} onInput=${(e) => setTitle(e.target.value)} placeholder="Episode name" aria-label="Episode name" /><button class="btn primary" disabled=${!title.trim()} onClick=${add}>Start</button></div></div>`}
    <div class="stack" style="margin-top:12px">${s.episodes.map((e) => html`<div class="card row"><div class="grow"><b>${e.title}</b> <span class="muted">· ${personOf(e.personId)?.name}</span><div class="muted">${shortDay(e.startedAt)} – ${e.endedAt ? shortDay(e.endedAt) : 'ongoing'}</div></div>
      ${canRecord() && html`<button class="btn small" onClick=${() => patch(`/api/episodes/${e.id}`, { ended: !e.endedAt }).then(refresh)}>${e.endedAt ? 'Reopen' : 'End'}</button>`}</div>`)}</div>`;
}

// ---------- Shared ingredients ----------
export function GroupsView() {
  const s = store.state;
  const [name, setName] = useState('Acetaminophen (paracetamol)');
  const [max, setMax] = useState('3000');
  async function add() {
    try { await post('/api/ingredient-groups', { name, maxAmount24h: Number(max), unit: 'mg' }); toast('Added. Now link medicines to it in Medicines → Edit.'); refresh(); } catch (e) { toast(e.message); }
  }
  return html`<${Back} /><h1>Shared ingredient limits</h1>
    <p class="muted">Some ingredients are in more than one medicine — acetaminophen is in Tylenol and in many combination painkillers. Set a 24-hour limit here; the app adds up every medicine that contains it.</p>
    <div class="stack" style="margin-top:12px">${s.ingredientGroups.map((g) => {
      const meds = s.medicines.filter((m) => m.ingredientGroupId === g.id);
      return html`<div class="card"><b>${g.name}</b> — max ${g.maxAmount24h} ${g.unit} in 24 hours<div class="muted">${meds.length ? `In: ${meds.map((m) => m.name).join(', ')}` : 'No medicines linked yet'}</div></div>`;
    })}</div>
    <div class="card stack" style="margin-top:12px"><h3>Add a limit</h3>
      <${Field} label="Ingredient"><input type="text" value=${name} onInput=${(e) => setName(e.target.value)} /><//>
      <${Field} label="Most in 24 hours (mg)" help="Ask the hospice nurse or pharmacist for the right number."><input type="number" inputmode="numeric" value=${max} onInput=${(e) => setMax(e.target.value)} /><//>
      <button class="btn primary" disabled=${!name.trim() || !Number(max)} onClick=${add}>Add</button>
    </div>`;
}
