// T261222-91fad0 (pbaudit #89 · 표본 14/14 V2 FAIL): ops-next 에 합친 State 후보(80fe73·2f33bc·eeadc7·a17bd9·32862e)의 회귀 시험.
//
// 계약: (1) 작업 사본 cwd(.ops-wt\<작업 ID>) · 같은 작업 ID 기록 없음 → State none(본체 행·active_context 를 싣지 않음)
//       (2) 다른 작업 ID 기록만 있음 → 그 결론을 State·Recent 어디에도 싣지 않음
//       (3) 본 폴더 · 자동 작업(「# 역할: X」) State 뒤 파일 안 고친 세션 2개 → State 줄 meta 에 역할·작업과 「2 newer sessions」
// main(합치기 전)에서는 셋 다 RED: (1)(2) 는 다른 기록이 State 로 실리고 (3) 은 meta 에 역할·뒤 세션 수가 없다.
// HOME 격리(L-53) · 작업 신호 환경변수는 모두 지운다.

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

const SIGNALS = ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ROLE',
  'PASSBATON_SCOPE', 'PASSBATON_TASK', 'CLAUDE_CODE_ENTRYPOINT', 'OPS_DATA'];
const ME = 'T261222-aaaaaa';
const OTHER = 'T261222-bbbbbb';

/** ws/apps/game = 본체 레포(.git 디렉터리) · ws/apps/game/.ops-wt/<ME> = 작업 사본(.git 파일) */
function workspace() {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-91fa-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git', 'worktrees', ME), { recursive: true });
  const wt = path.join(proj, '.ops-wt', ME);
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(proj, '.git', 'worktrees', ME)}\n`);
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  return { ws, proj, wt, home, dbPath: path.join(ws, '.claude', 'sessions.db') };
}

type Row = { work: string; at: string; checkout: string | null; intent: string | null; idle?: boolean };

function seed(dbPath: string, rows: Row[], active: { text: string; at: string }) {
  const db = new Database(dbPath);
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, user_intent, file_coverage, workspace_writes, modified_files, session_id)
    VALUES ('game', ?, ?, 'unknown', ?, ?, '[]', ?, ?)`);
  rows.forEach((r, i) => ins.run(r.work, r.at, r.intent, JSON.stringify({ source: 'turn_scoped', checkout: r.checkout }),
    r.idle ? '[]' : '["src/a.ts"]', `old-${i}`));
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(active.text, active.at);
  db.close();
}

function start(w: { ws: string; home: string }, cwd: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: w.ws, HOME: w.home, USERPROFILE: w.home };
  for (const k of SIGNALS) delete env[k];
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd, session_id: 'S-new', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}
const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';

describe.skipIf(!built)('T261222-91fad0 ops-next State 회귀', () => {
  it('(1) .ops-wt\\<ID> cwd · 같은 ID 기록 없음 → State none · 본체 기록·active_context 를 싣지 않음', () => {
    const w = workspace();
    const MAIN = '본체 사람 세션 — 결제 화면 문구 묶음을 정리했습니다';
    seed(w.dbPath, [{ work: MAIN, at: '2026-12-22 03:00:00', checkout: null, intent: null }], { text: MAIN, at: '2026-12-22 03:00:00' });
    const out = start(w, w.wt);
    const s = stateLine(out);
    expect(s).toMatch(/: none\b/);
    expect(s).toContain(`no record of this task (${ME})`);
    expect(out).not.toContain(MAIN);
  });

  it('(2) 다른 작업 ID 기록만 있음 → State·Recent 어디에도 그 결론을 쓰지 않음', () => {
    const w = workspace();
    const OTHER_WORK = '다른 작업 사본 결론 — 알림 묶음 전송 간격을 5분으로 바꿨습니다';
    seed(w.dbPath, [
      { work: OTHER_WORK, at: '2026-12-22 02:00:00', checkout: OTHER, intent: `# 역할: developer\n- 작업 ID: ${OTHER}\n- 제목: 알림 간격` },
    ], { text: OTHER_WORK, at: '2026-12-22 02:00:00' });
    const out = start(w, w.wt);
    const s = stateLine(out);
    expect(s).toMatch(/: none\b/);
    expect(s).toContain(`no record of this task (${ME})`);
    expect(out).not.toContain(OTHER_WORK);
  });

  it('(3) 본 폴더 · 자동 작업 State 뒤 파일 안 고친 세션 2개 → meta 에 역할·작업 · 2 newer sessions', () => {
    const w = workspace();
    const WORK = '게시판 저장 오류를 고쳤고 배포 뒤 확인할 점을 적었습니다.';
    const TASK = 'T261222-555555';
    seed(w.dbPath, [
      { work: WORK, at: '2026-12-22 01:00:00', checkout: null, intent: `# 역할: developer\n- 작업 ID: ${TASK}\n- 제목: 게시판 저장 오류` },
      { work: 'pbaudit #89 표본 14건을 채점했습니다(변경 없음).', at: '2026-12-22 02:00:00', checkout: null, intent: null, idle: true },
      { work: 'manager 가 다음 작업 2건을 골랐습니다(변경 없음).', at: '2026-12-22 03:00:00', checkout: null, intent: null, idle: true },
    ], { text: WORK, at: '2026-12-22 01:00:00' });
    const s = stateLine(start(w, w.proj));
    expect(s).toContain(WORK);
    expect(s).toContain(`role developer · task ${TASK}`);
    expect(s).toContain('· 2 newer sessions without file changes did not update this State');
  });
});
