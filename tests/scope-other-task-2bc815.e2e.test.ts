// T261222-2bc815 (L-74 재발 · 3/14) — 같은 범위(PASSBATON_SCOPE)·같은 역할(PASSBATON_TASK_ROLE)로 고른 State 라도
//   다른 작업 사본(.ops-wt/<다른 작업 ID>)에서 적혔으면 「다른 자동 작업 기록」 라벨·꼬리표. 본체에서 적힌 행은 기존 그대로. HOME 격리(L-53).
// 변이: session-start 의 otherTaskFrom 판정을 빼면 「Record from another automated task」 기대가 RED.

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

const WORK = '자동 작업 사본에서 적힌 결론입니다 — 카드 꼬리표 정리';
const INTENT = '# 역할: developer\n- 작업 ID: T261222-aaaaaa';

/** 본체 cwd · loop 출처 · 범위 pbaudit 행 하나(checkout = 작업 사본 이름 또는 본체 null) */
function card(checkout: string | null, env: Record<string, string>): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-2bc8-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, user_intent, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, '2026-12-22 01:00:00', 'unknown', ?, ?, '[]', '["src/a.ts"]')`)
    .run(WORK, INTENT, JSON.stringify({ source: 'turn_scoped', checkout, scope: 'pbaudit' }));
  db.close();
  const e: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home, PASSBATON_ROLE: 'loop' };
  for (const k of ['PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ROLE', 'PASSBATON_SCOPE']) delete e[k];
  Object.assign(e, env);
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env: e });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';

describe.skipIf(!built)('T261222-2bc815 같은 범위·역할 State 가 다른 작업 사본 것이면 꼬리표', () => {
  it('범위: 다른 작업 사본 행 → 「Record from another automated task」 라벨 + meta 꼬리표', () => {
    const line = stateLine(card('T261222-aaaaaa', { PASSBATON_SCOPE: 'pbaudit' }));
    expect(line).toContain(WORK);
    expect(line).toContain('Record from another automated task (task T261222-aaaaaa · same scope pbaudit)');
    expect(line).toContain("⚠ another automated task's record — written in worktree T261222-aaaaaa (other task)");
    expect(line).not.toContain('Earlier state of scope');
  });

  it('역할: 다른 작업 사본 행 → 같은 라벨(same role)', () => {
    const line = stateLine(card('T261222-aaaaaa', { PASSBATON_TASK_ROLE: 'developer' }));
    expect(line).toContain(WORK);
    expect(line).toContain('Record from another automated task (task T261222-aaaaaa · same role developer)');
    expect(line).not.toContain('Earlier state of role');
  });

  it('본체에서 적힌 행 → 기존 라벨 그대로 · 꼬리표 없음', () => {
    const line = stateLine(card(null, { PASSBATON_SCOPE: 'pbaudit' }));
    expect(line).toContain('Earlier state of scope pbaudit');
    expect(line).not.toContain("another automated task's record");
  });
});
