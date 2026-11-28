// The Give sheet: claim, check, confirm. The most safety-critical screen in the app.

import { html, useEffect, useMemo, useRef, useState } from '/vendor/htm/standalone.module.js';
import { lineageDoses, startedBeforeSwitch, replacedOrder, unitName, checkDose, giveGate, mergeServerFindings, TIMED_FINDINGS, orderAt, currentOrder, strengthText, fmtAmount, medOccurrences, OVERRIDE_PRESETS, reasonDetail } from '/shared/engine.js';
import { zonedToUtc, zonedInstants } from '/shared/time.js';
import { post, enqueue, uid, ApiError } from '../lib/api.js';
import { store, refresh, isFresh, patchStore, withPending, serverNow, clockSource } from '../lib/store.js';
import { Sheet, Field, Seg, Scores, Issues, PersonChip, clock, rel, tz, memberName, localParts, toast, when, WhichHour, useTick, sameLocalDay, dateTime } from '../lib/ui.js';

const STATUS_OPTS = [
  { value: 'given', label: 'Given' },
  { value: 'skipped', label: 'Skipped' },
  { value: 'refused', label: 'Refused' },
  { value: 'notGiven', label: 'Not given' },
];

// One-tap override reasons (shared with the server); the caregiver can add details after the preset.
const REASONS = OVERRIDE_PRESETS;
function withPreset(reason, preset) {
  const rest = reasonDetail(reason);
  return rest ? `${preset}. ${rest}` : `${preset}.`;
}

// "Not given" for a dose time is about that dose time's instructions; a dose given is about now.
const status0 = (st) => st !== 'given';

export function GiveSheet({ med: med0, slotKey = null, occAt = null, initialStatus = 'given', resolvesClaimId = null, initialAt = null, onClose }) {
  const s = withPending(store.state); // includes doses this phone hasn't sent yet
  // Always read the medicine from the latest synced state, so an instruction change made by
  // someone else while this is open shows up here instead of the stale copy we were opened with.
  const med = s.medicines.find((m) => m.id === med0.id) || med0;
  const person = s.people.find((p) => p.id === med.personId);
  const now0 = serverNow();
  // Re-check every few seconds, so "Too soon" clears by itself when the time comes.
  useTick(5000);
  // Pre-filled from the instructions that apply to the time being recorded: "now" (a dose due at
  // 8:00 given at 8:20 after the nurse lowered it at 8:10 is the new dose), or the time it opened with.
  const order0 = orderAt(med, initialAt ?? (status0(initialStatus) && occAt != null ? occAt : now0)) || currentOrder(med, now0) || replacedOrder(s, med);
  const fresh = isFresh();
  // 'checking' = the data was a little old when this opened; try a quick refresh before deciding.
  const [mode, setMode] = useState(fresh ? 'online' : 'checking');
  const [claim, setClaim] = useState(null);
  const [heldBy, setHeldBy] = useState(null);
  const [claiming, setClaiming] = useState(true);
  // The claim check failed (server error, not offline): Give stays off until a retry succeeds.
  const [claimFailed, setClaimFailed] = useState(false);
  const [serverIssues, setServerIssues] = useState([]);
  const [serverChecked, setServerChecked] = useState(null); // the time and amount the server checked
  // The instructions the server has in force now. If this phone's copy shows others (live updates
  // dropped just before a nurse's change), Give waits for the new ones, which then must be read.
  const [serverOrderId, setServerOrderId] = useState(null);
  const [status, setStatus] = useState(initialStatus);
  const [amount, setAmount] = useState(String(order0?.doseAmount ?? order0?.doseMin ?? ''));
  const [timeMode, setTimeMode] = useState(!fresh || initialAt ? 'earlier' : 'now');
  const lp = localParts(initialAt ?? now0);
  const [date, setDate] = useState(lp.date);
  const [time, setTime] = useState(lp.time);
  const [timeEdited, setTimeEdited] = useState(!!initialAt);
  const [pain, setPain] = useState(null);
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false); // the second step for a strong warning
  const [error, setError] = useState(null);

  // Ask the server for a claim (fresh guard check + "someone else is giving this").
  const aliveRef = useRef(true);
  // Each claim request is named by this phone, so closing the sheet can release it even if the
  // answer never arrives (and a claim that answers after the sheet closed is released too).
  const pendingClaimId = useRef(null);
  const claimRef = useRef(null);
  const doneRef = useRef(false); // saved or queued: the server closes the claim with the dose
  // However the sheet goes away (Cancel, Back, a notification opening another screen), a claim
  // nobody used is released, so the others don't see "giving this now" for a dose nobody started.
  useEffect(() => () => {
    aliveRef.current = false;
    const mine = claimRef.current || pendingClaimId.current;
    if (mine && !doneRef.current) post(`/api/claims/${mine}/release`, { outcome: 'cancelled' }).catch(() => {});
  }, []);
  function askForClaim(checkOnly = false) {
    if (!checkOnly) setClaiming(true);
    const id = checkOnly ? undefined : uid();
    if (id) pendingClaimId.current = id;
    return post('/api/claims', { medicineId: med.id, slotKey, id, checkOnly })
      .then((r) => {
        if (!aliveRef.current) {
          if (r.claim) post(`/api/claims/${r.claim.id}/release`, { outcome: 'cancelled' }).catch(() => {});
          return;
        }
        // A check-only answer never replaces this phone's own claim (it may still hold one).
        if (!checkOnly) { setClaim(r.claim); claimRef.current = r.claim?.id || null; }
        if (!checkOnly || r.heldBy) setHeldBy(r.heldBy ? { ...r.heldBy, seenAtVersion: store.state?.household?.version } : null);
        if (id) pendingClaimId.current = null;
        setClaimFailed(false);
        setServerIssues(r.issues || []);
        setServerChecked(r.checked || null);
        setServerOrderId(r.orderId ?? null);
      })
      .catch((e) => {
        // Can't reach the server to check: this becomes "record a dose already given", never a
        // "Give now" that nobody checked.
        if (!aliveRef.current || checkOnly) return;
        if (e?.status === 0) { setMode('offline'); setTimeMode('earlier'); }
        else setClaimFailed(true);
      })
      .finally(() => aliveRef.current && !checkOnly && setClaiming(false));
  }
  useEffect(() => {
    if (mode === 'online') { askForClaim(); return; }
    // Phone just unlocked, or the live connection dropped: refetch first (plan: refresh before any Give).
    Promise.race([refresh().catch(() => {}), new Promise((r) => setTimeout(r, 3000))]).then(() => {
      if (!aliveRef.current) return;
      if (isFresh()) {
        setMode('online');
        if (!initialAt) setTimeMode('now');
        askForClaim();
      } else {
        setMode('offline');
        setClaiming(false);
      }
    });
  }, []);

  // On the night clocks go back a typed 1:30 happened twice; `pick` is the one the caregiver chose
  // (or the exact time this sheet was opened with).
  const [pick, setPick] = useState(initialAt);
  const instants = useMemo(() => {
    const [y, m, d] = date.split('-').map(Number);
    const [hh, mm] = time.split(':').map(Number);
    return !y || hh == null || Number.isNaN(hh) ? [] : zonedInstants({ y, m, d, hh, mm }, tz());
  }, [date, time]);
  const at = useMemo(() => {
    if (timeMode === 'now') return null; // resolved at save time
    const [y, m, d] = date.split('-').map(Number);
    const [hh, mm] = time.split(':').map(Number);
    if (!y || hh == null || Number.isNaN(hh)) return NaN;
    return instants.includes(pick) ? pick : instants[0] ?? zonedToUtc({ y, m, d, hh, mm }, tz());
  }, [timeMode, date, time, instants, pick]);

  // The instructions that apply to the time being recorded. The caregiver confirms against the
  // version they have read; if it changes (a new version arrives, or they pick a time when an older
  // one applied), they must read it again before the button works. The server checks the same id.
  const tAt = Number.isFinite(at) ? at : serverNow();
  // "Not given" for a dose time is judged by the instructions in force at that dose time (as the server does).
  const order = orderAt(med, status !== 'given' && slotKey && occAt != null ? occAt : tAt) || currentOrder(med, serverNow());
  const [readOrderId, setReadOrderId] = useState(order?.id);
  const orderMoved = order && readOrderId !== order.id;
  const behindServer = mode === 'online' && !!serverOrderId && status === 'given' && !med.orders.some((o) => o.id === serverOrderId);
  useEffect(() => { if (behindServer) refresh().catch(() => {}); }, [behindServer, serverOrderId]);
  function acceptNewOrder() {
    setReadOrderId(order.id);
    setAmount(String(order.doseAmount ?? order.doseMin ?? ''));
    setServerIssues((list) => list.filter((i) => i.code !== 'orderChanged'));
    setError(null);
    // Reading the new instructions took time: check again that nobody else started on this dose.
    if (mode === 'online') askForClaim().catch?.(() => {});
  }

  // The server's "someone else is giving this" stands until this phone's synced data has moved on
  // past it and no longer shows that claim (it was released or confirmed), so a claim that hasn't
  // reached this phone yet still stops the Give button.
  const otherLive = !!heldBy && (s.household.version <= heldBy.seenAtVersion || s.claims.some((c) => c.id === heldBy.claimId && !c.resolvedAt && c.expiresAt > serverNow()));
  const amt = amount === '' ? null : Number(amount);
  const names = Object.fromEntries(s.members.map((m) => [m.id, m.name]));
  const issues = useMemo(() => {
    const t = at ?? serverNow();
    const list = checkDose({ state: s, medicineId: med.id, slotKey, status, amount: status === 'given' ? amt : null, at: t, now: serverNow(), memberId: s.me.id, memberRole: s.me.role, claimId: claim?.id, resolvesClaimId, names });
    if (order?.requirePain && status === 'given' && pain == null && mode === 'online') list.push({ code: 'needPain', severity: 'error', text: 'Record a pain score first' });
    // The dose time this sheet was opened for may have been moved or removed by an instruction change.
    if (slotKey && order?.type === 'scheduled' && !startedBeforeSwitch(s, med, claim?.id, s.me.id)) {
      const lo = Math.min(occAt ?? serverNow(), serverNow()) - 8 * 86400000;
      if (!medOccurrences(med, lo, serverNow() + 86400000, tz(), s.doses).some((o) => o.key === slotKey)) list.push({ code: 'slotGone', severity: 'error', text: 'This dose time was changed or removed in the instructions. Close this and open the dose again from Today.' });
    }
    // The server's findings from the claim check that still apply (engine.js, unit-tested).
    return mergeServerFindings(list, serverIssues, { otherLive, checked: serverChecked, at, amount: amt });
  }, [s, status, amt, at, pain, claim, serverIssues, serverChecked, heldBy, otherLive, Math.floor(serverNow() / 5000)]);

  // A server "too soon" (or daily limit) that this phone's check no longer shows: ask the server
  // again, at most every 10 s, so the sheet neither holds an expired warning nor drops one the server
  // still sees (it may know about a dose this phone hasn't synced yet).
  // Contact lost while the sheet is open (no network, or updates failing for 20 seconds): it can no
  // longer say "give now" on data that may be out of date, so it becomes "record a dose already
  // given". One failed update (a tunnel hiccup, a server restart) isn't enough. When contact comes
  // back while the sheet is still open, it returns to "give now" with a fresh check and claim.
  const lostContact = mode === 'online' && (!store.online || (store.failingSince && Date.now() - store.failingSince > 20000) || (store.lastSyncAt && Date.now() - store.lastSyncAt > 120000));
  // What the form looked like when it went offline (by itself, or because it opened without contact).
  const offlineSnap = useRef(null);
  // The time choice while in contact (Now or Earlier), to put back when contact returns by itself.
  const lastOnlineTimeMode = useRef(initialAt ? 'earlier' : 'now');
  if (mode === 'online') lastOnlineTimeMode.current = timeMode;
  const snap = () => ({ timeMode, amount, status, timeEdited, date, time });
  useEffect(() => {
    if (!lostContact) return;
    offlineSnap.current = { ...snap(), timeMode: timeMode === 'now' ? 'now' : timeMode };
    setMode('offline');
    setTimeMode('earlier');
  }, [lostContact]);
  useEffect(() => { if (mode === 'offline' && !offlineSnap.current) offlineSnap.current = snap(); }, [mode]);
  // Contact is back. If nothing was touched since it went offline, return to "give now" by itself,
  // with a fresh check and claim. If the caregiver typed a time or amount meanwhile (they may be
  // recording a dose given during the outage), keep what they typed and offer the switch instead.
  const backInContact = mode === 'offline' && !!offlineSnap.current && isFresh();
  const touched = backInContact && (() => { const o = offlineSnap.current; return o.amount !== amount || o.status !== status || o.date !== date || o.time !== time || (!o.timeEdited && timeEdited); })();
  // By itself: back to the time choice it had before contact was lost (Now, or the earlier time the
  // caregiver picked). "Check and give now" (explicit): Now, with a fresh check and claim; the typed
  // date and time stay in the form if they switch back to Earlier.
  function goOnline(explicit = false) {
    offlineSnap.current = null;
    setMode('online');
    setTimeMode(explicit ? 'now' : lastOnlineTimeMode.current);
    askForClaim();
  }
  useEffect(() => { if (backInContact && !touched) goOnline(); }, [backInContact, touched]);

  // Asked once per change in this phone's own verdict (not on a timer), as a check only: it doesn't
  // renew the claim or wake the other phones.
  const staleTimed = mode === 'online' && !claiming && issues.some((i) => TIMED_FINDINGS.has(i.code) && !i.fromSave && !issues.local?.has(i.code));
  const lastReask = useRef('');
  useEffect(() => {
    const key = [...(issues.local || [])].sort().join(',');
    if (staleTimed && lastReask.current !== key) { lastReask.current = key; askForClaim(true); }
  }, [staleTimed, issues.local && [...issues.local].sort().join(',')]);
  // Someone else held the dose when this opened and has since let it go: this phone has no claim of
  // its own, so it asks for one before Give works. Two caregivers who were both waiting can't both
  // go ahead unclaimed; the first to get the claim does, the other sees them giving it.
  const needsFreshClaim = mode === 'online' && !claim && !!heldBy && !otherLive;
  useEffect(() => {
    if (needsFreshClaim && !claiming && !claimFailed) askForClaim();
  }, [needsFreshClaim]);

  const top = issues.filter((i) => i.severity === 'error' || i.severity === 'block');
  const rest = issues.filter((i) => i.severity !== 'error' && i.severity !== 'block');
  // A typed time in the repeated hour needs an answer to "which one?".
  const needHour = timeMode === 'earlier' && instants.length > 1 && !instants.includes(pick);
  // Whether the button works and why not (engine.js giveGate, unit-tested). Online, it waits for the
  // server's check; a strong warning (much bigger dose, or a likely duplicate) needs written words.
  const { ok, why: whyNot, strong, blocking } = giveGate(issues, { mode, claiming: claiming || behindServer || (needsFreshClaim && !claimFailed), claimFailed, orderMoved, needHour, status, amount: amt, reason });
  const strongIssue = issues.find((i) => i.strong);

  // Closing releases the claim (in the unmount cleanup above).
  function cancel() {
    onClose();
  }

  // Move focus to the second step when it opens; changing the amount or status closes it.
  useEffect(() => { if (confirming) document.querySelector('.confirm-strong [data-autofocus]')?.focus(); }, [confirming]);
  useEffect(() => setConfirming(false), [amt, status]);

  async function save(confirmed = false) {
    // A strong warning gets a second, deliberate step in the sheet itself (themed, big buttons,
    // "Check again" first), not the browser's bright system dialog.
    if (strong && status === 'given' && !confirmed) { setConfirming(true); return; }
    setConfirming(false);
    setSaving(true);
    setError(null);
    const tapAt = serverNow();
    const body = {
      id: uid(), medicineId: med.id, slotKey, status, amount: status === 'given' ? amt : null,
      // "Now" is stamped by the server's clock (a phone 20 minutes slow must not shift the dose).
      // Otherwise every time is on the server's clock already (serverNow) and says so, so the server
      // never corrects it twice. Only a phone that has never measured its offset sends 'device'
      // times, which the server corrects for skew. A typed time is taken as entered.
      at: timeMode === 'now' && mode === 'online' ? undefined : (at ?? tapAt), atSource: timeMode === 'earlier' && timeEdited ? 'typed' : clockSource(), note, overrideReason: blocking ? reason : '', painBefore: pain, claimId: claim?.id, deviceAt: Date.now(),
      orderId: order?.id, resolvesClaimId: resolvesClaimId || undefined,
    };
    try {
      if (mode === 'offline') throw new ApiError(0, { offline: true });
      // The server saves the pain score as a reading too, tied to the dose.
      const r = await post('/api/doses', body);
      toast(status === 'given' ? `Recorded: ${fmtAmount(amt, order.unit)} ${med.name} at ${clock(r.dose.at)}` : 'Recorded');
      refresh();
      doneRef.current = true;
      onClose();
    } catch (e) {
      if (e.status === 409 && e.data?.issues?.some((i) => i.code === 'orderChanged')) {
        // Fetch the new instructions and a fresh claim; the banner then asks them to read it.
        setError('The instructions changed while this was open. Read the new ones below, then confirm again.');
        await refresh();
        await askForClaim();
      } else if (e.status === 409 && e.data?.issues) {
        setServerIssues(e.data.issues.map((i) => ({ ...i, fromSave: true })));
        refresh();
        setError('Something changed. Check the warnings below.');
      } else if (e.status === 0 || e.status >= 500 || e.status === 429) {
        // No answer, or a server/tunnel error (502 while the server restarts): the dose may or may
        // not have been saved. Queue it with the same id; the server ignores a second copy.
        // Offline entries are checked against the instructions in force at that time. A "Now"
        // that failed to send keeps the moment it was confirmed (phone clock, corrected for skew
        // on the server), not the moment it is finally sent.
        // The instructions' id goes along, so the server can tell if they changed unit meanwhile.
        const offlineBody = { ...body };
        if (offlineBody.at == null) offlineBody.at = tapAt;
        if (!enqueue({ path: '/api/doses', body: { ...offlineBody, offline: true } })) {
          setError('This phone couldn’t save it (storage is full or blocked). Write it on the paper log and tell the others.');
          return;
        }
        // The server just failed: stop showing this phone's data as up to date.
        patchStore({ queued: (store.queued || 0) + 1, failingSince: store.failingSince ?? Date.now() });
        toast('Saved on this phone. It will be sent when you’re back online.');
        doneRef.current = true;
        onClose();
      } else {
        setError(e.message);
      }
    } finally {
      setSaving(false);
    }
  }

  const range = order?.doseMin != null && order?.doseMax != null && order.doseMin !== order.doseMax;
  const conv = status === 'given' && amt ? strengthText(order, amt) : '';
  const lastGiven = lineageDoses(s, med).filter((d) => d.status === 'given' && !d.deletedAt).sort((a, b) => b.at - a.at)[0];
  const confirmLabel = status !== 'given' ? `Record as ${STATUS_OPTS.find((o) => o.value === status).label.toLowerCase()}` : mode === 'offline' ? 'Record dose already given' : timeMode === 'now' ? `Give ${amt != null && !Number.isNaN(amt) ? fmtAmount(amt, order.unit) : ''} now` : 'Record dose';

  return html`<${Sheet} title=${mode === 'offline' ? 'Record a dose' : 'Give medicine'} onClose=${cancel}>
    <div class="card dose-card" style=${`--person:${person?.color}`}>
      <${PersonChip} person=${person} />
      <div class="name" style="font-size:1.3em;margin-top:6px">${med.name}</div>
      ${order?.strengthAmount ? html`<div class="muted">${fmtAmount(order.strengthAmount, order.strengthUnit)} per ${order.unit}</div>` : null}
      ${slotKey && occAt ? html`<div class="muted">For the dose due ${sameLocalDay(occAt, serverNow()) ? `today at ${clock(occAt)}` : dateTime(occAt)}</div>` : null}
      ${orderMoved && html`<div class="banner bad" role="alert" style="margin:8px 0"><div><b>These instructions are different from the ones you read.</b> ${readOrderId && order.changeNote ? `“${order.changeNote.replace(/[.!\s]+$/, '')}.”` : 'A new version was saved, or the time you picked uses an older one.'} Read them, then tap “I’ve read them”.</div><button class="btn small" onClick=${acceptNewOrder}>I’ve read them</button></div>`}
      ${order?.instructions ? html`<p>${order.instructions}</p>` : null}
      <div class="muted">${lastGiven ? `Last given ${when(lastGiven.at)} (${rel(lastGiven.at)}) by ${memberName(lastGiven.memberId)}` : 'No doses recorded in the last week'}</div>
    </div>

    ${mode === 'offline' && (backInContact && touched
      ? html`<div class="banner info" style="margin-top:12px" role="status"><div><b>Back online.</b> To record the dose you already gave, keep the time you entered and save. To give it now instead, check with the others first.</div><button class="btn small" onClick=${() => goOnline(true)}>Check and give now</button></div>`
      : html`<div class="banner offline" style="margin-top:12px" role="alert">
      <div>You’re offline or the app hasn’t updated recently. Someone else may already have given this. Check the paper log or ask before giving. You can record a dose that was already given; it will be checked when you reconnect.</div>
    </div>`)}
    ${mode === 'online' && claimFailed && !claiming && html`<div class="banner bad" role="alert" style="margin-top:12px"><div><b>Couldn’t check with the server</b> whether someone else is giving this. Try again, or ask the others first.</div><button class="btn small" onClick=${() => askForClaim()}>Try again</button></div>`}
    ${claiming && html`<p class="muted" role="status">${mode === 'checking' ? 'Getting the latest from the others…' : 'Checking with the others…'}</p>`}
    ${heldBy && html`<div class="banner bad" role="alert" style="margin-top:12px"><div><b>${memberName(heldBy.memberId)}</b> started giving this ${rel(heldBy.since)}. Check with them before giving it again.</div></div>`}

    <div class="stack" style="margin-top:14px">
      <${Issues} issues=${top} />
      ${blocking && html`<${Field} label="Reason for going ahead" help=${strong ? 'Required. Write who approved it and how (for example “Nurse Jordan by phone, 2:10 am”).' : 'Required. Tap one, then add details if you can (who said so, when).'}>
        ${!strong && html`<${ReasonPresets} reason=${reason} onPick=${(r) => setReason(withPreset(reason, r))} />`}
        <input type="text" value=${reason} onInput=${(e) => setReason(e.target.value)} maxlength="500" aria-label="Reason" />
      <//>`}
      ${order?.type === 'scheduled' && html`<${Seg} label="What happened" value=${status} options=${STATUS_OPTS} onChange=${setStatus} />`}

      ${status === 'given' && html`<${Field} label="Amount" help=${range ? `Usual dose ${fmtAmount(order.doseMin)}–${fmtAmount(order.doseMax, order.unit)}` : order?.doseAmount != null ? `Prescribed ${fmtAmount(order.doseAmount, order.unit)}` : ''}>
        <div class="amount">
          <input type="number" inputmode="decimal" step="any" min="0" value=${amount} onInput=${(e) => setAmount(e.target.value)} aria-label=${`Amount in ${unitName(order?.unit)}`} aria-describedby="give-amount-help" data-autofocus />
          <span class="unit">${order?.unit}</span>
        </div>
        ${range && html`<div class="row wrap" style="margin-top:8px">${[...new Set([order.doseMin, (order.doseMin + order.doseMax) / 2, order.doseMax])].map((v) => html`<button type="button" class="btn small" onClick=${() => setAmount(String(Math.round(v * 1000) / 1000))}>${fmtAmount(Math.round(v * 1000) / 1000, order.unit)}</button>`)}</div>`}
        ${conv && html`<div class="help" style="font-weight:700;color:var(--text)">${conv}</div>`}
        <span id="give-amount-help" class="sr-only">${[range ? `Usual dose ${fmtAmount(order.doseMin)} to ${fmtAmount(order.doseMax, order.unit)}` : order?.doseAmount != null ? `Prescribed ${fmtAmount(order.doseAmount, order.unit)}` : '', order?.strengthAmount ? `${fmtAmount(order.strengthAmount, order.strengthUnit)} per ${order.unit}` : '', conv].filter(Boolean).join('. ')}</span>
      <//>`}

      <${Field} label="When">
        <${Seg} label="When" value=${timeMode} options=${[{ value: 'now', label: 'Now' }, { value: 'earlier', label: 'Earlier' }]} onChange=${setTimeMode} />
        ${timeMode === 'earlier' && html`<div class="grid2" style="margin-top:8px">
          <input type="date" value=${date} onInput=${(e) => { setDate(e.target.value); setTimeEdited(true); }} aria-label="Date" />
          <input type="time" value=${time} onInput=${(e) => { setTime(e.target.value); setTimeEdited(true); }} aria-label="Time" />
        </div>
        <${WhichHour} instants=${instants} value=${pick} onChange=${(v) => { setPick(v); setTimeEdited(true); }} />`}
      <//>

      ${status === 'given' && (order?.type === 'prn' || order?.requirePain) && html`<${Field} label=${order.requirePain ? 'Pain before (required)' : 'Pain before (optional)'}>
        <${Scores} value=${pain} onChange=${setPain} label="Pain score 0 to 10" />
      <//>`}

      <${Issues} issues=${rest} />

      <details><summary>Add a note</summary><textarea value=${note} onInput=${(e) => setNote(e.target.value)} maxlength="1000" aria-label="Note"></textarea></details>

      ${error && html`<p class="error-text" role="alert">${error}</p>`}
      ${!ok && !saving && whyNot && html`<p class="small state-bad" style="margin:0">${whyNot}</p>`}
      ${confirming && ok && strongIssue ? html`<div class="card alert stack confirm-strong" role="alertdialog" aria-labelledby="confirm-strong-q" aria-describedby="confirm-strong-why">
        <b id="confirm-strong-q" class="confirm-q">${mode === 'offline' || timeMode !== 'now' ? 'Record' : 'Yes, give'} ${fmtAmount(amt, order.unit)}${conv ? ` (${conv.split(' = ')[1]})` : ''}?</b>
        <div id="confirm-strong-why">${strongIssue.text.split('. To go ahead')[0]}.</div>
        <button class="btn big primary" data-autofocus onClick=${() => setConfirming(false)}>Check again</button>
        <button class="btn big" onClick=${() => save(true)}>${mode === 'offline' || timeMode !== 'now' ? 'Yes, record' : 'Yes, give'} ${fmtAmount(amt, order.unit)}</button>
      </div>` : html`
      <button class=${`btn big ${blocking ? '' : 'primary'}`} disabled=${!ok || saving} onClick=${() => save()}>${saving ? 'Saving…' : confirmLabel}</button>
      <button class="btn block ghost" onClick=${cancel}>Cancel</button>`}
    </div>
  <//>`;
}

// One-tap reasons for going ahead past an ordinary warning; the tapped one stays highlighted.
function ReasonPresets({ reason, onPick }) {
  return html`<div class="row wrap" style="margin-bottom:8px">${REASONS.map((r) => {
    const on = reason.startsWith(`${r}.`);
    return html`<button type="button" class=${`btn small${on ? ' picked' : ''}`} aria-pressed=${String(on)} onClick=${() => onPick(r)}>${r}</button>`;
  })}</div>`;
}
