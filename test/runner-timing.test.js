const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { track, readMarks, stepDurations, parseSession, collectTimings, isTestCommand, unionMs, transcriptOf, timingsFile } = require('../src/runner/timing');
const { finish } = require('../src/runner/finish');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kando-timing-'));
const silent = { log: () => {} };
const T0 = Date.parse('2026-11-28T10:00:00Z');
const at = s => new Date(T0 + s * 1000).toISOString();

const assistant = (s, tools = []) => ({
  type: 'assistant', timestamp: at(s), session_id: 'sess-1',
  message: { content: tools.map(([id, name, command]) => ({ type: 'tool_use', id, name, input: command ? { command } : {} })) },
});
const result = (s, ids) => ({ type: 'user', timestamp: at(s), message: { content: ids.map(id => ({ type: 'tool_result', tool_use_id: id })) } });
const final = { type: 'result', subtype: 'success', duration_ms: 900000, duration_api_ms: 300000, num_turns: 12, session_id: 'sess-1' };

// Сесія: Read 2 с; npm test 120 с; паралельно два Bash 10 с і 20 с (перекриття);
// пауза моделі 6 хв після тестів; node --test 30 с.
const session = [
  { type: 'system', subtype: 'init', session_id: 'sess-1', timestamp: at(0) },
  assistant(1, [['t1', 'Read']]),
  result(3, ['t1']),
  assistant(4, [['t2', 'Bash', 'cd backend && npm test']]),
  result(124, ['t2']),
  assistant(124 + 360, [['t3', 'Bash', 'git status'], ['t4', 'Bash', 'ls -la']]),
  result(494, ['t3']),
  result(504, ['t4']),
  assistant(505, [['t5', 'Bash', 'node --test tests/a.test.js']]),
  result(535, ['t5']),
  assistant(540),
  final,
];

test('parseSession: тривалості інструментів, тести, найдовші команди, паузи', () => {
  const out = parseSession(session);
  assert.deepEqual(out.session, { duration_ms: 900000, duration_api_ms: 300000, num_turns: 12 });
  // 2 + 120 + об'єднання [484,504] = 20 + 30.
  assert.equal(out.tools_ms, (2 + 120 + 20 + 30) * 1000);
  assert.equal(out.tests_ms, 150 * 1000);
  assert.equal(out.tests, 2);
  assert.equal(out.top.length, 5);
  assert.deepEqual(out.top[0], { tool: 'Bash', command: 'cd backend && npm test', ms: 120000, test: true });
  assert.equal(out.top[1].command, 'node --test tests/a.test.js');
  assert.equal(out.top.at(-1).tool, 'Read');
  assert.equal(out.top.at(-1).command, null);
  assert.deepEqual(out.pauses, [{ ms: 360000, after: 'Bash' }]);
});

test('parseSession: без міток часу — лише сесія, нулі без збою', () => {
  const out = parseSession(session.map(({ timestamp, ...m }) => m));
  assert.equal(out.session.num_turns, 12);
  assert.equal(out.tools_ms, 0);
  assert.deepEqual(out.top, []);
  assert.deepEqual(out.pauses, []);
});

test('parseSession: команда маскується й урізається', () => {
  const long = `curl -H "Authorization: Bearer ghs_secret" ${'x'.repeat(500)}`;
  const out = parseSession([assistant(0, [['a', 'Bash', long]]), result(5, ['a'])], { mask: s => s.replace(/ghs_\w+/g, '***') });
  assert.ok(!out.top[0].command.includes('ghs_secret'));
  assert.equal(out.top[0].command.length, 300);
});

test('isTestCommand: типові раннери тестів так, звичайні команди ні', () => {
  for (const c of ['npm test', 'npm run test -- --x', 'cd backend && npm test', 'node --test tests/x.test.js', 'pytest -q', 'python -m pytest',
    './gradlew testDebugUnitTest', 'gradle test', 'mvn -q test', 'go test ./...', 'cargo test', 'npx vitest run', 'yarn test']) {
    assert.ok(isTestCommand(c), c);
  }
  for (const c of ['git status', 'npm install', 'cat test/a.js', 'ls tests', 'echo latest']) assert.ok(!isTestCommand(c), c);
});

test('unionMs: перекриття не рахується двічі', () => {
  assert.equal(unionMs([[0, 10], [5, 20], [30, 40], [35, 36]]), 30);
  assert.equal(unionMs([]), 0);
});

test('track + stepDurations: кроки в порядку старту, проміжок до finish — claude', () => {
  const dir = tmp();
  const env = { RUNNER_TEMP: dir };
  let t = T0;
  const now = () => t;
  const procs = {};
  const step = (name, ms) => { procs[name] = new EventEmitter(); track(env, name, { now, proc: procs[name] }); t += ms; procs[name].emit('exit'); };
  step('start', 2000);
  step('setup', 60000);
  step('claude_install', 5000);
  t += 600000;                       // крок claude-code-action
  track(env, 'finish', { now, proc: new EventEmitter() });
  t += 3000;
  const steps = stepDurations(readMarks(env), t);
  assert.deepEqual(steps, [
    { name: 'start', ms: 2000 }, { name: 'setup', ms: 60000 }, { name: 'claude_install', ms: 5000 },
    { name: 'claude', ms: 600000 }, { name: 'finish', ms: 3000 },
  ]);
  assert.equal(fs.statSync(timingsFile(env)).mode & 0o777, 0o600);
});

test('readMarks: биті рядки пропускає, немає файла — порожньо', () => {
  const dir = tmp();
  const env = { RUNNER_TEMP: dir };
  assert.deepEqual(readMarks(env), []);
  fs.mkdirSync(path.dirname(timingsFile(env)), { recursive: true });
  fs.writeFileSync(timingsFile(env), '{"step":"setup","ev":"begin","at":1}\nне json\n{"step":"setup","ev":"end","at":5}\n');
  assert.deepEqual(stepDurations(readMarks(env), 10), [{ name: 'setup', ms: 4 }]);
});

test('transcriptOf: execution_file без часу → стенограма ~/.claude/projects/*/<session>.jsonl', () => {
  const home = tmp();
  const proj = path.join(home, '.claude', 'projects', '-home-runner-work-app-app');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'sess-1.jsonl'), session.filter(m => m.type !== 'result').map(m => JSON.stringify(m)).join('\n'));
  const exec = session.map(({ timestamp, ...m }) => m);
  assert.equal(transcriptOf(exec, { home }).length, session.length - 1);
  const out = collectTimings({ env: { RUNNER_TEMP: tmp() }, messages: exec, home, log: silent });
  assert.equal(out.v, 1);
  assert.equal(out.tests_ms, 150000);
  assert.equal(out.session.duration_api_ms, 300000);
  // Небезпечний session_id шляхом не стає.
  assert.equal(transcriptOf([{ session_id: '../x' }], { home }), null);
});

test('collectTimings: збій розбору → null із записом у лог, без винятку', () => {
  const logs = [];
  const bad = [{ type: 'assistant', get timestamp() { throw new Error('бум'); } }];
  assert.equal(collectTimings({ env: { RUNNER_TEMP: tmp() }, messages: bad, log: { log: m => logs.push(m) } }), null);
  assert.match(logs[0], /таймінги не зібрано/);
});

// ─── finish ──────────────────────────────────────────────────────────────────
const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
function fakeFetch() {
  const calls = [];
  const f = async (url, opts = {}) => {
    calls.push({ url: String(url), body: opts.body ? JSON.parse(opts.body) : undefined });
    if (String(url).startsWith('https://actions.test/')) return json(200, { value: 'oidc' });
    if (String(url).endsWith('/finish')) return json(200, { status: 'succeeded' });
    throw new Error(`несподіваний запит ${url}`);
  };
  f.calls = calls;
  return f;
}
const baseEnv = (dir, extra) => ({
  RUNNER_TEMP: dir, KANDO_URL: 'https://kando.test', KANDO_RUN_ID: '42',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://actions.test/oidc', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 't',
  GITHUB_REPOSITORY: 'acme/app', CLAUDE_OUTCOME: 'success', ...extra,
});

test('finish: тіло /finish несе timings з журналу сесії', async () => {
  const dir = tmp();
  const file = path.join(dir, 'exec.json');
  fs.writeFileSync(file, JSON.stringify(session));
  const f = fakeFetch();
  await finish({ env: baseEnv(dir, { EXECUTION_FILE: file }), fetchImpl: f, log: silent });
  const body = f.calls.find(c => c.url.endsWith('/finish')).body;
  assert.equal(body.outcome, 'success');
  assert.equal(body.timings.v, 1);
  assert.equal(body.timings.tests, 2);
  assert.equal(body.timings.top[0].command, 'cd backend && npm test');
});

test('finish: секрет у команді маскується в timings.top', async () => {
  const dir = tmp();
  const file = path.join(dir, 'exec.json');
  fs.writeFileSync(file, JSON.stringify([assistant(0, [['a', 'Bash', 'echo supersecretvalue123 | gh auth login']]), result(9, ['a'])]));
  const f = fakeFetch();
  await finish({ env: baseEnv(dir, { EXECUTION_FILE: file, KANDO_MASK_API_KEY: 'supersecretvalue123' }), fetchImpl: f, log: silent });
  const { timings } = f.calls.find(c => c.url.endsWith('/finish')).body;
  assert.ok(!JSON.stringify(timings).includes('supersecretvalue123'));
});

test('finish: битий журнал без міток → /finish без timings, як раніше', async () => {
  const dir = tmp();
  const file = path.join(dir, 'exec.json');
  fs.writeFileSync(file, '{не json');
  const f = fakeFetch();
  const { res } = await finish({ env: baseEnv(dir, { EXECUTION_FILE: file }), fetchImpl: f, log: silent });
  assert.equal(res.status, 'succeeded');
  assert.equal('timings' in f.calls.find(c => c.url.endsWith('/finish')).body, false);
});

// ─── finish: чужий 403 (WAF перед Kando) ─────────────────────────────────────
// Захист хостингу бачить у тексті команди атаку й відповідає HTML-сторінкою: Kando
// підсумку не отримує, і готовий запуск стає «обірваним».
function wafFetch(blocks) {
  const sent = [];
  const f = async (url, opts = {}) => {
    if (String(url).startsWith('https://actions.test/')) return json(200, { value: 'oidc' });
    if (!String(url).endsWith('/finish')) throw new Error(`несподіваний запит ${url}`);
    const body = JSON.parse(opts.body);
    sent.push(body);
    if (!blocks(opts.body)) return json(200, { status: 'succeeded' });
    return {
      ok: false, status: 403, headers: new Headers({ server: 'cloudflare', 'cf-ray': 'abc-MRS' }),
      json: async () => { throw new SyntaxError('Unexpected token <'); },
    };
  };
  f.sent = sent;
  return f;
}
const withSession = dir => {
  const file = path.join(dir, 'exec.json');
  fs.writeFileSync(file, JSON.stringify(session));
  return file;
};
const failureFile = (dir, failure) => {
  fs.mkdirSync(path.join(dir, 'kando'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'kando', 'failure.json'), JSON.stringify(failure));
};

test('finish: чужий 403 через команду → повтор без текстів команд, решта таймінгів лишається', async () => {
  const dir = tmp();
  const f = wafFetch(raw => raw.includes('npm test'));
  const logs = [];
  const { res } = await finish({ env: baseEnv(dir, { EXECUTION_FILE: withSession(dir) }), fetchImpl: f, log: { log: m => logs.push(m) } });
  assert.equal(res.status, 'succeeded');
  assert.equal(f.sent.length, 2);
  const [full, bare] = f.sent;
  assert.ok(bare.timings.top.length && bare.timings.top.every(t => t.command === null));
  assert.deepEqual(bare, { ...full, timings: { ...full.timings, top: full.timings.top.map(t => ({ ...t, command: null })) } });
  assert.match(logs.join('\n'), /не від Kando.*server=cloudflare.*cf-ray=abc-MRS/);
});

test('finish: чужий 403 через звіт про збій → спершу без команд, потім без тексту збою; stage і exit_code лишаються', async () => {
  const dir = tmp();
  failureFile(dir, { stage: 'setup', command: 'curl evil', exit_code: 2, tail: ['curl evil'] });
  const f = wafFetch(raw => raw.includes('curl evil'));
  await finish({ env: baseEnv(dir, { EXECUTION_FILE: withSession(dir), CLAUDE_OUTCOME: 'failure' }), fetchImpl: f, log: silent });
  assert.equal(f.sent.length, 3);
  assert.deepEqual(f.sent[1].failure.tail, ['curl evil']);
  assert.deepEqual(f.sent[2].failure, { stage: 'setup', command: null, exit_code: 2, tail: [] });
});

test('finish: чужий 403 і на звіт без текстів → помилка з джерелом відповіді, без зайвих спроб', async () => {
  const dir = tmp();
  const f = wafFetch(() => true);
  await assert.rejects(finish({ env: baseEnv(dir, { EXECUTION_FILE: withSession(dir) }), fetchImpl: f, log: silent }),
    e => e.status === 403 && /не від Kando/.test(e.message));
  assert.equal(f.sent.length, 2);
});

test('finish: 403 від самого Kando (з поясненням) не повторюється', async () => {
  const dir = tmp();
  let n = 0;
  const f = async url => {
    if (String(url).startsWith('https://actions.test/')) return json(200, { value: 'oidc' });
    n++;
    return json(403, { error: 'Токен з іншого запуску Actions' });
  };
  await assert.rejects(finish({ env: baseEnv(dir, { EXECUTION_FILE: withSession(dir) }), fetchImpl: f, log: silent }),
    e => e.status === 403 && /Токен з іншого запуску/.test(e.message));
  assert.equal(n, 1);
});
