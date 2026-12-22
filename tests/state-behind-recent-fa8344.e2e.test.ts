// T261222-fa8344 (채점 #62 manager 9/10) — Recent 줄에 DB 시각 HH:MM · State 가 Recent 첫 줄보다 이르면 첫 줄 아래 한 줄 안내
//
// 표본: manager 역할 State 는 파일을 고친 03:13 행에 멈춰 있고(파일 안 고친 턴은 State 를 덮지 않는다 — session-end 규칙 그대로)
//   Recent 첫 줄은 그 뒤 manager 실행 결론. Recent 가 날짜만 적어 State(시각까지)가 더 새 기록처럼 읽혔다. HOME 격리(L-53).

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

const WORKED = 'manager 결론: 큐 정리 규칙 문서를 고쳤습니다 — 중복 작업 병합';
const IDLE = 'manager 결론: 새 작업 없음 — 기존 큐 두 건의 결과를 기다립니다';
const T_WORKED = '2026-12-22 03:13:00';

/** 본체 cwd · 역할 manager · 파일 고친 행(03:13) + 파일 안 고친 행(tIdle) */
function card(tIdle: string): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-fa83-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, user_intent, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, '# 역할: manager', ?, '[]', ?)`);
  const cov = JSON.stringify({ source: 'turn_scoped', checkout: null });
  ins.run(WORKED, T_WORKED, cov, '["docs/queue.md"]');
  ins.run(IDLE, tIdle, cov, '[]');
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(WORKED, T_WORKED);
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT', 'PASSBATON_TASK_KEY', 'PASSBATON_SCOPE']) delete env[k];
  env.PASSBATON_TASK_ROLE = 'manager';
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

const lines = (out: string) => out.split(/\r?\n/);
const stateLine = (out: string) => lines(out).find(l => l.includes('📍')) ?? '';
const recentLines = (out: string) => lines(out).filter(l => /^- \[\d{4}-/.test(l));
const NOTE = '⚠ newer than State above';

describe.skipIf(!built)('T261222-fa8344 Recent 시각 · State 뒤처짐 안내', () => {
  it('State(03:13) < Recent 첫 줄(03:40): 첫 줄에 HH:MM · 바로 아래 한 줄 안내(State 시각 포함)', () => {
    const out = card('2026-12-22 03:40:00');
    expect(stateLine(out)).toContain(WORKED);
    const recent = recentLines(out);
    expect(recent[0]).toMatch(/^- \[2026-12-22 03:40\] /);
    expect(recent[0]).toContain(IDLE);
    expect(recent.find(l => l.includes(WORKED))).toMatch(/^- \[2026-12-22 03:13\] /);
    const all = lines(out);
    const next = all[all.indexOf(recent[0]) + 1];
    expect(next).toBe(`  ${NOTE} (State recorded 2026-12-22 03:13 DB time) — later turns did not overwrite State; this line is the latest record.`);
    expect(out.split(NOTE).length - 1).toBe(1);
  });

  it('State 가 가장 새 기록(파일 안 고친 행이 더 이름): 안내 없음 · 시각은 그대로', () => {
    const out = card('2026-12-22 03:00:00');
    expect(stateLine(out)).toContain(WORKED);
    const recent = recentLines(out);
    expect(recent[0]).toMatch(/^- \[2026-12-22 03:13\] /);
    expect(recent[1]).toMatch(/^- \[2026-12-22 03:00\] /);
    expect(out).not.toContain(NOTE);
  });
});
