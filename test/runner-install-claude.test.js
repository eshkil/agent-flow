// Окрема копія Claude Code в кеші за версією: кілька runner-ів на одному сервері ділять $HOME і
// перезаписували один одному файл завантаження, а ставити копію щоразу — ~60 с (#49).
// Встановлювач тут підроблений, curl не викликається.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pinnedVersion, installClaude, prune, main } = require('../src/runner/install-claude');

const SCRIPT = path.join(__dirname, '..', 'src', 'runner', 'install-claude.js');
const actionYml = fs.readFileSync(path.join(__dirname, '..', 'runner', 'action.yml'), 'utf8');
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-')); dirs.push(d); return d; };
const quiet = { log() {} };

// Справжній SHA claude-code-action з runner/action.yml: саме ця тека є в _actions.
const ACTION_REF = actionYml.match(/uses: anthropics\/claude-code-action@([0-9a-f]{40})/)[1];

// Дерево _actions, як на диску runner-а: наш runner з action.yml і claude-code-action у теці
// з тим ref, за яким його закріплено (з #28 це SHA, а не тег).
function actionsTree(version = '2.1.318', { ref = ACTION_REF, uses = ref, yml = true } = {}) {
  const root = tmp();
  const runner = path.join(root, 'eshkil', 'agent-flow', 'v2', 'runner');
  fs.mkdirSync(runner, { recursive: true });
  if (yml) fs.writeFileSync(path.join(runner, 'action.yml'), `    - id: claude\n      uses: anthropics/claude-code-action@${uses} # v1.0.0\n`);
  if (version !== null) {
    const dir = path.join(root, 'anthropics', 'claude-code-action', ref, 'src', 'entrypoints');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'run.ts'), `  const claudeCodeVersion = "${version}";\n`);
  }
  return runner;
}

// spawn встановлювача, схожий на справжній install.sh: бінарник у ~/.local/share/claude/versions/<v>,
// а ~/.local/bin/claude — абсолютний симлінк на нього. `--version` читає версію з самого файла.
const okSpawn = (calls, { put = v => v, before } = {}) => (cmd, args, opts) => {
  if (args[0] === '--version') {
    let v = '';
    try { v = fs.readFileSync(cmd, 'utf8'); } catch { return { status: 127 }; }
    return { status: 0, stdout: `${v} (Claude Code)\n` };
  }
  calls.push({ cmd, args, opts });
  if (before) before();
  const version = args[1].split(' ').pop();
  const home = opts.env.HOME;
  const real = path.join(home, '.local', 'share', 'claude', 'versions', version);
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(real, put(version));
  fs.symlinkSync(real, path.join(bin, 'claude'));
  return { status: 0 };
};

const entries = root => fs.readdirSync(root).sort();

test('pinnedVersion: версія з коду дії; немає файла чи сміття → null', () => {
  assert.equal(pinnedVersion(actionsTree('2.1.318')), '2.1.318');
  assert.equal(pinnedVersion(actionsTree(null)), null);
  assert.equal(pinnedVersion(actionsTree('1.0; rm -rf')), null);
  assert.equal(pinnedVersion(''), null);
});

test('pinnedVersion: тека дії — з ref у runner/action.yml (SHA), а не v1', () => {
  // Регресія після #28: шукали claude-code-action/v1 і з SHA версію не знаходили ніколи.
  assert.equal(pinnedVersion(actionsTree('2.1.330', { ref: 'a'.repeat(40) })), '2.1.330');
  // Лише тека v1 поруч, а action.yml каже SHA → тієї версії, яку запустять, немає.
  assert.equal(pinnedVersion(actionsTree('2.1.318', { ref: 'v1', uses: 'b'.repeat(40) })), null);
});

test('pinnedVersion: справжній runner/action.yml → тека з його SHA', () => {
  const runner = actionsTree('2.1.330');
  fs.writeFileSync(path.join(runner, 'action.yml'), actionYml);
  assert.equal(pinnedVersion(runner), '2.1.330');
});

test('pinnedVersion: крок у формі «- uses:» теж розпізнається', () => {
  const runner = actionsTree('2.1.330');
  fs.writeFileSync(path.join(runner, 'action.yml'), `    - uses: anthropics/claude-code-action@${ACTION_REF} # v1.0.0\n`);
  assert.equal(pinnedVersion(runner), '2.1.330');
});

test('pinnedVersion: без action.yml чи з ref-шляхом → null', () => {
  assert.equal(pinnedVersion(actionsTree('2.1.318', { yml: false })), null);
  assert.equal(pinnedVersion(actionsTree('2.1.318', { ref: 'v1', uses: '../../x' })), null);
});

test('installClaude: ставить у кеш <версія>/claude з окремим HOME, справжній HOME не чіпає', () => {
  const root = path.join(tmp(), 'kando-claude');
  const calls = [];
  const exe = installClaude({ version: '2.1.318', cacheRoot: root, spawn: okSpawn(calls), log: quiet });
  assert.equal(exe, path.join(root, '2.1.318', 'claude'));
  assert.equal(fs.readFileSync(exe, 'utf8'), '2.1.318');
  assert.ok(!fs.lstatSync(exe).isSymbolicLink(), 'у кеші сам файл, а не симлінк на тимчасову теку');
  assert.equal(calls.length, 1);
  assert.notEqual(calls[0].opts.env.HOME, process.env.HOME);
  assert.ok(calls[0].opts.env.HOME.startsWith(path.join(root, '.tmp-')));
  assert.match(calls[0].args[1], /set -o pipefail; curl -fsSL https:\/\/claude\.ai\/install\.sh \| bash -s -- 2\.1\.318$/);
  assert.deepEqual(entries(root), ['2.1.318'], 'тимчасову теку прибрано');
  assert.deepEqual(entries(path.join(root, '2.1.318')), ['claude']);
});

test('installClaude: другий запуск бере копію з кешу без встановлення', () => {
  const root = tmp();
  const calls = [];
  const a = installClaude({ version: '2.1.318', cacheRoot: root, spawn: okSpawn(calls), log: quiet });
  const b = installClaude({ version: '2.1.318', cacheRoot: root, spawn: okSpawn(calls), log: quiet });
  assert.equal(a, b);
  assert.equal(calls.length, 1);
});

test('installClaude: нова версія дії → нова копія поруч', () => {
  const root = tmp();
  const calls = [];
  installClaude({ version: '2.1.318', cacheRoot: root, spawn: okSpawn(calls), log: quiet });
  const exe = installClaude({ version: '2.1.330', cacheRoot: root, spawn: okSpawn(calls), log: quiet });
  assert.equal(exe, path.join(root, '2.1.330', 'claude'));
  assert.equal(calls.length, 2);
  assert.deepEqual(entries(root), ['2.1.318', '2.1.330']);
});

const brokenCache = (root, ageMs) => {
  const dir = path.join(root, '2.1.318');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'claude'), '2.0.1');
  const t = new Date(Date.now() - ageMs);
  fs.utimesSync(dir, t, t);
  return dir;
};

test('installClaude: давня копія в кеші не тієї версії → замінюється новою', () => {
  const root = tmp();
  brokenCache(root, 4 * 3600e3);
  const calls = [];
  const exe = installClaude({ version: '2.1.318', cacheRoot: root, spawn: okSpawn(calls), log: quiet });
  assert.equal(calls.length, 1);
  assert.equal(exe, path.join(root, '2.1.318', 'claude'));
  assert.equal(fs.readFileSync(exe, 'utf8'), '2.1.318');
  assert.deepEqual(entries(root), ['2.1.318']);
});

test('installClaude: недавня тека не пройшла перевірку → не видаляється, запуск бере власну копію', () => {
  // --version міг хибно не вдатися під навантаженням, а шлях до теки вже віддано паралельному запуску.
  const root = tmp();
  const dir = brokenCache(root, 60e3);
  const calls = [];
  const exe = installClaude({ version: '2.1.318', cacheRoot: root, spawn: okSpawn(calls), log: quiet });
  assert.equal(calls.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'claude'), 'utf8'), '2.0.1', 'чужу теку не чіпали');
  assert.ok(exe.startsWith(path.join(root, '.tmp-')));
  assert.equal(fs.readFileSync(exe, 'utf8'), '2.1.318');
  assert.ok(fs.existsSync(exe), 'власна копія живе весь запуск');
});

test('installClaude: гонка rename — програвший прибирає свою теку й бере готову копію', () => {
  const root = tmp();
  const calls = [];
  // Поки «наш» запуск ставить, паралельний встигає поставити й перейменувати першим.
  let rival;
  const before = () => {
    if (rival !== undefined) return;
    rival = null;
    rival = installClaude({ version: '2.1.318', cacheRoot: root, spawn: okSpawn(calls), log: quiet });
  };
  const lines = [];
  const exe = installClaude({ version: '2.1.318', cacheRoot: root, spawn: okSpawn(calls, { before }), log: { log: l => lines.push(l) } });
  assert.equal(calls.length, 2, 'обидва ставили без кешу');
  assert.equal(rival, exe);
  assert.equal(fs.readFileSync(exe, 'utf8'), '2.1.318');
  assert.deepEqual(entries(root), ['2.1.318'], 'тимчасова тека програвшого прибрана');
  assert.ok(lines.some(l => l.includes('паралельний запуск')));
});

test('installClaude: два справжні процеси одночасно без кешу — обидва отримують робочу копію', async () => {
  const root = tmp();
  const bin = tmp();
  // Підроблений curl віддає «install.sh», що повільно кладе бінарник, як справжній.
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/bash
cat <<'SH'
v="$1"; real="$HOME/.local/share/claude/versions/$v"
mkdir -p "$(dirname "$real")" "$HOME/.local/bin"
printf '#!/bin/bash\\necho "%s (Claude Code)"\\n' "$v" > "$real.part"; sleep 0.3; mv "$real.part" "$real"; chmod +x "$real"
ln -sf "$real" "$HOME/.local/bin/claude"
SH
`, { mode: 0o755 });
  const code = `const { installClaude } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'runner', 'install-claude'))});
    process.stdout.write(String(installClaude({ version: '2.1.318', cacheRoot: ${JSON.stringify(root)}, log: { log() {} } })));`;
  const run = () => new Promise((resolve) => {
    let out = '';
    const p = spawn(process.execPath, ['-e', code], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: ['ignore', 'pipe', 'ignore'] });
    p.stdout.on('data', d => { out += d; });
    p.on('close', c => resolve({ c, out }));
  });
  const [a, b] = await Promise.all([run(), run()]);
  const exe = path.join(root, '2.1.318', 'claude');
  assert.deepEqual([a, b], [{ c: 0, out: exe }, { c: 0, out: exe }]);
  assert.deepEqual(entries(root), ['2.1.318']);
});

test('installClaude: збій — ще одна спроба, потім null, кеш чистий', () => {
  const root = tmp();
  const calls = [];
  const fail = (...a) => { calls.push(a); return { status: 1 }; };
  assert.equal(installClaude({ version: '2.1.318', cacheRoot: root, spawn: fail, log: quiet }), null);
  assert.equal(calls.length, 2);
  assert.deepEqual(entries(root), []);
});

test('installClaude: поставлена версія не збігається → не успіх і нічого в кеші', () => {
  const root = tmp();
  const calls = [];
  assert.equal(installClaude({ version: '2.1.318', cacheRoot: root, spawn: okSpawn(calls, { put: () => '2.0.1' }), log: quiet }), null);
  assert.equal(calls.length, 2);
  assert.deepEqual(entries(root), []);
});

test('installClaude: код 0, але файла немає → не успіх', () => {
  assert.equal(installClaude({ version: '2.1.318', cacheRoot: tmp(), spawn: () => ({ status: 0 }), log: quiet }), null);
});

test('prune: лишає поточну й ще одну останню версію, використані за 3 год не чіпає, давні .tmp прибирає', () => {
  const root = tmp();
  const now = Date.now();
  const day = 24 * 3600e3;
  const mk = (name, age) => {
    const d = path.join(root, name);
    fs.mkdirSync(d);
    const t = new Date(now - age);
    fs.utimesSync(d, t, t);
  };
  mk('2.1.300', 3 * day);
  mk('2.1.310', 2 * day);
  mk('2.1.315', 60e3);           // друга остання: лишається
  mk('2.1.320', 2 * 3600e3);     // третя, але її 2 год тому взяв запуск, що ще може йти: лишається
  mk('2.1.330', 5 * day);        // поточна: лишається, хоч і найстаріша
  mk('.tmp-1-old', 2 * day);
  mk('.tmp-2-live', 2 * 3600e3); // встановлення чи запасна копія запуску, що ще йде
  mk('notes', 9 * day);          // не наша тека
  prune(root, '2.1.330', now);
  assert.deepEqual(entries(root), ['.tmp-2-live', '2.1.315', '2.1.320', '2.1.330', 'notes']);
});

function mainEnv(version = '2.1.318') {
  const output = path.join(tmp(), 'out');
  fs.writeFileSync(output, '');
  return { GITHUB_ACTION_PATH: actionsTree(version), RUNNER_TEMP: tmp(), HOME: tmp(), GITHUB_OUTPUT: output };
}

test('main: успіх — шлях у вихід кроку, кеш у ~/.cache/kando-claude поза RUNNER_TEMP', () => {
  const env = mainEnv();
  let got;
  main({ env, log: quiet, install: (o) => { got = o; return '/tmp/x/claude'; } });
  assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'path=/tmp/x/claude\n');
  assert.equal(got.version, '2.1.318');
  assert.equal(got.cacheRoot, path.join(env.HOME, '.cache', 'kando-claude'));
});

for (const [name, version, install] of [
  ['версію не визначено', null, () => { throw new Error('не мало викликатись'); }],
  ['встановлення не вдалось', '2.1.318', () => null],
  ['виняток під час встановлення', '2.1.318', () => { throw new Error('диск повний'); }],
]) {
  test(`main: ${name} → без шляху й без падіння, дія поставить сама`, () => {
    const env = mainEnv(version);
    const lines = [];
    main({ env, log: { log: l => lines.push(l) }, install });
    assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), '');
    assert.ok(lines.some(l => l.startsWith('::warning::')));
  });
}

test('скрипт: збій встановлювача не валить крок (код 0, порожній вихід)', async () => {
  const env = mainEnv();
  const bin = tmp();
  fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/bash\nexit 22\n', { mode: 0o755 });
  const code = await new Promise((resolve) => {
    const p = spawn(process.execPath, [SCRIPT], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: tmp(), ...env }, stdio: 'ignore',
    });
    p.on('close', resolve);
  });
  assert.equal(code, 0);
  assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), '');
});

test('action.yml: окрема копія ставиться після setup і передається claude-code-action', () => {
  const at = id => actionYml.indexOf(`- id: ${id}\n`);
  assert.ok(at('claude_install') > at('setup'));
  assert.ok(at('claude_install') < at('claude'));
  assert.match(actionYml, /path_to_claude_code_executable: \$\{\{ steps\.claude_install\.outputs\.path \}\}/);
  assert.match(actionYml, /src\/runner\/install-claude\.js/);
});
