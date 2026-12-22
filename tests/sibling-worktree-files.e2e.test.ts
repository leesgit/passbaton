// T261222-82718c — 형제 워크트리 자동 작업: 카드 files 줄에 남의 작업 경로(.ops-wt/<작업 ID>)가 표시 없이 실렸다
//
// 계약: ① 워크트리 T1 cwd 카드의 files 루트 줄이 다른 워크트리(T2)면 「other worktree T2」 표시 · 자기 루트는 표시 없음
//       ② 체크아웃 칸이 없는 행(옛 훅·MCP)도 파일 루트가 모두 .ops-wt/T2 면 Recent 에 [other checkout: worktree T2]
//       ③ 명시된 체크아웃 값은 루트 추정보다 앞선다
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

/** ws/apps/game = 본체 · ws/apps/game/.ops-wt/T1·T2 = 형제 워크트리 */
function workspace() {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-sib-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  const wts: Record<string, string> = {};
  for (const name of ['T1', 'T2']) {
    fs.mkdirSync(path.join(proj, '.git', 'worktrees', name), { recursive: true });
    const wt = path.join(proj, '.ops-wt', name);
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(proj, '.git', 'worktrees', name)}\n`);
    wts[name] = wt;
  }
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  return { ws, wts, home, dbPath: path.join(ws, '.claude', 'sessions.db') };
}

function seed(dbPath: string, rows: Array<{ work: string; at: string; checkout?: string | null; root: string }>) {
  const db = new Database(dbPath);
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, 'task', ?, ?, '[]')`);
  for (const r of rows) {
    const cov = r.checkout === undefined ? { source: 'turn_scoped' } : { source: 'turn_scoped', checkout: r.checkout };
    ins.run(r.work, r.at, JSON.stringify(cov), JSON.stringify([{ root: r.root, written: [path.join(r.root, 'src', 'a.ts')] }]));
  }
  db.close();
}

function start(ws: string, home: string, cwd: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home, PASSBATON_ROLE: 'task' };
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}
const recent = (out: string) => {
  const ls = out.split(/\r?\n/);
  const i = ls.findIndex(l => l.includes('## Recent Sessions'));
  return i < 0 ? [] : ls.slice(i + 1);
};

const OTHER = '다른 작업 T2 — 로그 회전 설정을 바꿨습니다';
const MINE = '이번 작업 T1 — 지도 캐시 조건을 정리했습니다';

describe.skipIf(!built)('T261222-82718c 형제 워크트리 files·Recent 표시', () => {
  it('① 최신 행이 다른 워크트리(T2)면: files 루트 줄에 other worktree 표시 · Recent 꼬리표', () => {
    const { ws, wts, home, dbPath } = workspace();
    seed(dbPath, [{ work: OTHER, at: '2026-12-22 02:00:00', checkout: 'T2', root: wts.T2 }]);
    const lines = recent(start(ws, home, wts.T1));
    const rootLine = lines.find(l => l.trim().startsWith(wts.T2));
    expect(rootLine).toContain('⚠ other worktree T2');
    expect(lines.find(l => l.includes(OTHER))).toContain('[other checkout: worktree T2]');
  });

  it('② 체크아웃 칸 없는 행도 루트가 .ops-wt/T2 면 [other checkout: worktree T2] · 자기 행이 먼저', () => {
    const { ws, wts, home, dbPath } = workspace();
    seed(dbPath, [
      { work: MINE, at: '2026-12-22 01:00:00', root: wts.T1 },
      { work: OTHER, at: '2026-12-22 02:00:00', root: wts.T2 },
    ]);
    const lines = recent(start(ws, home, wts.T1)).filter(l => l.startsWith('- ['));
    expect(lines[0]).toContain(MINE);
    expect(lines[0]).not.toContain('[other checkout');
    expect(lines[1]).toContain(OTHER);
    expect(lines[1]).toContain('[other checkout: worktree T2]');
  });

  it('③ 자기 워크트리 루트는 표시 없음', () => {
    const { ws, wts, home, dbPath } = workspace();
    seed(dbPath, [{ work: MINE, at: '2026-12-22 02:00:00', checkout: 'T1', root: wts.T1 }]);
    const out = recent(start(ws, home, wts.T1)).join('\n');
    expect(out).toContain(MINE);
    expect(out).not.toContain('other worktree');
    expect(out).not.toContain('[other checkout');
  });
});

// T261222-cfedb2: 루트 줄이 안 걸리는 꼴(본체 루트 아래 · 루트 없는 E 경로)도 경로 자체가 다른 .ops-wt/<작업 ID> 면 그 파일 줄에 표시
function seedRaw(dbPath: string, writes: unknown[], edited: string[]) {
  const db = new Database(dbPath);
  migrateSchema(db);
  db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, '2026-12-22 02:00:00', 'task', ?, ?, ?)`)
    .run(OTHER, JSON.stringify({ source: 'turn_scoped' }), JSON.stringify(writes), JSON.stringify(edited));
  db.close();
}
const fileLine = (lines: string[], name: string) => lines.find(l => l.includes(name) && /\[(E|M|E,M)\]/.test(l)) ?? '';

describe.skipIf(!built)('T261222-cfedb2 files 경로별 다른 작업 폴더 표시', () => {
  it('⑦ 다른 루트: 본체 루트 아래 .ops-wt/T2 경로면 파일 줄에 other checkout T2 · 자기(T1) 경로는 표시 없음', () => {
    const { ws, wts, home, dbPath } = workspace();
    const proj = path.join(ws, 'apps', 'game');
    seedRaw(dbPath, [{ root: proj, written: [path.join(wts.T2, 'src', 'other.ts'), path.join(wts.T1, 'src', 'mine.ts')] }], []);
    const lines = recent(start(ws, home, wts.T1));
    expect(fileLine(lines, 'other.ts')).toContain('(⚠ other checkout T2)');
    expect(fileLine(lines, 'mine.ts')).not.toContain('other checkout');
  });

  it('⑧ 루트 없음: 어느 루트에도 안 속한 E 경로가 .ops-wt/T2 면 표시', () => {
    const { ws, wts, home, dbPath } = workspace();
    seedRaw(dbPath, [], [path.join(wts.T2, 'src', 'index.ts')]);
    const lines = recent(start(ws, home, wts.T1));
    expect(fileLine(lines, 'index.ts')).toContain('[E] (⚠ other checkout T2)');
  });

  it('⑨ 같은 루트: 자기 워크트리 루트·경로면 표시 없음 · 루트 줄이 이미 표시면 파일 줄 중복 없음', () => {
    const { ws, wts, home, dbPath } = workspace();
    seedRaw(dbPath, [{ root: wts.T1, written: [path.join(wts.T1, 'src', 'mine.ts')] }], []);
    expect(recent(start(ws, home, wts.T1)).join('\n')).not.toMatch(/other (checkout|worktree)/);

    const o = workspace();
    seedRaw(o.dbPath, [{ root: o.wts.T2, written: [path.join(o.wts.T2, 'src', 'other.ts')] }], []);
    const lines = recent(start(o.ws, o.home, o.wts.T1));
    expect(lines.find(l => l.trim().startsWith(o.wts.T2))).toContain('⚠ other worktree T2');
    expect(fileLine(lines, 'other.ts')).not.toContain('other checkout');
  });
});

// T261222-ca81e4 (L-74 하위): State 도 Recent·files 와 같은 규칙 — 칸 없는 행은 파일 루트(.ops-wt/<작업 ID>)로 출처를 본다
function setState(dbPath: string, text: string, at: string) {
  const db = new Database(dbPath);
  db.prepare('INSERT INTO active_context (project, current_state, updated_at) VALUES (?, ?, ?)').run('game', text, at);
  db.close();
}
const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.startsWith('📍')) ?? '';

describe.skipIf(!built)('T261222-ca81e4 State 출처 작업 폴더 표시', () => {
  // T261222-d67d10: 자동 작업(ROLE=task)은 다른 작업 폴더 기록을 꼬리표로 싣지 않고 뺀다 — 출처(worktree T2)는 이유에 남긴다
  it('④ State 가 다른 작업 폴더(T2 · 체크아웃 칸 없음) 기록이면 State none · 이유에 worktree T2 출처', () => {
    const { ws, wts, home, dbPath } = workspace();
    seed(dbPath, [{ work: OTHER, at: '2026-12-22 02:00:00', root: wts.T2 }]);
    setState(dbPath, OTHER, '2026-12-22 02:00:00');
    const line = stateLine(start(ws, home, wts.T1));
    expect(line).not.toContain(OTHER);
    expect(line).toContain('no record from this checkout (worktree T1)');
    expect(line).toContain('latest was from worktree T2');
  });

  it('⑤ State 가 같은 작업 폴더(T1) 기록이면 표시 없음', () => {
    const { ws, wts, home, dbPath } = workspace();
    seed(dbPath, [{ work: MINE, at: '2026-12-22 02:00:00', root: wts.T1 }]);
    setState(dbPath, MINE, '2026-12-22 02:00:00');
    const line = stateLine(start(ws, home, wts.T1));
    expect(line).toContain(MINE);
    expect(line).not.toContain('not from this checkout');
  });

  it('⑥ .ops-wt 가 아닌 본체 cwd · 본체 기록이면 표시 없음', () => {
    const { ws, home, dbPath } = workspace();
    const proj = path.join(ws, 'apps', 'game');
    seed(dbPath, [{ work: MINE, at: '2026-12-22 02:00:00', checkout: null, root: proj }]);
    setState(dbPath, MINE, '2026-12-22 02:00:00');
    const out = start(ws, home, proj);
    const line = stateLine(out);
    expect(line).toContain(MINE);
    expect(line).not.toContain('not from this checkout');
    expect(out).not.toContain('other worktree');
    expect(out).not.toContain('[other checkout');
  });
});
