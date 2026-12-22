// T261222-eeadc7 (#86 · 루트 manager 카드 State 가 다른 작업 결론 · 경고는 origin unknown 뿐): selectState 의 active_context 경로는
// 같은 글의 sessions 행 중 요청(user_intent)이 자동 작업 프롬프트(`역할: X`)인 가장 새 행의 요청 이름을 meta 에 덧붙인다
// (`linked session request: role X · task T… · "제목"`). 가장 새 행이 요청 칸 없는 행이어도 빠지지 않는다.
// 같은 이름을 ⚠ 요청 꼬리표(d47e11)가 적으면 겹쳐 적지 않는다. 역할 없는 요청은 그대로. HOME 격리(L-53).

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

const SIGNALS = ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ROLE', 'PASSBATON_SCOPE', 'PASSBATON_TASK', 'CLAUDE_CODE_ENTRYPOINT', 'OPS_DATA'];
const WORK = '게시판 저장 오류를 고쳤고 배포 뒤 확인할 점을 적었습니다.';

/** rows: 오래된 것 → 새 것 순. intent null = 요청 칸 없는 행(MCP session_end 등) */
function workspace(rows: Array<string | null>) {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-eead-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, user_intent, file_coverage, workspace_writes, modified_files, session_id)
    VALUES ('game', ?, ?, 'unknown', ?, ?, '[]', ?, ?)`);
  rows.forEach((intent, i) => ins.run(WORK, `2026-12-22 0${i + 1}:00:00`, intent,
    JSON.stringify({ source: 'turn_scoped', checkout: null }), JSON.stringify(['src/a.ts']), `other-${i}`));
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(WORK, `2026-12-22 0${rows.length}:00:00`);
  db.close();
  return { ws, proj, home };
}

function stateLine(w: { ws: string; proj: string; home: string }): string {
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: w.ws, HOME: w.home, USERPROFILE: w.home };
  for (const k of SIGNALS) delete env[k];
  const res = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: w.proj, session_id: 'S-new', source: 'startup' }), encoding: 'utf-8', env });
  expect(res.status, `session-start exit (stderr: ${res.stderr?.slice(0, 300)})`).toBe(0);
  return res.stdout.split(/\r?\n/).find(l => l.startsWith('📍')) ?? '';
}

describe.skipIf(!built)('T261222-eeadc7 selectState meta — 연결 세션 요청의 역할·작업', () => {
  it('같은 역할 행이 여럿 → 가장 새 역할 행의 작업 · 가장 새 행이 요청 칸 없어도 표시', () => {
    const s = stateLine(workspace([
      '# 역할: manager\n- 작업 ID: T261222-111111\n- 제목: 지난 정리',
      '# 역할: manager\n- 작업 ID: T261222-222222\n- 제목: 게시판 점검',
      null,
    ]));
    expect(s).toContain(WORK);
    expect(s).toContain('origin unknown');
    expect(s).toContain('linked session request: role manager · task T261222-222222 · "게시판 점검"');
    expect(s).not.toContain('T261222-111111');
  });

  it('다른 역할(developer) 요청 → 그 역할·작업 표시 · ⚠ 요청 꼬리표와 겹쳐 적지 않음', () => {
    const s = stateLine(workspace(['# 역할: developer\n- 작업 ID: T261222-333333\n- 제목: 게시판 DB 수정']));
    expect(s).toContain('⚠ written for another request — intent: role developer · task T261222-333333 · "게시판 DB 수정"');
    expect(s).not.toContain('linked session request');
    expect(s.split('T261222-333333').length - 1).toBe(1);
  });

  it('다른 역할 요청이 가장 새 행이 아닐 때 → meta 에 역할 표시(전엔 origin unknown 뿐)', () => {
    const s = stateLine(workspace(['# 역할: developer\n- 작업 ID: T261222-444444', null]));
    expect(s).toContain('linked session request: role developer · task T261222-444444');
  });

  it('intent 없음(사람 요청·칸 비움) → 덧붙이지 않음', () => {
    const s = stateLine(workspace(['게시판 저장 오류 좀 고쳐줘', null]));
    expect(s).toContain(WORK);
    expect(s).toContain('origin unknown');
    expect(s).not.toContain('linked session request');
    expect(s).not.toContain('written for another request');
  });
});
