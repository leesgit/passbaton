// T261222-f85207 (pbaudit #74 · V2 10/10) — 범위·역할로 고른 State 뒤에 같은 그룹의 파일 변경 없는 세션이 있으면 경고
//
// 표본: 10 카드 State 모두 05:12 · 세션 시작 05:17~05:23. 읽기만 한 같은 범위 세션은 State 를 덮지 않는데(session-end 의도),
//   범위·역할 State 는 newer 계산을 통째로 건너뛰어 경고 없이 「마지막 상태」 로 보였다.
// 계약: 같은 그룹의 더 새 파일 변경 없는 행 N개 → `newer sessions without file changes: N` · 다른 그룹 행은 세지 않는다 ·
//   뒤에 파일을 고친 같은 그룹 행이 있으면 그 행이 State 가 되고 경고 없음. HOME 격리(L-53).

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

const STATE = 'pbaudit 채점 기준표를 고쳐 V2 판정을 다시 적었습니다.';
const NOTE = 'newer sessions without file changes:';

type Row = { work: string; ts: string; scope: string; idle: boolean };

/** 본체 cwd · loop · 범위 pbaudit 의 파일을 고친 State 행(05:12) + 주어진 뒤 행들 */
function card(later: Row[]): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-f852-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, 'loop', ?, '[]', ?)`);
  const cov = (scope: string) => JSON.stringify({ source: 'turn_scoped', checkout: null, scope });
  ins.run(STATE, '2026-12-22 05:12:00', cov('pbaudit'), '["src/rubric.ts"]');
  for (const r of later) ins.run(r.work, r.ts, cov(r.scope), r.idle ? '[]' : '["src/x.ts"]');
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, '2026-12-22 05:12:00')").run(STATE);
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home, PASSBATON_ROLE: 'loop', PASSBATON_SCOPE: 'pbaudit' };
  for (const k of ['PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT', 'PASSBATON_TASK', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ROLE']) delete env[k];
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';

describe.skipIf(!built)('T261222-f85207 범위 State 뒤의 같은 범위 파일 변경 없는 세션 수', () => {
  it('뒤 세션 없음: 표시 없음', () => {
    const out = card([]);
    expect(stateLine(out)).toContain(STATE);
    expect(out).not.toContain(NOTE);
  });

  it('쓰기 없는 같은 범위 세션 2개 뒤: N=2 경고 · 다른 범위 행은 세지 않는다', () => {
    const out = card([
      { work: 'pbaudit #74 표본 10건을 읽고 판정만 적었습니다.', ts: '2026-12-22 05:17:00', scope: 'pbaudit', idle: true },
      { work: 'pbaudit #75 표본 6건을 읽고 판정만 적었습니다.', ts: '2026-12-22 05:23:00', scope: 'pbaudit', idle: true },
      { work: 'manager 가 다음 작업 2건을 골랐습니다(변경 없음).', ts: '2026-12-22 05:20:00', scope: 'manager', idle: true },
    ]);
    expect(stateLine(out)).toContain(STATE);
    expect(out).toContain(`${NOTE} 2`);
    expect(out).not.toContain(`${NOTE} 3`);
  });

  it('쓰기 있는 같은 범위 세션 뒤: 그 행이 State · 경고 없음', () => {
    const WROTE = 'pbaudit 표본 추출 스크립트를 고쳤습니다.';
    const out = card([
      { work: 'pbaudit #74 표본 10건을 읽고 판정만 적었습니다.', ts: '2026-12-22 05:17:00', scope: 'pbaudit', idle: true },
      { work: WROTE, ts: '2026-12-22 05:23:00', scope: 'pbaudit', idle: false },
    ]);
    expect(stateLine(out)).toContain(WROTE);
    expect(out).not.toContain(NOTE);
    expect(out).not.toContain('older than latest session');
  });

  // T261222-d8e130: 범위 State 도 같은 범위의 더 새 행(Recent 첫 줄)과 견줘 State 줄 끝에 낡음 꼬리표 · 다른 범위 행은 견주지 않는다
  it('같은 범위의 더 새 행: State 줄 끝에 older than latest session (같은 범위 최신 기준)', () => {
    const out = card([
      { work: 'pbaudit #74 표본 10건을 읽고 판정만 적었습니다.', ts: '2026-12-22 05:17:00', scope: 'pbaudit', idle: true },
      { work: 'pbaudit #75 표본 6건을 읽고 판정만 적었습니다.', ts: '2026-12-22 05:23:00', scope: 'pbaudit', idle: true },
      { work: 'manager 가 다음 작업 2건을 골랐습니다(변경 없음).', ts: '2026-12-22 05:40:00', scope: 'manager', idle: true },
    ]);
    expect(stateLine(out).endsWith(' · older than latest session (11m))_')).toBe(true);
  });

  it('다른 범위 행만 더 새: 낡음 꼬리표 없음', () => {
    const out = card([
      { work: 'manager 가 다음 작업 2건을 골랐습니다(변경 없음).', ts: '2026-12-22 05:40:00', scope: 'manager', idle: true },
    ]);
    expect(out).not.toContain('older than latest session');
  });
});
