// T261222-166f12 (pbaudit #73 묶음 B 5/6) — State 가 Recent 첫 줄보다 이르면, 첫 줄 글이 State 와 같아도 안내 한 줄
//
// 표본: State 'recorded 05:12' 인데 Recent 첫 줄은 그 뒤 실행(파일 안 고침 · 같은 결론 글) — 같은 글이라 안내가 빠졌다.
//   같은 시각(State 가 바로 그 행)이면 안내 없음. 설정은 state-behind-recent-fa8344 와 같다. HOME 격리(L-53).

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
const OLDER = 'manager 결론: 이전 큐 점검 — 변경 없음';
const T_STATE = '2026-12-22 05:12:00';

/** 본체 cwd · 역할 manager · State(05:12, 파일 고친 행) + 같은 글 행(tSame) + 더 이른 다른 글 행(05:00) */
function card(tSame: string | null): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-166f-')));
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
  ins.run(OLDER, '2026-12-22 05:00:00', cov, '[]');
  ins.run(WORKED, T_STATE, cov, '["docs/queue.md"]');
  if (tSame) ins.run(WORKED, tSame, cov, '[]');
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(WORKED, T_STATE);
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT', 'PASSBATON_TASK_KEY', 'PASSBATON_SCOPE', 'PASSBATON_TASK']) delete env[k];
  env.PASSBATON_TASK_ROLE = 'manager';
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

const lines = (out: string) => out.split(/\r?\n/);
const recentLines = (out: string) => lines(out).filter(l => /^- \[\d{4}-/.test(l));
const NOTE = '⚠ newer than State above';

describe.skipIf(!built)('T261222-166f12 같은 글 · 더 늦은 Recent 첫 줄 → State 뒤처짐 안내', () => {
  it('옛 State(05:12) · 같은 글 새 Recent(05:40): 첫 줄 아래 안내(State 시각 포함)', () => {
    const out = card('2026-12-22 05:40:00');
    const recent = recentLines(out);
    expect(recent[0]).toMatch(/^- \[2026-12-22 05:40\] /);
    expect(recent[0]).toContain(WORKED);
    // The State block already reports the newer no-change session (stateHasNewerNote), so the per-row note is not repeated.
    expect(out).toContain('⚠ **Newer sessions exist** — newest Recent record 2026-12-22 05:40 (DB time) is later than this State');
    expect(out.split(NOTE).length - 1).toBe(0);
  });

  it('같은 시각(State 가 Recent 첫 줄 그 행): 안내 없음', () => {
    const out = card(null);
    const recent = recentLines(out);
    expect(recent[0]).toMatch(/^- \[2026-12-22 05:12\] /);
    expect(recent[0]).toContain(WORKED);
    expect(out).not.toContain(NOTE);
  });
});
