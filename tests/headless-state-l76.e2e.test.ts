// L-76 확장 — 헤드리스(자동) 세션 카드의 State 는 「다른 실행의 기록」 으로 표시 (채점 #4: 14 중 13 재발)
//
// 계약: CLAUDE_CODE_ENTRYPOINT=sdk-* 면 워크트리·본체 cwd 모두 State 줄 머리가 「Record from another run」
//       · 체크아웃 모름(옛 행)이라 꼬리표가 안 붙던 경우도 포함 · 미설정이면 기존 「State」 그대로.
// HOME 격리(L-53).

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { migrateSchema } from '../src/db/migrate.js';
import { isHeadless } from '../src/utils/run-origin.js';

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

function workspace() {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-l76h-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git', 'worktrees', 'T1'), { recursive: true });
  const wt = path.join(proj, '.ops-wt', 'T1');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(proj, '.git', 'worktrees', 'T1')}\n`);
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  return { ws, proj, wt, home, dbPath: path.join(ws, '.claude', 'sessions.db') };
}

const OTHER = '다른 자동 작업 — 시작 카드의 워크트리 기록을 정리했습니다';

/** 체크아웃 칸 없는 행 하나(실측 재발 형태: 꼬리표 없이 그대로 State 로 나옴) */
function seed(dbPath: string) {
  const db = new Database(dbPath);
  migrateSchema(db);
  db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, '2026-12-22 03:00:00', 'unknown', '{"source":"turn_scoped"}', '[]', '["src/a.ts"]')`).run(OTHER);
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, '2026-12-22 03:00:00')").run(OTHER);
  db.close();
}

function start(ws: string, home: string, cwd: string, entry?: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  delete env.PASSBATON_ROLE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.PASSBATON_HEADLESS;
  if (entry === 'PASSBATON_HEADLESS=1') env.PASSBATON_HEADLESS = '1';
  else if (entry !== undefined) env.CLAUDE_CODE_ENTRYPOINT = entry;
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}
const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';

describe('L-76 확장 isHeadless', () => {
  it('sdk-* 만 헤드리스 · 미설정·cli·빈 값은 아님', () => {
    expect(isHeadless({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })).toBe(true);
    expect(isHeadless({ CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' })).toBe(true);
    expect(isHeadless({ CLAUDE_CODE_ENTRYPOINT: 'cli' })).toBe(false);
    expect(isHeadless({ CLAUDE_CODE_ENTRYPOINT: '' })).toBe(false);
    expect(isHeadless({})).toBe(false);
  });

  it('L-74 재발: 명시 신호 PASSBATON_HEADLESS=1 도 헤드리스 · 그 밖의 값은 아님', () => {
    expect(isHeadless({ PASSBATON_HEADLESS: '1' })).toBe(true);
    expect(isHeadless({ PASSBATON_HEADLESS: ' 1 ', CLAUDE_CODE_ENTRYPOINT: 'cli' })).toBe(true);
    expect(isHeadless({ PASSBATON_HEADLESS: '0' })).toBe(false);
    expect(isHeadless({ PASSBATON_HEADLESS: 'true' })).toBe(false);
    expect(isHeadless({ PASSBATON_HEADLESS: '' })).toBe(false);
  });
});

describe.skipIf(!built)('L-76 확장 헤드리스 State 표시', () => {
  it('본체 cwd + 헤드리스: 「Record from another run」', () => {
    const { ws, proj, home, dbPath } = workspace();
    seed(dbPath);
    const s = stateLine(start(ws, home, proj, 'sdk-cli'));
    expect(s).toContain(OTHER);
    expect(s.startsWith('📍 **Record from another run**')).toBe(true);
  });

  it('워크트리 cwd + 헤드리스: 「Record from another run」', () => {
    const { ws, wt, home, dbPath } = workspace();
    seed(dbPath);
    const s = stateLine(start(ws, home, wt, 'sdk-cli'));
    expect(s).toContain(OTHER);
    expect(s.startsWith('📍 **Record from another run**')).toBe(true);
  });

  it('L-74 재발: 본체(레포 루트) cwd + PASSBATON_HEADLESS=1 → 「Record from another run」', () => {
    const { ws, proj, home, dbPath } = workspace();
    seed(dbPath);
    const s = stateLine(start(ws, home, proj, 'PASSBATON_HEADLESS=1'));
    expect(s).toContain(OTHER);
    expect(s.startsWith('📍 **Record from another run**')).toBe(true);
  });

  it('대화(미설정·cli): 기존 「State」 그대로', () => {
    const { ws, proj, home, dbPath } = workspace();
    seed(dbPath);
    expect(stateLine(start(ws, home, proj)).startsWith('📍 **State**: ')).toBe(true);
    expect(stateLine(start(ws, home, proj, 'cli')).startsWith('📍 **State**: ')).toBe(true);
  });

  // T261222-225b9d: State 머리만 바뀌고 Recent 첫 줄은 표시 없이 나와 이번 실행의 마지막 상태처럼 읽혔다
  const RECENT_NOTE = 'records of other runs (headless/automated session — not this run)';
  it('헤드리스: Recent Sessions 머리 아래에도 「다른 실행의 기록」 표시 · 대화는 없음', () => {
    const { ws, proj, home, dbPath } = workspace();
    seed(dbPath);
    for (const entry of ['sdk-cli', 'PASSBATON_HEADLESS=1']) {
      const out = start(ws, home, proj, entry);
      expect(out, entry).toMatch(/## Recent Sessions\r?\n {2}_\(records of other runs \(headless\/automated session — not this run\)/);
    }
    expect(start(ws, home, proj)).not.toContain(RECENT_NOTE);
    expect(start(ws, home, proj, 'cli')).not.toContain(RECENT_NOTE);
  });
});
