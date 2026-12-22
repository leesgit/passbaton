// T261222-8e80f6 (#85 V2 0/11) — 작업트리 cwd 는 어느 경로(범위·역할·기본)로 골랐든 같은 작업트리 기록을 State·Recent 첫 줄로
//
// 계약: ① 작업트리 cwd · 같은 작업트리 기록 있음 → State·Recent 첫 줄 = 그 기록(범위 경로가 다른 작업트리 행을 골라도)
//       ② 작업트리 cwd · 같은 작업트리 기록 없음 → 「이 작업트리 기록 없음 · 프로젝트 최근 기록(다른 작업트리 <id>)」 으로 낮춤
//       ③ 작업트리 아님(본체 cwd) → 기존과 같음(낮춤 문구 없음)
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

/** ws/apps/game = 본체(.git 디렉터리) · ws/apps/game/.wt/feature-x = 사람 워크트리(.git 파일 · 작업 ID 꼴 아님) */
function workspace() {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-8e80f6-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git', 'worktrees', 'feature-x'), { recursive: true });
  const wt = path.join(proj, '.wt', 'feature-x');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(proj, '.git', 'worktrees', 'feature-x')}\n`);
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  return { ws, proj, wt, home, dbPath: path.join(ws, '.claude', 'sessions.db') };
}

type Row = { work: string; at: string; checkout: string | null; scope?: string };
function seed(dbPath: string, rows: Row[]) {
  const db = new Database(dbPath);
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, 'unknown', ?, '[]', '["src/a.ts"]')`);
  for (const r of rows) ins.run(r.work, r.at, JSON.stringify({ source: 'turn_scoped', checkout: r.checkout, ...(r.scope ? { scope: r.scope } : {}) }));
  db.close();
}

function start(ws: string, home: string, cwd: string, extraEnv: Record<string, string> = {}): string {
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_TASK', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ROLE', 'PASSBATON_SCOPE', 'PASSBATON_HEADLESS', 'CLAUDE_CODE_ENTRYPOINT']) delete env[k];
  Object.assign(env, extraEnv);
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  expect(r.stderr ?? '').not.toMatch(/Error|SqliteError/);
  return r.stdout;
}
const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';
const recentFirst = (out: string) => {
  const ls = out.split(/\r?\n/);
  const i = ls.findIndex(l => l.includes('## Recent Sessions'));
  return i < 0 ? '' : ls.slice(i + 1).find(l => l.startsWith('- [')) ?? '';
};

const MINE = '작업트리 feature-x 기록 — 지도 렌더 캐시를 고쳤습니다';
const OTHER = '다른 작업트리 T2 기록 — 로그 회전 설정을 바꿨습니다 (범위 pbaudit)';
const DEMOTED = '이 작업트리 기록 없음 · 프로젝트 최근 기록(다른 작업트리 T2)';

describe.skipIf(!built)('T261222-8e80f6 작업트리 State·Recent 같은 작업트리 먼저', () => {
  it('① 같은 작업트리 기록 있음 → 범위 경로가 다른 작업트리 행을 골라도 State·Recent 첫 줄은 같은 작업트리 기록', () => {
    const { ws, wt, home, dbPath } = workspace();
    seed(dbPath, [
      { work: MINE, at: '2026-12-22 01:00:00', checkout: 'feature-x' },
      { work: OTHER, at: '2026-12-22 02:00:00', checkout: 'T2', scope: 'pbaudit' },
    ]);
    const out = start(ws, home, wt, { PASSBATON_SCOPE: 'pbaudit' });
    expect(stateLine(out)).toContain(MINE);
    expect(stateLine(out)).not.toContain(OTHER);
    expect(stateLine(out)).not.toContain('이 작업트리 기록 없음');
    // 기본 경로(신호 없음)도 같은 작업트리 행
    const plain = start(ws, home, wt);
    expect(stateLine(plain)).toContain(MINE);
    expect(recentFirst(plain)).toContain(MINE);
  });

  it('② 같은 작업트리 기록 없음 → State 라벨·Recent 머리를 「이 작업트리 기록 없음 · 프로젝트 최근 기록(다른 작업트리 T2)」 로 낮춤', () => {
    const { ws, wt, home, dbPath } = workspace();
    seed(dbPath, [{ work: OTHER, at: '2026-12-22 02:00:00', checkout: 'T2', scope: 'pbaudit' }]);
    const out = start(ws, home, wt, { PASSBATON_SCOPE: 'pbaudit' });
    expect(stateLine(out)).toContain(DEMOTED);
    expect(stateLine(out)).toContain(OTHER);
    expect(out).toContain(`_(${DEMOTED}`);
  });

  it('③ 작업트리 아님(본체 cwd) → 기존과 같음 — 낮춤 문구 없음', () => {
    const { ws, proj, home, dbPath } = workspace();
    seed(dbPath, [
      { work: MINE, at: '2026-12-22 01:00:00', checkout: 'feature-x' },
      { work: OTHER, at: '2026-12-22 02:00:00', checkout: 'T2', scope: 'pbaudit' },
    ]);
    const out = start(ws, home, proj, { PASSBATON_SCOPE: 'pbaudit' });
    expect(stateLine(out)).toContain(OTHER);
    expect(out).not.toContain('이 작업트리 기록 없음');
  });
});
