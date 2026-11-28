// Shifts: start/end, who's on, and the handoff summary.

import { html, useMemo, useState } from '/vendor/htm/standalone.module.js';
import { computeToday, fmtAmount } from '/shared/engine.js';
import { post } from '../lib/api.js';
import { store, refresh, serverNow } from '../lib/store.js';
import { Sheet, Field, clock, when, rel, memberName, medOf, personOf, toast, canRecord, humanGap, useTick } from '../lib/ui.js';
import { LogLine } from './today.js';

export function ShiftCard({ onStarted }) {
  const s = store.state;
  const me = s.members.find((m) => m.id === s.me.id);
  const myShift = s.shifts.find((x) => x.memberId === s.me.id && !x.endedAt);
  const onShift = s.members.filter((m) => m.onShift);
  const [ending, setEnding] = useState(false);
  if (!canRecord()) return onShift.length ? html`<div class="card tight muted">On shift: ${onShift.map((m) => m.name).join(', ')}</div>` : null;

  async function start() {
    try {
      const r = await post('/api/shifts/start');
      await refresh();
      onStarted({ since: r.previousShiftEndedAt, startedAt: r.shift.startedAt });
    } catch (e) {
      toast(e.message);
    }
  }
  const others = onShift.filter((m) => m.id !== s.me.id);
  if (myShift) {
    return html`<div class="card ok tight row">
      <div class="grow"><b>You’re on shift</b> <span class="muted">since ${when(myShift.startedAt)}${others.length ? ` · also on: ${others.map((m) => m.name).join(', ')}` : ''}</span>
      <div class="small muted">Reminders come to you${s.pushHealthy.includes(me?.id) ? '' : ' — but notifications aren’t working on any of your devices. Check Settings.'}</div></div>
      <button class="btn small" onClick=${() => setEnding(true)}>End shift</button>
      ${ending && html`<${EndShiftSheet} onClose=${() => setEnding(false)} />`}
    </div>`;
  }
  return html`<div class="card tight row">
    <div class="grow">${onShift.length ? html`<b>On shift:</b> ${onShift.map((m) => m.name).join(', ')}` : html`<b>No one is on shift</b> <span class="muted">— reminders go to everyone</span>`}</div>
    <button class="btn small primary" onClick=${start}>Start my shift</button>
  </div>`;
}

function EndShiftSheet({ onClose }) {
  const [note, setNote] = useState('');
  async function end() {
    try {
      await post('/api/shifts/end', { handoffNote: note });
      toast('Shift ended');
      refresh();
      onClose();
    } catch (e) {
      toast(e.message);
    }
  }
  return html`<${Sheet} title="End your shift" onClose=${onClose}>
    <div class="stack">
      <${Field} label="Handoff note for the next person" help="Anything they should know: how the night went, what to watch for, what’s running low.">
        <textarea value=${note} onInput=${(e) => setNote(e.target.value)} data-autofocus maxlength="2000"></textarea>
      <//>
      <button class="btn big primary" onClick=${end}>End shift</button>
    </div>
  <//>`;
}

/** Shown when a shift starts: open items first, then the last handoff note, then catch-up, then what's next. */
export function HandoffSheet({ info, onClose }) {
  const s = store.state;
  // The server's clock (as Today uses), re-read every 30 s while the sheet is open.
  useTick(30000);
  const now = serverNow();
  const minute = Math.floor(now / 60000);
  const today = useMemo(() => computeToday(s, now), [s, minute]);
  const since = Math.max(info.since ?? 0, now - 24 * 3600000);
  const lastNote = [...s.notes].filter((n) => n.kind === 'handoff').sort((a, b) => b.at - a.at)[0];
  const happened = [
    ...s.doses.filter((d) => d.at >= since && !d.deletedAt).map((d) => ({ at: d.at, kind: 'dose', d })),
    ...s.readings.filter((r) => r.at >= since).map((r) => ({ at: r.at, kind: 'reading', r })),
    ...s.notes.filter((n) => n.at >= since && n.kind !== 'handoff').map((n) => ({ at: n.at, kind: 'note', n })),
  ].sort((a, b) => b.at - a.at);
  // Due or overdue now, then the next four hours.
  const next = [...today.scheduled, ...today.routines].filter((o) => o.state === 'due' || o.state === 'overdue' || (o.state === 'upcoming' && o.at < now + 4 * 3600000)).sort((a, b) => a.at - b.at);
  const open = today.openItems;
  return html`<${Sheet} title="Handoff" onClose=${onClose}>
    <div class="stack">
      <div class=${`card ${open.length ? 'alert' : 'ok'}`}>
        <h3>${open.length ? `${open.length} thing${open.length > 1 ? 's' : ''} need attention` : 'Nothing needs attention'}</h3>
        ${open.length > 0 && html`<ul style="margin:6px 0 0;padding-left:20px">${open.map((i) => html`<li>${describeOpen(i)}</li>`)}</ul>`}
      </div>
      ${lastNote && html`<div class="card info"><h3>Last handoff note</h3><p>${lastNote.text}</p><div class="muted">${memberName(lastNote.memberId)}, ${when(lastNote.at)}</div></div>`}
      <div class="card"><h3>Next 4 hours</h3>
        ${next.length ? html`<ul class="list">${next.map((o) => html`<li class="row"><span class="dot" style=${`--c:${o.person.color}`}></span><span class="grow">${o.med ? `${o.med.name} ${fmtAmount(o.order?.doseAmount, o.order?.unit)}` : o.routine.label} <span class="muted">· ${o.person.name}</span></span><b>${clock(o.at)}</b></li>`)}</ul>` : html`<p class="muted">Nothing scheduled.</p>`}
      </div>
      <div class="card"><h3>Since ${info.since ? 'your last shift' : 'yesterday'} <span class="muted">(${humanGap(now - since)})</span></h3>
        ${happened.length ? happened.slice(0, 40).map((it) => html`<${LogLine} it=${it} />`) : html`<p class="muted">Nothing recorded.</p>`}
      </div>
      <button class="btn big primary" onClick=${onClose}>Got it</button>
    </div>
  <//>`;
}

export function describeOpen(i) {
  if (i.kind === 'missed') return `${i.occ.med.name} (${i.occ.person.name}) due ${when(i.at)} — not recorded`;
  if (i.kind === 'routineMissed') return `${i.occ.routine.label} (${i.occ.person.name}) due ${when(i.at)} — not done`;
  if (i.kind === 'unconfirmed') return `${memberName(i.claim.memberId)} started giving ${medOf(i.claim.medicineId)?.name ?? 'a medicine'} ${rel(i.claim.createdAt)} but didn’t confirm`;
  if (i.kind === 'conflict') return `Possible double dose of ${medOf(i.dose.medicineId)?.name ?? 'a medicine'} at ${when(i.dose.at)}`;
  if (i.kind === 'followup') return `Check-in: ${i.followup.text} (${personOf(i.followup.personId)?.name ?? ''})`;
  if (i.kind === 'lowStock') return `${i.med.name} is running low`;
  if (i.kind === 'orderReview') {
    const o = i.order;
    return html`Check the change to ${i.med.name} (${personOf(i.med.personId)?.name ?? ''}): ${memberName(o.createdBy)} entered “${o.changeNote}” ${when(o.createdAt)}, ordered by ${o.orderedBy || 'unknown'}. <a href="#today">Check it on Today</a>`;
  }
  return '';
}
