// T261222-974cf8 (#70 V2 7/7 · V4 5/5 루트 · L-74/L-76 재발) — PASSBATON_TASK 가 있을 때 카드 계약을 한 표본에서 고정
//
// 계약(같은 저장소·같은 본체 cwd · 환경변수만 다름):
//   작업 ID 있음 = State·Recent 는 그 작업 기록만 · 다른 작업 결론 없음 · 「다른 자동 작업 N건(표시 안 함)」 · Directives 절·🔴 없음
//   작업 ID 없음 = 기존 카드 — Directives 🔴 그대로 · State = active_context(다른 작업 라벨) · 건수 줄 없음
//   기존 시험(7b332d·aa1c1e)은 한정과 Directives 를 따로 본다 — 여기서는 한 카드에서 함께 본다. HOME 격리(L-53).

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
const MINE = 'developer 수정: 카드 Recent 한정 조건을 고쳤습니다';
const MINE_EARLY = 'developer 조사: Recent 첫 줄이 다른 작업 결론인 원인을 찾았습니다';
const OTHER = 'manager 결론: 이번 채점은 끝났고 새 작업은 없습니다';
const DIRECTIVE = '운영 서버 설정 파일은 손대기 전에 사본을 남긴다';

/** 본체 cwd · 이 작업(taskId 칸 00:30 · 작업 사본 체크아웃 01:00) + 다른 작업(01:30 · active_context) + 사람 🔴 지시 */
function card(taskId: string | undefined): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-974c-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, ?, '[]', '["src/a.ts"]')`);
  ins.run(MINE_EARLY, '2026-12-22 00:30:00', JSON.stringify({ source: 'turn_scoped', checkout: null, taskId: TASK }));
  ins.run(MINE, '2026-12-22 01:00:00', JSON.stringify({ source: 'turn_scoped', checkout: TASK }));
  ins.run(OTHER, '2026-12-22 01:30:00', JSON.stringify({ source: 'turn_scoped', checkout: 'T261222-bbbbbb' }));
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(OTHER, '2026-12-22 01:30:00');
  db.prepare("INSERT INTO user_directives (project, directive, priority, created_at) VALUES ('game', ?, 'high', datetime('now'))").run(DIRECTIVE);
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT',
    'PASSBATON_TASK', 'PASSBATON_TASK_KEY', 'PASSBATON_SCOPE', 'PASSBATON_TASK_ROLE']) delete env[k];
  if (taskId !== undefined) env.PASSBATON_TASK = taskId;
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';
const recentLines = (out: string) => out.split(/\r?\n/).filter(l => /^- \[\d{4}-/.test(l));

describe.skipIf(!built)('T261222-974cf8 PASSBATON_TASK 카드 계약', () => {
  it('작업 ID 있음: State·Recent = 그 작업 기록만 · 다른 작업 결론 없음 · Directives 없음', () => {
    const out = card(TASK);
    const line = stateLine(out);
    expect(line).toContain(MINE);
    expect(line).toContain(`same task ID (${TASK})`);
    const recent = recentLines(out);
    expect(recent.length).toBe(2);
    expect(recent[0]).toContain(MINE);
    expect(recent[1]).toContain(MINE_EARLY);
    expect(out).not.toContain(OTHER);
    expect(out).toContain('다른 자동 작업 1건(표시 안 함)');
    expect(out).not.toContain('## Directives');
    expect(out).not.toContain(DIRECTIVE);
    expect(out).not.toContain('🔴');
  });

  it('작업 ID 없음: 기존 카드 — Directives 그대로 · State = active_context · 건수 줄 없음', () => {
    const out = card(undefined);
    expect(out).toContain('## Directives');
    expect(out).toContain(DIRECTIVE);
    const line = stateLine(out);
    // main-cwd human card: worktree task records are excluded (7d4a4c3) — State is the newest main-checkout row
    expect(line).toContain(MINE_EARLY);
    expect(line).not.toContain(OTHER);
    expect(line).not.toContain('same task ID');
    expect(out).not.toContain('표시 안 함');
  });
});
