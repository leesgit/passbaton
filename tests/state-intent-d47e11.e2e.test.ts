// T261222-d47e11 (루트 카드 11 건 · State 가 'origin unknown' 만): 작업 키·범위·역할 신호가 없는 세션에서
// 다른 요청(자동 작업 프롬프트)으로 적힌 State 엔 같은 줄에 ⚠ + 그 요청 이름(역할·작업 ID·제목)을 붙이고,
// Recent 줄엔 작업 ID·제목을 덧붙인다. 이번 세션(같은 세션 ID)이 앞서 적은 요청과 같은 이름이면 붙이지 않는다.
// 사람 대화 기록(역할 줄 없음)·역할 신호(PASSBATON_TASK_ROLE)가 있는 세션은 기존 그대로. HOME 격리(L-53).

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

const SIGNALS = ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ROLE', 'PASSBATON_SCOPE', 'CLAUDE_CODE_ENTRYPOINT'];
const WORK = '카드 시험 4 유형을 추가했고 State 소속을 확인했습니다.';
const DEV_INTENT = '# 역할: developer\n- 작업 ID: T261222-aaaaaa\n- 제목: 후보 카드 재연 시험';
const TAG = '⚠ written for another request — intent: role developer · task T261222-aaaaaa · "후보 카드 재연 시험"';

function workspace(intent: string, own?: { sessionId: string; intent: string }) {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-d47e-')));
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
  if (own) ins.run('이번 세션의 앞선 턴 — 관련 파일을 읽고 계획을 세웠습니다.', '2026-12-22 01:00:00', own.intent,
    JSON.stringify({ source: 'turn_scoped', checkout: null }), '[]', own.sessionId);
  ins.run(WORK, '2026-12-22 02:00:00', intent, JSON.stringify({ source: 'turn_scoped', checkout: null }), JSON.stringify(['tests/a.test.ts']), 'other-1');
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(WORK, '2026-12-22 02:00:00');
  db.close();
  return { ws, proj, home };
}

function card(w: { ws: string; proj: string; home: string }, sessionId: string, extra: Record<string, string> = {}): string {
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: w.ws, HOME: w.home, USERPROFILE: w.home };
  for (const k of SIGNALS) delete env[k];
  Object.assign(env, extra);
  const res = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: w.proj, session_id: sessionId, source: 'startup' }), encoding: 'utf-8', env });
  expect(res.status, `session-start exit (stderr: ${res.stderr?.slice(0, 300)})`).toBe(0);
  return res.stdout;
}

const lines = (out: string) => out.split(/\r?\n/);
const stateLine = (out: string) => lines(out).find(l => l.startsWith('📍')) ?? '';
const recentLines = (out: string) => {
  const ls = lines(out);
  const at = ls.findIndex(l => l.startsWith('## Recent Sessions'));
  return at < 0 ? [] : ls.slice(at + 1).filter(l => l.startsWith('- ['));
};

describe.skipIf(!built)('T261222-d47e11 신호 없는 세션 — 다른 요청의 State·Recent 에 출처 요청 표시', () => {
  it('다른 intent 의 State → 같은 줄에 ⚠ + 역할·작업 ID·제목 · Recent 줄에 작업 ID·제목', () => {
    const out = card(workspace(DEV_INTENT), 'S-new');
    const s = stateLine(out);
    expect(s).toContain(WORK);
    expect(s).toContain(TAG);
    const r = recentLines(out).find(l => l.includes(WORK)) ?? '';
    expect(r).toContain('[automated task · role developer]');
    expect(r).toContain('[other request: task T261222-aaaaaa · "후보 카드 재연 시험"]');
  });

  it('같은 intent(이번 세션이 앞서 적은 요청과 같은 이름) → 붙지 않음', () => {
    const out = card(workspace(DEV_INTENT, { sessionId: 'S-cur', intent: DEV_INTENT }), 'S-cur');
    expect(stateLine(out)).toContain(WORK);
    expect(stateLine(out)).not.toContain('written for another request');
    expect(out).not.toContain('[other request:');
  });

  it('이번 세션의 요청이 다른 작업이면 → 붙음', () => {
    const out = card(workspace(DEV_INTENT, { sessionId: 'S-cur', intent: '# 역할: developer\n- 작업 ID: T261222-bbbbbb' }), 'S-cur');
    expect(stateLine(out)).toContain(TAG);
  });

  it('사람 대화 기록(역할 줄 없음) → 붙지 않음', () => {
    const out = card(workspace('청크 경계가 한 칸 밀리는 걸 고쳐줘'), 'S-new');
    expect(stateLine(out)).toContain(WORK);
    expect(stateLine(out)).not.toContain('written for another request');
    expect(out).not.toContain('[other request:');
  });

  it('역할 신호(PASSBATON_TASK_ROLE)가 있는 세션 → 기존 역할 규칙 그대로(이 표시 없음)', () => {
    const out = card(workspace(DEV_INTENT), 'S-new', { PASSBATON_TASK_ROLE: 'developer' });
    expect(out).not.toContain('written for another request');
    expect(out).not.toContain('[other request:');
  });
});
