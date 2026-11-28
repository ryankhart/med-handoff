// Demo household used by the browser checks and screenshots. Names are invented.

import { createSession } from '../src/server/auth.js';

export async function seedDemo(base, app) {
  const jar = {};
  const call = (who) => async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-med-handoff': '1', ...(jar[who] ? { cookie: jar[who] } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const c = res.headers.get('set-cookie');
    if (c) jar[who] = c.split(';')[0];
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)}`);
    return data;
  };
  const ana = call('ana');
  const sam = call('sam');
  const tz = 'America/Los_Angeles';
  await ana('POST', '/api/setup', { setupCode: app.setupCode(), householdName: 'Rivera family', tz, yourName: 'Ana', deviceName: 'Ana’s phone', personName: 'Mom' });
  const inv = await ana('POST', '/api/invites', { role: 'caregiver' });
  await sam('POST', '/api/join', { code: inv.code, name: 'Sam', deviceName: 'Sam’s Android' });
  let st = await ana('GET', '/api/state');
  await ana('POST', `/api/members/${st.pending[0].id}/approve`);
  const inv2 = await ana('POST', '/api/invites', { role: 'caregiver' });
  const lee = call('lee');
  await lee('POST', '/api/join', { code: inv2.code, name: 'Lee', deviceName: 'Lee’s iPhone' });
  st = await ana('GET', '/api/state');
  const personId = st.people[0].id;
  await ana('PATCH', `/api/people/${personId}`, { careTeam: [{ label: 'Hospice on-call', name: '24/7 nurse line', phone: '+1 555 0100', note: 'Call first for any change' }, { label: 'Nurse', name: 'Jordan', phone: '+1 555 0101', note: 'Visits Tue & Fri' }, { label: 'Pharmacy', name: 'Corner Pharmacy', phone: '+1 555 0102', note: '' }], notes: 'Allergic to penicillin. Prefers the window open.' });

  const now = Date.now();
  const H = 3600000;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(now));
  const g = await ana('POST', '/api/ingredient-groups', { name: 'Acetaminophen', maxAmount24h: 3000, unit: 'mg' });
  const morphine = await ana('POST', '/api/medicines', { personId, name: 'Morphine oral solution', form: 'liquid', color: '#7c3aed', stockQty: 28, stockLow: 5, controlled: true, effectiveFrom: now - 4 * 86400000,
    order: { type: 'prn', unit: 'mL', strengthAmount: 20, strengthUnit: 'mg', doseMin: 0.25, doseMax: 0.5, minIntervalMinutes: 120, maxDoses24h: 8, instructions: 'Under the tongue, for pain or breathlessness', followup: { minutes: 45, text: 'Is the pain easing?', readingType: 'pain' } } });
  const lorazepam = await ana('POST', '/api/medicines', { personId, name: 'Lorazepam', form: 'tablet', color: '#0891b2', effectiveFrom: now - 4 * 86400000,
    order: { type: 'prn', unit: 'mg', doseMin: 0.5, doseMax: 1, minIntervalMinutes: 240, maxAmount24h: 3, instructions: 'For agitation' } });
  const senna = await ana('POST', '/api/medicines', { personId, name: 'Senna', form: 'tablet', color: '#059669', stockQty: 40, stockLow: 10, effectiveFrom: now - 4 * 86400000,
    order: { type: 'scheduled', unit: 'tablet', doseAmount: 2, schedule: { kind: 'times', times: ['08:00', '20:00'], weekdays: null, everyNDays: 1, startDate: today } } });
  const tylenol = await ana('POST', '/api/medicines', { personId, name: 'Acetaminophen 500 mg', form: 'tablet', color: '#d97706', ingredientGroupId: g.id, effectiveFrom: now - 4 * 86400000,
    order: { type: 'scheduled', unit: 'tablet', strengthAmount: 500, strengthUnit: 'mg', ingredientPerUnit: 500, doseAmount: 2, schedule: { kind: 'interval', everyMinutes: 360, firstDueAt: now - 5.5 * H, endAt: null, anchor: 'fixed' } } });
  await ana('POST', '/api/routines', { personId, label: 'Turn and reposition', schedule: { kind: 'interval', everyMinutes: 120, firstDueAt: now - 2.2 * H, endAt: null, anchor: 'lastDose' } });

  // History: a few doses over the last day by different people.
  await ana('POST', '/api/doses', { medicineId: morphine.id, amount: 0.25, at: now - 7 * H, painBefore: 6, note: 'Restless after lunch' });
  await sam('POST', '/api/doses', { medicineId: morphine.id, amount: 0.5, at: now - 3.2 * H, painBefore: 7 });
  await sam('POST', '/api/doses', { medicineId: lorazepam.id, amount: 0.5, at: now - 5 * H });
  const tyOrder = (await ana('GET', '/api/state')).medicines.find((m) => m.id === tylenol.id).orders[0].id;
  await ana('POST', '/api/doses', { medicineId: tylenol.id, slotKey: `step:0@${tyOrder}`, amount: 2, at: now - 5.4 * H });
  await ana('POST', '/api/readings', { personId, type: 'temperature', value: 99.1, unit: '°F', at: now - 6 * H });
  await sam('POST', '/api/readings', { personId, type: 'temperature', value: 99.8, unit: '°F', at: now - 2 * H });
  await sam('POST', '/api/readings', { personId, type: 'pain', value: 3, at: now - 2.4 * H, note: 'After morphine' });
  await ana('POST', '/api/readings', { personId, type: 'pain', value: 6, at: now - 7 * H });
  await sam('POST', '/api/notes', { personId, text: 'Slept most of the afternoon. Took a few sips of juice.' });
  await sam('POST', '/api/pickup', { text: 'Mouth swabs' });

  // Sessions for the browser (set directly as cookies).
  const anaId = st.members.find((m) => m.name === 'Ana').id;
  const samId = st.members.find((m) => m.name === 'Sam').id;
  const tokens = { ana: createSession(app.db, anaId, 'Ana’s phone').token, sam: createSession(app.db, samId, 'Sam’s Android').token };
  await sam('POST', '/api/shifts/start');
  return { tokens, personId, meds: { morphine: morphine.id, senna: senna.id, tylenol: tylenol.id, lorazepam: lorazepam.id } };
}
