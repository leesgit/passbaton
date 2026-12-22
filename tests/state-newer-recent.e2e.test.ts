// T261222-68bb92 — State 시각 < 가장 새 Recent 시각이면 State 아래 한 줄(L-74 24h 미만 재발)
//
// 표본(pbaudit #19): State 12-21 21:11 · Recent 첫 줄 12-22 · 경고 없음.
//   파일 변경 없는/다른 작업 두 경고가 다 빠지는 경우(예: 워크트리 cwd 에서 같은 체크아웃 행을 State 로 고름)에도
//   「이후 세션이 더 있었다」 를 적는다. 같은 시각이면 적지 않는다. 경고 없으면 State 블록은 전과 같다.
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

const MINE = '워크트리 T1 작업 — 지도 렌더 캐시를 고쳤습니다';
const OTHER = '다른 워크트리 T2 작업 — 로그 회전 설정을 바꿨습니다';
const NOTE = '**Newer sessions exist**';

type Row = { work: string; at: string; checkout: string };

/** ws/apps/game = 본체 · ws/apps/game/.ops-wt/T1 = 워크트리 — 워크트리 cwd 로 카드를 읽는다 */
function card(rows: Row[], active: { work: string; at: string }): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-68bb-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git', 'worktrees', 'T1'), { recursive: true });
  const wt = path.join(proj, '.ops-wt', 'T1');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(proj, '.git', 'worktrees', 'T1')}\n`);
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, 'unknown', ?, '[]', '["src/a.ts"]')`);
  for (const r of rows) ins.run(r.work, r.at, JSON.stringify({ source: 'turn_scoped', checkout: r.checkout }));
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(active.work, active.at);
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT']) delete env[k];
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: wt, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

/** 📍 줄과 그 뒤 빈 줄 전까지 = State 블록 */
function stateBlock(out: string): string[] {
  const ls = out.split(/\r?\n/);
  const i = ls.findIndex(l => l.includes('📍'));
  if (i < 0) return [];
  const end = ls.findIndex((l, j) => j > i && l.trim() === '');
  return ls.slice(i, end < 0 ? undefined : end);
}

describe.skipIf(!built)('T261222-68bb92 State 보다 새 Recent 기록', () => {
  it('경고 있음: 같은 체크아웃 State(01:00) 뒤에 다른 체크아웃 기록(02:00) — 한 줄', () => {
    const out = card([
      { work: MINE, at: '2026-12-22 01:00:00', checkout: 'T1' },
      { work: OTHER, at: '2026-12-22 02:00:00', checkout: 'T2' },
    ], { work: OTHER, at: '2026-12-22 02:00:00' });
    const s = stateBlock(out);
    expect(s[0]).toContain(MINE);
    const notes = s.filter(l => l.includes(NOTE));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('2026-12-22 02:00');
  });

  it('경고 없음: 뒤 기록이 없으면 State 블록은 📍 한 줄뿐', () => {
    const out = card([{ work: MINE, at: '2026-12-22 01:00:00', checkout: 'T1' }], { work: MINE, at: '2026-12-22 01:00:00' });
    const s = stateBlock(out);
    expect(s[0]).toContain(MINE);
    expect(out).not.toContain(NOTE);
    expect(s).toHaveLength(1);
  });

  it('같은 시각: 다른 기록이 State 와 같은 시각이면 경고 없음', () => {
    const out = card([
      { work: MINE, at: '2026-12-22 01:00:00', checkout: 'T1' },
      { work: OTHER, at: '2026-12-22 01:00:00', checkout: 'T2' },
    ], { work: OTHER, at: '2026-12-22 01:00:00' });
    const s = stateBlock(out);
    expect(s[0]).toContain(MINE);
    expect(out).not.toContain(NOTE);
    expect(s).toHaveLength(1);
  });
});
