// bin/kando-test: кеш повної сюїти за деревом коміту (#48).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const BIN = path.join(__dirname, '..', 'bin', 'kando-test');
const { writeEntry, readEntry, prune, MAX_AGE_MS } = require(BIN);

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kando-test-'));
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

// Репозиторій і «сюїта», що рахує свої запуски у файлі поза репо (інакше копія брудна).
function setup() {
  const repo = tmp();
  const cache = tmp();
  const counter = path.join(tmp(), 'runs');
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  const suite = (exit = 0) => `echo run >> '${counter}'; echo "suite out"; echo "suite err" >&2; exit ${exit}`;
  const runs = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').split('\n').filter(Boolean).length : 0);
  const kt = (args, env = {}) => spawnSync(process.execPath, [BIN, ...args], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, KANDO_TEST_CACHE: cache, KANDO_TEST_NO_CACHE: '', KANDO_RUN_ID: '', GITHUB_RUN_ID: '', ...env },
  });
  return { repo, cache, suite, runs, kt };
}

test('влучання: друге коло на тому самому дереві не запускає сюїту, а показує збережений результат', () => {
  const { suite, runs, kt } = setup();
  const first = kt([suite()], { KANDO_RUN_ID: '532' });
  assert.equal(first.status, 0);
  assert.match(first.stdout, /suite out/);
  assert.match(first.stdout, /suite err/, 'stderr сюїти теж у виводі й у кеші');
  assert.match(first.stdout, /результат збережено в кеш/);
  assert.equal(runs(), 1);

  const second = kt([suite()]);
  assert.equal(second.status, 0);
  assert.equal(runs(), 1, 'сюїта не запускалась удруге');
  assert.match(second.stdout, /suite out/);
  assert.match(second.stdout, /suite err/);
  assert.match(second.stdout, /результат узято з кешу \(запуск 532, /, 'явно: з кешу і з якого запуску');
  assert.match(second.stdout, /exit=0/);
});

// Рев'ю #55: червоний результат може бути збоєм інфраструктури (таймаут, браузер, мережа);
// із кешу наступне коло пішло б «виправляти» робочий код.
test('червоний результат не кешується: наступний виклик проганяє сюїту наново', () => {
  const { cache, suite, runs, kt } = setup();
  const r = kt([suite(3)]);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /кеш не записано: exit=3/);
  assert.deepEqual(fs.readdirSync(cache), []);
  const again = kt([suite(3)]);
  assert.equal(again.status, 3);
  assert.doesNotMatch(again.stdout, /з кешу/);
  assert.equal(runs(), 2);
});

test('середовище в ключі: інша версія Node чи REQUIRE_BROWSER — промах', () => {
  const { suite, runs, kt } = setup();
  kt([suite()]);
  kt([suite()], { REQUIRE_BROWSER: '1' });
  assert.equal(runs(), 2, 'REQUIRE_BROWSER змінює ключ');
  kt([suite()], { REQUIRE_BROWSER: '1' });
  assert.equal(runs(), 2, 'те саме середовище — влучання');
  kt([suite()], { REQUIRE_BROWSER: '1', KANDO_TEST_KEY_ENV: 'MY_FLAG', MY_FLAG: 'x' });
  assert.equal(runs(), 3, 'додаткові змінні з KANDO_TEST_KEY_ENV');
  const { envKey } = require(BIN);
  assert.equal(envKey({})[0], process.version, 'версія Node у ключі');
});

test('промах: будь-яка зміна файлів у коміті — сюїта запускається заново', () => {
  const { repo, suite, runs, kt } = setup();
  kt([suite()]);
  fs.writeFileSync(path.join(repo, 'a.txt'), '2\n');
  git(repo, 'commit', '-q', '-am', 'change');
  const r = kt([suite()]);
  assert.doesNotMatch(r.stdout, /з кешу/);
  assert.equal(runs(), 2);
});

test('інша команда чи тека — інший ключ', () => {
  const { repo, cache, suite, runs, kt } = setup();
  kt([suite()]);
  kt([`${suite()} # інша`]);
  assert.equal(runs(), 2);
  fs.mkdirSync(path.join(repo, 'sub'));
  fs.writeFileSync(path.join(repo, 'sub', 'x'), '');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'sub');
  kt([suite()]);
  const inSub = spawnSync(process.execPath, [BIN, suite()], { cwd: path.join(repo, 'sub'), encoding: 'utf8', env: { ...process.env, KANDO_TEST_CACHE: cache } });
  assert.equal(inSub.status, 0);
  assert.equal(runs(), 4, 'з підтеки — окремий запис');
});

test('rebase / amend без змін у файлах — те саме дерево, кеш влучає', () => {
  const { repo, suite, runs, kt } = setup();
  kt([suite()]);
  git(repo, 'commit', '-q', '--amend', '-m', 'інше повідомлення');
  const r = kt([suite()]);
  assert.match(r.stdout, /з кешу/);
  assert.equal(runs(), 1);
});

test('брудна копія (змінений чи новий файл) — кеш не читається й не пишеться', () => {
  const { repo, cache, suite, runs, kt } = setup();
  kt([suite()]);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'dirty\n');
  let r = kt([suite()]);
  assert.equal(runs(), 2);
  assert.match(r.stdout, /кеш не використано: є незакомічені зміни/);
  git(repo, 'checkout', '-q', '--', 'a.txt');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'x\n');
  r = kt([suite()]);
  assert.equal(runs(), 3);
  assert.match(r.stdout, /незакомічені зміни/);
  assert.equal(fs.readdirSync(cache).length, 1, 'брудні прогони не записані');
});

test('KANDO_TEST_NO_CACHE=1 проганяє зелене наново й оновлює запис', () => {
  const { suite, runs, kt } = setup();
  kt([suite(0)]);
  const r = kt([suite(0)], { KANDO_TEST_NO_CACHE: '1' });
  assert.equal(r.status, 0);
  assert.equal(runs(), 2);
  assert.match(r.stdout, /результат збережено в кеш/);
  const hit = kt([suite(0)]);
  assert.match(hit.stdout, /з кешу/);
  assert.equal(runs(), 2);
});

test('поза git-репозиторієм — просто прогін', () => {
  const dir = tmp();
  const r = spawnSync(process.execPath, [BIN, 'echo hi; exit 4'], { cwd: dir, encoding: 'utf8', env: { ...process.env, KANDO_TEST_CACHE: tmp() } });
  assert.equal(r.status, 4);
  assert.match(r.stdout, /hi/);
  assert.match(r.stdout, /кеш не використано/);
});

test('кілька аргументів — команда без shell', () => {
  const { runs, kt } = setup();
  const r = kt(['node', '-e', 'console.log("argv ok")']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /argv ok/);
  assert.equal(runs(), 0);
});

test('паралельний запис: обидва прогони успішні, один повний запис, без тимчасових тек', async () => {
  const { repo: cwd, cache, suite, runs } = setup();
  const env = { ...process.env, KANDO_TEST_CACHE: cache };
  const one = () => new Promise(resolve => {
    const c = spawn(process.execPath, [BIN, `sleep 0.3; ${suite()}`], { cwd, env });
    c.on('close', resolve);
  });
  const codes = await Promise.all([one(), one(), one()]);
  assert.deepEqual(codes, [0, 0, 0]);
  assert.equal(runs(), 3);
  const entries = fs.readdirSync(cache);
  assert.deepEqual(entries.filter(n => n.startsWith('.tmp-')), []);
  assert.equal(entries.length, 1);
  for (const n of entries) assert.ok(readEntry(path.join(cache, n)), 'запис повний');
});

test('writeEntry: наявний запис не перезаписується (перший виграє), тимчасова тека прибрана', () => {
  const dir = tmp();
  const entry = path.join(dir, 'k');
  assert.equal(writeEntry(entry, { exit: 0, meta: { run: 'a' }, log: 'A' }), true);
  assert.equal(writeEntry(entry, { exit: 1, meta: { run: 'b' }, log: 'B' }), false);
  const e = readEntry(entry);
  assert.equal(e.exit, 0);
  assert.equal(e.meta.run, 'a');
  assert.deepEqual(fs.readdirSync(dir), ['k']);
});

test('readEntry: неповний запис — промах', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'log'), 'x');
  assert.equal(readEntry(dir), null);
});

test('prune: записи, старші за 7 днів, прибираються', () => {
  const dir = tmp();
  for (const n of ['old', 'fresh']) writeEntry(path.join(dir, n), { exit: 0, meta: {}, log: '' });
  const old = (Date.now() - MAX_AGE_MS - 60000) / 1000;
  fs.utimesSync(path.join(dir, 'old'), old, old);
  prune(dir);
  assert.deepEqual(fs.readdirSync(dir), ['fresh']);
});
