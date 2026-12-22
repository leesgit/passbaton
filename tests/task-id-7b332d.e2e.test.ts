// T261222-7b332d (L-74 재발 · #65 표본 8/8) — PASSBATON_TASK(작업 ID)가 있으면 State·Recent 를 같은 작업 ID 기록으로만 한정
//
// 표본: 자동 작업 카드의 State 가 다른 작업 ID 의 manager 답 · Recent 첫 줄이 다른 pbaudit 의 결론.
//   같은 작업 = taskId 칸 또는 작업 사본(.ops-wt/<작업 ID>) 체크아웃 행 · 다른 작업 = State none + 「다른 자동 작업 N건(표시 안 함)」 ·
//   환경변수 없음 = 기존 동작(active_context). HOME 격리(L-53).

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { migrateSchema } from '../src/db/migrate.js';
import { readTaskId, isAutomatedRun } from '../src/utils/run-origin.js';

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

const MINE = 'developer 수정: session-start 카드의 State 한정 조건을 고쳤습니다';
const MINE_EARLY = 'developer 조사: 카드 State 가 다른 작업 기록인 원인을 찾았습니다';
const OTHER = 'manager 결론: 채점은 끝났고 새 작업은 만들지 않습니다';

/** 본체 cwd · 출처 없음 · 이 작업(taskId 칸 00:30 · 작업 사본 체크아웃 01:00) + 다른 작업 사본 행(01:30 · active_context) */
function card(taskId: string | undefined, wt?: { name: string; signals: Record<string, string> }, extra?: (db: Database.Database) => void): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-7b33-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  // T261222-ea700c: 작업 사본 cwd(.ops-wt/<작업 ID> · .git 파일)
  const wtDir = wt ? path.join(proj, '.ops-wt', wt.name) : null;
  if (wt && wtDir) {
    fs.mkdirSync(path.join(proj, '.git', 'worktrees', wt.name), { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${path.join(proj, '.git', 'worktrees', wt.name)}\n`);
  }
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, ?, '[]', '["src/a.ts"]')`);
  ins.run(MINE_EARLY, '2026-12-22 00:30:00', JSON.stringify({ source: 'turn_scoped', checkout: null, taskId: 'T261222-aaaaaa' }));
  ins.run(MINE, '2026-12-22 01:00:00', JSON.stringify({ source: 'turn_scoped', checkout: 'T261222-aaaaaa' }));
  ins.run(OTHER, '2026-12-22 01:30:00', JSON.stringify({ source: 'turn_scoped', checkout: 'T261222-bbbbbb' }));
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(OTHER, '2026-12-22 01:30:00');
  extra?.(db);
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT',
    'PASSBATON_TASK', 'PASSBATON_TASK_KEY', 'PASSBATON_SCOPE', 'PASSBATON_TASK_ROLE']) delete env[k];
  if (taskId !== undefined) env.PASSBATON_TASK = taskId;
  if (wt) Object.assign(env, wt.signals);
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: wtDir ?? proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';
const recentLines = (out: string) => out.split(/\r?\n/).filter(l => /^- \[\d{4}-/.test(l));

describe('readTaskId', () => {
  it('미설정·빈 값·꼴이 틀린 값 = null · 앞뒤 공백만 허용', () => {
    expect(readTaskId({})).toBeNull();
    expect(readTaskId({ PASSBATON_TASK: '  ' })).toBeNull();
    expect(readTaskId({ PASSBATON_TASK: 'pbaudit' })).toBeNull();
    expect(readTaskId({ PASSBATON_TASK: 'T261222-7b332d:developer' })).toBeNull();
    expect(readTaskId({ PASSBATON_TASK: ' T261222-7b332d ' })).toBe('T261222-7b332d');
  });
  it('작업 ID 만 있어도 자동 작업이다(사람 Directives 생략 신호)', () => {
    expect(isAutomatedRun({ PASSBATON_TASK: 'T261222-7b332d' })).toBe(true);
    expect(isAutomatedRun({})).toBe(false);
  });
});

describe.skipIf(!built)('T261222-7b332d 작업 ID 로 State·Recent 한정', () => {
  it('같은 작업: State = 이 작업 행 · Recent 는 이 작업 행만 · 다른 작업은 한 줄 건수', () => {
    const out = card('T261222-aaaaaa');
    const line = stateLine(out);
    expect(line).toContain(MINE);
    expect(line).toContain('same task ID (T261222-aaaaaa)');
    expect(line).not.toContain(OTHER);
    const recent = recentLines(out);
    expect(recent.length).toBe(2);
    expect(recent[0]).toContain(MINE);
    expect(recent[1]).toContain(MINE_EARLY);
    expect(out).not.toContain(OTHER);
    expect(out).toContain('다른 자동 작업 1건(표시 안 함)');
  });

  it('다른 작업: State = none · Recent 줄 없음 · 「다른 자동 작업 3건(표시 안 함)」', () => {
    const out = card('T261222-cccccc');
    const line = stateLine(out);
    expect(line).toMatch(/: none\b/);
    expect(line).not.toContain(OTHER);
    expect(line).not.toContain(MINE);
    expect(recentLines(out)).toEqual([]);
    expect(out).not.toContain(OTHER);
    expect(out).not.toContain(MINE);
    expect(out).toContain('다른 자동 작업 3건(표시 안 함)');
  });

  it('환경변수 없음: 기존 동작(active_context) · 건수 줄 없음', () => {
    const out = card(undefined);
    // main-cwd human card: worktree task records are excluded (7d4a4c3) — State is the newest main-checkout row
    expect(stateLine(out)).toContain(MINE_EARLY);
    expect(stateLine(out)).toContain('newer worktree records excluded');
    expect(stateLine(out)).not.toContain(OTHER);
    expect(stateLine(out)).not.toContain('same task ID');
    expect(out).not.toContain('표시 안 함');
  });

  // T261222-ea700c (pbaudit #68 V2 10/10): 실행기가 PASSBATON_TASK 를 안 넘겨도 헤드리스·task 실행의 작업 사본 cwd 면 그 작업 ID 로 한정
  it('환경변수 없음 · 작업 사본 cwd + 헤드리스/task: State·Recent = 이 작업 기록만', () => {
    for (const signals of [{ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, { PASSBATON_ROLE: 'task' }]) {
      const out = card(undefined, { name: 'T261222-aaaaaa', signals });
      const tag = JSON.stringify(signals);
      expect(stateLine(out), tag).toContain(MINE);
      expect(stateLine(out), tag).toContain('same task ID (T261222-aaaaaa)');
      expect(out, tag).not.toContain(OTHER);
      expect(out, tag).toContain('다른 자동 작업 1건(표시 안 함)');
    }
  });

  // T261222-80fe73 (f66f4f5b · 974cf8 세션이 b6a886 State 를 받음): 헤드리스·task 신호가 없어도 작업 사본 cwd 면 같은 작업 기록만
  it('신호 없음 · 작업 사본 cwd: State·Recent = 이 작업 기록만', () => {
    const out = card(undefined, { name: 'T261222-aaaaaa', signals: {} });
    expect(stateLine(out)).toContain(MINE);
    expect(stateLine(out)).toContain('same task ID (T261222-aaaaaa)');
    expect(out).not.toContain(OTHER);
    expect(out).toContain('다른 자동 작업 1건(표시 안 함)');
  });

  it('신호 없음 · 다른 작업 사본 cwd: State = none · 다른 작업 결론 없음', () => {
    const out = card(undefined, { name: 'T261222-cccccc', signals: {} });
    expect(stateLine(out)).toMatch(/: none\b/);
    expect(stateLine(out)).toContain('no record of this task (T261222-cccccc)');
    expect(out).not.toContain(OTHER);
    expect(out).not.toContain(MINE);
  });

  it('칸은 이 작업이어도 파일 루트가 다른 작업 사본이면 State·Recent 에서 뺀다', () => {
    const LEAK = 'b6a886 결론: 다른 작업 사본의 파일 목록이 섞인 기록입니다';
    const out = card(undefined, { name: 'T261222-aaaaaa', signals: {} }, db => {
      db.prepare(`INSERT INTO sessions (project, last_work, timestamp, file_coverage, workspace_writes, modified_files)
        VALUES ('game', ?, '2026-12-22 02:00:00', ?, ?, '["src/b.ts"]')`)
        .run(LEAK, JSON.stringify({ source: 'turn_scoped', checkout: 'T261222-aaaaaa', taskId: 'T261222-aaaaaa' }),
          JSON.stringify([{ root: '/x/apps/game/.ops-wt/T261222-bbbbbb', written: ['src/b.ts'] }]));
    });
    expect(stateLine(out)).toContain(MINE);
    expect(out).not.toContain(LEAK);
  });

  // T261222-f1e809 (L-74 재발 · 14/14): f1e809 세션 카드가 677a75 결론을 State·Recent 로 받음 — 그 행은 checkout·taskId 칸 없이
  //   파일 루트만 Windows 경로 `…\.ops-wt\T261222-677a75` 였다. 칸 없는 행도 파일 루트로 다른 작업이면 빼고 State = none.
  const insRootOnly = (db: Database.Database, text: string, at: string, root: string) => {
    db.prepare(`INSERT INTO sessions (project, last_work, timestamp, file_coverage, workspace_writes, modified_files, user_intent)
      VALUES ('game', ?, ?, ?, ?, '["src/hooks/session-start.ts"]', '역할: developer')`)
      .run(text, at, JSON.stringify({ source: 'turn_scoped' }),
        JSON.stringify([{ root, written: ['src/hooks/session-start.ts'] }]));
  };
  const LEAK_WIN = '677a75 결론: Recent intent 줄이 작업 ID·제목 한 줄로 저장됩니다';

  it('신호 없음 · 작업 사본 cwd: 칸 없이 파일 루트(Windows 경로)만 다른 작업 사본인 최신 행 → State = none · Recent 에도 없음', () => {
    const out = card(undefined, { name: 'T261222-cccccc', signals: {} }, db => {
      insRootOnly(db, LEAK_WIN, '2026-12-22 05:38:00', 'C:\\Users\\u\\GitHub\\ws\\.ops-wt\\T261222-677a75');
    });
    expect(stateLine(out)).toMatch(/: none\b/);
    expect(stateLine(out)).toContain('no record of this task (T261222-cccccc)');
    expect(out).not.toContain(LEAK_WIN);
    expect(recentLines(out)).toEqual([]);
    expect(out).not.toContain(OTHER);
    expect(out).not.toContain(MINE);
  });

  it('신호 없음 · 작업 사본 cwd: 칸 없이 파일 루트만 이 작업 사본인 행은 이 작업 기록 · 다른 작업 사본 행은 뺀다', () => {
    const MINE_ROOT = 'f1e809 수정: 파일 루트로만 이 작업 사본임을 아는 기록입니다';
    const out = card(undefined, { name: 'T261222-aaaaaa', signals: {} }, db => {
      insRootOnly(db, MINE_ROOT, '2026-12-22 02:00:00', 'C:\\Users\\u\\GitHub\\ws\\.ops-wt\\T261222-aaaaaa');
      insRootOnly(db, LEAK_WIN, '2026-12-22 05:38:00', 'C:\\Users\\u\\GitHub\\ws\\.ops-wt\\T261222-677a75');
    });
    expect(stateLine(out)).toContain(MINE_ROOT);
    expect(stateLine(out)).toContain('same task ID (T261222-aaaaaa)');
    expect(out).not.toContain(LEAK_WIN);
    expect(out).not.toContain(OTHER);
    const recent = recentLines(out);
    expect(recent.some(l => l.includes(LEAK_WIN))).toBe(false);
  });

  it('환경변수 없음 · 다른 작업 사본 cwd + 헤드리스: State = none · 다른 작업 결론 없음', () => {
    const out = card(undefined, { name: 'T261222-cccccc', signals: { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' } });
    expect(stateLine(out)).toMatch(/: none\b/);
    expect(out).not.toContain(OTHER);
    expect(out).not.toContain(MINE);
  });
});
