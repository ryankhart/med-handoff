import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server/app.js';

/** Start an app on a random port with a controllable clock and a recording push transport. */
export async function startTestApp({ start = Date.UTC(2026, 5, 1, 16, 0) } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'mh-test-'));
  let t = start;
  const pushes = [];
  let failing = false;
  const transport = async (sub, payload) => {
    if (failing === true || (typeof failing === 'string' && sub.endpoint.includes(failing))) {
      const e = new Error('push service unavailable');
      e.statusCode = 503;
      throw e;
    }
    if (sub.endpoint.includes('gone')) {
      const e = new Error('gone');
      e.statusCode = 410;
      throw e;
    }
    pushes.push({ endpoint: sub.endpoint, msg: JSON.parse(payload) });
    await hooks.onPush?.(sub, JSON.parse(payload)); // lets a test act while a push is "in flight"
    return { statusCode: 201 };
  };
  const hooks = {};
  const app = createApp(
    { dataDir, dbFile: ':memory:', noBackups: true, vapid: { publicKey: 'test-public', privateKey: 'x', subject: 'mailto:t@example.com' }, appVersion: 'test', log: () => {}, pushHostsExtra: ['push.example'] },
    { pushTransport: transport, clock: () => t },
  );
  const server = createServer((req, res) => app.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    app, base, pushes, dataDir, hooks,
    now: () => t,
    setPushFailing(v) { failing = v; }, // true = all, a string = endpoints containing it
    advance(ms) { t += ms; },
    set(ms) { t = ms; },
    client: () => makeClient(base, () => t),
    async close() {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      app.stop();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function makeClient(base, clock) {
  let cookie = '';
  let skew = 0; // how far this phone's clock is off, for clock-skew tests
  async function call(method, path, body) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-med-handoff': '1', 'x-device-time': String(clock() + skew), ...(cookie ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : await res.text();
    return { status: res.status, data };
  }
  return {
    get: (p) => call('GET', p),
    post: (p, b = {}) => call('POST', p, b),
    patch: (p, b = {}) => call('PATCH', p, b),
    del: (p, b) => call('DELETE', p, b),
    get cookie() { return cookie; },
    setCookie(c) { cookie = c; },
    setSkew(ms) { skew = ms; },
  };
}

/** Create a household with an admin, one person and a second approved caregiver. */
export async function household(t) {
  const admin = t.client();
  const code = t.app.setupCode();
  let r = await admin.post('/api/setup', { setupCode: code, householdName: 'Home', tz: 'America/Los_Angeles', yourName: 'Ana', deviceName: 'Ana phone', personName: 'Mom' });
  if (r.status !== 200) throw new Error(JSON.stringify(r.data));
  r = await admin.post('/api/invites', { role: 'caregiver' });
  const sam = t.client();
  const j = await sam.post('/api/join', { code: r.data.code, name: 'Sam', deviceName: 'Sam phone' });
  if (j.status !== 200) throw new Error(JSON.stringify(j.data));
  let state = (await admin.get('/api/state')).data;
  await admin.post(`/api/members/${state.pending[0].id}/approve`);
  state = (await admin.get('/api/state')).data;
  return { admin, sam, state, person: state.people[0], members: state.members };
}
