// Log: day-by-day history with paging, entry details, edits and removal.

import { html, useEffect, useMemo, useState } from '/vendor/htm/standalone.module.js';
import { fmtAmount, strengthText } from '/shared/engine.js';
import { get, patch, post } from '../lib/api.js';
import { store, refresh, serverNow } from '../lib/store.js';
import { Sheet, Field, Seg, PersonChip, dayLabel, dateTime, sameLocalDay, memberName, medOf, personOf, localParts, tz, toast, isAdmin, canRecord, WhichHour } from '../lib/ui.js';
import { LogLine } from './today.js';
import { zonedToUtc, zonedInstants } from '/shared/time.js';

export function LogView() {
  const s = store.state;
  const people = s.people;
  const [pid, setPid] = useState('all');
  const [kind, setKind] = useState('all');
  const [pages, setPages] = useState([]);
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [open, setOpen] = useState(null);

  async function loadMore(reset = false) {
    setLoading(true);
    try {
      const before = reset || !pages.length ? serverNow() + 60000 : pages[pages.length - 1].after;
      const q = new URLSearchParams({ before: String(before), days: '7' });
      if (pid !== 'all') q.set('personId', pid);
      const r = await get(`/api/history?${q}`);
      setPages((p) => (reset ? [r] : [...p, r]));
      setHasMore(r.hasMore);
    } catch (e) {
      toast(e.status === 0 ? 'Offline — showing what this phone has' : e.message);
      if (reset) setPages([{ doses: s.doses, readings: s.readings, notes: s.notes, routineEvents: s.routineEvents, stockEvents: [], after: 0 }]);
      setHasMore(false);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { loadMore(true); }, [pid, s.household.version]);

  const items = pages.flatMap((p) => [
    ...(kind === 'all' || kind === 'doses' ? p.doses.map((d) => ({ at: d.at, kind: 'dose', d, key: d.id })) : []),
    ...(kind === 'all' || kind === 'readings' ? p.readings.map((r) => ({ at: r.at, kind: 'reading', r, key: r.id })) : []),
    ...(kind === 'all' || kind === 'notes' ? p.notes.map((n) => ({ at: n.at, kind: 'note', n, key: n.id })) : []),
    ...(kind === 'all' ? (p.routineEvents || []).filter((e) => !e.deletedAt).map((e) => ({ at: e.at, kind: 'routine', e, key: e.id })) : []),
  ]);
  const seen = new Set();
  const list = items.filter((i) => (seen.has(i.key) ? false : seen.add(i.key))).sort((a, b) => b.at - a.at);
  let lastDay = null;

  return html`
    <div class="row"><h1 class="grow">Log</h1>${canRecord() && html`<${NoteButton} />`}</div>
    <div class="stack" style="margin-top:10px">
      ${people.length > 1 && html`<${Seg} label="Person" value=${pid} options=${[{ value: 'all', label: 'Everyone' }, ...people.map((p) => ({ value: p.id, label: p.name }))]} onChange=${setPid} />`}
      <${Seg} label="Show" value=${kind} options=${[{ value: 'all', label: 'All' }, { value: 'doses', label: 'Doses' }, { value: 'readings', label: 'Readings' }, { value: 'notes', label: 'Notes' }]} onChange=${setKind} />
    </div>
    <div class="card tight" style="margin-top:12px">
      ${list.length === 0 && !loading ? html`<div class="empty">Nothing recorded.</div>` : list.map((it) => {
        const head = !lastDay || !sameLocalDay(lastDay, it.at) ? html`<div class="tl-day">${dayLabel(it.at)}</div>` : null;
        lastDay = it.at;
        return html`${head}<${LogLine} it=${it} onOpen=${it.kind === 'dose' || it.kind === 'reading' ? () => setOpen(it) : undefined} />`;
      })}
      ${hasMore && html`<button class="btn block" style="margin-top:10px" disabled=${loading} onClick=${() => loadMore()}>${loading ? 'Loading…' : 'Show earlier'}</button>`}
    </div>
    ${open?.kind === 'dose' && html`<${DoseDetail} dose=${open.d} onClose=${() => setOpen(null)} />`}
    ${open?.kind === 'reading' && html`<${ReadingDetail} r=${open.r} onClose=${() => setOpen(null)} />`}
  `;
}

function NoteButton() {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const people = store.state.people.filter((p) => p.status !== 'archived');
  const [pid, setPid] = useState(people.length === 1 ? people[0].id : '');
  // Episodes still going on (a fall, a bad night) for the chosen person; a note can belong to one.
  const episodes = (store.state.episodes || []).filter((e) => !e.endedAt && (!pid || e.personId === pid));
  const [episodeId, setEpisodeId] = useState('');
  const epOk = episodes.some((e) => e.id === episodeId) ? episodeId : '';
  async function save() {
    try {
      await post('/api/notes', { text, personId: pid || null, episodeId: epOk || null });
      toast('Note saved');
      setText('');
      setOpen(false);
      refresh();
    } catch (e) {
      toast(e.message);
    }
  }
  return html`<button class="btn" onClick=${() => setOpen(true)}>Add note</button>
    ${open && html`<${Sheet} title="Add a note" onClose=${() => setOpen(false)}>
      <div class="stack">
        ${people.length > 1 && html`<${Seg} label="About" value=${pid} options=${[{ value: '', label: 'General' }, ...people.map((p) => ({ value: p.id, label: p.name }))]} onChange=${setPid} />`}
        <textarea value=${text} onInput=${(e) => setText(e.target.value)} data-autofocus aria-label="Note" maxlength="2000"></textarea>
        ${episodes.length > 0 && html`<${Field} label="Part of an episode (optional)" help="Links this note to that episode in the log and records">
          <select value=${epOk} onChange=${(e) => setEpisodeId(e.target.value)}>
            <option value="" selected=${!epOk}>Not part of one</option>
            ${episodes.map((e) => html`<option value=${e.id} selected=${epOk === e.id}>${e.title}</option>`)}
          </select>
        <//>`}
        <button class="btn big primary" disabled=${!text.trim()} onClick=${save}>Save</button>
      </div>
    <//>`}`;
}

function DoseDetail({ dose, onClose }) {
  const med = medOf(dose.medicineId);
  const order = med?.orders.find((o) => o.id === dose.orderId);
  const [revs, setRevs] = useState(null);
  const [mode, setMode] = useState('view');
  const [amount, setAmount] = useState(String(dose.amount ?? ''));
  const lp = localParts(dose.at);
  const [date, setDate] = useState(lp.date);
  const [time, setTime] = useState(lp.time);
  const [note, setNote] = useState(dose.note);
  const [reason, setReason] = useState('');
  // The typed date and time, as instants (two on the night clocks go back). Unchanged fields keep
  // the dose's exact time, so correcting only the note can't shift it by an hour.
  const timeChanged = date !== lp.date || time !== lp.time;
  const instants = useMemo(() => {
    const [y, m, d] = date.split('-').map(Number);
    const [hh, mm] = time.split(':').map(Number);
    return y && Number.isFinite(hh) ? zonedInstants({ y, m, d, hh, mm }, tz()) : [];
  }, [date, time]);
  const [pick, setPick] = useState(dose.at);
  const [err, setErr] = useState(null);
  const me = store.state.me;
  const canEdit = !dose.deletedAt && (isAdmin() || (me.role === 'caregiver' && dose.memberId === me.id && Date.now() - dose.loggedAt < 86400000));
  useEffect(() => { if (dose.revision > 1) get(`/api/doses/${dose.id}/revisions`).then(setRevs).catch(() => {}); }, []);
  async function saveEdit() {
    try {
      const [y, m, d] = date.split('-').map(Number);
      const [hh, mm] = time.split(':').map(Number);
      const typedAt = instants.includes(pick) ? pick : instants[0] ?? zonedToUtc({ y, m, d, hh, mm }, tz());
      // Only what changed is sent, so a note-only correction isn't treated as a new dose amount or time.
      const amountChanged = dose.status === 'given' && Number(amount) !== dose.amount;
      const atChanged = (timeChanged || instants.length > 1) && typedAt !== dose.at;
      await patch(`/api/doses/${dose.id}`, { amount: amountChanged ? Number(amount) : undefined, at: atChanged ? typedAt : undefined, note: note !== dose.note ? note : undefined, reason });
      toast('Changed');
      refresh();
      onClose();
    } catch (e) {
      setErr(e.message);
    }
  }
  async function remove() {
    try {
      await post(`/api/doses/${dose.id}/delete`, { reason });
      toast('Removed (kept in history)');
      refresh();
      onClose();
    } catch (e) {
      setErr(e.message);
    }
  }
  const STATUS = { given: 'Given', skipped: 'Skipped', refused: 'Refused', notGiven: 'Not given' };
  return html`<${Sheet} title=${med?.name ?? 'Dose'} onClose=${onClose}>
    <div class="stack">
      <${PersonChip} person=${personOf(dose.personId)} />
      <div class="card">
        <div><b>${STATUS[dose.status]}</b>${dose.status === 'given' ? ` ${fmtAmount(dose.amount, order?.unit)}` : ''} ${strengthText(order, dose.amount) ? html`<span class="muted">(${strengthText(order, dose.amount)})</span>` : ''}</div>
        <div>${dateTime(dose.at)} by <b>${memberName(dose.memberId)}</b></div>
        ${dose.loggedAt - dose.at > 5 * 60000 && html`<div class="muted">Recorded ${dateTime(dose.loggedAt)}</div>`}
        ${dose.slotKey && !dose.slotKey.startsWith('step:') && html`<div class="muted">For the ${dose.slotKey.slice(11)} dose on ${dose.slotKey.slice(0, 10)}</div>`}
        ${dose.painBefore != null && html`<div>Pain before: ${dose.painBefore}/10</div>`}
        ${dose.offline && html`<div class="muted">Recorded while offline${dose.deviceAt ? ` (phone time ${dateTime(dose.deviceAt)})` : ''}</div>`}
        ${dose.overrideReason && html`<div class="state-wait">Override reason: ${dose.overrideReason}</div>`}
        ${(dose.issues || []).filter((i) => i.severity === 'block').map((i) => html`<div class="small">• ${i.text}</div>`)}
        ${dose.conflict && html`<div class=${dose.conflictResolvedAt ? 'muted' : 'state-bad'}>${dose.conflictResolvedAt ? `Overlap checked by ${memberName(dose.conflictResolvedBy)}` : 'Possible overlap — not checked yet'}</div>`}
        ${dose.note && html`<p>${dose.note}</p>`}
        ${dose.deletedAt && html`<div class="state-bad">Removed by ${memberName(dose.deletedBy)}</div>`}
        <div class="muted small">Instructions v${order?.version ?? '?'}${order?.changeNote ? ` (${order.changeNote})` : ''}</div>
      </div>
      ${revs?.length > 0 && html`<details><summary>Changes (${revs.length})</summary><ul class="list">${revs.map((r) => html`<li><b>${memberName(r.changedBy)}</b> ${dateTime(r.changedAt)}: ${r.reason}<div class="muted">Before: ${fmtAmount(r.before.amount, order?.unit)} at ${dateTime(r.before.at)}</div></li>`)}</ul></details>`}
      ${canEdit && mode === 'view' && html`<div class="grid2"><button class="btn" onClick=${() => setMode('edit')}>Correct it</button><button class="btn danger" onClick=${() => setMode('remove')}>Remove</button></div>`}
      ${mode === 'edit' && html`<div class="stack">
        ${dose.status === 'given' && html`<${Field} label=${`Amount (${order?.unit})`}><input type="number" inputmode="decimal" step="any" value=${amount} onInput=${(e) => setAmount(e.target.value)} /><//>`}
        <div class="grid2"><input type="date" value=${date} onInput=${(e) => setDate(e.target.value)} aria-label="Date" /><input type="time" value=${time} onInput=${(e) => setTime(e.target.value)} aria-label="Time" /></div>
        <${WhichHour} instants=${instants} value=${pick} onChange=${setPick} />
        <${Field} label="Note"><input type="text" value=${note} onInput=${(e) => setNote(e.target.value)} /><//>
        <${Field} label="Why are you changing it?" help="Required. The original is kept."><input type="text" value=${reason} onInput=${(e) => setReason(e.target.value)} /><//>
        <button class="btn big primary" disabled=${reason.trim().length < 3 || (instants.length > 1 && !instants.includes(pick))} onClick=${saveEdit}>Save correction</button>
      </div>`}
      ${mode === 'remove' && html`<div class="stack">
        <p>Removing keeps the entry in history (crossed out) and gives back any stock it used.</p>
        <${Field} label="Why remove it?" help="e.g. “Duplicate — recorded twice”"><input type="text" value=${reason} onInput=${(e) => setReason(e.target.value)} data-autofocus /><//>
        <button class="btn big danger" disabled=${reason.trim().length < 3} onClick=${remove}>Remove entry</button>
      </div>`}
      ${err && html`<p class="error-text">${err}</p>`}
    </div>
  <//>`;
}

function ReadingDetail({ r, onClose }) {
  const me = store.state.me;
  const canDel = isAdmin() || (me.role === 'caregiver' && r.memberId === me.id);
  async function remove() {
    try {
      await post(`/api/readings/${r.id}/delete`);
      toast('Removed');
      refresh();
      onClose();
    } catch (e) {
      toast(e.message);
    }
  }
  return html`<${Sheet} title="Reading" onClose=${onClose}>
    <div class="stack">
      <div class="card"><div><b>${r.label || r.type}</b>: ${r.type === 'bp' ? `${r.value}/${r.value2}` : r.value ?? ''} ${r.unit} ${r.text}</div><div class="muted">${dateTime(r.at)} by ${memberName(r.memberId)}</div>${r.note && html`<p>${r.note}</p>`}</div>
      ${canDel && html`<button class="btn danger" onClick=${remove}>Remove</button>`}
    </div>
  <//>`;
}
