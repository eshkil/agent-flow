// #61: claude-code-action налаштовує git, переписуючи origin на
// https://x-access-token:<токен>@github.com/<owner>/<repo>.git, і назад не повертає. Наступний
// actions/checkout на тому самому self-hosted раннері порівнює remote.origin.url зі своєю адресою,
// бачить чужу, стирає робочу копію й клонує всі гілки заново (20–70 с), а токен до того
// лежить у .git/config на диску. Повертаємо адресу, яку чекає checkout.
//
// Те саме робить крок «Повернути origin перед checkout» у шаблоні workflow: він спрацьовує й
// тоді, коли попередній запуск упав до finish. Тут — щоб токен не лежав на диску між запусками.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Адреса з actions/checkout (getFetchUrl): сервер/власник/репо, без .git.
function cleanUrl(env) {
  const repo = String(env.GITHUB_REPOSITORY || '').trim();
  if (!repo) return null;
  const server = String(env.GITHUB_SERVER_URL || 'https://github.com').trim().replace(/\/+$/, '');
  return `${server}/${repo}`;
}

// 'reset' — адресу замінено; 'clean' — вже чиста; 'skip' — нема чого чіпати.
// Стару адресу ніколи не логуємо: у ній токен.
function resetOrigin({ env = process.env, spawn = spawnSync, log = console } = {}) {
  const url = cleanUrl(env);
  const ws = env.GITHUB_WORKSPACE;
  // Лише .git у самій теці: git -C у теці без репозиторію піде вгору й змінив би чужий.
  if (!url || !ws || !fs.existsSync(path.join(ws, '.git'))) return 'skip';
  const git = (...args) => spawn('git', ['-C', ws, ...args], { encoding: 'utf8' });
  const cur = git('config', '--local', '--get', 'remote.origin.url');
  if (cur.status !== 0) return 'skip';
  if (String(cur.stdout).trim() === url) return 'clean';
  const r = git('remote', 'set-url', 'origin', url);
  if (r.status !== 0) {
    log.log('origin: не вдалося повернути адресу без токена');
    return 'skip';
  }
  log.log(`origin: адресу повернуто на ${url}`);
  return 'reset';
}

module.exports = { resetOrigin, cleanUrl };
