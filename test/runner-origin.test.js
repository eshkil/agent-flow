// #61: claude-code-action переписує origin на адресу з токеном і не повертає її. Наступний
// actions/checkout бачить чужу адресу, стирає робочу копію й клонує все заново.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resetOrigin, cleanUrl } = require('../src/runner/origin');

const ROOT = path.join(__dirname, '..');
const TOKEN_URL = 'https://x-access-token:ghs_secret123@github.com/acme/app.git';
const CLEAN = 'https://github.com/acme/app';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kando-origin-'));
const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
const originOf = cwd => git(cwd, 'config', '--local', '--get', 'remote.origin.url').stdout.trim();
const env = (ws, extra = {}) => ({ GITHUB_WORKSPACE: ws, GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'acme/app', ...extra });

function repo(url = TOKEN_URL) {
  const dir = tmp();
  git(dir, 'init', '-q');
  if (url) git(dir, 'remote', 'add', 'origin', url);
  return dir;
}

function capture() {
  const lines = [];
  return { log: { log: s => lines.push(String(s)) }, lines };
}

test('cleanUrl: адреса, яку очікує actions/checkout — сервер/власник/репо без .git', () => {
  assert.equal(cleanUrl(env('/x')), CLEAN);
  assert.equal(cleanUrl(env('/x', { GITHUB_SERVER_URL: 'https://ghe.example.com/' })), 'https://ghe.example.com/acme/app');
  assert.equal(cleanUrl({ GITHUB_REPOSITORY: 'acme/app' }), CLEAN);
  assert.equal(cleanUrl({}), null);
});

test('resetOrigin: адресу з токеном повертає на чисту, токен у лог не потрапляє', () => {
  const ws = repo();
  const { log, lines } = capture();
  assert.equal(resetOrigin({ env: env(ws), log }), 'reset');
  assert.equal(originOf(ws), CLEAN);
  assert.ok(!fs.readFileSync(path.join(ws, '.git', 'config'), 'utf8').includes('x-access-token'));
  assert.ok(lines.length > 0);
  assert.ok(lines.every(l => !l.includes('ghs_secret123') && !l.includes('x-access-token')), lines.join('\n'));
});

test('resetOrigin: чиста адреса лишається як є', () => {
  const ws = repo(CLEAN);
  assert.equal(resetOrigin({ env: env(ws), log: { log() {} } }), 'clean');
  assert.equal(originOf(ws), CLEAN);
});

test('resetOrigin: без .git у теці нічого не робить і не чіпає батьківський репозиторій', () => {
  const parent = repo();
  const ws = path.join(parent, 'workspace');
  fs.mkdirSync(ws);
  assert.equal(resetOrigin({ env: env(ws), log: { log() {} } }), 'skip');
  assert.equal(originOf(parent), TOKEN_URL);
});

test('resetOrigin: тека не існує чи без GITHUB_REPOSITORY → skip, без винятку', () => {
  assert.equal(resetOrigin({ env: env(path.join(tmp(), 'nope')), log: { log() {} } }), 'skip');
  assert.equal(resetOrigin({ env: { GITHUB_WORKSPACE: repo() }, log: { log() {} } }), 'skip');
});

test('resetOrigin: репозиторій без origin → skip', () => {
  const ws = repo(null);
  assert.equal(resetOrigin({ env: env(ws), log: { log() {} } }), 'skip');
  assert.equal(originOf(ws), '');
});

// ─── крок шаблону перед checkout ─────────────────────────────────────────────
const TEMPLATES = ['templates/kando-agent.yml', '.github/workflows/kando-agent.yml'];

function resetStep(file) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const m = text.match(/- name: Повернути origin перед checkout\n\s+run: (.+)\n/);
  assert.ok(m, `${file}: немає кроку «Повернути origin перед checkout»`);
  return { text, script: m[1], at: m.index };
}

for (const file of TEMPLATES) {
  test(`${file}: крок скидання origin стоїть перед actions/checkout`, () => {
    const { text, at } = resetStep(file);
    const checkout = text.indexOf('uses: actions/checkout@');
    assert.ok(checkout > 0);
    assert.ok(at < checkout, 'скидання має йти до checkout');
  });
}

function runStep(cwd) {
  const { script } = resetStep(TEMPLATES[0]);
  return spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script], {
    cwd, encoding: 'utf8', env: { ...process.env, GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'acme/app' },
  });
}

test('крок шаблону: адресу з токеном повертає на ту, що чекає checkout', () => {
  const ws = repo();
  const r = runStep(ws);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(originOf(ws), CLEAN);
});

test('крок шаблону: порожня тека (перший запуск) — успіх і нічого не створено', () => {
  const ws = tmp();
  const r = runStep(ws);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(ws), []);
});

test('крок шаблону: тека без .git усередині іншого репозиторію — батьківський origin не чіпає', () => {
  const parent = repo();
  const ws = path.join(parent, 'workspace');
  fs.mkdirSync(ws);
  const r = runStep(ws);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(originOf(parent), TOKEN_URL);
});

test('крок шаблону: репозиторій без origin — успіх', () => {
  const r = runStep(repo(null));
  assert.equal(r.status, 0, r.stderr);
});
