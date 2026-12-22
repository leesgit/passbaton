// T261222-095f26 (L-77 후보 · 표본 3df419ce) — State 줄 meta 에 고른 기록의 요청 첫 줄(record intent)
//   · 그 기록의 작업트리가 이미 meta 에 적혀 있으면 「recorded in .ops-wt\…」 꼬리표를 겹쳐 달지 않는다. HOME 격리(L-53).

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

const STATE = '지도 렌더 캐시를 고쳤습니다 — 타일 무효화 순서 수정';
const T0 = '2026-12-22 01:10:00';

/** 본체 cwd · State 행 하나(파일 변경 있음) */
function card(intent: string | null, writes: (ws: string) => string): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-095f-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, user_intent, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, 'unknown', ?, ?, ?, '["src/a.ts"]')`)
    .run(STATE, T0, intent, JSON.stringify({ source: 'turn_scoped' }), writes(ws));
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(STATE, T0);
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ID', 'PASSBATON_SCOPE', 'PASSBATON_TASK_ROLE']) delete env[k];
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';

describe.skipIf(!built)('T261222-095f26 State meta 에 기록의 요청 첫 줄 · 작업트리 불일치', () => {
  it('요청이 있는 기록 → meta 에 첫 줄만(record intent)', () => {
    const line = stateLine(card('지도 렌더 캐시 고쳐 줘\n둘째 줄은 싣지 않는다', () => '[]'));
    expect(line).toContain(STATE);
    expect(line).toContain('record intent: 지도 렌더 캐시 고쳐 줘');
    expect(line).not.toContain('둘째 줄');
  });

  it('요청 칸이 비면 꼬리표 없음', () => {
    expect(stateLine(card(null, () => '[]'))).not.toContain('record intent:');
  });

  it('다른 작업 사본(.ops-wt/<작업 ID>)에서 적힌 기록 → 그 작업트리 이름이 State 줄에 · 이미 적혀 있으면 겹쳐 달지 않는다', () => {
    const line = stateLine(card(null, ws => JSON.stringify([{ root: path.join(ws, '.ops-wt', 'T261222-32862e'), written: ['src/a.ts'] }])));
    expect(line).toContain('T261222-32862e');
    const tagged = line.includes('written in worktree T261222-32862e');
    expect(line.includes('recorded in .ops-wt\\T261222-32862e')).toBe(!tagged);
  });
});
