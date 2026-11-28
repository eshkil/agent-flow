// Таймінги запуску для Kando (#51): мітки кроків раннера і розбір журналу сесії.
// Нічого тут не має ламати запуск: кожна функція ковтає свої збої, а finish шле
// /finish без поля timings, якщо розбір не вдався.
//
// Контракт поля `timings` у тілі /finish (бік Kando — eshkil/kando-board#291):
//   { v: 1,
//     steps:   [{ name, ms }],              // кроки раннера за мітками (start, setup, claude_install, …, claude, finish)
//     session: { duration_ms, duration_api_ms, num_turns } | null,
//     tools_ms, tests_ms, tests,            // час інструментів (об'єднання інтервалів), з них тести; к-сть команд тестів
//     top:     [{ tool, command, ms, test }], // до 5 найдовших викликів, command — лише для Bash, замаскований
//     pauses:  [{ ms, after }] }            // паузи моделі > 5 хв: скільки й після якого інструмента

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { paths } = require('./kando');

const PAUSE_MS = 5 * 60e3;
const TOP = 5;
const MAX_PAUSES = 10;
const COMMAND_MAX = 300;
const TEST_RE = /(?:^|[\s;&|(])(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|npm\s+t\b|node\s+--test\b|(?:python3?\s+-m\s+)?pytest\b|\.?\/?gradlew?\b[^;&|]*\btest\w*|mvn\b[^;&|]*\btest\b|go\s+test\b|cargo\s+test\b|(?:npx\s+)?(?:jest|vitest|mocha|playwright\s+test)\b|rspec\b|phpunit\b|dotnet\s+test\b|swift\s+test\b|flutter\s+test\b)/;

const timingsFile = env => path.join(paths(env).dir, 'timings.jsonl');

function append(env, rec) {
  try {
    const file = timingsFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
  } catch { /* мітка не важливіша за крок */ }
}

// Мітка початку кроку зараз, кінця — при виході процесу (і з process.exit(1) теж).
function track(env, step, { now = Date.now, proc = process } = {}) {
  append(env, { step, ev: 'begin', at: now() });
  proc.once('exit', () => append(env, { step, ev: 'end', at: now() }));
}

function readMarks(env) {
  try {
    return fs.readFileSync(timingsFile(env), 'utf8').split('\n').filter(Boolean).flatMap(l => {
      try {
        const m = JSON.parse(l);
        return m && typeof m.step === 'string' && Number.isFinite(m.at) ? [m] : [];
      } catch { return []; }
    });
  } catch { return []; }
}

// Кроки за мітками в порядку старту. Проміжок між кінцем останнього кроку й
// початком finish — крок claude-code-action (його мітити нема як): `claude`.
function stepDurations(marks, finishAt) {
  const begins = new Map(), ends = new Map();
  for (const m of marks) {
    if (m.ev === 'begin' && !begins.has(m.step)) begins.set(m.step, m.at);
    if (m.ev === 'end') ends.set(m.step, m.at);
  }
  const steps = [...begins].sort((a, b) => a[1] - b[1]).flatMap(([name, at]) => {
    const end = ends.get(name) ?? (name === 'finish' ? finishAt : null);
    return end != null && end >= at ? [{ name, ms: end - at }] : [];
  });
  const finishBegin = begins.get('finish');
  const lastEnd = Math.max(...[...ends].filter(([n]) => n !== 'finish').map(([, at]) => at));
  if (finishBegin != null && Number.isFinite(lastEnd) && finishBegin - lastEnd >= 1000) {
    const i = steps.findIndex(s => s.name === 'finish');
    steps.splice(i < 0 ? steps.length : i, 0, { name: 'claude', ms: finishBegin - lastEnd });
  }
  return steps;
}

const tsOf = m => {
  const t = typeof m?.timestamp === 'string' ? Date.parse(m.timestamp) : Number(m?.timestamp);
  return Number.isFinite(t) && t > 0 ? t : null;
};
const contentOf = m => (Array.isArray(m?.message?.content) ? m.message.content : []);

// execution_file — масив SDK-повідомлень stream-json, де часу немає. Час є в
// стенограмі сесії Claude Code (~/.claude/projects/<cwd>/<session_id>.jsonl):
// беремо її, коли в повідомленнях міток часу немає.
function transcriptOf(messages, { home = os.homedir(), configDir } = {}) {
  const id = messages.find(m => typeof m?.session_id === 'string')?.session_id;
  if (!id || !/^[\w-]+$/.test(id)) return null;
  const root = path.join(configDir || path.join(home, '.claude'), 'projects');
  let dirs;
  try { dirs = fs.readdirSync(root); } catch { return null; }
  for (const d of dirs) {
    const file = path.join(root, d, `${id}.jsonl`);
    try {
      return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(l => {
        try { return [JSON.parse(l)]; } catch { return []; }
      });
    } catch { /* не цей каталог */ }
  }
  return null;
}

// Сума об'єднання інтервалів: паралельні виклики інструментів не рахуються двічі.
function unionMs(intervals) {
  const s = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0, cur = null;
  for (const [a, b] of s) {
    if (!cur || a > cur[1]) { if (cur) total += cur[1] - cur[0]; cur = [a, b]; } else cur[1] = Math.max(cur[1], b);
  }
  return cur ? total + cur[1] - cur[0] : total;
}

const isTestCommand = cmd => TEST_RE.test(String(cmd || ''));

// Розбір журналу: пари tool_use / tool_result за часом, тести, паузи моделі.
function parseSession(messages, { mask = s => s } = {}) {
  const result = [...messages].reverse().find(m => m?.type === 'result');
  const session = result ? {
    duration_ms: Number(result.duration_ms) || 0,
    duration_api_ms: Number(result.duration_api_ms) || 0,
    num_turns: Number(result.num_turns) || 0,
  } : null;

  const open = new Map();
  const calls = [];
  let prevTs = null, lastTool = null;
  const pauses = [];
  for (const m of messages) {
    const ts = tsOf(m);
    if (ts == null) continue;
    if (m.type === 'assistant') {
      // Відповідь моделі після довгої тиші — пауза (зависання API тощо).
      if (prevTs != null && ts - prevTs > PAUSE_MS) pauses.push({ ms: ts - prevTs, after: lastTool });
      for (const c of contentOf(m)) {
        if (c?.type === 'tool_use' && c.id) open.set(c.id, { at: ts, tool: String(c.name || ''), command: c.input?.command });
      }
    } else if (m.type === 'user') {
      for (const c of contentOf(m)) {
        const u = c?.type === 'tool_result' ? open.get(c.tool_use_id) : null;
        if (!u) continue;
        open.delete(c.tool_use_id);
        lastTool = u.tool;
        calls.push({ ...u, end: ts, test: u.tool === 'Bash' && isTestCommand(u.command) });
      }
    }
    prevTs = ts;
  }

  const tests = calls.filter(c => c.test);
  const top = [...calls].sort((a, b) => (b.end - b.at) - (a.end - a.at)).slice(0, TOP).map(c => ({
    tool: c.tool.slice(0, 40),
    command: c.tool === 'Bash' && c.command ? mask(String(c.command)).replace(/\s+/g, ' ').trim().slice(0, COMMAND_MAX) : null,
    ms: c.end - c.at,
    test: c.test,
  }));
  return {
    session,
    tools_ms: unionMs(calls.map(c => [c.at, c.end])),
    tests_ms: unionMs(tests.map(c => [c.at, c.end])),
    tests: tests.length,
    top,
    pauses: pauses.sort((a, b) => b.ms - a.ms).slice(0, MAX_PAUSES),
  };
}

// Усе разом для /finish. Будь-який збій чи порожньо — null: finish іде без таймінгів.
function collectTimings({ env, messages, mask, now = Date.now(), home, log = console }) {
  try {
    const steps = stepDurations(readMarks(env), now);
    const msgs = Array.isArray(messages) ? messages : [];
    const timed = msgs.some(m => tsOf(m) != null) ? msgs
      : [...(transcriptOf(msgs, { home, configDir: env.CLAUDE_CONFIG_DIR }) || []), ...msgs.filter(m => m?.type === 'result')];
    const parsed = parseSession(timed, { mask });
    // Нічого не виміряно (тести finish без раннера, merge без міток) — поля немає.
    if (!steps.length && !parsed.session && !parsed.top.length) return null;
    return { v: 1, steps, ...parsed };
  } catch (e) {
    log.log(`finish: таймінги не зібрано (${e.message})`);
    return null;
  }
}

module.exports = { track, readMarks, stepDurations, transcriptOf, parseSession, collectTimings, isTestCommand, unionMs, timingsFile, PAUSE_MS };
