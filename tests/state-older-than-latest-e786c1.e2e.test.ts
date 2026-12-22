// T261222-e786c1 — State 시각 < 가장 새 적격 sessions 행 시각이면 State 줄 meta 끝에 `older than latest session (Nm)`
//
// 표본(pbaudit V2): State recorded 01:10 · Recent 첫 줄은 그 뒤 실행들(파일 변경 없는 세션은 State 를 덮지 않는다 — session-end 규칙 그대로).
//   t1 <= t0 이면 State 줄은 전과 바이트까지 같다. HOME 격리(L-53).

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
const IDLE = '다른 역할 세션 — 파일은 고치지 않고 결론만 적었습니다';
const T0 = '2026-12-22 01:10:00';
const PLAIN = `📍 **State**: ${STATE} _(via unknown · recorded 2026-12-22 01:10 UTC · origin unknown)_`;

/** 본체 cwd · State 행(t0 · 파일 변경 있음) + 증거 없는 행(t1) */
function card(t1: string): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-e786-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, 'unknown', ?, '[]', ?)`);
  ins.run(STATE, T0, JSON.stringify({ source: 'turn_scoped', checkout: null }), '["src/a.ts"]');
  ins.run(IDLE, t1, JSON.stringify({ source: 'turn_scoped', checkout: null }), '[]');
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(STATE, T0);
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT']) delete env[k];
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

// T261222-c71c9f: State meta elapsed part depends on the wall clock — drop it here (format is covered in db-age unit tests)
const stateLine = (out: string) => (out.split(/\r?\n/).find(l => l.includes('📍')) ?? '').replace(/ UTC · \d+[mhd] ago/g, ' UTC');

describe.skipIf(!built)('T261222-e786c1 State 가 가장 새 세션보다 낡음', () => {
  it('t1 > t0: State 줄 meta 끝에 older than latest session (Nm)', () => {
    const line = stateLine(card('2026-12-22 01:55:00'));
    expect(line).toContain(STATE);
    expect(line.endsWith(' · older than latest session (45m))_')).toBe(true);
  });

  it('t1 = t0: State 줄 그대로', () => {
    const out = card(T0);
    expect(stateLine(out)).toBe(PLAIN);
    expect(out).not.toContain('older than latest session');
  });

  it('t1 < t0: State 줄 그대로', () => {
    const out = card('2026-12-22 00:30:00');
    expect(stateLine(out)).toBe(PLAIN);
    expect(out).not.toContain('older than latest session');
  });
});
