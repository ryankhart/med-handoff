// Today: what's due, what can be given, what needs attention, and the last 3 days.

import { html, useMemo, useState } from '/vendor/htm/standalone.module.js';
import { computeToday, fmtAmount, strengthText, currentOrder, chainIds } from '/shared/engine.js';
import { post } from '../lib/api.js';
import { store, refresh, isFresh, withPending, serverNow } from '../lib/store.js';
import { GiveSheet } from './give.js';
import { ReadingSheet } from './readings.js';
import { HandoffSheet, ShiftCard } from './shift.js';
import { PersonChip, clock, when, rel, memberName, personOf, medOf, useTick, toast, canRecord, dayLabel, sameLocalDay, humanGap, Sheet, Field } from '../lib/ui.js';
import { pref, setPref } from '../lib/api.js';

// A tap that didn't reach the server says so (nothing is recorded silently).
const failed = (e) => toast(e?.status === 0 ? 'Not saved: no connection to the server. Try again when you have signal.' : `Not saved: ${e?.message || 'try again'}`);

const HOUR = 3600000;

export function TodayView() {
  useTick(15000);
  const s = withPending(store.state);
  const now = serverNow();
  const [give, setGive] = useState(null);
  const [reading, setReading] = useState(null);
  const [handoff, setHandoff] = useState(null);
  const [resolve, setResolve] = useState(null);
  // More than two open items push the due and as-needed cards off the first screen: fold the rest.
  const [showAll, setShowAll] = useState(false);
  const [filter, setFilter] = useState(pref('personFilter', 'all'));
  const today = useMemo(() => computeToday(s, now), [s, Math.floor(now / 15000)]);
  const active = s.people.filter((p) => p.status !== 'archived');
  const show = (personId) => filter === 'all' || filter === personId || !active.some((p) => p.id === filter);
  const recorder = canRecord();

  const due = today.scheduled.filter((o) => (o.state === 'due' || o.state === 'overdue') && show(o.person.id));
  const routinesDue = today.routines.filter((o) => (o.state === 'due' || o.state === 'overdue') && show(o.person.id));
  const upcoming = [...today.scheduled, ...today.routines].filter((o) => o.state === 'upcoming' && o.at < now + 12 * HOUR && show(o.person.id)).sort((a, b) => a.at - b.at);
  const prn = today.prn.filter((p) => show(p.person.id));
  const held = s.medicines.filter((m) => m.status === 'held' && show(m.personId));
  const open = today.openItems.filter((i) => show(i.occ?.person?.id || i.dose?.personId || i.followup?.personId || i.med?.personId || medOf(i.claim?.medicineId)?.personId));

  function setF(v) {
    setFilter(v);
    setPref('personFilter', v);
  }

  async function doneRoutine(o, status = 'done') {
    if (o.routine.readingType && status === 'done') {
      setReading({ personId: o.person.id, type: o.routine.readingType, routineId: o.routine.id, slotKey: o.key });
      return;
    }
    try {
      await post('/api/routine-events', { routineId: o.routine.id, slotKey: o.key, status });
      toast('Recorded');
      refresh();
    } catch (e) {
      toast(e.message);
    }
  }
  async function snooze(o) {
    try {
      const r = await post('/api/snooze', { occurrenceId: o.id, minutes: 10 });
      // Someone recorded it meanwhile: say so instead of "snoozed".
      if (r?.resolved) { toast(`Not snoozed: ${r.text}`); refresh(); return; }
      toast(r?.othersReminded === false ? `Snoozed until ${clock(r.until)}. Nobody else is on shift, so nobody else is reminded before it’s overdue.` : 'Reminder snoozed for 10 minutes. The others are still reminded.');
      refresh();
    } catch (e) {
      toast(e.message);
    }
  }

  return html`
    <${ShiftCard} onStarted=${(info) => setHandoff(info)} />
    <${Glance} due=${[...due, ...routinesDue].sort((a, b) => a.at - b.at)} open=${open.length} prn=${prn} next=${upcoming[0]} multi=${active.length > 1} />

    ${active.length > 1 && html`<div class="row wrap" role="group" aria-label="Show" style="margin:10px 0">
      <button class="btn small" aria-pressed=${String(filter === 'all')} style=${filter === 'all' ? 'border-color:var(--accent);color:var(--accent)' : ''} onClick=${() => setF('all')}>Everyone</button>
      ${active.map((p) => html`<button class="btn small" aria-pressed=${String(filter === p.id)} style=${filter === p.id ? `border-color:${p.color};box-shadow:inset 0 0 0 2px ${p.color}` : ''} onClick=${() => setF(p.id)}><span class="dot" style=${`--c:${p.color}`}></span>${p.name}</button>`)}
    </div>`}

    ${open.length > 0 && html`<div class="section" id="sec-attention"><h2 tabindex="-1">Needs attention</h2><span class="badge">${open.length}</span></div>
      <div class="stack">${(showAll ? open : open.slice(0, 2)).map((i) => html`<${OpenItem} item=${i} now=${now} onResolve=${setResolve} onGive=${setGive} onReading=${setReading} />`)}
        ${open.length > 2 && html`<button class="btn block" aria-expanded=${String(showAll)} onClick=${() => setShowAll(!showAll)}>${showAll ? 'Show fewer' : `Show ${open.length - 2} more`}</button>`}</div>`}

    <div class="section" id="sec-due"><h2 tabindex="-1">Due now</h2></div>
    ${due.length + routinesDue.length === 0 ? html`<div class="card empty">Nothing due right now.${upcoming[0] ? html`<br/>Next: ${upcoming[0].med?.name ?? upcoming[0].routine?.label} at ${clock(upcoming[0].at)} (${rel(upcoming[0].at)})` : ''}</div>` : html`<div class="stack">
      ${due.map((o) => html`<${DueCard} o=${o} now=${now} recorder=${recorder} onGive=${() => setGive({ med: o.med, slotKey: o.key, occAt: o.at })} onOther=${() => setGive({ med: o.med, slotKey: o.key, occAt: o.at, initialStatus: 'skipped' })} onSnooze=${() => snooze(o)} />`)}
      ${routinesDue.map((o) => html`<div class="card dose-card" style=${`--person:${o.person.color}`}>
        <div class="head"><div class="grow"><${PersonChip} person=${o.person} /><div class="name">${o.routine.label}</div>
        <div class=${o.state === 'overdue' ? 'state-bad' : 'state-wait'}>${o.state === 'overdue' ? `Overdue — was due ${clock(o.at)}` : `Due ${clock(o.at)}`}</div></div></div>
        ${recorder && html`<div class="grid2" style="margin-top:10px"><button class="btn primary" onClick=${() => doneRoutine(o)}>${o.routine.readingType ? 'Record' : 'Done'}</button><button class="btn" onClick=${() => doneRoutine(o, 'skipped')}>Skip</button></div>`}
      </div>`)}
    </div>`}

    ${prn.length > 0 && html`<div class="section" id="sec-prn"><h2 tabindex="-1">As needed</h2></div>
      <div class="stack">${prn.map((p) => html`<${PrnCard} p=${p} now=${now} recorder=${recorder} onGive=${() => setGive({ med: p.med })} />`)}</div>`}

    ${upcoming.length > 0 && html`<div class="section"><h2>Coming up</h2><span class="muted">next 12 hours</span></div>
      <div class="card tight"><ul class="list">${upcoming.slice(0, 12).map((o) => html`<li class="row">
        <span class="dot" style=${`--c:${o.person.color}`} aria-hidden="true"></span>
        <span class="grow"><span>${o.med ? html`<b>${o.med.name}</b> ${fmtAmount(o.order?.doseAmount, o.order?.unit)}` : html`<b>${o.routine.label}</b>`} <span class="muted">· ${o.person.name}</span></span>
          <br /><span class="nowrap"><b>${clock(o.at)}</b> <span class="muted">${rel(o.at)}</span></span></span>
        ${o.med && canRecord() && html`<button class="btn small" onClick=${() => setGive({ med: o.med, slotKey: o.key, occAt: o.at })} aria-label=${`Give ${o.med.name} early (due ${clock(o.at)})`}>Give early</button>`}
      </li>`)}</ul></div>`}

    ${held.length > 0 && html`<div class="section"><h2>On hold</h2></div>
      <div class="card tight muted">${held.map((m) => m.name).join(', ')} — no reminders until resumed.</div>`}

    <${RecentDays} now=${now} show=${show} />

    ${give && html`<${GiveSheet} ...${give} onClose=${() => setGive(null)} />`}
    ${reading && html`<${ReadingSheet} ...${reading} onClose=${() => setReading(null)} />`}
    ${handoff && html`<${HandoffSheet} info=${handoff} onClose=${() => setHandoff(null)} />`}
    ${resolve && html`<${ResolveSheet} item=${resolve} onClose=${() => setResolve(null)} onGive=${(g) => { setResolve(null); setGive(g); }} />`}
  `;
}

const othersOnShift = (memberId) => store.state.members.some((m) => m.id !== memberId && m.status === 'active' && m.role !== 'viewer' && (m.onShift || m.alwaysNotify));

function DueCard({ o, now, recorder, onGive, onOther, onSnooze }) {
  const order = o.order;
  const amount = order.doseAmount ?? order.doseMin;
  const snoozed = store.state.snoozes?.find((x) => x.occurrenceId === o.id && x.until > now);
  const claim = liveClaimOn(o.med, now);
  return html`<div class=${`card dose-card ${o.state === 'overdue' ? 'warn' : ''}`} style=${`--person:${o.person.color}`}>
    <div class="head">
      <div class="grow">
        <${PersonChip} person=${o.person} />
        <div class="name" style="margin-top:4px">${o.med.name}</div>
        <div><b>${fmtAmount(amount, order.unit)}</b>${strengthText(order, amount) ? html` <span class="muted">(${strengthText(order, amount)})</span>` : ''}</div>
        ${o.changedFrom && html`<div class="state-wait">Changed at ${clock(order.effectiveFrom)}${(o.changedFrom.doseAmount ?? o.changedFrom.doseMin) != null && (o.changedFrom.doseAmount ?? o.changedFrom.doseMin) !== amount ? `, was ${fmtAmount(o.changedFrom.doseAmount ?? o.changedFrom.doseMin, o.changedFrom.unit)}` : ''}. Give the new dose.</div>`}
        <div class=${o.state === 'overdue' ? 'state-bad' : 'state-wait'}>${o.state === 'overdue' ? `Overdue — was due ${clock(o.at)} (${rel(o.at)})` : now < o.at ? `Due at ${clock(o.at)} (${rel(o.at)})` : `Due now (${clock(o.at)})`}</div>
        ${snoozed && html`<div class="muted">${snoozed.memberId === store.state.me.id ? 'You' : memberName(snoozed.memberId)} snoozed this until ${clock(snoozed.until)}.${othersOnShift(snoozed.memberId) ? ' Others are still reminded.' : ' Nobody else is on shift to be reminded.'}</div>`}
        ${claim && html`<div class="state-wait">${claim.memberId === store.state.me.id ? 'You started giving this' : `${memberName(claim.memberId)} is giving this now`}</div>`}
        ${order.instructions && html`<div class="muted">${order.instructions}</div>`}
      </div>
    </div>
    ${recorder && html`<div class="stack" style="margin-top:10px">
      <button class="btn big primary" onClick=${onGive}>Give</button>
      <div class="grid2"><button class="btn" onClick=${onOther}>Skip / refused</button><button class="btn" onClick=${onSnooze}>Snooze 10 min</button></div>
    </div>`}
  </div>`;
}

// One compact line at the top so a tired caregiver sees the whole picture without scrolling:
// what is due, what needs attention, and when each as-needed medicine can next be given.
function Glance({ due, open, prn, next, multi }) {
  // Moves keyboard and screen-reader focus to the section too, not only the view.
  const go = (id) => {
    const sec = document.getElementById(id);
    sec?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    sec?.querySelector('h2')?.focus({ preventScroll: true });
  };
  // With more than one person in care, each item says whose it is.
  const who = (o) => (multi && o.person ? html` <span class="muted">· ${o.person.name}</span>` : '');
  const label = (o) => o.med?.name ?? o.routine?.label;
  const parts = [];
  if (open) parts.push(html`<button class="glance-item bad" onClick=${() => go('sec-attention')}><b>${open}</b> need${open === 1 ? 's' : ''} attention</button>`);
  const first = due[0];
  parts.push(html`<button class=${`glance-item ${first ? 'warn' : ''}`} onClick=${() => go('sec-due')}>${first
    ? html`Due: <b>${label(first)}</b> ${clock(first.at)}${who(first)}${due.length > 1 ? html` <b>+${due.length - 1}</b>` : ''}`
    : next ? html`Next <b>${label(next)}</b> ${clock(next.at)}${who(next)}` : 'Nothing due'}</button>`);
  const fresh = isFresh();
  for (const p of prn) {
    const ready = p.allowedNow && !p.flags.held && !p.flags.paused && fresh;
    parts.push(html`<button class=${`glance-item ${ready ? 'ok' : ''}`} onClick=${() => go('sec-prn')}>${p.med.name}: ${p.flags.held ? 'on hold' : p.flags.paused ? 'care paused' : !fresh ? 'out of date' : ready ? html`<b>✓ can give</b>` : p.nextAllowedAt == null ? 'check limits' : html`can give at <b>${clock(p.nextAllowedAt)}</b>`}${who(p)}</button>`);
  }
  return html`<nav class="glance" aria-label="At a glance">${parts}</nav>`;
}

// Someone giving it right now, also under the old unit if it was switched to another one meanwhile.
function liveClaimOn(med, now) {
  const ids = new Set(chainIds(store.state, med));
  return store.state.claims.find((c) => ids.has(c.medicineId) && !c.resolvedAt && c.expiresAt > now);
}

function PrnCard({ p, now, recorder, onGive }) {
  const { med, order, person } = p;
  const last = p.lastDose;
  const total = order.minIntervalMinutes * 60000;
  const waitLeft = p.nextAllowedAt ? p.nextAllowedAt - now : 0;
  const pct = last && waitLeft > 0 && p.reason === 'interval' ? Math.min(100, Math.max(0, ((total - waitLeft) / total) * 100)) : 100;
  const claim = liveClaimOn(med, now);
  const dose = order.doseMin != null && order.doseMax != null && order.doseMin !== order.doseMax ? `${fmtAmount(order.doseMin)}–${fmtAmount(order.doseMax, order.unit)}` : fmtAmount(order.doseAmount ?? order.doseMin, order.unit);
  const reasonText = { interval: 'Too soon', maxDoses: 'Daily dose limit reached', maxAmount: 'Daily amount limit reached', groupMax: `${p.group?.group?.name ?? 'Shared ingredient'} limit reached`, noFit: 'One dose is more than the daily limit', groupNoFit: `One dose is more than the ${p.group?.group?.name ?? 'shared-ingredient'} daily limit`, groupUnknown: `The ${p.group?.group?.name ?? 'shared-ingredient'} total can’t be checked`, mixedUnits: `A dose in the last 24 h was recorded in ${p.mixedUnit}, so the ${order.unit} total can’t be checked` };
  const blocked = !p.allowedNow || p.flags.paused;
  // Without fresh data someone else may have given it since: never show a green "can give".
  const stale = !isFresh();
  return html`<div class="card dose-card" style=${`--person:${person.color}`}>
    <div class="head"><div class="grow">
      <${PersonChip} person=${person} />
      <div class="name" style="margin-top:4px">${med.name} <span class="muted">${dose}</span></div>
      <div class="muted">At least ${humanGap(total)} apart${order.maxDoses24h ? ` · up to ${order.maxDoses24h} in 24 h` : ''}${order.maxAmount24h ? ` · max ${fmtAmount(order.maxAmount24h, order.unit)} in 24 h` : ''}</div>
    </div></div>
    <div style="margin:10px 0 6px">
      ${p.flags.held ? html`<div class="state-wait">On hold</div>` : p.flags.paused ? html`<div class="state-wait">Care is paused for ${person.name}. Ask an admin before giving anything.</div>` : blocked && p.nextAllowedAt == null ? html`<div class="state-bad">${reasonText[p.reason] || 'The limits don’t allow a dose'}. Check the instructions with the nurse.</div>` : blocked ? html`<div class="state-wait">${reasonText[p.reason] || 'Not yet'}: can give at <span class="countdown">${clock(p.nextAllowedAt)}</span> <span class="muted">(${rel(p.nextAllowedAt)})</span></div>` : stale ? html`<div class="state-wait">Last known: could be given. <b>May be out of date</b> — check the paper log or ask before giving.</div>` : html`<div class="state-ok">✓ Can give now</div>`}
      ${p.reason === 'interval' && blocked && html`<div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow=${Math.round(pct)} aria-label="Time until next dose"><i style=${`width:${pct}%`}></i></div>`}
    </div>
    <div class="muted">
      ${last ? html`Last: <b>${fmtAmount(last.amount, last._unit ?? med.orders.find((o) => o.id === last.orderId)?.unit ?? order.unit)}</b> at ${when(last.at)} (${rel(last.at)}) by ${memberName(last.memberId)}` : 'Not given in the last week'}
      ${order.maxDoses24h ? html` · ${p.count24h} of ${order.maxDoses24h} in last 24 h` : p.count24h ? html` · ${p.count24h} in last 24 h` : ''}
      ${order.maxAmount24h ? html` · ${fmtAmount(p.amount24h, order.unit)} of ${fmtAmount(order.maxAmount24h, order.unit)}${p.mixedUnit ? ` plus a dose in ${p.mixedUnit}` : ''}` : ''}
    </div>
    ${claim && html`<div class="state-wait">${claim.memberId === store.state.me.id ? 'You started giving this' : `${memberName(claim.memberId)} is giving this now`}</div>`}
    ${recorder && html`<button class=${`btn big ${blocked || stale ? '' : 'primary'}`} style="margin-top:10px" onClick=${onGive}>${stale ? 'Record a dose already given…' : blocked ? 'Record or give with a reason…' : 'Give'}</button>`}
  </div>`;
}

function OpenItem({ item, now, onResolve, onGive, onReading }) {
  const s = store.state;
  if (item.kind === 'missed') {
    const o = item.occ;
    return html`<div class="card alert dose-card" style=${`--person:${o.person.color}`}>
      <div><b>Missed?</b> ${o.med.name} for ${o.person.name} was due ${when(o.at)}. No one recorded it.</div>
      ${canRecord() && html`<div class="grid2" style="margin-top:8px"><button class="btn" onClick=${() => onGive({ med: o.med, slotKey: o.key, occAt: o.at, initialAt: o.at })}>It was given…</button><button class="btn" onClick=${() => onGive({ med: o.med, slotKey: o.key, occAt: o.at, initialStatus: 'notGiven' })}>Not given…</button></div>`}
    </div>`;
  }
  if (item.kind === 'routineMissed') {
    const o = item.occ;
    return html`<div class="card warn"><b>Not done:</b> ${o.routine.label} for ${o.person.name} (due ${when(o.at)}).
      ${canRecord() && html`<div class="grid2" style="margin-top:8px"><button class="btn" onClick=${() => post('/api/routine-events', { routineId: o.routine.id, slotKey: o.key, status: 'done' }).then(refresh, failed)}>It was done</button><button class="btn" onClick=${() => post('/api/routine-events', { routineId: o.routine.id, slotKey: o.key, status: 'skipped' }).then(refresh, failed)}>Skipped</button></div>`}
    </div>`;
  }
  if (item.kind === 'unconfirmed') {
    const c = item.claim;
    const med = medOf(c.medicineId);
    return html`<div class="card alert"><b>Not confirmed:</b> ${memberName(c.memberId)} started giving ${med?.name ?? 'a medicine'} at ${when(c.createdAt)} but didn’t record it.
      ${canRecord() && html`<div class="grid2" style="margin-top:8px"><button class="btn" onClick=${() => onGive({ med, slotKey: c.slotKey, resolvesClaimId: c.id, initialAt: c.createdAt })}>Record it…</button><button class="btn" onClick=${() => onResolve(item)}>It wasn’t given</button></div>`}
    </div>`;
  }
  if (item.kind === 'conflict') {
    const d = item.dose;
    const med = medOf(d.medicineId);
    return html`<div class="card alert"><b>Possible double dose:</b> ${memberName(d.memberId)} recorded ${med?.name ?? 'a dose'} for ${personOf(d.personId)?.name ?? ''} at ${when(d.at)}${d.offline ? ' while offline' : ''}. It may overlap another dose.
      ${(d.issues || []).filter((i) => i.severity === 'block').map((i) => html`<div class="small">• ${i.text}</div>`)}
      ${canRecord() && (d.memberId !== store.state.me.id || store.state.me.role === 'admin') ? html`<button class="btn block" style="margin-top:8px" onClick=${() => onResolve(item)}>I’ve checked this…</button>` : canRecord() ? html`<div class="small" style="margin-top:8px">Someone else on the team, or an admin, checks this one.</div>` : null}
    </div>`;
  }
  if (item.kind === 'followup') {
    const f = item.followup;
    const med = medOf(f.medicineId);
    return html`<div class="card info"><b>Check-in:</b> ${f.text} <span class="muted">(${med?.name ?? ''}, ${personOf(f.personId)?.name ?? ''}, due ${when(f.dueAt)})</span>
      ${canRecord() && html`<div class="grid2" style="margin-top:8px">
        ${f.readingType ? html`<button class="btn primary" onClick=${() => onReading({ personId: f.personId, type: f.readingType, followupId: f.id })}>Record</button>` : html`<button class="btn primary" onClick=${() => post(`/api/followups/${f.id}/done`).then(refresh, failed)}>Done</button>`}
        <button class="btn" onClick=${() => post(`/api/followups/${f.id}/dismiss`).then(refresh, failed)}>Dismiss</button></div>`}
    </div>`;
  }
  if (item.kind === 'lowStock') {
    const order = currentOrder(item.med, now);
    return html`<div class="card warn"><b>Running low:</b> ${item.med.name} — ${fmtAmount(item.med.stockQty, order?.unit)} left. <a href="#pickup">To pick up</a></div>`;
  }
  if (item.kind === 'orderReview') {
    const o = item.order;
    return html`<div class="card info"><b>Check this change:</b> ${memberName(o.createdBy)} changed ${item.med.name} ${when(o.createdAt)}: “${o.changeNote}”.
      <div class="muted">Ordered by ${o.orderedBy || 'unknown'}${o.orderedHow ? `, ${o.orderedHow === 'visit' ? 'at a visit' : o.orderedHow === 'phone' ? 'by phone' : o.orderedHow}` : ''}. Compare it with the hospice’s written order.</div>
      <div class="grid2" style="margin-top:8px">
        <button class="btn primary" onClick=${() => post(`/api/orders/${o.id}/review`).then(() => { toast('Marked as checked'); refresh(); }).catch((e) => toast(e.message))}>Looks right</button>
        <a class="btn" href="#meds">Open medicine</a>
      </div>
    </div>`;
  }
  return null;
}

function ResolveSheet({ item, onClose }) {
  const [note, setNote] = useState('');
  const [err, setErr] = useState(null);
  const isClaim = item.kind === 'unconfirmed';
  async function save() {
    try {
      if (isClaim) await post(`/api/claims/${item.claim.id}/release`, { outcome: 'notGiven' });
      else await post(`/api/doses/${item.dose.id}/resolve-conflict`, { note });
      refresh();
      onClose();
    } catch (e) {
      setErr(e.message);
    }
  }
  return html`<${Sheet} title=${isClaim ? 'Not given' : 'Checked'} onClose=${onClose}>
    <div class="stack">
      ${isClaim ? html`<p>Confirm that ${memberName(item.claim.memberId)} did not give it. Nothing will be recorded as given.</p>` : html`<${Field} label="What did you find?" help="For example: “Only one dose was given — Sam’s entry was a duplicate” or “Two doses given; nurse informed”."><textarea value=${note} onInput=${(e) => setNote(e.target.value)} data-autofocus></textarea><//>`}
      ${!isClaim && html`<p class="muted">If the entry is a duplicate, remove it from the Log after this.</p>`}
      ${err && html`<p class="error-text">${err}</p>`}
      <button class="btn big primary" disabled=${!isClaim && note.trim().length < 3} onClick=${save}>Save</button>
    </div>
  <//>`;
}

function RecentDays({ now, show }) {
  const s = withPending(store.state);
  const since = now - 3 * 86400000;
  const items = [
    ...s.doses.filter((d) => d.at >= since && show(d.personId)).map((d) => ({ at: d.at, kind: 'dose', d })),
    ...s.readings.filter((r) => r.at >= since && show(r.personId)).map((r) => ({ at: r.at, kind: 'reading', r })),
    ...s.notes.filter((n) => n.at >= since && (!n.personId || show(n.personId))).map((n) => ({ at: n.at, kind: 'note', n })),
  ].sort((a, b) => b.at - a.at);
  if (!items.length) return null;
  let lastDay = null;
  return html`<div class="section"><h2>Last 3 days</h2><a href="#log" class="small">Full log</a></div>
    <div class="card tight">${items.slice(0, 60).map((it) => {
      const head = !lastDay || !sameLocalDay(lastDay, it.at) ? html`<div class="tl-day">${dayLabel(it.at)}</div>` : null;
      lastDay = it.at;
      return html`${head}<${LogLine} it=${it} />`;
    })}</div>`;
}

// One line in the log. Rows that open details are real buttons (keyboard and screen readers).
// With more than one person in care, each row also says whose it is.
function Line({ onOpen, cls = '', time, children }) {
  const inner = html`<div class="tl-time">${clock(time)}</div><div>${children}</div>`;
  return onOpen ? html`<button type="button" class=${`tl-item ${cls}`} onClick=${onOpen}>${inner}</button>` : html`<div class=${`tl-item ${cls}`}>${inner}</div>`;
}
export function LogLine({ it, onOpen }) {
  const READ = { temperature: 'Temperature', pain: 'Pain', agitation: 'Agitation', breathing: 'Breathing', nausea: 'Nausea', pulse: 'Pulse', bp: 'Blood pressure', spo2: 'Oxygen', respRate: 'Breathing rate', glucose: 'Glucose', bowel: 'Bowel movement', sleep: 'Sleep', intake: 'Eating/drinking', weight: 'Weight', custom: 'Reading' };
  // History rows can belong to someone since archived, so count everyone ever in care.
  const multi = (store.state.people || []).length > 1;
  const whose = (personId) => (multi && personOf(personId) ? `${personOf(personId).name} · ` : '');
  if (it.kind === 'dose') {
    const d = it.d;
    const med = medOf(d.medicineId);
    const order = med?.orders.find((o) => o.id === d.orderId);
    const person = personOf(d.personId);
    const statusText = { given: '', skipped: 'Skipped', refused: 'Refused', notGiven: 'Not given' }[d.status];
    const late = d.loggedAt - d.at > 5 * 60000;
    return html`<${Line} onOpen=${onOpen} cls=${d.deletedAt ? 'removed' : ''} time=${d.at}>
        <div class="what"><span class="dot" style=${`--c:${person?.color}`} aria-hidden="true"></span> <b>${med?.name ?? 'Medicine'}</b> ${d.status === 'given' ? fmtAmount(d.amount, order?.unit) : html`<span class="pill muted">${statusText}</span>`}
          ${d.overrideReason && html` <span class="pill warn">override</span>`}${d.conflict && !d.conflictResolvedAt && html` <span class="pill bad">check</span>`}${d.pending ? html` <span class="pill warn">waiting to send</span>` : d.offline && html` <span class="pill muted">offline</span>`}</div>
        <div class="muted">${whose(d.personId)}${memberName(d.memberId)}${late ? ` · recorded ${clock(d.loggedAt)}` : ''}${d.revision > 1 ? ' · edited' : ''}${d.deletedAt ? ' · removed' : ''}${d.painBefore != null ? ` · pain before ${d.painBefore}/10` : ''}</div>
        ${d.overrideReason && html`<div class="small">Reason: ${d.overrideReason}</div>`}
        ${d.note && html`<div class="small">${d.note}</div>`}
    </${Line}>`;
  }
  if (it.kind === 'reading') {
    const r = it.r;
    const v = r.type === 'bp' ? `${r.value}/${r.value2}` : r.value != null ? `${r.value}${r.unit ? ` ${r.unit}` : ''}${['pain', 'agitation', 'nausea'].includes(r.type) ? '/10' : ''}` : r.text;
    return html`<${Line} onOpen=${onOpen} time=${r.at}><div><span class="dot" style=${`--c:${personOf(r.personId)?.color}`} aria-hidden="true"></span> ${r.label || READ[r.type]}: <b>${v}</b></div><div class="muted">${whose(r.personId)}${memberName(r.memberId)}${r.note ? ` · ${r.note}` : ''}${r.text && r.value != null ? ` · ${r.text}` : ''}</div></${Line}>`;
  }
  if (it.kind === 'note') {
    const n = it.n;
    return html`<${Line} time=${n.at}><div>${n.kind === 'handoff' ? html`<b>Handoff note:</b> ` : html`<b>Note:</b> `}${n.text}</div><div class="muted">${n.personId ? whose(n.personId) : ''}${memberName(n.memberId)}</div></${Line}>`;
  }
  if (it.kind === 'routine') {
    const e = it.e;
    const r = store.state.routines.find((x) => x.id === e.routineId);
    return html`<${Line} time=${e.at}><div>${r?.label ?? 'Task'} ${e.status === 'skipped' ? html`<span class="pill muted">Skipped</span>` : '✓'}</div><div class="muted">${r?.personId ? whose(r.personId) : ''}${memberName(e.memberId)}</div></${Line}>`;
  }
  return null;
}
