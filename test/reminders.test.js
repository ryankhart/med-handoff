// Reminders: who gets rung and when, escalations, the "done" replacement, downtime summaries,
// snooze, push retries, timeouts and the push address allowlist, lock-screen privacy, missed doses,
// holds and stops, follow-up check-ins, and readings that complete a care task.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, household } from './helpers.js';
import { zonedToUtc } from '../src/shared/time.js';
import { computeToday } from '../src/shared/engine.js';
import { topicOf, createPusher, pushEndpointOk } from '../src/server/push.js';

const MIN = 60000;
const H = 3600000;
const LA = 'America/Los_Angeles';
const at = (d, hh, mm) => zonedToUtc({ y: 2026, m: 6, d, hh, mm }, LA);
const daily8 = { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['08:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } };

describe('reminders', () => {
  let t, h, med;
  before(async () => {
    t = await startTestApp({ start: zonedToUtc({ y: 2026, m: 6, d: 1, hh: 7, mm: 0 }, LA) });
    h = await household(t);
    const r = await h.admin.post('/api/medicines', {
      personId: h.person.id, name: 'Lorazepam', form: 'tablet',
      order: { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['08:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } },
    });
    med = r.data.id;
    await h.admin.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/ana', keys: { p256dh: 'k', auth: 'a' } } });
    await h.sam.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sam', keys: { p256dh: 'k', auth: 'a' } } });
    await h.sam.post('/api/shifts/start');
  });
  after(() => t.close());

  const at = (hh, mm) => zonedToUtc({ y: 2026, m: 6, d: 1, hh, mm }, LA);

  test('due reminder goes to the on-shift caregiver plus always-notify admin, once', async () => {
    t.set(at(8, 0) + 5000);
    await t.app.scheduler.tick(t.now());
    const due = t.pushes.filter((p) => p.msg.type === 'reminder');
    assert.deepEqual(due.map((p) => p.endpoint).sort(), ['https://push.example/ana', 'https://push.example/sam']);
    assert.match(due[0].msg.body, /Dose for Mom/); // default lock-screen detail: person only
    await t.app.scheduler.tick(t.now() + 20000);
    assert.equal(t.pushes.filter((p) => p.msg.type === 'reminder').length, 2);
  });

  test('logging the dose sends a replacement with the same tag', async () => {
    t.set(at(8, 3));
    t.pushes.length = 0;
    const d = await h.sam.post('/api/doses', { medicineId: med, slotKey: '2026-06-01T08:00', amount: 1, at: t.now() });
    assert.equal(d.status, 200, JSON.stringify(d.data));
    await new Promise((r) => setTimeout(r, 50));
    const resolved = t.pushes.filter((p) => p.msg.type === 'resolved');
    assert.equal(resolved.length, 2);
    assert.equal(resolved[0].msg.tag, `${med}|2026-06-01T08:00`);
  });

  test('no burst after downtime: one summary instead', async () => {
    // Next day 08:00 dose; server "down" from 07:00 to 10:30.
    t.pushes.length = 0;
    const day2 = (hh, mm) => zonedToUtc({ y: 2026, m: 6, d: 2, hh, mm }, LA);
    await t.app.scheduler.tick(day2(7, 0));
    await t.app.scheduler.tick(day2(9, 45));
    const types = t.pushes.map((p) => p.msg.type);
    const summaries = t.pushes.filter((p) => p.msg.type === 'downtime');
    assert.equal(new Set(summaries.map((p) => p.msg.tag)).size, 1); // one summary (sent to each device)
    assert.equal(summaries.length, 2);
    // The 08:00 stage is stale (>30 min) so no "due now" ring; the latest stage (esc2 at 08:30) is also stale.
    assert.equal(types.filter((x) => x === 'reminder').length, 0);
  });

  test('gone subscriptions are removed', async () => {
    await h.sam.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/gone-sam', keys: { p256dh: 'k', auth: 'a' } } });
    await t.app.pusher.toMembers([h.members.find((m) => m.name === 'Sam').id], { type: 'test', title: 't', body: 'b' });
    assert.equal(t.app.db.get("SELECT COUNT(*) n FROM push_subscriptions WHERE endpoint LIKE '%gone%'").n, 0);
  });

  test('shift auto-ends after the limit', async () => {
    t.advance(15 * H);
    await t.app.scheduler.tick(t.now() + 15 * H);
    const st = (await h.admin.get('/api/state')).data;
    assert.equal(st.members.find((m) => m.name === 'Sam').onShift, false);
  });
});

describe('snooze wake-ups, retries, missed doses and lock-screen privacy', () => {
  let t;
  let h;
  let med;
  before(async () => {
    t = await startTestApp({ start: at(1, 7, 0) });
    h = await household(t);
    const r = await h.admin.post('/api/medicines', {
      personId: h.person.id, name: 'Lorazepam',
      order: { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['08:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } },
    });
    med = r.data.id;
    await h.sam.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sam', keys: { p256dh: 'k', auth: 'a' } } });
    await h.sam.post('/api/shifts/start');
  });
  after(() => t.close());

  test('a snoozed reminder rings again when the snooze runs out', async () => {
    t.set(at(1, 8, 0) + 5000);
    await t.app.scheduler.tick(t.now());
    t.set(at(1, 8, 2));
    await h.sam.post('/api/snooze', { occurrenceId: `${med}|2026-06-01T08:00`, minutes: 10 });
    t.pushes.length = 0;
    t.set(at(1, 8, 12) + 30000);
    await t.app.scheduler.tick(t.now());
    assert.ok(t.pushes.some((p) => p.msg.title === 'Snooze over'), JSON.stringify(t.pushes.map((p) => p.msg.title)));
  });

  test('a reminder that could not be delivered is tried again on the next tick', async () => {
    t.pushes.length = 0;
    t.set(at(2, 8, 0) + 5000);
    t.setPushFailing(true);
    await t.app.scheduler.tick(t.now());
    t.setPushFailing(false);
    t.set(at(2, 8, 1));
    await t.app.scheduler.tick(t.now());
    assert.equal(t.pushes.filter((p) => p.msg.type === 'reminder' && p.msg.title !== 'Snooze over').length, 1);
  });

  test('a missed dose stays on Today for days until someone says what happened', async () => {
    const st = (await h.admin.get('/api/state')).data;
    const later = at(4, 12, 0);
    const missed = computeToday(st, later).openItems.filter((i) => i.kind === 'missed' && i.occ.med.id === med);
    assert.ok(missed.some((i) => i.occ.key === '2026-06-02T08:00'), 'the 2 June dose is still listed on 4 June');
  });

  test('"Nothing personal" keeps names off the lock screen for conflict alerts', async () => {
    await h.admin.patch('/api/household', { settings: { lockScreen: 'none' } });
    await h.admin.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/ana', keys: { p256dh: 'k', auth: 'a' } } });
    t.set(at(4, 8, 5));
    await h.sam.post('/api/doses', { id: 'r1-priv-1', medicineId: med, slotKey: '2026-06-04T08:00', amount: 1, at: at(4, 8, 0) });
    t.pushes.length = 0;
    await h.admin.post('/api/doses', { id: 'r1-priv-2', medicineId: med, slotKey: '2026-06-04T08:00', amount: 1, at: at(4, 8, 1), offline: true });
    await new Promise((r) => setTimeout(r, 50));
    const conflict = t.pushes.filter((p) => p.msg.type === 'conflict');
    assert.ok(conflict.length > 0, 'a conflict alert went out');
    for (const p of conflict) assert.doesNotMatch(`${p.msg.title} ${p.msg.body}`, /Mom|Ana|Sam|Lorazepam/);
  });
});

describe('per-person snooze and per-phone retries', () => {
  let t;
  let h;
  let med;
  before(async () => {
    t = await startTestApp({ start: at(1, 7, 0) });
    h = await household(t);
    const r = await h.admin.post('/api/medicines', {
      personId: h.person.id, name: 'Lorazepam',
      order: { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['08:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } },
    });
    med = r.data.id;
    await h.admin.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/ana', keys: { p256dh: 'k', auth: 'a' } } });
    await h.sam.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sam', keys: { p256dh: 'k', auth: 'a' } } });
    await h.sam.post('/api/shifts/start');
  });
  after(() => t.close());
  const to = (title) => t.pushes.filter((p) => p.msg.title === title).map((p) => p.endpoint.split('/').pop()).sort();

  test('snooze quiets only the person who tapped it; the others are still escalated on time', async () => {
    t.set(at(1, 8, 0) + 5000);
    await t.app.scheduler.tick(t.now());
    t.set(at(1, 8, 10));
    const s = await h.sam.post('/api/snooze', { occurrenceId: `${med}|2026-06-01T08:00`, minutes: 60 });
    assert.equal(s.data.until, t.now() + 15 * MIN, 'capped at 15 minutes');
    t.pushes.length = 0;
    t.set(at(1, 8, 15) + 30000);
    await t.app.scheduler.tick(t.now());
    assert.deepEqual(to('Overdue'), ['ana'], 'Ana still hears about it at 8:15; Sam does not');
    t.set(at(1, 8, 25) + 30000);
    await t.app.scheduler.tick(t.now());
    assert.deepEqual(to('Snooze over'), ['sam']);
  });

  test('a reminder that reached one phone but not another is retried for that phone only', async () => {
    t.pushes.length = 0;
    t.set(at(2, 8, 0) + 5000);
    t.setPushFailing('ana');
    await t.app.scheduler.tick(t.now());
    assert.deepEqual(to('Due now'), ['sam']);
    t.setPushFailing(false);
    t.set(at(2, 8, 1));
    await t.app.scheduler.tick(t.now());
    assert.deepEqual(to('Due now'), ['ana', 'sam'], 'Ana gets it on the next tick; Sam is not rung twice');
    // The "Done" replacement goes to both, since both phones now show the reminder.
    t.pushes.length = 0;
    await h.sam.post('/api/doses', { medicineId: med, slotKey: '2026-06-02T08:00', amount: 1 });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(t.pushes.filter((p) => p.msg.type === 'resolved').map((p) => p.endpoint.split('/').pop()).sort(), ['ana', 'sam']);
  });

  test('a push service that never answers does not hang reminders', async () => {
    const hang = () => new Promise(() => {});
    const pusher = createPusher(t.app.db, { publicKey: 'x', privateKey: 'x', subject: 'mailto:x@example.com' }, hang, { timeoutMs: 50, extraHosts: ['push.example'] });
    const sam = (await h.admin.get('/api/state')).data.members.find((m) => m.name === 'Sam');
    const started = Date.now();
    const out = await pusher.toMembers([sam.id], { type: 'test', title: 't', body: 'b' });
    assert.ok(Date.now() - started < 5000);
    assert.deepEqual(out.failedMembers, [sam.id]);
  });
});

describe('snooze when nobody else is on shift', () => {
  let t;
  let h;
  before(async () => {
    t = await startTestApp({ start: at(1, 8, 30) });
    h = await household(t);
  });
  after(() => t.close());

  test('snoozing when nobody else is on shift says so', async () => {
    const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Senna', order: { type: 'scheduled', unit: 'tablet', doseAmount: 1, schedule: { kind: 'times', times: ['08:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } } })).data.id;
    t.app.db.run('UPDATE members SET always_notify = 0'); // Ana is off shift and not on "always remind me"
    // Nobody on shift: everyone is reminded, so the phone must not say the others won't be.
    const nobody = await h.sam.post('/api/snooze', { occurrenceId: `${med}|2026-06-01T08:00`, minutes: 10 });
    assert.equal(nobody.data.othersReminded, true);
    await h.admin.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/ana-r2', keys: { p256dh: 'k', auth: 'a' } } });
    await h.sam.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sam-r2', keys: { p256dh: 'k', auth: 'a' } } });
    await h.sam.post('/api/shifts/start');
    const alone = await h.sam.post('/api/snooze', { occurrenceId: `${med}|2026-06-01T08:00`, minutes: 10 });
    assert.equal(alone.data.othersReminded, false);
    await h.admin.post('/api/shifts/start');
    const notAlone = await h.sam.post('/api/snooze', { occurrenceId: `${med}|2026-06-01T08:00`, minutes: 10 });
    assert.equal(notAlone.data.othersReminded, true);
  });
});

describe('the reminder/dose race and push addresses', () => {
  let t;
  let h;
  let a;
  let b;
  before(async () => {
    t = await startTestApp({ start: at(1, 7, 0) });
    h = await household(t);
    a = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Aspirin', order: daily8 })).data.id;
    b = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Baclofen', order: daily8 })).data.id;
    await h.sam.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sam', keys: { p256dh: 'k', auth: 'a' } } });
    await h.sam.post('/api/shifts/start');
  });
  after(() => t.close());

  test('a dose recorded while another reminder is being sent stops its own reminder', async () => {
    t.set(at(1, 8, 0) + 5000);
    // While the first reminder is on its way, Sam records the other medicine.
    let once = false;
    t.hooks.onPush = async (sub, msg) => {
      if (once || msg.type !== 'reminder') return;
      once = true;
      const other = msg.occurrenceId.startsWith(a) ? b : a;
      const r = await h.sam.post('/api/doses', { medicineId: other, slotKey: '2026-06-01T08:00', amount: 1 });
      assert.equal(r.status, 200, JSON.stringify(r.data));
    };
    await t.app.scheduler.tick(t.now());
    t.hooks.onPush = null;
    const reminders = t.pushes.filter((p) => p.msg.type === 'reminder');
    assert.equal(reminders.length, 1, 'only the medicine still due was reminded');
  });

  test('push addresses must belong to a real browser push service', async () => {
    assert.ok(pushEndpointOk('https://fcm.googleapis.com/fcm/send/abc'));
    assert.ok(pushEndpointOk('https://web.push.apple.com/QGx'));
    assert.ok(pushEndpointOk('https://updates.push.services.mozilla.com/wpush/v2/x'));
    assert.ok(pushEndpointOk('https://wns2-par02p.notify.windows.com/w/?token=x'));
    for (const bad of ['http://fcm.googleapis.com/x', 'https://192.168.1.20:9999/x', 'https://localhost/x', 'https://fcm.googleapis.com.evil.example/x', 'https://u:p@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x']) {
      assert.ok(!pushEndpointOk(bad), bad);
    }
    const r = await h.sam.post('/api/push/subscribe', { subscription: { endpoint: 'https://127.0.0.1:6789/jsonrpc', keys: { p256dh: 'k', auth: 'a' } } });
    assert.equal(r.status, 400);
  });

  test('a saved subscription to a non-push address is dropped at send time', async () => {
    t.app.db.run("UPDATE push_subscriptions SET endpoint = 'https://10.0.0.5/x'");
    t.pushes.length = 0;
    t.set(at(2, 8, 0) + 5000);
    await t.app.scheduler.tick(t.now());
    assert.equal(t.pushes.length, 0);
    assert.equal(t.app.db.get('SELECT COUNT(*) n FROM push_subscriptions').n, 0);
  });
});

describe('push topics', () => {
  test('push topics differ for two slots of one medicine and match for the same slot', () => {
    const a = topicOf('3f2a9c1e-1111-2222-3333-444455556666|2026-06-01T08:00');
    const b = topicOf('3f2a9c1e-1111-2222-3333-444455556666|2026-06-01T20:00');
    assert.notEqual(a, b);
    assert.equal(a, topicOf('3f2a9c1e-1111-2222-3333-444455556666|2026-06-01T08:00'));
    assert.ok(a.length <= 32 && /^[A-Za-z0-9_-]+$/.test(a));
  });
});

describe('follow-ups, holds and overlapping snoozes', () => {
  let t;
  let h;
  before(async () => {
    t = await startTestApp({ start: at(1, 6, 0) });
    h = await household(t);
    await h.admin.post('/api/people', { name: 'Dad' });
  });
  after(() => t.close());

  test('a reading cannot complete another patient’s check-in or a task of another kind', async () => {
    const st = (await h.admin.get('/api/state')).data;
    const mom = st.people.find((p) => p.name === 'Mom');
    const dad = st.people.find((p) => p.name === 'Dad');
    assert.ok(dad, 'second person exists');
    const med = (await h.admin.post('/api/medicines', { personId: mom.id, name: 'Morphine', order: { type: 'prn', unit: 'mL', doseAmount: 0.5, minIntervalMinutes: 60 } })).data.id;
    t.app.db.run("INSERT INTO followups (id, household_id, dose_id, person_id, medicine_id, due_at, text, reading_type, member_id) VALUES ('fu1', ?, 'x', ?, ?, ?, 'Is the pain easing?', 'pain', ?)", st.household.id, mom.id, med, t.now(), st.me.id);
    const wrong = await h.sam.post('/api/readings', { personId: dad.id, type: 'pain', value: 3, followupId: 'fu1' });
    assert.equal(wrong.status, 400);
    assert.equal(t.app.db.get("SELECT done_at FROM followups WHERE id = 'fu1'").done_at, null);
    const right = await h.sam.post('/api/readings', { personId: mom.id, type: 'pain', value: 3, followupId: 'fu1' });
    assert.equal(right.status, 200, JSON.stringify(right.data));
    const routine = (await h.admin.post('/api/routines', { personId: mom.id, label: 'Temperature', readingType: 'temperature', schedule: { kind: 'times', times: ['09:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } })).data.id;
    const kind = await h.sam.post('/api/readings', { personId: mom.id, type: 'pain', value: 2, routineId: routine, slotKey: '2026-06-01T09:00' });
    assert.equal(kind.status, 400);
  });

  test('a dose time that fell during a hold does not come back as overdue after resuming', async () => {
    const st = (await h.admin.get('/api/state')).data;
    const mom = st.people.find((p) => p.name === 'Mom');
    t.set(at(2, 6, 0));
    const created = await h.admin.post('/api/medicines', { personId: mom.id, name: 'Haloperidol', order: daily8, effectiveFrom: at(1, 0, 0) });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const med = created.data.id;
    t.set(at(2, 7, 50));
    assert.equal((await h.sam.post(`/api/medicines/${med}/hold`, { hold: true, reason: 'Nurse said hold' })).status, 200);
    t.set(at(2, 8, 40));
    assert.equal((await h.sam.post(`/api/medicines/${med}/hold`, { hold: false, reason: 'Nurse said resume' })).status, 200);
    t.set(at(2, 9, 0));
    const today = computeToday((await h.admin.get('/api/state')).data, t.now());
    const slot = today.scheduled.find((o) => o.med.id === med && o.key === '2026-06-02T08:00');
    assert.ok(slot, JSON.stringify(today.scheduled.filter((o) => o.med.id === med).map((o) => [o.key, o.state])));
    assert.equal(slot.state, 'held');
    assert.ok(!today.openItems.some((i) => i.kind === 'missed' && i.occ.id === `${med}|2026-06-02T08:00`), 'June 1 is a real miss; June 2 was held');
    t.pushes.length = 0;
    await t.app.scheduler.tick(t.now());
    assert.ok(!t.pushes.some((p) => p.msg.occurrenceId === `${med}|2026-06-02T08:00`));
  });

  test('two caregivers can snooze the same dose without overwriting each other', async () => {
    const st = (await h.admin.get('/api/state')).data;
    const mom = st.people.find((p) => p.name === 'Mom');
    const med = (await h.admin.post('/api/medicines', { personId: mom.id, name: 'Senna', order: daily8 })).data.id;
    t.set(at(3, 8, 5));
    const occ = `${med}|2026-06-03T08:00`;
    await h.admin.post('/api/snooze', { occurrenceId: occ, minutes: 15 });
    t.advance(2 * MIN);
    await h.sam.post('/api/snooze', { occurrenceId: occ, minutes: 15 });
    const rows = t.app.db.all('SELECT member_id FROM snoozes WHERE occurrence_id = ?', occ);
    assert.equal(rows.length, 2);
  });
});

describe('care-task readings and frequent doses', () => {
  let t;
  let h;
  before(async () => {
    t = await startTestApp({ start: at(1, 6, 0) });
    h = await household(t);
    await h.admin.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/ana', keys: { p256dh: 'k', auth: 'a' } } });
    await h.sam.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sam', keys: { p256dh: 'k', auth: 'a' } } });
  });
  after(() => t.close());

  test('a reading that completes a care task clears that task’s reminder on every phone', async () => {
    const st = (await h.admin.get('/api/state')).data;
    const mom = st.people[0];
    const routine = (await h.admin.post('/api/routines', { personId: mom.id, label: 'Temperature', readingType: 'temperature', schedule: { kind: 'times', times: ['09:00'], weekdays: null, everyNDays: 1, startDate: '2026-05-01' } })).data.id;
    t.set(at(1, 9, 1));
    await t.app.scheduler.tick(t.now());
    const tag = `${routine}|2026-06-01T09:00`;
    assert.ok(t.pushes.some((p) => p.msg.tag === tag && p.msg.type === 'reminder'), 'the task reminded first');
    t.pushes.length = 0;
    const r = await h.sam.post('/api/readings', { personId: mom.id, type: 'temperature', value: 37.2, routineId: routine, slotKey: '2026-06-01T09:00' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    await new Promise((res) => setTimeout(res, 50));
    assert.ok(t.pushes.some((p) => p.msg.tag === tag && p.msg.type !== 'reminder'), JSON.stringify(t.pushes.map((p) => p.msg)));
  });

  test('a dose due every 30 minutes still gets its last escalation when the next one comes due', async () => {
    const mom = (await h.admin.get('/api/state')).data.people[0];
    t.set(at(2, 9, 50));
    const med = (await h.admin.post('/api/medicines', {
      personId: mom.id, name: 'Glycopyrrolate',
      order: { type: 'scheduled', unit: 'mg', doseAmount: 0.2, schedule: { kind: 'interval', everyMinutes: 30, firstDueAt: at(2, 10, 0), endAt: null, anchor: 'fixed' } },
      effectiveFrom: at(2, 0, 0),
    })).data.id;
    assert.ok(med, 'medicine created');
    const occ = (k) => t.pushes.filter((p) => p.msg.occurrenceId === `${med}|${k}`);
    const first = computeToday((await h.admin.get('/api/state')).data, at(2, 10, 0)).scheduled.find((o) => o.med.id === med);
    assert.ok(first, 'the first slot exists');
    for (const m of [0, 15, 30]) {
      t.set(at(2, 10, m));
      await t.app.scheduler.tick(t.now());
    }
    const state30 = computeToday((await h.admin.get('/api/state')).data, t.now()).scheduled.find((o) => o.key === first.key);
    assert.equal(state30.state, 'missed', 'the first dose turned missed when the second came due');
    const keys = t.app.db.all('SELECT key, skipped FROM notifications_sent WHERE tag = ?', first.id).map((r) => `${r.key.split(':').pop()}:${r.skipped}`);
    assert.ok(keys.includes('esc2:0'), JSON.stringify(keys));
    assert.ok(occ(first.key).length >= 3, 'due, first and second escalation all rang');
  });
});

describe('stopping a medicine', () => {
  let t;
  let h;
  let mom;
  before(async () => {
    t = await startTestApp({ start: at(1, 6, 0) });
    h = await household(t);
    mom = h.person;
    await h.admin.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/ana', keys: { p256dh: 'k', auth: 'a' } } });
    await h.sam.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sam', keys: { p256dh: 'k', auth: 'a' } } });
  });
  after(() => t.close());

  test('stopping a medicine replaces its reminder on lock screens, without its name', async () => {
    t.set(at(20, 6, 0));
    const med = (await h.admin.post('/api/medicines', { personId: mom.id, name: 'Haloperidol', order: daily8 })).data.id;
    t.set(at(20, 8, 1));
    t.pushes.length = 0;
    await t.app.scheduler.tick(t.now());
    const tag = `${med}|2026-06-20T08:00`;
    assert.ok(t.pushes.some((p) => p.msg.tag === tag && p.msg.type === 'reminder'));
    t.pushes.length = 0;
    assert.equal((await h.admin.patch(`/api/medicines/${med}`, { status: 'discontinued', reason: 'Nurse stopped it' })).status, 200);
    await new Promise((r) => setTimeout(r, 50));
    const done = t.pushes.filter((p) => p.msg.tag === tag && p.msg.type === 'resolved');
    assert.ok(done.length, JSON.stringify(t.pushes.map((p) => p.msg)));
    assert.ok(done.every((p) => !p.msg.body.includes('Haloperidol')), 'lock screen setting is “person”: no medicine name');
  });
});

describe('a server stopped while sending a reminder', () => {
  let t, h, med;
  before(async () => {
    t = await startTestApp({ start: at(1, 7, 0) });
    h = await household(t);
    med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: daily8 })).data.id;
    await h.sam.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sam', keys: { p256dh: 'k', auth: 'a' } } });
    await h.sam.post('/api/shifts/start');
  });
  after(() => t.close());

  test('a reminder marked "sending" when the server stopped is sent again when it starts', async () => {
    t.set(at(1, 8, 1));
    let during = null;
    t.hooks.onPush = async (sub, msg) => {
      if (msg.type === 'reminder') during = t.app.db.get('SELECT skipped FROM notifications_sent WHERE tag = ?', msg.occurrenceId)?.skipped;
    };
    await t.app.scheduler.tick(t.now());
    t.hooks.onPush = null;
    assert.equal(during, 3, 'claimed as sending before the push went out');
    const occ = `${med}|2026-06-01T08:00`;
    assert.ok(t.pushes.some((p) => p.msg.occurrenceId === occ));
    // Pretend the process stopped before the push service answered.
    t.app.db.run('UPDATE notifications_sent SET skipped = 3 WHERE tag = ?', occ);
    t.pushes.length = 0;
    await t.app.scheduler.tick(t.now());
    assert.ok(!t.pushes.some((p) => p.msg.occurrenceId === occ), 'a running server does not send it twice');
    t.app.scheduler.start(1e9);
    t.app.scheduler.stop();
    for (let i = 0; i < 50 && !t.pushes.some((p) => p.msg.occurrenceId === occ); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(t.pushes.some((p) => p.msg.occurrenceId === occ), 'sent again after the restart');
  });
});

describe('“done” messages that didn’t reach a phone', () => {
  test('are kept and retried until they get through', async () => {
    const t = await startTestApp({ start: at(1, 7, 0) });
    try {
      const h = await household(t);
      const med = (await h.admin.post('/api/medicines', { personId: h.person.id, name: 'Lorazepam', order: daily8 })).data.id;
      await h.sam.post('/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sam', keys: { p256dh: 'k', auth: 'a' } } });
      await h.sam.post('/api/shifts/start');
      t.set(at(1, 8, 1));
      await t.app.scheduler.tick(t.now());
      const occ = `${med}|2026-06-01T08:00`;
      assert.ok(t.pushes.some((p) => p.msg.occurrenceId === occ), 'reminder sent');
      t.setPushFailing('sam'); // Sam's push service is down when Ana records the dose
      assert.equal((await h.admin.post('/api/doses', { medicineId: med, slotKey: '2026-06-01T08:00', amount: 1 })).status, 200);
      for (let i = 0; i < 50 && !t.app.db.get("SELECT 1 FROM pending_pushes WHERE subs != '[]'"); i++) await new Promise((r) => setTimeout(r, 20));
      assert.ok(t.app.db.get("SELECT 1 FROM pending_pushes WHERE subs != '[]'"), 'kept for retry');
      t.setPushFailing(false);
      t.pushes.length = 0;
      t.advance(MIN);
      await t.app.scheduler.tick(t.now());
      assert.ok(t.pushes.some((p) => p.msg.type === 'resolved' && p.msg.tag === occ), 'the “done” message reached Sam');
      assert.equal(t.app.db.get('SELECT COUNT(*) n FROM pending_pushes').n, 0);
    } finally {
      await t.close();
    }
  });
});
