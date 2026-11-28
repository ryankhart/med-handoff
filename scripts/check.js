// Quick checks run before the tests (npm run check, and in CI):
// - every JavaScript file parses (node --check);
// - the browser code never uses the browser's own dialogs (confirm/alert/prompt), which ignore the
//   app's Night theme and can be blocked; use ask() from public/lib/ui.js;
// - server code never logs a request path without redactPath (share links carry a secret).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const dirs = ['src', 'public', 'scripts', 'test'];
const files = [];
function walk(d) {
  for (const name of readdirSync(d)) {
    const p = join(d, name);
    if (name === 'node_modules' || name === 'vendor') continue;
    if (statSync(p).isDirectory()) walk(p);
    else if (p.endsWith('.js')) files.push(p);
  }
}
for (const d of dirs) walk(join(root, d));

const problems = [];
for (const f of files) {
  const rel = relative(root, f).split('\\').join('/');
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  } catch (e) {
    problems.push(`${rel}: does not parse\n${String(e.stderr || e.message).trim()}`);
    continue;
  }
  const text = readFileSync(f, 'utf8');
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (rel.startsWith('public/') && /(^|[^.\w])(confirm|alert|prompt)\(/.test(line) && !/^\s*\/\//.test(line)) {
      problems.push(`${rel}:${i + 1}: browser dialog; use ask() from public/lib/ui.js`);
    }
    if (rel.startsWith('src/server/') && /log\(`[^`]*\$\{(req\.url|path)\}/.test(line)) {
      problems.push(`${rel}:${i + 1}: request path logged without redactPath()`);
    }
  });
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`check: ${files.length} files OK`);
