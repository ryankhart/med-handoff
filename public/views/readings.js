// Readings (temperature, pain, vitals…) and simple trend charts.

import { html, useMemo, useState } from '/vendor/htm/standalone.module.js';
import { zonedToUtc, zonedInstants } from '/shared/time.js';
import { chartPoints } from '/shared/units.js';
import { post, enqueue, uid } from '../lib/api.js';
import { store, refresh, patchStore } from '../lib/store.js';
import { Sheet, Field, Seg, Scores, PersonChip, clock, shortDay, tz, localParts, toast, canRecord, WhichHour } from '../lib/ui.js';

export const READING_TYPES = [
  { type: 'pain', label: 'Pain', score: true },
  { type: 'temperature', label: 'Temperature', units: ['°F', '°C'] },
  { type: 'agitation', label: 'Agitation', score: true },
  { type: 'breathing', label: 'Breathing', choices: ['Comfortable', 'Noisy', 'Laboured', 'Pauses'] },
  { type: 'nausea', label: 'Nausea', score: true },
  { type: 'pulse', label: 'Pulse', unit: 'bpm' },
  { type: 'bp', label: 'Blood pressure', unit: 'mmHg' },
  { type: 'spo2', label: 'Oxygen', unit: '%' },
  { type: 'respRate', label: 'Breaths/min', unit: '/min' },
  { type: 'glucose', label: 'Glucose', units: ['mg/dL', 'mmol/L'] },
  { type: 'bowel', label: 'Bowel movement', choices: ['Normal', 'Loose', 'Hard', 'None today'] },
  { type: 'sleep', label: 'Sleep', choices: ['Slept well', 'Restless', 'Awake'] },
  { type: 'intake', label: 'Eating/drinking', choices: ['Good', 'A little', 'Sips only', 'None'] },
  { type: 'weight', label: 'Weight', units: ['lb', 'kg'] },
  { type: 'custom', label: 'Other' },
];
const SCORE_RANGE = { min: 0, max: 10 };
const typeOf = (t) => READING_TYPES.find((x) => x.type === t) || READING_TYPES[READING_TYPES.length - 1];

export function ReadingSheet({ personId, type: initialType = 'pain', followupId, routineId, slotKey, onClose }) {
  const s = store.state;
  const people = s.people.filter((p) => p.status !== 'archived');
  const [pid, setPid] = useState(personId || people[0]?.id);
  const [type, setType] = useState(initialType);
  const def = typeOf(type);
  const [value, setValue] = useState(def.score ? null : '');
  const [value2, setValue2] = useState('');
  const [unit, setUnit] = useState(def.units?.[0] || def.unit || '');
  const [text, setText] = useState('');
  const [label, setLabel] = useState('');
  const [note, setNote] = useState('');
  const [timeMode, setTimeMode] = useState('now');
  const lp = localParts(Date.now());
  const [date, setDate] = useState(lp.date);
  const [time, setTime] = useState(lp.time);
  const [err, setErr] = useState(null);
  // On the night clocks go back a typed 1:30 happened twice: the caregiver picks which.
  const [pick, setPick] = useState(null);
  const instants = useMemo(() => {
    const [y, m, d] = date.split('-').map(Number);
    const [hh, mm] = time.split(':').map(Number);
    return !y || hh == null || Number.isNaN(hh) ? [] : zonedInstants({ y, m, d, hh, mm }, tz());
  }, [date, time]);
  const needHour = timeMode === 'earlier' && instants.length > 1 && !instants.includes(pick);

  function pickType(t) {
    const d = typeOf(t);
    setType(t);
    setValue(d.score ? null : '');
    setUnit(d.units?.[0] || d.unit || '');
    setText('');
  }
  // One id for this entry, kept across retries, so a save that may or may not have arrived is never recorded twice.
  const [rid] = useState(uid);
  async function save() {
    if (needHour) { setErr('Pick which of the two times above.'); return; }
    const at = timeMode === 'now' ? undefined : instants.includes(pick) ? pick : (() => { const [y, m, d] = date.split('-').map(Number); const [hh, mm] = time.split(':').map(Number); return instants[0] ?? zonedToUtc({ y, m, d, hh, mm }, tz()); })();
    const body = { id: rid, personId: pid, type, value: def.choices ? null : value === '' ? null : Number(value), value2: type === 'bp' ? Number(value2) : null, unit, text, label: type === 'custom' ? label : '', note, at, atSource: timeMode === 'now' ? 'device' : 'typed', followupId, routineId, slotKey };
    try {
      await post('/api/readings', body);
      toast('Saved');
      refresh();
      onClose();
    } catch (e) {
      if (e.status === 0 || e.status >= 500 || e.status === 429) {
        // Offline (or a server/tunnel error), the phone's clock is all there is; the server corrects
        // it for measured skew. If this phone can't store it, keep the form open and say so.
        if (!enqueue({ path: '/api/readings', body: { ...body, at: body.at ?? Date.now(), offline: true } })) {
          setErr('This phone couldn’t save it (storage is full or blocked). Write it on the paper log.');
          return;
        }
        patchStore({ queued: (store.queued || 0) + 1 });
        toast('Saved on this phone; will send when online');
        onClose();
      } else setErr(e.message);
    }
  }
  const valid = def.choices ? !!text : def.score ? value != null : type === 'custom' ? !!label && (value !== '' || text) : value !== '' && (type !== 'bp' || value2 !== '');
  return html`<${Sheet} title="Record a reading" onClose=${onClose}>
    <div class="stack">
      ${followupId || routineId
        ? html`<div><span class="muted">For </span><${PersonChip} person=${people.find((p) => p.id === pid)} /></div>`
        : people.length > 1 && html`<${Seg} label="Person" value=${pid} options=${people.map((p) => ({ value: p.id, label: p.name }))} onChange=${setPid} />`}
      ${!followupId && !routineId && html`<${Field} label="What"><select value=${type} onChange=${(e) => pickType(e.target.value)}>${READING_TYPES.map((t) => html`<option value=${t.type}>${t.label}</option>`)}</select><//>`}
      ${type === 'custom' && html`<${Field} label="Name"><input type="text" value=${label} onInput=${(e) => setLabel(e.target.value)} placeholder="e.g. Urine output" /><//>`}
      ${def.score && html`<${Field} label=${`${def.label} (0 = none, 10 = worst)`}><${Scores} value=${value} onChange=${setValue} /><//>`}
      ${def.choices && html`<${Field} label=${def.label}><div class="grid2">${def.choices.map((c) => html`<button type="button" class="btn" aria-pressed=${String(text === c)} style=${text === c ? 'background:var(--accent);color:var(--accent-text)' : ''} onClick=${() => setText(c)}>${c}</button>`)}</div><//>`}
      ${!def.score && !def.choices && html`<${Field} label=${def.label}>
        <div class="amount">
          <input type="number" inputmode="decimal" step="any" value=${value} onInput=${(e) => setValue(e.target.value)} aria-label=${type === 'bp' ? 'Systolic' : def.label} data-autofocus />
          ${type === 'bp' && html`<span class="unit">/</span><input type="number" inputmode="decimal" value=${value2} onInput=${(e) => setValue2(e.target.value)} aria-label="Diastolic" />`}
          ${def.units ? html`<select value=${unit} onChange=${(e) => setUnit(e.target.value)} style="width:auto">${def.units.map((u) => html`<option value=${u} selected=${u === unit}>${u}</option>`)}</select>` : type === 'custom' ? html`<input type="text" value=${unit} onInput=${(e) => setUnit(e.target.value)} placeholder="unit" style="max-width:90px" />` : html`<span class="unit">${def.unit}</span>`}
        </div>
      <//>`}
      ${type === 'custom' && html`<${Field} label="Or describe"><input type="text" value=${text} onInput=${(e) => setText(e.target.value)} /><//>`}
      <${Field} label="When"><${Seg} label="When" value=${timeMode} options=${[{ value: 'now', label: 'Now' }, { value: 'earlier', label: 'Earlier' }]} onChange=${setTimeMode} />
        ${timeMode === 'earlier' && html`<div class="grid2" style="margin-top:8px"><input type="date" value=${date} onInput=${(e) => setDate(e.target.value)} aria-label="Date" /><input type="time" value=${time} onInput=${(e) => setTime(e.target.value)} aria-label="Time" /></div>
          <${WhichHour} instants=${instants} value=${pick} onChange=${setPick} />`}
      <//>
      <details><summary>Add a note</summary><textarea value=${note} onInput=${(e) => setNote(e.target.value)} aria-label="Note"></textarea></details>
      ${err && html`<p class="error-text">${err}</p>`}
      <button class="btn big primary" disabled=${!valid} onClick=${save}>Save</button>
    </div>
  <//>`;
}

export function ReadingsView() {
  const s = store.state;
  const [adding, setAdding] = useState(null);
  const people = s.people.filter((p) => p.status !== 'archived');
  const [pid, setPid] = useState(people[0]?.id);
  const mine = s.readings.filter((r) => r.personId === pid);
  const types = READING_TYPES.filter((t) => mine.some((r) => r.type === t.type));
  return html`
    <div class="row"><h1 class="grow">Readings</h1>${canRecord() && html`<button class="btn primary" onClick=${() => setAdding({ personId: pid })}>Add</button>`}</div>
    ${people.length > 1 && html`<div style="margin-top:10px"><${Seg} label="Person" value=${pid} options=${people.map((p) => ({ value: p.id, label: p.name }))} onChange=${setPid} /></div>`}
    ${canRecord() && html`<div class="grid3" style="margin-top:12px">${READING_TYPES.slice(0, 9).map((t) => html`<button class="btn small" onClick=${() => setAdding({ personId: pid, type: t.type })}>${t.label}</button>`)}</div>`}
    ${types.length === 0 ? html`<div class="card empty" style="margin-top:14px">No readings in the last 30 days.</div>` : types.map((t) => {
      const list = mine.filter((r) => r.type === t.type).sort((a, b) => a.at - b.at);
      const last = list[list.length - 1];
      return html`<div class="section"><h2>${t.label}</h2><span class="muted">last ${clock(last.at)}, ${shortDay(last.at)}</span></div>
        <div class="card">
          ${(t.score || ['temperature', 'pulse', 'spo2', 'respRate', 'glucose', 'weight', 'bp'].includes(t.type)) && list.some((r) => r.value != null) ? html`<${Chart} list=${list} t=${t} />` : null}
          <ul class="list">${list.slice(-8).reverse().map((r) => html`<li class="row"><span class="grow"><b>${r.type === 'bp' ? `${r.value}/${r.value2}` : r.value != null ? `${r.value}${r.unit ? ` ${r.unit}` : ''}${t.score ? '/10' : ''}` : r.text}</b>${r.label ? ` · ${r.label}` : ''}${r.note ? html` <span class="muted">· ${r.note}</span>` : ''}</span><span class="muted nowrap">${shortDay(r.at)} ${clock(r.at)}</span></li>`)}</ul>
        </div>`;
    })}
    ${adding && html`<${ReadingSheet} ...${adding} onClose=${() => setAdding(null)} />`}
  `;
}

/** Line chart; 0–10 scores use a fixed 0–10 scale. Mixed units (°F and °C, lb and kg) are drawn in the newest entry's unit. */
function Chart({ list, t }) {
  const { unit, pts, converted, skipped } = t.score ? { pts: list.filter((r) => r.value != null), converted: 0, skipped: 0 } : chartPoints(list, t.units?.[0] || t.unit || '');
  if (pts.length < 2) return null;
  const note = converted || skipped ? html`<div class="muted small chart-note">Chart in ${unit}${converted ? `; ${converted} earlier ${converted === 1 ? 'entry' : 'entries'} converted` : ''}${skipped ? `; ${skipped} in another unit not shown` : ''}. The list shows what was recorded.</div>` : null;
  const W = 600, H = 140, P = 24;
  const x0 = pts[0].at, x1 = pts[pts.length - 1].at;
  let lo, hi;
  if (t.score) { lo = SCORE_RANGE.min; hi = SCORE_RANGE.max; }
  else {
    const vals = pts.flatMap((r) => (r.value2 != null ? [r.value, r.value2] : [r.value]));
    lo = Math.min(...vals); hi = Math.max(...vals);
    const pad = (hi - lo) * 0.15 || 1;
    lo -= pad; hi += pad;
  }
  const X = (at) => P + ((at - x0) / (x1 - x0 || 1)) * (W - 2 * P);
  const Y = (v) => H - P - ((v - lo) / (hi - lo || 1)) * (H - 2 * P);
  const line = (key) => pts.map((r, i) => `${i ? 'L' : 'M'}${X(r.at).toFixed(1)},${Y(r[key]).toFixed(1)}`).join(' ');
  return html`<svg class="chart" viewBox=${`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label=${`${t.label} over time${unit ? `, in ${unit}` : ''}`}>
    <line class="grid" x1=${P} x2=${W - P} y1=${Y(lo)} y2=${Y(lo)} /><line class="grid" x1=${P} x2=${W - P} y1=${Y(hi)} y2=${Y(hi)} />
    <text x="2" y=${Y(hi) + 4}>${Math.round(hi * 10) / 10}</text><text x="2" y=${Y(lo)}>${Math.round(lo * 10) / 10}</text>
    <path class="line" d=${line('value')} />
    ${t.type === 'bp' && html`<path class="line" style="opacity:.5" d=${line('value2')} />`}
    ${pts.map((r) => html`<circle class="pt" cx=${X(r.at)} cy=${Y(r.value)} r="3.5" />`)}
  </svg>${note}`;
}
