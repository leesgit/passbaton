// T261222-be9249 (채점 #69) — 실제 표본 조건 재현: 🔴 사람 Directive 10/12 · 다른 작업 State 12/12 · State 04:49 고정 10/12
//
// 표본 DB: 이 작업(T261222-aaaaaa)의 수정 턴 04:49 + 뒤의 보고 턴 05:02(파일 변경 없음) · 다른 작업 사본 행 05:10(active_context) ·
//   24 시간 안의 사람 🔴 지시. 세 실행 조건:
//   A. 본체 cwd + PASSBATON_TASK          → Directives 0 · State = 05:02 · 다른 작업 결론 없음
//   B. .ops-wt/<작업 ID> cwd · claude -p  → 같음(환경변수 없음 · 실행기 계약)
//   C. 본체 cwd · 환경변수 없음 · ops.db 의 tasks.session_id 로만 판별 → 같음
//   D. 사람 세션(본체 cwd · 신호 없음 · ops.db 에 없는 세션) → Directive 그대로(기존 동작)
//   HOME 격리(L-53).

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { migrateSchema } from '../src/db/migrate.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SESSION_START = path.resolve(here, '../dist/hooks/session-start.js');
const built = fs.existsSync(SESSION_START);
if (process.env.CI && !built) throw new Error('dist/ missing — run `npm run build` before the e2e tests');

const roots: string[] = [];
afterEach(() => {
  while (roots.length) {
    try { fs.rmSync(roots.pop()!, { recursive: true, force: true }); } catch { /* noop */ }
  }
});

const TASK = 'T261222-aaaaaa';
const OTHER_TASK = 'T261222-bbbbbb';
const SESSION = '11111111-2222-3333-4444-555555555555';
const EARLY = 'developer 수정: 31게임 점수 계산 함수를 고쳤습니다';
const LATEST = 'developer 보고: 수정한 점수 계산을 다시 읽고 확인했습니다';
const OTHER = 'manager 결론: 채점은 끝났고 새 작업은 만들지 않습니다';
const DIRECTIVE = '31게임 서버에 배포할 때는 먼저 백업을 만든다';

type Run = 'main+env' | 'worktree' | 'main+ops-session' | 'human';

function card(run: Run): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-be92-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git', 'worktrees', TASK), { recursive: true });
  const wt = path.join(proj, '.ops-wt', TASK);
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(proj, '.git', 'worktrees', TASK)}\n`);
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);

  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, ?, '[]', ?)`);
  ins.run(EARLY, '2026-12-22 04:49:00', JSON.stringify({ source: 'turn_scoped', checkout: TASK, taskId: TASK }), '["src/score.ts"]');
  ins.run(LATEST, '2026-12-22 05:02:00', JSON.stringify({ source: 'turn_scoped', checkout: TASK, taskId: TASK }), '[]');
  ins.run(OTHER, '2026-12-22 05:10:00', JSON.stringify({ source: 'turn_scoped', checkout: OTHER_TASK }), '["src/a.ts"]');
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(OTHER, '2026-12-22 05:10:00');
  db.prepare("INSERT INTO user_directives (project, directive, priority, created_at) VALUES ('game', ?, 'high', datetime('now'))").run(DIRECTIVE);
  db.close();

  // ops-hub 실행기의 ops.db — C 만 이 세션을 작업으로 적는다
  const opsData = path.join(ws, 'ops-data');
  fs.mkdirSync(opsData);
  const ops = new Database(path.join(opsData, 'ops.db'));
  ops.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, session_id TEXT)');
  if (run === 'main+ops-session') ops.prepare('INSERT INTO tasks (id, session_id) VALUES (?, ?)').run(TASK, SESSION);
  ops.close();

  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home, OPS_DATA: opsData };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT',
    'PASSBATON_TASK', 'PASSBATON_TASK_KEY', 'PASSBATON_SCOPE', 'PASSBATON_TASK_ROLE']) delete env[k];
  if (run === 'main+env') env.PASSBATON_TASK = TASK;
  if (run === 'worktree') env.CLAUDE_CODE_ENTRYPOINT = 'sdk-cli'; // 실행기는 `claude -p` 로 돈다
  const cwd = run === 'worktree' ? wt : proj;
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd, session_id: SESSION, source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';
const recentLines = (out: string) => out.split(/\r?\n/).filter(l => /^- \[\d{4}-/.test(l));

describe.skipIf(!built)('T261222-be9249 채점 #69 표본 재현', () => {
  for (const run of ['main+env', 'worktree', 'main+ops-session'] as const) {
    it(`${run}: 사람 Directives 0 · State = 같은 작업 최신 행 · Recent 는 같은 작업만`, () => {
      const out = card(run);
      expect(out, run).not.toContain(DIRECTIVE);
      expect(out, run).not.toContain('## Directives');
      const line = stateLine(out);
      expect(line, run).toContain(LATEST);
      expect(line, run).toContain(`same task ID (${TASK})`);
      expect(line, run).not.toContain(EARLY);
      expect(out, run).not.toContain(OTHER);
      const recent = recentLines(out);
      expect(recent.some(l => l.includes(OTHER)), run).toBe(false);
      expect(out, run).toContain('다른 자동 작업 1건(표시 안 함)');
    });
  }

  it('사람 세션: Directive 그대로 · 작업 ID 한정 없음(기존 동작)', () => {
    const out = card('human');
    expect(out).toContain(DIRECTIVE);
    expect(stateLine(out)).not.toContain('same task ID');
    expect(out).not.toContain('표시 안 함');
  });
});
