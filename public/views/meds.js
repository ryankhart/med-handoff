// Medicines: list, add, change dose/schedule (new order version), hold/stop, stock.

import { html, useRef, useState } from '/vendor/htm/standalone.module.js';
import { currentOrder, fmtAmount, humanGap, settingsOf, lineageDoses, unitName, computeToday } from '/shared/engine.js';
import { describeSchedule, validateSchedule, nextOccurrence } from '/shared/schedule.js';
import { zonedToUtc, zonedInstants } from '/shared/time.js';
import { post, patch, uid } from '../lib/api.js';
import { store, refresh, serverNow } from '../lib/store.js';
import { GiveSheet } from './give.js';
import { Sheet, Field, Seg, PersonChip, clock, shortDay, dateTime, tz, localParts, toast, isAdmin, canRecord, memberName, WhichHour } from '../lib/ui.js';

// The local times a typed date and time can mean: two on the night clocks go back.
function instantsOf(date, time) {
  const [y, m, d] = String(date).split('-').map(Number);
  const [hh, mm] = String(time).split(':').map(Number);
  return !y || Number.isNaN(hh) ? [] : zonedInstants({ y, m, d, hh, mm }, tz());
}

const UNITS = ['tablet', 'capsule', 'mL', 'mg', 'mcg', 'drop', 'puff', 'patch', 'spray', 'suppository', 'sachet', 'unit', 'application'];
const STRENGTH_UNITS = ['mg', 'mcg', 'g', 'units', 'mmol', '%'];
const COLORS = ['#64748b', '#2563eb', '#db2777', '#059669', '#d97706', '#7c3aed', '#dc2626', '#0891b2'];
const INTERVALS = [60, 120, 180, 240, 360, 480, 720];

export function MedsView() {
  const s = store.state;
  const [edit, setEdit] = useState(null);
  const [stock, setStock] = useState(null);
  const [give, setGive] = useState(null);
  const people = s.people.filter((p) => p.status !== 'archived');
  const admin = isAdmin();
  return html`
    <div class="row"><h1 class="grow">Medicines</h1>${admin && people.length > 0 && html`<button class="btn primary" onClick=${() => setEdit({ isNew: true })}>Add</button>`}</div>
    ${people.length === 0 && html`<div class="card empty" style="margin-top:12px">Add the person you care for first, in More → People.</div>`}
    ${people.map((p) => {
      const meds = s.medicines.filter((m) => m.personId === p.id);
      return html`<div class="section"><${PersonChip} person=${p} />${p.status === 'paused' && html`<span class="pill warn">Reminders paused</span>`}</div>
        ${meds.length === 0 ? html`<div class="card empty">No medicines yet.</div>` : html`<div class="stack">${meds.map((m) => html`<${MedCard} m=${m} onEdit=${() => setEdit({ med: m })} onStock=${() => setStock(m)} onGive=${() => setGive({ med: m })} />`)}</div>`}`;
    })}
    ${edit && html`<${MedEditor} ...${edit} onClose=${() => setEdit(null)} />`}
    ${stock && html`<${StockSheet} med=${stock} onClose=${() => setStock(null)} />`}
    ${give && html`<${GiveSheet} ...${give} onClose=${() => setGive(null)} />`}
  `;
}

function orderText(o) {
  if (!o) return 'No instructions';
  const dose = o.doseMin != null && o.doseMax != null && o.doseMin !== o.doseMax ? `${fmtAmount(o.doseMin)}–${fmtAmount(o.doseMax, o.unit)}` : fmtAmount(o.doseAmount ?? o.doseMin, o.unit);
  if (o.type === 'prn') return `${dose} as needed, at least ${humanGap(o.minIntervalMinutes * 60000)} apart${o.maxDoses24h ? `, up to ${o.maxDoses24h}/24 h` : ''}${o.maxAmount24h ? `, max ${fmtAmount(o.maxAmount24h, o.unit)}/24 h` : ''}`;
  return `${dose} — ${describeSchedule(o.schedule, fmtHm)}${o.schedule?.endDate ? ` until ${o.schedule.endDate}` : ''}`;
}
function fmtHm(hm) {
  const [h, m] = hm.split(':').map(Number);
  const d = new Date(2000, 0, 1, h, m);
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function MedCard({ m, onEdit, onStock, onGive }) {
  const o = currentOrder(m, Date.now());
  const versions = m.orders.length;
  return html`<div class="card dose-card" style=${`--person:${m.color}`}>
    <div class="row"><div class="grow">
      <div class="name">${m.name} ${m.form && html`<span class="muted">${m.form}</span>`}</div>
      <div>${orderText(o)}</div>
      ${o?.strengthAmount ? html`<div class="muted">Strength ${fmtAmount(o.strengthAmount, o.strengthUnit)} per ${o.unit}</div>` : null}
      ${o?.instructions && html`<div class="muted">${o.instructions}</div>`}
      <div class="row wrap" style="margin-top:6px">
        ${m.status !== 'active' && html`<span class="pill warn">${m.status === 'held' ? 'On hold' : 'Stopped'}</span>`}
        ${m.controlled && html`<span class="pill muted">Controlled</span>`}
        ${m.stockQty != null && html`<span class=${`pill ${m.stockLow != null && m.stockQty <= m.stockLow ? 'bad' : 'muted'}`}>${fmtAmount(m.stockQty, o?.unit)} left</span>`}
        ${versions > 1 && html`<span class="pill muted">changed ${versions - 1}×</span>`}
      </div>
    </div></div>
    <div class="row wrap" style="margin-top:10px">
      ${isAdmin() ? html`<button class="btn small" onClick=${onEdit}>Edit</button>` : canRecord() && m.status !== 'discontinued' && html`<button class="btn small" onClick=${onEdit}>Record a change from the nurse</button>`}
      ${canRecord() && (m.stockQty != null || m.stockLow != null) && html`<button class="btn small" onClick=${onStock}>Stock</button>`}
      ${canRecord() && m.status === 'active' && o?.type === 'scheduled' && html`<button class="btn small" onClick=${onGive}>Record an extra dose</button>`}
    </div>
  </div>`;
}

function blankOrder(type = 'scheduled') {
  const today = localParts(Date.now()).date;
  return {
    type, unit: 'tablet', strengthAmount: '', strengthUnit: 'mg', ingredientPerUnit: '', doseAmount: '', doseMin: '', doseMax: '',
    minIntervalMinutes: 240, maxDoses24h: '', maxAmount24h: '', instructions: '', requirePain: false,
    schedule: { kind: 'times', times: ['08:00'], weekdays: null, everyNDays: 1, startDate: today, endDate: null },
    followup: null,
  };
}
function toForm(o) {
  const f = { ...blankOrder(o.type), ...o };
  for (const k of ['strengthAmount', 'ingredientPerUnit', 'doseAmount', 'doseMin', 'doseMax', 'maxDoses24h', 'maxAmount24h']) f[k] = o[k] ?? '';
  f.schedule = o.schedule ? JSON.parse(JSON.stringify(o.schedule)) : blankOrder().schedule;
  f.strengthUnit = o.strengthUnit || 'mg';
  return f;
}
function fromForm(f) {
  const n = (v) => (v === '' || v == null ? null : Number(v));
  const o = {
    type: f.type, unit: f.unit, strengthAmount: n(f.strengthAmount), strengthUnit: n(f.strengthAmount) ? f.strengthUnit : null,
    ingredientPerUnit: n(f.ingredientPerUnit), instructions: f.instructions, requirePain: !!f.requirePain, followup: f.followup?.minutes ? f.followup : null,
  };
  if (f.type === 'prn') {
    Object.assign(o, { doseAmount: n(f.doseMin) != null && n(f.doseMax) == null ? n(f.doseMin) : null, doseMin: n(f.doseMin), doseMax: n(f.doseMax) ?? n(f.doseMin), minIntervalMinutes: n(f.minIntervalMinutes), maxDoses24h: n(f.maxDoses24h), maxAmount24h: n(f.maxAmount24h) });
  } else {
    Object.assign(o, { doseAmount: n(f.doseAmount), schedule: f.schedule });
  }
  return o;
}

export function MedEditor({ isNew, med, onClose }) {
  const s = store.state;
  const people = s.people.filter((p) => p.status !== 'archived');
  const cur = med ? currentOrder(med, Date.now()) : null;
  const [personId, setPersonId] = useState(med?.personId || people[0]?.id);
  const [name, setName] = useState(med?.name || '');
  const [form, setForm] = useState(med?.form || '');
  const [color, setColor] = useState(med?.color || COLORS[1]);
  const [groupId, setGroupId] = useState(med?.ingredientGroupId || '');
  const [stockQty, setStockQty] = useState('');
  const [stockLow, setStockLow] = useState(med?.stockLow ?? '');
  const [controlled, setControlled] = useState(!!med?.controlled);
  const [o, setO] = useState(cur ? toForm(cur) : blankOrder());
  // The newest version when this form opened: the server refuses the change if another was saved since.
  const baseOrderId = useRef(med?.orders?.at(-1)?.id ?? null);
  const [changeOrder, setChangeOrder] = useState(isNew || !isAdmin());
  const [changeNote, setChangeNote] = useState('');
  const [orderedBy, setOrderedBy] = useState('');
  const [orderedHow, setOrderedHow] = useState('phone');
  const admin = isAdmin();
  const nurseOnly = !isNew && !admin; // caregivers can only record a change to the dose or schedule
  const unitLocked = !isNew && (med.stockQty != null || s.doses.some((d) => d.medicineId === med.id && !d.deletedAt));
  // An admin can still switch the unit: the medicine is stopped and added again in the new unit,
  // linked to the old one so its recent doses still count in the timing checks.
  const [switchUnit, setSwitchUnit] = useState(false);
  const switching = switchUnit && cur && o.unit !== cur.unit;
  // A dose due or overdue now (not yet recorded) moves to the new entry at the switch.
  const dueNowAt = switching ? (computeToday(s, serverNow()).scheduled.filter((x) => x.medicineId === med.id && (x.state === 'due' || x.state === 'overdue') && x.at <= serverNow()).map((x) => x.at).sort((a, b) => a - b)[0] ?? null) : null;
  const [numbersChecked, setNumbersChecked] = useState(false);
  const [newStockLow, setNewStockLow] = useState('');
  // Choosing the new unit empties every amount: 10 mg is not 10 mL, so each is typed again.
  const pickUnit = (unit) => {
    if (!switchUnit) { up('unit', unit); return; }
    setNumbersChecked(false);
    setO((x) => ({ ...x, unit, strengthAmount: '', ingredientPerUnit: '', doseAmount: '', doseMin: '', doseMax: '', maxAmount24h: '' }));
  };
  // "Was 0.25–0.5 mL (5–10 mg)" beside each emptied field while switching.
  const was = (k) => {
    if (!switching || cur?.[k] == null) return '';
    const mg = cur.strengthAmount && cur.strengthUnit ? ` (${fmtAmount(cur[k] * cur.strengthAmount, cur.strengthUnit)})` : '';
    return `Was ${fmtAmount(cur[k], cur.unit)}${k === 'strengthAmount' ? '' : mg}`;
  };
  const [effMode, setEffMode] = useState('now');
  const lp = localParts(Date.now());
  const [effDate, setEffDate] = useState(lp.date);
  const [effTime, setEffTime] = useState(lp.time);
  // Typed times in the repeated hour must say which one (as on Give): the change's start time, and
  // an interval schedule's first dose.
  const [effPick, setEffPick] = useState(null);
  const effInstants = effMode === 'now' ? [] : instantsOf(effDate, effTime);
  const [firstTyped, setFirstTyped] = useState(false);
  const firstInstants = o.schedule?.kind === 'interval' && o.schedule.firstDueAt != null ? instantsOf(localParts(o.schedule.firstDueAt).date, localParts(o.schedule.firstDueAt).time) : [];
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const up = (k, v) => setO((x) => ({ ...x, [k]: v }));
  const upS = (k, v) => setO((x) => ({ ...x, schedule: { ...x.schedule, [k]: v } }));
  const group = s.ingredientGroups.find((g) => g.id === groupId);

  async function save() {
    if (firstInstants.length > 1 && firstTyped) { setErr('The first dose time happened twice that night (clocks went back). Choose which one.'); return; }
    if (effInstants.length > 1 && !effInstants.includes(effPick)) { setErr('The change’s start time happened twice that night (clocks went back). Choose which one.'); return; }
    setBusy(true);
    setErr(null);
    try {
      const order = fromForm(o);
      if (order.type === 'scheduled') {
        // An unset first dose means "when this is saved": the server fills in the moment the
        // instructions take effect, so the first dose isn't lost to the minutes spent filling the form.
        const errs = validateSchedule(order.schedule.kind === 'interval' && order.schedule.firstDueAt == null ? { ...order.schedule, firstDueAt: Date.now() } : order.schedule);
        if (errs.length) throw new Error(errs[0]);
      }
      if (isNew) {
        await post('/api/medicines', { personId, name, form, color, ingredientGroupId: groupId || null, stockQty: stockQty === '' ? null : Number(stockQty), stockLow: stockLow === '' ? null : Number(stockLow), controlled, order });
      } else {
        const effectiveFrom = effMode === 'now' ? undefined : effInstants.length > 1 ? effPick : (() => { const [y, m, d] = effDate.split('-').map(Number); const [hh, mm] = effTime.split(':').map(Number); return zonedToUtc({ y, m, d, hh, mm }, tz()); })();
        const change = changeOrder ? { order, changeNote, effectiveFrom, orderedBy, orderedHow, baseOrderId: baseOrderId.current } : {};
        if (switching) {
          if (!numbersChecked) throw new Error(`Tick the box to confirm the dose and limits are in ${unitName(order.unit)}, checked against the label.`);
          if (med.stockLow != null && newStockLow === '') throw new Error(`Set when to warn about low stock, in ${unitName(order.unit)}.`);
          if (newStockLow !== '' && stockQty === '') throw new Error(`Enter how much is on hand now, in ${unitName(order.unit)} (0 if none has arrived yet), or the low-stock warning can’t work.`);
          await post(`/api/medicines/${med.id}/replace`, { name, form, color, order, changeNote, baseOrderId: baseOrderId.current, numbersChecked: true, stockQty: stockQty === '' ? null : Number(stockQty), stockLow: newStockLow === '' ? null : Number(newStockLow) });
          toast(`Now given in ${unitName(order.unit)}`);
          refresh();
          onClose();
          return;
        }
        // One request: the medicine's details and any new instructions are saved together or not at all.
        if (!nurseOnly) await patch(`/api/medicines/${med.id}`, { name, form, color, ingredientGroupId: groupId || null, stockLow: stockLow === '' ? null : Number(stockLow), controlled, ...change });
        else if (changeOrder) await post(`/api/medicines/${med.id}/orders`, change);
      }
      toast('Saved');
      refresh();
      onClose();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }
  // Hold / resume / stop ask for a reason in the sheet (not a browser prompt, which some
  // installed apps block and screen readers handle badly).
  const [ask, setAsk] = useState(null); // 'held' | 'active' | 'discontinued'
  const [statusReason, setStatusReason] = useState('');
  async function patchRestart(reason) {
    try {
      await patch(`/api/medicines/${med.id}`, { status: 'active', reason });
      toast('Restarted');
      refresh();
      onClose();
    } catch (e) {
      setErr(e.message);
    }
  }
  async function setStatus(status, reason) {
    if (reason.trim().length < 3) return;
    try {
      if (status === 'discontinued') await patch(`/api/medicines/${med.id}`, { status, reason });
      else await post(`/api/medicines/${med.id}/hold`, { hold: status === 'held', reason });
      toast(status === 'held' ? 'On hold' : status === 'discontinued' ? 'Stopped' : 'Resumed');
      refresh();
      onClose();
    } catch (e) {
      setErr(e.message);
    }
  }

  // What the first dose under the new schedule will be, next to the last dose given (so a
  // same-day schedule change can't quietly double a dose).
  const preview = (() => {
    if (isNew || !changeOrder || o.type !== 'scheduled') return null;
    const lastGiven = lineageDoses(s, med).filter((d) => d.status === 'given' && !d.deletedAt).sort((a, b) => b.at - a.at)[0];
    let next = null;
    try {
      const sch = { ...o.schedule };
      if (sch.kind === 'interval' && sch.firstDueAt == null) sch.firstDueAt = Date.now();
      if (!validateSchedule(sch).length) next = nextOccurrence(sch, Date.now() - 5 * 60000, tz(), { lastGivenAt: lastGiven?.at })?.at ?? null;
    } catch { next = null; }
    const gap = settingsOf(s.household).recentGapMin * 60000;
    return { lastGiven, next, tooClose: lastGiven && next && next - lastGiven.at < gap };
  })();

  return html`<${Sheet} title=${isNew ? 'Add a medicine' : nurseOnly ? `Change to ${med.name}` : `Edit ${med.name}`} onClose=${onClose}>
    <div class="stack">
      ${nurseOnly && html`<p class="muted" style="margin:0">Use this when the hospice nurse or doctor changes the dose or times. It takes effect now, and an admin will be asked to check it.</p>`}
      ${isNew && people.length > 1 && html`<${Field} label="For"><${Seg} label="Person" value=${personId} options=${people.map((p) => ({ value: p.id, label: p.name }))} onChange=${setPersonId} /><//>`}
      ${!nurseOnly && html`<${Field} label="Medicine name" help="As written on the label, e.g. “Morphine sulfate oral solution”."><input type="text" value=${name} onInput=${(e) => setName(e.target.value)} data-autofocus maxlength="80" /><//>
      <div class="grid2">
        <${Field} label="Form (optional)"><input type="text" value=${form} onInput=${(e) => setForm(e.target.value)} placeholder="liquid, tablet…" /><//>
        <${Field} label="Colour"><div class="row wrap">${COLORS.map((c) => html`<button type="button" aria-label=${`Colour ${c}`} aria-pressed=${String(color === c)} onClick=${() => setColor(c)} style=${`width:36px;height:36px;border-radius:50%;background:${c};border:3px solid ${color === c ? 'var(--text)' : 'transparent'};cursor:pointer`}></button>`)}</div><//>
      </div>`}

      ${!isNew && html`<div class="card info">
        <div class="muted">Current instructions (version ${cur?.version ?? 0})</div>
        <div>${orderText(cur)}</div>
        ${!changeOrder && html`<button class="btn small" style="margin-top:8px" onClick=${() => setChangeOrder(true)}>Change dose or schedule…</button>`}
      </div>`}

      ${changeOrder && html`<div class="stack">
        <${Field} label="How is it given?"><${Seg} label="Type" value=${o.type} options=${[{ value: 'scheduled', label: 'On a schedule' }, { value: 'prn', label: 'As needed' }]} onChange=${(v) => up('type', v)} /><//>
        <div class="grid2">
          <${Field} label="Given in" help=${unitLocked && !switchUnit ? 'Doses are already recorded in this unit.' : ''}><select value=${o.unit} disabled=${unitLocked && !switchUnit} onChange=${(e) => pickUnit(e.target.value)}>${[...new Set([...UNITS, o.unit])].map((u) => html`<option value=${u} selected=${u === o.unit}>${u}</option>`)}</select>
            ${unitLocked && admin && !switchUnit && html`<button type="button" class="btn small" style="margin-top:6px" onClick=${() => setSwitchUnit(true)}>Switch to another unit…</button>`}<//>
          <${Field} label=${`Strength per ${o.unit} (optional)`} help=${switching && cur.strengthAmount ? `Was ${fmtAmount(cur.strengthAmount, cur.strengthUnit)} per ${cur.unit}` : 'From the label, e.g. 20 mg per mL'}>
            <div class="row"><input type="number" inputmode="decimal" step="any" value=${o.strengthAmount} onInput=${(e) => up('strengthAmount', e.target.value)} aria-label="Strength amount" />
            <select value=${o.strengthUnit} onChange=${(e) => up('strengthUnit', e.target.value)} style="width:auto" aria-label="Strength unit">${STRENGTH_UNITS.map((u) => html`<option value=${u} selected=${u === o.strengthUnit}>${u}</option>`)}</select></div>
          <//>
        </div>
        ${o.type === 'scheduled' ? html`
          <${Field} label=${`Dose (${o.unit})`} help=${was('doseAmount')}><input type="number" inputmode="decimal" step="any" value=${o.doseAmount} onInput=${(e) => up('doseAmount', e.target.value)} /><//>
          <${ScheduleEditor} s=${o.schedule} set=${(sch) => up('schedule', sch)} upS=${upS} firstInstants=${firstInstants} firstTyped=${firstTyped} setFirstTyped=${setFirstTyped} />
        ` : html`
          <div class="grid2">
            <${Field} label=${`Lowest dose (${o.unit})`} help=${was('doseMin')}><input type="number" inputmode="decimal" step="any" value=${o.doseMin} onInput=${(e) => up('doseMin', e.target.value)} /><//>
            <${Field} label=${`Highest dose (${o.unit})`} help=${was('doseMax') || 'Same as lowest if it’s one fixed dose'}><input type="number" inputmode="decimal" step="any" value=${o.doseMax} onInput=${(e) => up('doseMax', e.target.value)} /><//>
          </div>
          <${Field} label="Shortest time between doses">
            <div class="row wrap">${INTERVALS.map((m) => html`<button type="button" class="btn small" aria-pressed=${String(Number(o.minIntervalMinutes) === m)} style=${Number(o.minIntervalMinutes) === m ? 'background:var(--accent);color:var(--accent-text)' : ''} onClick=${() => up('minIntervalMinutes', m)}>${humanGap(m * 60000)}</button>`)}</div>
            <div class="row" style="margin-top:6px"><input type="number" inputmode="numeric" value=${o.minIntervalMinutes} onInput=${(e) => up('minIntervalMinutes', e.target.value)} aria-label="Minutes between doses" /><span class="unit">minutes</span></div>
          <//>
          <div class="grid2">
            <${Field} label="Most doses in 24 h (optional)"><input type="number" inputmode="numeric" value=${o.maxDoses24h} onInput=${(e) => up('maxDoses24h', e.target.value)} /><//>
            <${Field} label=${`Most ${o.unit} in 24 h (optional)`} help=${was('maxAmount24h')}><input type="number" inputmode="decimal" step="any" value=${o.maxAmount24h} onInput=${(e) => up('maxAmount24h', e.target.value)} /><//>
          </div>
          <label class="check"><input type="checkbox" checked=${o.requirePain} onChange=${(e) => up('requirePain', e.target.checked)} /> Ask for a pain score before each dose</label>
        `}
        <${Field} label="Check-in after a dose (optional)" help="A reminder to see how it’s working, or to do something after this medicine.">
          <div class="grid2">
            <select value=${o.followup?.minutes || ''} onChange=${(e) => up('followup', e.target.value ? { minutes: Number(e.target.value), text: o.followup?.text || 'How is the pain now?', readingType: o.followup?.readingType ?? 'pain' } : null)} aria-label="Check-in after">
              <option value="">No check-in</option>${[15, 30, 45, 60, 90, 120, 240].map((m) => html`<option value=${m}>${humanGap(m * 60000)} after</option>`)}
            </select>
            ${o.followup && html`<select value=${o.followup.readingType || ''} onChange=${(e) => up('followup', { ...o.followup, readingType: e.target.value || null })} aria-label="Record"><option value="">Just a reminder</option><option value="pain">Record pain</option><option value="agitation">Record agitation</option><option value="breathing">Record breathing</option><option value="nausea">Record nausea</option><option value="temperature">Record temperature</option></select>`}
          </div>
          ${o.followup && html`<input type="text" style="margin-top:6px" value=${o.followup.text} onInput=${(e) => up('followup', { ...o.followup, text: e.target.value })} aria-label="Check-in text" />`}
        <//>
        <${Field} label="Instructions (optional)"><input type="text" value=${o.instructions} onInput=${(e) => up('instructions', e.target.value)} placeholder="e.g. Under the tongue. For breathlessness or pain." /><//>
        ${preview && html`<div class=${`card ${preview.tooClose ? 'alert' : 'info'}`} role=${preview.tooClose ? 'alert' : undefined}>
          <div>${preview.lastGiven ? html`Last given <b>${dateTime(preview.lastGiven.at)}</b> by ${memberName(preview.lastGiven.memberId)}.` : 'Not given in the last week.'}</div>
          <div>First dose under the new instructions: <b>${preview.next ? dateTime(preview.next) : '—'}</b></div>
          ${preview.tooClose && html`<div><b>That is close to the last dose.</b> Check the first time with the nurse; giving it then will need a reason.</div>`}
        </div>`}
        ${switching && html`<div class="card warn stack" role="note"><div><b>Saving stops “${med.name}” in ${unitName(cur.unit)} and adds it again in ${unitName(o.unit)}, starting now.</b></div>
          ${dueNowAt != null && html`<div><b>The ${clock(dueNowAt)} dose isn’t recorded yet.</b> It moves to the new entry: give it in ${unitName(o.unit)}.</div>`}
          <div>Enter the dose and limits in ${unitName(o.unit)} above (they were emptied: ${fmtAmount(1, cur.unit)} is not ${fmtAmount(1, o.unit)}), and check the written instructions still fit. Its dose history stays with the old one; its recent doses still count for the next dose’s timing and daily limits.</div>
          <div class="stack">
            <${Field} label=${`On hand now, in ${unitName(o.unit)}`} help=${`${newStockLow !== '' || med.stockLow != null ? 'Required for the low-stock warning (0 if none has arrived yet).' : 'Optional.'} The old count was in ${unitName(cur.unit)}, so it isn’t carried over.`}><input type="number" inputmode="decimal" step="any" value=${stockQty} onInput=${(e) => setStockQty(e.target.value)} /><//>
            <${Field} label=${`Warn when below, in ${unitName(o.unit)}`} help=${med.stockLow != null ? `Required: it warned below ${fmtAmount(med.stockLow, cur.unit)}.` : 'Optional.'}><input type="number" inputmode="decimal" step="any" value=${newStockLow} onInput=${(e) => setNewStockLow(e.target.value)} /><//>
          </div>
          <label class="check"><input type="checkbox" checked=${numbersChecked} onChange=${(e) => setNumbersChecked(e.target.checked)} /> The dose and limits are in ${unitName(o.unit)}, checked against the new label</label></div>`}
        ${!isNew && html`<${Field} label="What changed?" help=${switching ? 'Required, e.g. “Pharmacy sent the 20 mg/mL liquid”.' : 'Required, e.g. “Increased to 0.5 mL every 2 hours”.'}><input type="text" value=${changeNote} onInput=${(e) => setChangeNote(e.target.value)} /><//>
          <div class="grid2">
            <${Field} label=${nurseOnly ? 'Who ordered it?' : 'Who ordered it? (optional)'}><input type="text" value=${orderedBy} onInput=${(e) => setOrderedBy(e.target.value)} placeholder="e.g. Nurse Jordan" maxlength="80" /><//>
            <${Field} label="How?"><select value=${orderedHow} onChange=${(e) => setOrderedHow(e.target.value)}><option value="phone">By phone</option><option value="visit">At a visit</option><option value="written">In writing</option><option value="other">Other</option></select><//>
          </div>
          ${!switching && html`<${Field} label="Change starts"><${Seg} label="Starts" value=${effMode} options=${[{ value: 'now', label: 'Now' }, { value: 'earlier', label: 'Earlier today' }]} onChange=${setEffMode} />
          ${effMode === 'earlier' && html`<div class="grid2" style="margin-top:8px"><input type="date" value=${effDate} onInput=${(e) => { setEffDate(e.target.value); setEffPick(null); }} aria-label="Date" /><input type="time" value=${effTime} onInput=${(e) => { setEffTime(e.target.value); setEffPick(null); }} aria-label="Time" /></div><${WhichHour} instants=${effInstants} value=${effPick} onChange=${setEffPick} />`}<//>`}`}
      </div>`}

      ${!nurseOnly && html`<details open=${!!(groupId || stockLow !== '' || controlled)}><summary>Stock and shared ingredients</summary>
        <div class="stack" style="margin-top:8px">
          ${isNew && html`<${Field} label=${`How much is on hand (${o.unit})`} help="Optional. Counts down with each dose."><input type="number" inputmode="decimal" step="any" value=${stockQty} onInput=${(e) => setStockQty(e.target.value)} /><//>`}
          <${Field} label=${`Warn when below (${o.unit})`}><input type="number" inputmode="decimal" step="any" value=${stockLow} onInput=${(e) => setStockLow(e.target.value)} /><//>
          <label class="check"><input type="checkbox" checked=${controlled} onChange=${(e) => setControlled(e.target.checked)} /> Controlled medicine (track every count change)</label>
          <${Field} label="Shared ingredient limit" help="For example acetaminophen in both Tylenol and a combination painkiller. Set up limits in More → Shared ingredients.">
            <select value=${groupId} onChange=${(e) => setGroupId(e.target.value)}><option value="">None</option>${s.ingredientGroups.map((g) => html`<option value=${g.id}>${g.name} (max ${g.maxAmount24h} ${g.unit}/24 h)</option>`)}</select>
          <//>
          ${group && changeOrder && html`<${Field} label=${`${group.unit} of ${group.name} per ${o.unit}`} help=${o.strengthAmount && o.strengthUnit === group.unit ? `Same as the strength (${o.strengthAmount} ${group.unit})` : ''}>
            <input type="number" inputmode="decimal" step="any" value=${o.ingredientPerUnit} placeholder=${o.strengthUnit === group.unit ? String(o.strengthAmount || '') : ''} onInput=${(e) => up('ingredientPerUnit', e.target.value)} />
          <//>`}
        </div>
      </details>`}

      ${err && html`<p class="error-text" role="alert">${err}</p>`}
      <button class="btn big primary" disabled=${busy || !name.trim() || (!isNew && changeOrder && changeNote.trim().length < 3) || (nurseOnly && orderedBy.trim().length < 2)} onClick=${save}>${busy ? 'Saving…' : 'Save'}</button>
      ${!isNew && med.status !== 'discontinued' && !ask && html`<div class="grid2">
        ${med.status === 'active' ? html`<button class="btn" onClick=${() => setAsk('held')}>Put on hold</button>` : html`<button class="btn" onClick=${() => setAsk('active')}>Resume</button>`}
        ${!nurseOnly && html`<button class="btn danger" onClick=${() => setAsk('discontinued')}>Stop medicine</button>`}
      </div>`}
      ${!isNew && admin && med.status === 'discontinued' && !ask && html`<button class="btn" onClick=${() => setAsk('restart')}>Restart medicine</button>`}
      ${ask && html`<div class="card warn stack">
        <${Field} label=${ask === 'held' ? 'Why is it on hold?' : ask === 'discontinued' ? 'Why was it stopped?' : 'Why is it starting again?'} help="e.g. “Nurse Jordan said hold while sleepy”. Everyone will see this.">
          <input type="text" value=${statusReason} onInput=${(e) => setStatusReason(e.target.value)} maxlength="300" data-autofocus />
        <//>
        <div class="grid2">
          <button class=${`btn ${ask === 'discontinued' ? 'danger' : 'primary'}`} disabled=${statusReason.trim().length < 3} onClick=${() => (ask === 'restart' ? patchRestart(statusReason) : setStatus(ask, statusReason))}>${ask === 'held' ? 'Put on hold' : ask === 'discontinued' ? 'Stop medicine' : ask === 'restart' ? 'Restart' : 'Resume'}</button>
          <button class="btn" onClick=${() => { setAsk(null); setStatusReason(''); }}>Cancel</button>
        </div>
      </div>`}
      ${!isNew && html`<${OrderHistory} med=${med} />`}
    </div>
  <//>`;
}

function OrderHistory({ med }) {
  if (med.orders.length < 2) return null;
  return html`<details><summary>Instruction history (${med.orders.length} versions)</summary>
    <ul class="list">${[...med.orders].reverse().map((o) => html`<li><b>v${o.version}</b> from ${dateTime(o.effectiveFrom)}${o.effectiveTo ? ` to ${dateTime(o.effectiveTo)}` : ''}<div>${orderText(o)}</div><div class="muted">${o.changeNote}${o.orderedBy ? ` · ordered by ${o.orderedBy}${o.orderedHow ? ` (${o.orderedHow})` : ''}` : ''} · entered by ${memberName(o.createdBy)}${o.needsReview ? ' · not yet checked by an admin' : o.reviewedBy ? ` · checked by ${memberName(o.reviewedBy)}` : ''}</div></li>`)}</ul>
  </details>`;
}

function ScheduleEditor({ s, set, upS, firstInstants = [], firstTyped = false, setFirstTyped = () => {} }) {
  const kind = s.kind;
  const repeat = kind !== 'times' ? kind : s.weekdays ? 'weekdays' : (s.everyNDays ?? 1) > 1 ? 'everyN' : 'daily';
  function setRepeat(v) {
    const base = { startDate: s.startDate, endDate: s.endDate ?? null };
    if (v === 'daily') set({ kind: 'times', times: s.times?.length ? s.times : ['08:00'], weekdays: null, everyNDays: 1, ...base });
    if (v === 'weekdays') set({ kind: 'times', times: s.times?.length ? s.times : ['08:00'], weekdays: [1, 2, 3, 4, 5], everyNDays: 1, ...base });
    if (v === 'everyN') set({ kind: 'times', times: s.times?.length ? s.times : ['08:00'], weekdays: null, everyNDays: 2, ...base });
    if (v === 'monthly') set({ kind: 'monthly', times: s.times?.length ? s.times : ['09:00'], monthDays: [1], ...base });
    if (v === 'interval') set({ kind: 'interval', everyMinutes: 240, firstDueAt: null, endAt: null, anchor: 'fixed' });
  }
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const first = s.firstDueAt ? localParts(s.firstDueAt) : localParts(Date.now());
  return html`<div class="stack">
    <${Field} label="Repeats">
      <select value=${repeat} onChange=${(e) => setRepeat(e.target.value)}>
        <option value="daily">Every day at set times</option><option value="weekdays">On certain days of the week</option>
        <option value="everyN">Every few days</option><option value="interval">Every few hours</option><option value="monthly">Monthly</option>
      </select>
    <//>
    ${kind !== 'interval' && html`<${Field} label="Times">
      <div class="stack">${s.times.map((t, i) => html`<div class="row"><input type="time" value=${t} onInput=${(e) => upS('times', s.times.map((x, j) => (j === i ? e.target.value : x)))} aria-label=${`Time ${i + 1}`} />
        ${s.times.length > 1 && html`<button type="button" class="btn small" onClick=${() => upS('times', s.times.filter((_, j) => j !== i))}>Remove</button>`}</div>`)}
      <button type="button" class="btn small" onClick=${() => upS('times', [...s.times, '20:00'])}>Add a time</button></div>
    <//>`}
    ${repeat === 'weekdays' && html`<div class="row wrap">${days.map((d, i) => html`<button type="button" class="btn small" aria-pressed=${String(s.weekdays.includes(i))} style=${s.weekdays.includes(i) ? 'background:var(--accent);color:var(--accent-text)' : ''} onClick=${() => upS('weekdays', s.weekdays.includes(i) ? s.weekdays.filter((x) => x !== i) : [...s.weekdays, i])}>${d}</button>`)}</div>`}
    ${repeat === 'everyN' && html`<${Field} label="Every how many days"><input type="number" inputmode="numeric" min="2" value=${s.everyNDays} onInput=${(e) => upS('everyNDays', Number(e.target.value))} /><//>`}
    ${repeat === 'monthly' && html`<${Field} label="Days of the month" help="e.g. 1, 15. A day past the end of a short month falls on its last day."><input type="text" value=${s.monthDays.join(', ')} onInput=${(e) => upS('monthDays', e.target.value.split(/[ ,]+/).map(Number).filter((n) => n >= 1 && n <= 31))} /><//>`}
    ${kind === 'interval' && html`
      <${Field} label="Every"><div class="row wrap">${[120, 180, 240, 360, 480, 720].map((m) => html`<button type="button" class="btn small" aria-pressed=${String(s.everyMinutes === m)} style=${s.everyMinutes === m ? 'background:var(--accent);color:var(--accent-text)' : ''} onClick=${() => upS('everyMinutes', m)}>${humanGap(m * 60000)}</button>`)}</div>
        <div class="row" style="margin-top:8px"><span class="muted">Or every</span><input type="number" inputmode="decimal" min="0.25" max="744" step="0.25" style="width:6em" value=${Math.round((s.everyMinutes / 60) * 100) / 100} onInput=${(e) => { const h = Number(e.target.value); if (h > 0) upS('everyMinutes', Math.round(h * 60)); }} aria-label="Hours between doses" /><span class="muted">hours</span></div><//>
      <${Field} label="Count from"><${Seg} label="Count from" value=${s.anchor} options=${[{ value: 'fixed', label: 'Set times' }, { value: 'lastDose', label: 'Last dose given' }]} onChange=${(v) => upS('anchor', v)} /><//>
      <${Field} label="First dose" help=${s.firstDueAt == null ? 'Starts when you save. Change the date or time to start at another time.' : ''}><div class="grid2">
        <input type="date" value=${first.date} onInput=${(e) => { const [y, m, d] = e.target.value.split('-').map(Number); const [hh, mm] = first.time.split(':').map(Number); upS('firstDueAt', zonedToUtc({ y, m, d, hh, mm }, tz())); setFirstTyped(true); }} aria-label="First dose date" />
        <input type="time" value=${first.time} onInput=${(e) => { const [y, m, d] = first.date.split('-').map(Number); const [hh, mm] = e.target.value.split(':').map(Number); upS('firstDueAt', zonedToUtc({ y, m, d, hh, mm }, tz())); setFirstTyped(true); }} aria-label="First dose time" />
      </div><${WhichHour} instants=${firstInstants} value=${firstTyped ? null : s.firstDueAt} onChange=${(v) => { upS('firstDueAt', v); setFirstTyped(false); }} /><//>
      <${Field} label="Stop after (optional)" help="For a short course. Leave empty to keep going."><div class="grid2">
        <input type="date" value=${s.endAt ? localParts(s.endAt).date : ''} onInput=${(e) => { if (!e.target.value) return upS('endAt', null); const [y, m, d] = e.target.value.split('-').map(Number); const [hh, mm] = (s.endAt ? localParts(s.endAt).time : '23:59').split(':').map(Number); upS('endAt', zonedToUtc({ y, m, d, hh, mm }, tz())); }} aria-label="Stop date" />
        <input type="time" value=${s.endAt ? localParts(s.endAt).time : ''} disabled=${!s.endAt} onInput=${(e) => { if (!s.endAt || !e.target.value) return; const [y, m, d] = localParts(s.endAt).date.split('-').map(Number); const [hh, mm] = e.target.value.split(':').map(Number); upS('endAt', zonedToUtc({ y, m, d, hh, mm }, tz())); }} aria-label="Stop time" />
      </div><//>`}
    ${kind !== 'interval' && html`<div class="grid2">
      <${Field} label="Starts"><input type="date" value=${s.startDate} onInput=${(e) => upS('startDate', e.target.value)} /><//>
      <${Field} label="Ends (optional)" help="For a short course"><input type="date" value=${s.endDate || ''} onInput=${(e) => upS('endDate', e.target.value || null)} /><//>
    </div>`}
  </div>`;
}

function StockSheet({ med, onClose }) {
  const o = currentOrder(med, Date.now());
  const [kind, setKind] = useState('refill');
  const [qty, setQty] = useState('');
  const [note, setNote] = useState('');
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  // One id per entry: saving it again after an unclear answer can't count the refill twice. It
  // changes with what is entered, so a corrected amount is a new entry.
  const entry = useRef({ key: '', id: '' });
  const events = store.state.stockEvents.filter((e) => e.medicineId === med.id).slice(-10).reverse();
  const admin = isAdmin();
  async function save() {
    if (busy) return;
    const key = JSON.stringify([kind, qty, note]);
    if (entry.current.key !== key) entry.current = { key, id: uid() };
    setBusy(true);
    try {
      const r = await post('/api/stock', { id: entry.current.id, medicineId: med.id, kind, qty: Number(qty), note });
      toast(r.duplicate ? 'Already saved' : r.discrepancy ? `Count saved. Difference from expected: ${fmtAmount(r.discrepancy, o?.unit)}` : 'Saved');
      refresh();
      onClose();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }
  const opts = [{ value: 'refill', label: 'Refill' }, { value: 'count', label: 'Count' }];
  if (admin) opts.push({ value: 'disposed', label: 'Disposed' });
  return html`<${Sheet} title=${`Stock: ${med.name}`} onClose=${onClose}>
    <div class="stack">
      <div class="card info">Now: <b>${fmtAmount(med.stockQty, o?.unit)}</b>${med.stockLow != null ? html` <span class="muted">(warn below ${fmtAmount(med.stockLow, o?.unit)})</span>` : ''}</div>
      <${Seg} label="Change" value=${kind} options=${opts} onChange=${setKind} />
      <${Field} label=${kind === 'count' ? `Counted amount (${o?.unit})` : `Amount (${o?.unit})`} help=${kind === 'count' ? 'What you actually have now. Any difference is recorded.' : ''}><input type="number" inputmode="decimal" step="any" value=${qty} onInput=${(e) => setQty(e.target.value)} data-autofocus /><//>
      <${Field} label=${kind === 'disposed' ? 'Note (who witnessed, how)' : 'Note (optional)'}><input type="text" value=${note} onInput=${(e) => setNote(e.target.value)} /><//>
      ${err && html`<p class="error-text">${err}</p>`}
      <button class="btn big primary" disabled=${busy || qty === '' || (kind === 'disposed' && note.trim().length < 3)} onClick=${save}>${busy ? 'Saving…' : 'Save'}</button>
      ${events.length > 0 && html`<details><summary>Recent changes</summary><ul class="list">${events.map((e) => html`<li class="row"><span class="grow">${e.reason} ${e.delta > 0 ? '+' : ''}${fmtAmount(e.delta, o?.unit)} → ${fmtAmount(e.qtyAfter, o?.unit)}${e.note ? html` <span class="muted">· ${e.note}</span>` : ''}</span><span class="muted nowrap">${shortDay(e.at)} ${clock(e.at)}</span></li>`)}</ul></details>`}
    </div>
  <//>`;
}
