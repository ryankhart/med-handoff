// Entry point: `npm start`. Configuration comes from environment variables (see README).

import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Med Handoff needs Node 22.13 or newer (found ${process.versions.node}).`);
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'));
const env = process.env;
const publicUrl = (env.PUBLIC_URL || '').replace(/\/$/, '');
const config = {
  port: Number(env.PORT || 8795),
  host: env.HOST || '127.0.0.1',
  dataDir: resolve(env.DATA_DIR || 'data'),
  publicUrl,
  trustProxy: Math.max(0, Number(env.TRUST_PROXY) || 0), // number of proxies in front (usually 1)
  secureCookies: env.SECURE_COOKIES ? env.SECURE_COOKIES === '1' : publicUrl.startsWith('https://') ? true : undefined,
  allowMoreHouseholds: env.ALLOW_MORE_HOUSEHOLDS === '1',
  vapidSubject: env.VAPID_SUBJECT || (publicUrl.startsWith('https://') ? publicUrl : 'mailto:med-handoff@example.com'),
  appVersion: pkg.version,
  // Where this copy's source code can be read. The licence (AGPL) asks whoever runs a changed copy
  // to offer its source to the people using it: point this at your own repository if you change the code.
  sourceUrl: /^https:\/\/\S+$/.test(env.SOURCE_URL || '') ? env.SOURCE_URL : 'https://github.com/ryankhart/med-handoff',
  heartbeatUrl: env.HEARTBEAT_URL || null,
  backupCopyDir: env.BACKUP_COPY_DIR ? resolve(env.BACKUP_COPY_DIR) : null,
  backupPassphrase: env.BACKUP_PASSPHRASE || null,
  // Extra push-service host names to allow (comma-separated), for a browser not on the built-in list.
  pushHostsExtra: (env.PUSH_HOSTS_EXTRA || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
};
if (config.backupCopyDir && !config.backupPassphrase) console.warn('BACKUP_COPY_DIR is set without BACKUP_PASSPHRASE: off-machine copies are skipped (they are always encrypted).');

const app = createApp(config);
const server = createServer((req, res) => { app.handle(req, res); });
// Last line of defence: an unexpected rejection is logged, and reminders keep running.
process.on('unhandledRejection', (e) => console.error(`${new Date().toISOString()} unhandled rejection: ${String(e?.message || e).replace(/\/share\/[^\s?#/]+/g, '/share/[token]')}`));
server.keepAliveTimeout = 65000;
server.listen(config.port, config.host, () => {
  console.log(`Med Handoff ${pkg.version} listening on http://${config.host}:${config.port}`);
  const code = app.setupCode();
  if (code) console.log(`Setup is open. Setup code: ${code}  (also saved in ${config.dataDir}/setup-code.txt)`);
  app.start();
});

function shutdown() {
  server.close();
  app.stop();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
