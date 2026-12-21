// T261222-5f8f42 — 자동 작업 카드 수정 2건 통합 재현 시험 (표본 #12 모양)
//
// 표본 모양: 다른 자동 작업이 남긴 State(어시스턴트 글) · [origin unknown] Recent 행 · 사람 대화에서 저장된 🔴 지시가
//   자동 작업 카드에 「이번 실행의 상태」·「지금 지시」 처럼 나왔다.
// 계약(두 수정):
//   1) T261222-2d4fe2 — PASSBATON_ROLE=task 면 State·Recent 에 「다른 작업의 기록」 표시.
//   2) T261222-062093 / dc1b2a — 헤드리스(sdk-* · PASSBATON_HEADLESS=1) 또는 ROLE=task 면 Directives 절 없음.
//   3) 사람 세션(신호 없음)은 그대로 — 무효 신호(cli · Task · HEADLESS=0)를 줘도 카드가 바이트 동일.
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

const OTHER = '빌드·타입 검사·시험은 하나도 돌리지 못했습니다(이 환경에서 실행 권한이 거절됨).';
const DIRECTIVE = '외부 서버에 배포할 때는 먼저 백업을 만든다';

/** 표본 모양 DB 를 가진 새 작업공간 */
function workspace() {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-5f8f-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const row = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, 'unknown', '{"source":"turn_scoped"}', '[]', '["src/hooks/session-start.ts"]')`);
  row.run(OTHER, '2026-12-21 21:54:00');
  row.run('RunOrigin 에 task 를 넣었습니다.', '2026-12-21 20:00:00');
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, '2026-12-21 21:54:00')").run(OTHER);
  db.prepare("INSERT INTO user_directives (project, directive, priority, created_at) VALUES ('game', ?, 'high', datetime('now'))").run(DIRECTIVE);
  db.close();
  return { ws, proj, home };
}

const SIGNALS = ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT'];

/** 새 작업공간에서 SessionStart 카드를 읽는다. 작업공간 경로는 <WS> 로 바꿔 실행끼리 비교할 수 있게 한다. */
function card(signals: Record<string, string> = {}): string {
  const { ws, proj, home } = workspace();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of SIGNALS) delete env[k];
  Object.assign(env, signals);
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout.split(ws).join('<WS>');
}

describe.skipIf(!built)('T261222-5f8f42 표본 모양 — 자동 작업 카드', () => {
  it('표본 A 모양(ROLE=task · 헤드리스 신호 없음): 「다른 작업」 표시 · Directives 없음', () => {
    const out = card({ PASSBATON_ROLE: 'task' });
    expect(out).toContain(OTHER);
    expect(out).toContain('📍 **Last state of another task (not this one)**');
    expect(out).not.toContain('📍 **State**');
    expect(out).toMatch(/## Recent Sessions\r?\n {2}_\(records of other tasks \(not this one\)/);
    expect(out).not.toContain('## Directives');
    expect(out).not.toContain(DIRECTIVE);
  });

  it('표본 B 모양(헤드리스 sdk-cli · ROLE 미설정): 「다른 실행」 표시 · Directives 없음', () => {
    for (const s of [{ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, { PASSBATON_HEADLESS: '1' }]) {
      const out = card(s);
      const tag = JSON.stringify(s);
      expect(out, tag).toContain(OTHER);
      expect(out, tag).toContain('📍 **Record from another run**');
      expect(out, tag).not.toContain('📍 **State**');
      expect(out, tag).not.toContain('## Directives');
      expect(out, tag).not.toContain(DIRECTIVE);
    }
  });

  it('ROLE=task + 헤드리스: task 표시가 앞서고 Directives 없음', () => {
    const out = card({ PASSBATON_ROLE: 'task', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
    expect(out).toContain('📍 **Last state of another task (not this one)**');
    expect(out).not.toContain('## Directives');
  });

  it('사람 세션: 기존 「State」 · Directives 그대로 · 무효 신호를 줘도 바이트 동일', () => {
    const human = card();
    expect(human).toContain('📍 **State**: ');
    expect(human).toContain('## Directives');
    expect(human).toContain(DIRECTIVE);
    expect(human).not.toContain('another task');
    expect(human).not.toContain('another run');
    for (const s of [{ CLAUDE_CODE_ENTRYPOINT: 'cli' }, { PASSBATON_ROLE: 'Task' }, { PASSBATON_HEADLESS: '0' }, { PASSBATON_ROLE: '' }]) {
      expect(card(s), JSON.stringify(s)).toBe(human);
    }
  });
});
