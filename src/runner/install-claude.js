// Крок claude-install: своя копія Claude Code, спільна для запусків з тією самою версією.
//
// claude-code-action ставить Claude Code у $HOME/.claude/downloads/claude-<версія>-<платформа>.
// Кілька runner-ів на одному сервері ділять $HOME, тож запуски, що стартували разом, перезаписують
// цей файл один одному: «Checksum verification failed» і «Text file busy», усі спроби марні. Тому
// ставимо ту саму версію окремо й передаємо дії готовий шлях. Сам агент працює зі справжнім $HOME:
// там кеші й налаштування машини.
//
// Копія живе в кеші ~/.cache/kando-claude/<версія>/claude (#49): встановлення займає ~60 с, а версія
// між запусками однакова. Нова версія ставиться в свою теку .tmp-<pid>-<random> з власним HOME
// (паралельні встановлення не ділять файлів) і атомарно перейменовується в <версія>. Хто програв
// гонку rename, прибирає свою теку й бере готову. Тека готової версії більше не змінюється.
//
// Будь-який збій тут не зупиняє запуск: без шляху дія поставить Claude Code сама, як раніше.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ATTEMPTS = 2;
const TIMEOUT_MS = 2 * 60e3;
const CHECK_TIMEOUT_MS = 30e3;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$/;

// Крок може бути й у формі `- uses: …`, тож дефіс перед uses необов'язковий.
const USES = /^\s*(?:-\s+)?uses:\s*anthropics\/claude-code-action@([A-Za-z0-9._-]+)\s*(?:#.*)?$/m;

// Версію визначає дія, тож беремо її з коду самої дії. Runner кладе дію в
// _actions/anthropics/claude-code-action/<ref>, де ref — те, за чим її закріплено в
// runner/action.yml (з #28 це SHA коміту, і Dependabot його міняє). Тому ref читаємо звідти ж.
function pinnedVersion(actionPath) {
  // actionPath: <_actions>/eshkil/agent-flow/<версія>/runner
  if (!actionPath) return null;
  let yml;
  try { yml = fs.readFileSync(path.join(actionPath, 'action.yml'), 'utf8'); } catch { return null; }
  const ref = yml.match(USES)?.[1];
  if (!ref || ref.startsWith('.')) return null;
  const file = path.join(actionPath, '..', '..', '..', '..', 'anthropics', 'claude-code-action', ref, 'src', 'entrypoints', 'run.ts');
  let src;
  try { src = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const m = src.match(/claudeCodeVersion\s*=\s*"([^"]+)"/);
  return m && VERSION.test(m[1]) ? m[1] : null;
}

// Копія має бути саме тієї версії, яку чекає дія.
function hasVersion(exe, version, env, spawn) {
  const r = spawn(exe, ['--version'], { env, encoding: 'utf8', timeout: CHECK_TIMEOUT_MS });
  return r.status === 0 && String(r.stdout || '').includes(version);
}

const KEEP = 2;
// Тека версії, якою користувались недавно, не видаляється, навіть коли вона не серед двох останніх:
// її шлях міг щойно отримати паралельний запуск. Покинута тимчасова тека — після збою встановлення.
const IN_USE_MS = 60 * 60e3;
const STALE_TMP_MS = 60 * 60e3;

const rm = dir => fs.rmSync(dir, { recursive: true, force: true });
const touch = dir => { try { const t = new Date(); fs.utimesSync(dir, t, t); } catch {} };

// Ставить версію в tmp з HOME=tmp/home і кладе бінарник у tmp/claude; домашня тека встановлювача
// (завантаження, симлінки) далі не потрібна.
function installInto(tmp, version, spawn, log) {
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home };
  const link = path.join(home, '.local', 'bin', 'claude');
  const exe = path.join(tmp, 'claude');
  const command = `set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash -s -- ${version}`;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    log.log(`Claude Code ${version}: встановлення в кеш, спроба ${attempt}`);
    const r = spawn('bash', ['-c', command], { stdio: 'inherit', env, timeout: TIMEOUT_MS });
    if (r.status !== 0 || !fs.existsSync(link)) continue;
    // ~/.local/bin/claude — симлінк з абсолютним шляхом; після rename теки він би вказував у нікуди.
    fs.renameSync(fs.realpathSync(link), exe);
    fs.chmodSync(exe, 0o755);
    rm(home);
    if (hasVersion(exe, version, process.env, spawn)) return exe;
    rm(exe);
  }
  return null;
}

// Лишає поточну версію й ще KEEP-1 останніх за часом використання; прибирає покинуті тимчасові теки.
function prune(cacheRoot, version, now = Date.now()) {
  let names;
  try { names = fs.readdirSync(cacheRoot); } catch { return; }
  const versions = [];
  for (const name of names) {
    const dir = path.join(cacheRoot, name);
    let st;
    try { st = fs.statSync(dir); } catch { continue; }
    if (name.startsWith('.tmp-')) {
      if (now - st.mtimeMs > STALE_TMP_MS) rm(dir);
    } else if (VERSION.test(name) && name !== version) {
      versions.push({ dir, mtime: st.mtimeMs });
    }
  }
  versions.sort((a, b) => b.mtime - a.mtime);
  for (const { dir, mtime } of versions.slice(KEEP - 1)) {
    if (now - mtime > IN_USE_MS) rm(dir);
  }
}

function installClaude({ version, cacheRoot, spawn = spawnSync, log = console }) {
  if (!VERSION.test(version)) return null;
  const final = path.join(cacheRoot, version);
  const exe = path.join(final, 'claude');
  fs.mkdirSync(cacheRoot, { recursive: true });

  if (fs.existsSync(exe)) {
    if (hasVersion(exe, version, process.env, spawn)) {
      log.log(`Claude Code ${version}: з кешу ${exe}`);
      touch(final);
      prune(cacheRoot, version);
      return exe;
    }
    // Зіпсована тека заважала б rename. Видаляємо лише її: тека без бінарника виникнути не може
    // (rename атомарний), а порожньою вона була б щойно поставленою чужою копією.
    log.log(`::warning::Кеш Claude Code ${version} зіпсований: ставлю заново`);
    rm(final);
  }

  const tmp = path.join(cacheRoot, `.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
  try {
    if (!installInto(tmp, version, spawn, log)) return null;
    try {
      fs.renameSync(tmp, final);
    } catch (e) {
      // Паралельний запуск встиг першим: його копія тієї самої версії вже на місці.
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(e.code)) throw e;
      log.log(`Claude Code ${version}: паралельний запуск поставив раніше, беру його копію`);
      if (!fs.existsSync(exe) || !hasVersion(exe, version, process.env, spawn)) return null;
    }
    touch(final);
    prune(cacheRoot, version);
    return exe;
  } finally {
    rm(tmp);
  }
}

function main({ env = process.env, log = console, install = installClaude } = {}) {
  const version = pinnedVersion(env.GITHUB_ACTION_PATH || '');
  if (!version) {
    log.log('::warning::Не вдалося визначити версію Claude Code (перевір рядок uses: anthropics/claude-code-action@<ref> у runner/action.yml і формат claudeCodeVersion у claude-code-action/<ref>/src/entrypoints/run.ts): захист від колізії вимкнено, Claude Code поставить claude-code-action');
    return;
  }
  let exe = null;
  const cacheRoot = path.join(env.HOME || os.homedir(), '.cache', 'kando-claude');
  try { exe = install({ version, cacheRoot, log }); } catch (e) { log.log(`::warning::${e.message}`); }
  if (!exe) {
    log.log('::warning::Окрему копію Claude Code не встановлено: її поставить claude-code-action');
    return;
  }
  fs.appendFileSync(env.GITHUB_OUTPUT, `path=${exe}\n`);
}

if (require.main === module) main();

module.exports = { pinnedVersion, installClaude, prune, main };
