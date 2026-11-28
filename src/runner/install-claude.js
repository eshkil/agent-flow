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
// Теку, якою користувались недавно, не видаляємо: її шлях міг отримати паралельний запуск, а
// mtime оновлюється лише на старті. Тож межа довша за найдовший запуск (timeout-minutes: 90).
const IN_USE_MS = 3 * 60 * 60e3;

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

// Лишає поточну версію й ще KEEP-1 останніх за часом використання; прибирає покинуті тимчасові теки
// (збій встановлення або запасна копія запуску, див. installClaude).
function prune(cacheRoot, version, now = Date.now()) {
  let names;
  try { names = fs.readdirSync(cacheRoot); } catch { return; }
  const versions = [];
  for (const name of names) {
    const dir = path.join(cacheRoot, name);
    let st;
    try { st = fs.statSync(dir); } catch { continue; }
    if (name.startsWith('.tmp-')) {
      if (now - st.mtimeMs > IN_USE_MS) rm(dir);
    } else if (VERSION.test(name) && name !== version) {
      versions.push({ dir, mtime: st.mtimeMs });
    }
  }
  versions.sort((a, b) => b.mtime - a.mtime);
  for (const { dir, mtime } of versions.slice(KEEP - 1)) {
    if (now - mtime > IN_USE_MS) rm(dir);
  }
}

const stale = (dir, now = Date.now()) => { try { return now - fs.statSync(dir).mtimeMs > IN_USE_MS; } catch { return true; } };
const tmpName = cacheRoot => path.join(cacheRoot, `.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);

function installClaude({ version, cacheRoot, spawn = spawnSync, log = console }) {
  if (!VERSION.test(version)) return null;
  const final = path.join(cacheRoot, version);
  const exe = path.join(final, 'claude');
  fs.mkdirSync(cacheRoot, { recursive: true });

  if (fs.existsSync(final)) {
    if (fs.existsSync(exe) && hasVersion(exe, version, process.env, spawn)) {
      log.log(`Claude Code ${version}: з кешу ${exe}`);
      touch(final);
      prune(cacheRoot, version);
      return exe;
    }
    // Перевірка могла хибно не вдатися під навантаженням, а шлях до цієї теки, можливо, вже віддав
    // паралельний запуск. Тож недавно використану теку не чіпаємо; давню відсуваємо (rename
    // атомарний, тож шлях одразу вільний) і видаляємо.
    log.log(`::warning::Кеш Claude Code ${version} не пройшов перевірку: ставлю заново`);
    if (stale(final)) {
      const broken = tmpName(cacheRoot);
      try { fs.renameSync(final, broken); rm(broken); } catch {}
    }
  }

  const tmp = tmpName(cacheRoot);
  let keepTmp = false;
  try {
    const fresh = installInto(tmp, version, spawn, log);
    if (!fresh) return null;
    try {
      fs.renameSync(tmp, final);
    } catch (e) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(e.code)) throw e;
      // Паралельний запуск встиг першим, або на місці недавня тека, що не пройшла перевірку.
      if (fs.existsSync(exe) && hasVersion(exe, version, process.env, spawn)) {
        log.log(`Claude Code ${version}: паралельний запуск поставив раніше, беру його копію`);
      } else {
        // Свою копію лишаємо на весь запуск; prune прибере її, коли вона стане давньою.
        log.log(`Claude Code ${version}: тека в кеші зайнята, працюю з власною копією ${fresh}`);
        keepTmp = true;
        return fresh;
      }
    }
    touch(final);
    prune(cacheRoot, version);
    return exe;
  } finally {
    if (!keepTmp) rm(tmp);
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

if (require.main === module) {
  // Мітки часу кроку для Kando (#51).
  require('./timing').track(process.env, 'claude_install');
  main();
}

module.exports = { pinnedVersion, installClaude, prune, main };
