// T261222-a68c50 (L-74 재발 · 자동 작업 간 소속) — PASSBATON_TASK_ROLE 이 있으면 State·Recent 를 같은 역할 기록으로 한정
//
// 표본(채점 #54): manager 세션 Recent 첫 줄 = pbaudit 결론 · pbaudit 세션 State = manager 결론.
//   같은 역할 = 그 역할 행 · 다른 역할 = 'none (other role)' · 역할 없음 = 기존 동작(active_context). HOME 격리(L-53).

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { migrateSchema } from '../src/db/migrate.js';
import { readTaskRole } from '../src/utils/run-origin.js';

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

const MINE = 'pbaudit 표본 6건을 다시 채점했습니다 — V2 판정 기준 정리';
const OTHER = 'manager 결론: 새 작업을 만들지 말고 기존 큐만 정리합니다';

/** 본체 cwd · 출처 신호 없음 · pbaudit 역할 행(01:00) + manager 역할 행(01:30 · active_context) */
function card(role: string | undefined): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-a68c-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, user_intent, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, ?, ?, '[]', '["src/a.ts"]')`);
  const cov = JSON.stringify({ source: 'turn_scoped', checkout: null });
  ins.run(MINE, '2026-12-22 01:00:00', '# 역할: pbaudit', cov);
  ins.run(OTHER, '2026-12-22 01:30:00', '# 역할: manager', cov);
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(OTHER, '2026-12-22 01:30:00');
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ROLE']) delete env[k];
  if (role !== undefined) env.PASSBATON_TASK_ROLE = role;
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';
const recentLines = (out: string) => out.split(/\r?\n/).filter(l => /^- \[\d{4}-/.test(l));

describe('readTaskRole', () => {
  it('미설정·빈 값·꼴이 틀린 값 = null · 앞뒤 공백만 허용', () => {
    expect(readTaskRole({})).toBeNull();
    expect(readTaskRole({ PASSBATON_TASK_ROLE: '  ' })).toBeNull();
    expect(readTaskRole({ PASSBATON_TASK_ROLE: 'a b' })).toBeNull();
    expect(readTaskRole({ PASSBATON_TASK_ROLE: '역할' })).toBeNull();
    expect(readTaskRole({ PASSBATON_TASK_ROLE: ' developer ' })).toBe('developer');
  });
});

describe.skipIf(!built)('T261222-a68c50 작업 역할로 State·Recent 한정', () => {
  it('같은 역할: State = 그 역할 행 · Recent 첫 줄도 그 행 · 다른 역할 행엔 [other automated task]', () => {
    const out = card('pbaudit');
    const line = stateLine(out);
    expect(line).toContain(MINE);
    expect(line).toContain('same role (pbaudit)');
    expect(line).not.toContain(OTHER);
    const recent = recentLines(out);
    expect(recent[0]).toContain(MINE);
    expect(recent[0]).not.toContain('[other automated task]');
    expect(recent.find(l => l.includes(OTHER))).toContain('[other automated task]');
  });

  it('다른 역할: State = none (other role) · 다른 역할 행은 State 로 싣지 않는다', () => {
    const out = card('developer');
    const line = stateLine(out);
    expect(line).toContain('none (other role)');
    expect(line).not.toContain(OTHER);
    expect(line).not.toContain(MINE);
    for (const l of recentLines(out)) expect(l).toContain('[other automated task]');
  });

  it('역할 없음·꼴이 틀린 값: 기존 동작과 같은 출력', () => {
    const base = card(undefined);
    expect(stateLine(base)).toContain(OTHER);
    expect(base).not.toContain('[other automated task]');
    expect(base).not.toContain('none (other role)');
    expect(base).not.toContain('same role (');
    const bad = card('a b');
    // 임시 경로만 다르다 — 경로를 지우고 비교
    const strip = (s: string) => s.replace(/[^\s]*pb-a68c-[^\s]*/g, '<ws>');
    expect(strip(bad)).toBe(strip(base));
  });
});
