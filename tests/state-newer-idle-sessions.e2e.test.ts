// T261222-f65633 — State 가 Recent 첫 줄보다 오래된 이유(파일 변경 없는 뒤 세션 수)를 State 아래 한 줄로 적는다
//
// 표본(pbaudit #14): State 는 파일을 고친 마지막 세션의 것이고, 그 뒤 파일을 안 고친 자동 세션(manager·pbaudit·qa)이
//   연달아 돌아 Recent 첫 줄이 State 보다 약 11 시간 새로웠다 — 24 시간 안쪽이라 Stale 경고도 없었다.
// 계약: State 시각보다 새 sessions 행 중 파일 변경 없는 것(loop 제외 · Recent 와 같은 글 거름)이 있으면
//   `newer sessions without file changes: N` 한 줄. 없으면 그 줄 없음.
// HOME 격리(L-53).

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

const STATE = '공유 미리보기 이미지를 새로 만들어 붙였습니다.';
const NOTE = 'newer sessions without file changes:';
const OTHER = "May be another task's record";

type Row = { work: string; ts: string; origin: string; idle: boolean };

/** 파일을 고친 State 행(21:11) + 주어진 뒤 행들로 카드를 읽는다 */
function card(later: Row[], extraEnv: Record<string, string> = {}): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-f656-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, ?, '{"source":"turn_scoped"}', '[]', ?)`);
  ins.run(STATE, '2026-12-21 21:11:00', 'unknown', '["src/og.tsx"]');
  for (const r of later) ins.run(r.work, r.ts, r.origin, r.idle ? '[]' : '["src/x.ts"]');
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, '2026-12-21 21:11:00')").run(STATE);
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT']) delete env[k];
  Object.assign(env, extraEnv);
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

describe.skipIf(!built)('T261222-f65633 State 뒤의 파일 변경 없는 세션 수', () => {
  it('뒤 세션 없음: 표시 없음', () => {
    const out = card([]);
    expect(out).toContain(STATE);
    expect(out).not.toContain(NOTE);
  });

  it('뒤에 파일 변경 없는 세션 2개: N=2 가 State 바로 아래에', () => {
    const out = card([
      { work: 'pbaudit #13 표본 6건을 검토했습니다.', ts: '2026-12-22 08:00:00', origin: 'unknown', idle: true },
      { work: 'manager 가 다음 작업 3건을 골랐습니다.', ts: '2026-12-22 08:30:00', origin: 'unknown', idle: true },
    ]);
    expect(out).toContain(`${NOTE} 2`);
    const stateLine = out.split('\n').findIndex(l => l.includes(STATE));
    expect(out.split('\n')[stateLine + 1]).toContain(`${NOTE} 2`);
  });

  it('loop 행·State 보다 오래된 행은 세지 않는다', () => {
    const out = card([
      { work: 'loop 가 같은 점검을 또 돌렸습니다(변경 없음).', ts: '2026-12-22 09:00:00', origin: 'loop', idle: true },
      { work: 'State 보다 오래된 점검 기록입니다(변경 없음).', ts: '2026-12-21 20:00:00', origin: 'unknown', idle: true },
      { work: 'qa 가 화면 3개를 확인했습니다(변경 없음).', ts: '2026-12-22 09:30:00', origin: 'unknown', idle: true },
    ]);
    expect(out).toContain(`${NOTE} 1`);
    expect(out).not.toContain(`${NOTE} 2`);
  });

  it('loop 행만 있으면 표시 없음', () => {
    const out = card([{ work: 'loop 가 같은 점검을 또 돌렸습니다(변경 없음).', ts: '2026-12-22 09:00:00', origin: 'loop', idle: true }]);
    expect(out).toContain(STATE);
    expect(out).not.toContain(NOTE);
    expect(out).not.toContain(OTHER);
  });

  // T261222-e67f07 (L-74 재발): 표본 State=12-21 21:11 · Recent 첫 줄=12-22 인데 뒤 행이 파일을 고친 행이라 위 한 줄이 안 떴다
  it('뒤에 파일을 고친 세션이 있는데 State 가 그대로면: 다른 작업 기록일 수 있다고 적는다', () => {
    const out = card([{ work: '다른 작업이 설정 화면을 고쳤습니다.', ts: '2026-12-22 10:00:00', origin: 'unknown', idle: false }]);
    expect(out).toContain(STATE);
    expect(out).toContain(OTHER);
    expect(out).toContain('newest 2026-12-22 10:00');
    expect(out).not.toContain(NOTE);
  });

  it('뒤 행이 파일 변경 없는 것뿐이면 다른 작업 경고는 없다', () => {
    const out = card([{ work: 'pbaudit #13 표본 6건을 검토했습니다.', ts: '2026-12-22 08:00:00', origin: 'unknown', idle: true }]);
    expect(out).toContain(`${NOTE} 1`);
    expect(out).not.toContain(OTHER);
  });
});

// T261222-32862e (pbaudit #87 루트 manager 12/14): 경고 줄은 State 줄 밖이라 첫 답이 State 를 최신으로 옮겼다 —
//   같은 수를 State 줄 meta(괄호 안)에도 적는다. 뒤 행 없으면 없음 · loop 카드는 기존 그대로.
const TAG = 'without file changes did not update this State';
const IDLE3: Row[] = [
  { work: 'manager 가 다음 작업 3건을 골랐습니다(변경 없음).', ts: '2026-12-22 06:40:00', origin: 'unknown', idle: true },
  { work: 'pbaudit #87 표본 14건을 채점했습니다(변경 없음).', ts: '2026-12-22 06:42:00', origin: 'unknown', idle: true },
  { work: 'manager 가 작업 2건을 더 골랐습니다(변경 없음).', ts: '2026-12-22 06:45:00', origin: 'unknown', idle: true },
];
const stateLineOf = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';

describe.skipIf(!built)('T261222-32862e State 줄 meta 의 파일 변경 없는 뒤 세션 수', () => {
  it('파일 안 고친 세션 3개 뒤: State 줄 meta 에 3 · older 꼬리표는 그대로 맨 끝', () => {
    const line = stateLineOf(card(IDLE3));
    expect(line).toContain(STATE);
    expect(line).toContain(`· 3 newer sessions ${TAG} · older than latest session (`);
    expect(line.endsWith('m))_')).toBe(true);
  });

  it('1개면 단수', () => {
    expect(stateLineOf(card(IDLE3.slice(0, 1)))).toContain(`· 1 newer session ${TAG} · `);
  });

  it('새 행 없음: 표시 없음', () => {
    expect(card([])).not.toContain(TAG);
  });

  it('같은 글의 뒤 행(같은 Stop 중복)만 있으면 표시 없음', () => {
    expect(card([{ work: STATE, ts: '2026-12-22 06:40:00', origin: 'unknown', idle: true }])).not.toContain(TAG);
  });

  it('loop 카드(PASSBATON_ROLE=loop)는 기존 그대로 — meta 꼬리표 없음', () => {
    const out = card(IDLE3, { PASSBATON_ROLE: 'loop' });
    expect(out).toContain(STATE);
    expect(out).not.toContain(TAG);
  });
});
