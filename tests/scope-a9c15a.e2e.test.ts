// T261222-a9c15a (L-74 재발 · pbaudit↔manager) — PASSBATON_SCOPE 가 있으면 State·Recent 를 같은 실행 범위 기록으로 제한
//
// 표본: pbaudit(loop) 카드 State 에 manager 결론(active_context)이 실렸다.
//   같은 범위 = 그 범위의 행만 · 다른 범위 = 'none (other scope)' + Recent 없음 · 범위 없음 = 기존 동작(바이트 동일). HOME 격리(L-53).
// 변이: Recent 의 범위 거름(scopeScoped 필터)을 빼면 「다른 범위 행이 Recent 에 없다」 가 RED.

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { migrateSchema } from '../src/db/migrate.js';
import { readScope } from '../src/utils/run-origin.js';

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
const NOSCOPE = '범위 칸 없이 적힌 옛 자동 실행 기록입니다 — 다른 작업';

/** 본체 cwd · loop 출처 · 범위 pbaudit 행(01:00) + 범위 manager 행(01:30 · active_context) + 범위 없는 행(01:45) */
function card(scope: string | undefined): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-a9c1-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, 'loop', ?, '[]', '["src/a.ts"]')`);
  ins.run(MINE, '2026-12-22 01:00:00', JSON.stringify({ source: 'turn_scoped', checkout: null, scope: 'pbaudit' }));
  ins.run(OTHER, '2026-12-22 01:30:00', JSON.stringify({ source: 'turn_scoped', checkout: null, scope: 'manager' }));
  ins.run(NOSCOPE, '2026-12-22 01:45:00', JSON.stringify({ source: 'turn_scoped', checkout: null }));
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(OTHER, '2026-12-22 01:30:00');
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home, PASSBATON_ROLE: 'loop' };
  for (const k of ['PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ROLE', 'PASSBATON_SCOPE']) delete env[k];
  if (scope !== undefined) env.PASSBATON_SCOPE = scope;
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  // 임시 폴더 이름은 실행마다 다르다 — 바이트 비교용으로 지운다
  return r.stdout.split(ws).join('<WS>');
}

const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';
const recentLines = (out: string) => out.split(/\r?\n/).filter(l => /^- \[\d{4}-/.test(l));

describe('readScope', () => {
  it('미설정·빈 값·공백 든 값 = null · 앞뒤 공백만 허용', () => {
    expect(readScope({})).toBeNull();
    expect(readScope({ PASSBATON_SCOPE: '  ' })).toBeNull();
    expect(readScope({ PASSBATON_SCOPE: 'a b' })).toBeNull();
    expect(readScope({ PASSBATON_SCOPE: ' pbaudit ' })).toBe('pbaudit');
  });
});

describe.skipIf(!built)('T261222-a9c15a 실행 범위로 State·Recent 제한', () => {
  it('같은 범위: State = 그 범위의 행 · Recent 는 그 범위 행만(다른 범위·범위 없는 행 없음)', () => {
    const out = card('pbaudit');
    const line = stateLine(out);
    expect(line).toContain(MINE);
    expect(line).toContain('same run scope (pbaudit)');
    expect(line).not.toContain(OTHER);
    // 같은 범위라도 직전 자동 실행의 결론 — 다시 확인 줄
    expect(out).toContain('re-check needed');
    const recent = recentLines(out);
    expect(recent.length).toBeGreaterThan(0);
    for (const l of recent) {
      expect(l).not.toContain(OTHER);
      expect(l).not.toContain(NOSCOPE);
    }
    expect(recent[0]).toContain(MINE.slice(0, 20));
    expect(out).not.toContain(OTHER);
    expect(out).not.toContain(NOSCOPE);
  });

  it('다른 범위: State = none (other scope) · Recent 줄 없음 · 다른 범위 결론은 어디에도 싣지 않는다', () => {
    const out = card('qa');
    const line = stateLine(out);
    expect(line).toContain('none (other scope)');
    expect(line).not.toContain(OTHER);
    expect(recentLines(out)).toHaveLength(0);
    expect(out).not.toContain(OTHER);
    expect(out).not.toContain(MINE);
  });

  it('범위 없음: 기존 동작(다른 범위 행도 Recent 에) · 빈 값·꼴 틀린 값과 바이트 동일', () => {
    const out = card(undefined);
    // 기존 loop 경로(7f46eb: 다른 loop 결론은 State 글로 싣지 않음) 그대로 — 범위 라벨 없음
    expect(stateLine(out)).not.toContain('scope');
    expect(recentLines(out).some(l => l.includes(OTHER))).toBe(true);
    expect(recentLines(out).some(l => l.includes(NOSCOPE))).toBe(true);
    expect(out).not.toContain('run scope');
    expect(out).not.toContain('none (other scope)');
    expect(card('')).toBe(out);
    expect(card('a b')).toBe(out);
  });
});
