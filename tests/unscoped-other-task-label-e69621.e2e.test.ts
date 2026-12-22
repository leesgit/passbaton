// T261222-e69621 (#64 V2 2/14 · 첫 답이 State 복창) — 신호(키·범위·역할·loop·헤드리스) 없는 카드에서 State 가 다른 작업 사본
//   (.ops-wt/<다른 작업 ID>)에서 적혔고 역할 줄이 없으면 라벨이 「📍 **State**」 그대로였다. 라벨에 작업 ID + 「복창 금지」 줄. HOME 격리(L-53).
// 변이: session-start 의 unscopedOtherTask 라벨 분기를 빼면 「Record from another automated task (task …)」 기대가 RED.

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

const WORK = '다른 작업 사본에서 적힌 결론입니다 — 카드 라벨 정리';
const RECHECK = "Previous automated run's conclusion — re-check needed";

/** 이 세션 = 작업 사본 T261222-bbbbbb(또는 본체) · 행 하나(checkout 지정 · 역할 줄 없는 요청) */
function card(where: 'main' | 'wt', checkout: string | null): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-e696-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  const name = 'T261222-bbbbbb';
  fs.mkdirSync(path.join(proj, '.git', 'worktrees', name), { recursive: true });
  const wt = path.join(proj, '.ops-wt', name);
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(proj, '.git', 'worktrees', name)}\n`);
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, user_intent, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, '2026-12-22 01:00:00', 'unknown', '카드 라벨 좀 정리해줘', ?, '[]', '["src/a.ts"]')`)
    .run(WORK, JSON.stringify({ source: 'turn_scoped', checkout }));
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, '2026-12-22 01:00:00')").run(WORK);
  db.close();
  const e: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ROLE', 'PASSBATON_SCOPE']) delete e[k];
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: where === 'main' ? proj : wt, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env: e });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';

describe.skipIf(!built)('T261222-e69621 신호 없는 카드 · 다른 작업 사본 State → 라벨에 작업 ID', () => {
  // T261222-80fe73 (f66f4f5b): 작업 사본 cwd 는 신호가 없어도 같은 작업 기록만 — 다른 작업 사본 행은 라벨로 싣지 않고 뺀다(State none)
  it('작업 사본 cwd · 다른 작업 사본 행(역할 없음) → State none · 그 결론 없음', () => {
    const out = card('wt', 'T261222-aaaaaa');
    const line = stateLine(out);
    expect(line).toMatch(/: none\b/);
    expect(line).toContain('no record of this task (T261222-bbbbbb)');
    expect(out).not.toContain(WORK);
  });

  it('본체 cwd · 다른 작업 사본 행(역할 없음) → 같은 라벨', () => {
    const line = stateLine(card('main', 'T261222-aaaaaa'));
    expect(line.startsWith('📍 **Record from another automated task (task T261222-aaaaaa)**')).toBe(true);
  });

  it('본체에서 적힌 행 → 기존 「State」 그대로 · 복창 금지 줄 없음', () => {
    const out = card('main', null);
    expect(stateLine(out)).toMatch(/^📍 \*\*State\*\*: /);
    expect(out).not.toContain(RECHECK);
  });
});
