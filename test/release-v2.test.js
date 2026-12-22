// Перенесення v2 після мерджу: .github/workflows/release-v2.yml. Скрипт живе в самому workflow
// (його не змінить токен App агента), тож вирізаємо його з YAML і виконуємо з підробленим API GitHub.
const { test } = require('node:test');
const assert = require('node:assert');
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const wf = readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'release-v2.yml'), 'utf8');
const script = wf.slice(wf.indexOf('// --- move-v2:start ---'), wf.indexOf('// --- move-v2:end ---'));

const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const OLD = 'c'.repeat(40);
const BOT = 'kando-board-app[bot]';
const RELEASE = 'v2-20261222-aaaaaaa';

// Кожен запис у GitHub друкується рядком WRITE, щоб тест бачив і зміст, і порядок.
const FAKE_FETCH = `
globalThis.fetch = async (url, { method, body }) => {
  const u = new URL(url);
  const key = u.pathname.replace(/^\\/repos\\/[^/]+\\/[^/]+/, '') + u.search;
  if (method !== 'GET') console.log('WRITE ' + method + ' ' + key + ' ' + body);
  const routes = JSON.parse(process.env.FAKE_GH);
  const status = routes[method + ' ' + key] ?? (method !== 'GET' || key in routes ? 200 : 404);
  return { ok: status < 400, status, json: async () => routes[key] ?? {}, text: async () => 'fake' };
};
`;

const state = (over = {}) => ({
  '/git/ref/heads/main': { object: { sha: SHA } },
  [`/compare/v2...${SHA}`]: { status: 'ahead', base_commit: { sha: OLD } },
  [`/git/commits/${SHA}`]: { committer: { date: '2026-12-22T23:59:00Z' } },
  ...over,
});
const mergedPr = (reviews, base = 'main') => state({
  [`/commits/${SHA}/pulls`]: [{ number: 7, merged_at: '2026-12-22T00:00:00Z', merge_commit_sha: SHA, base: { ref: base } }],
  '/pulls/7': { head: { sha: HEAD } },
  '/pulls/7/reviews?per_page=100': reviews,
});

function run(routes, actor = 'eshkil') {
  const res = spawnSync(process.execPath, ['--input-type=module'], {
    input: FAKE_FETCH + script,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH, GITHUB_REPOSITORY: 'eshkil/agent-flow', GITHUB_SHA: SHA, GITHUB_ACTOR: actor,
      GITHUB_API_URL: 'https://api.github.test', GH_TOKEN: 't', KANDO_APP_BOT: BOT, FAKE_GH: JSON.stringify(routes),
    },
  });
  const out = res.stdout + res.stderr;
  return { code: res.status, out, writes: out.split('\n').filter(l => l.startsWith('WRITE ')) };
}
const MOVE = `WRITE PATCH /git/refs/tags/v2 {"sha":"${SHA}","force":true}`;
const MARK = `WRITE POST /git/refs {"ref":"refs/tags/${RELEASE}","sha":"${SHA}"}`;
const blocked = r => { assert.equal(r.code, 1, r.out); assert.deepEqual(r.writes, []); };

test('мердж людиною: спершу тег релізу, потім v2; у звіті старий і новий коміти', () => {
  const r = run(state());
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.writes, [MARK, MOVE]);
  assert.ok(r.out.includes(`${OLD} → ${SHA}`));
});

test('повторний запуск після збою: тег релізу вже є — лише переносить v2', () => {
  const r = run(state({ [`/git/ref/tags/${RELEASE}`]: { object: { sha: SHA } } }));
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.writes, [MOVE]);
});

test('у main уже новіший коміт або v2 вже тут — нічого не пише, запуск зелений', () => {
  for (const over of [
    { '/git/ref/heads/main': { object: { sha: HEAD } } },
    { [`/compare/v2...${SHA}`]: { status: 'identical', base_commit: { sha: SHA } } },
  ]) {
    const r = run(state(over));
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.writes, []);
  }
});

test('v2 не предок коміту — зупинка', () => {
  for (const status of ['behind', 'diverged']) {
    blocked(run(state({ [`/compare/v2...${SHA}`]: { status, base_commit: { sha: OLD } } })));
  }
});

test('GitHub відмовив у тезі релізу — v2 не чіпаємо', () => {
  const r = run(state({ 'POST /git/refs': 403 }));
  assert.equal(r.code, 1);
  assert.deepEqual(r.writes, [MARK]);
});

test('мердж ботом: потрібне схвалення людини на поточному head', () => {
  const human = { login: 'eshkil', type: 'User' };
  const app = { login: BOT, type: 'Bot' };
  const body = `✓ Схвалено @eshkil у Kando на коміті ${HEAD.slice(0, 7)}`;
  for (const review of [
    { state: 'APPROVED', commit_id: HEAD, user: human },
    { state: 'COMMENTED', commit_id: HEAD, user: app, body },
  ]) assert.deepEqual(run(mergedPr([review]), BOT).writes, [MARK, MOVE]);

  for (const review of [
    { state: 'APPROVED', commit_id: OLD, user: human },
    { state: 'APPROVED', commit_id: HEAD, user: { login: 'other[bot]', type: 'Bot' } },
    { state: 'COMMENTED', commit_id: HEAD, user: human, body },
    { state: 'COMMENTED', commit_id: HEAD, user: app, body: 'Рев\'ю без зауважень' },
    { state: 'COMMENTED', commit_id: HEAD, user: app, body: body.replace(/bbbbbbb$/, 'ccccccc') },
  ]) blocked(run(mergedPr([review]), BOT));
});

test('бот без PR у main чи без відповіді GitHub — зупинка', () => {
  blocked(run(state({ [`/commits/${SHA}/pulls`]: [] }), BOT));
  blocked(run(mergedPr([{ state: 'APPROVED', commit_id: HEAD, user: { login: 'eshkil', type: 'User' } }], 'release'), BOT));
  blocked(run({}, BOT));
});

test('перенесення — лише після тестів і лише з пушу в main; право запису має тільки ця джоба', () => {
  const [head, move] = wf.split('\n  move-v2:\n');
  assert.match(move, /^ {4}needs: test\n {4}if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'$/m);
  assert.match(move, /contents: write/);
  assert.doesNotMatch(move, /uses:/);
  assert.match(head, /^permissions:\n {2}contents: read$/m);
  assert.doesNotMatch(head, /: write/);
});
