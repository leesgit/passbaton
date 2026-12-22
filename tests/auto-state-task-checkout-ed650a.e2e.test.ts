// T261222-ed650a — 자동 작업 세션 A 의 결론이 다른 자동 작업 세션 B 카드의 State 로 실리던 문제 (pbaudit #33 V2 2/10 FAIL)
//
// 재현: 자동 작업 A(`# 역할: manager` · 본체 cwd)가 끝나며 active_context 를 덮었다. 다른 자동 작업 B(pbaudit 등)가
//       **헤드리스·ROLE 신호 없이** 본체 cwd 에서 시작하면 automated 가 false 라 A 결론이 꼬리표 없이 「State」 로 실렸다.
// 계약: ① 본체 cwd · 신호 없음: 역할이 적힌 자동 작업 결론이면 State 에 「다른 자동 작업」 꼬리표(빼지는 않는다 — 사람 세션과 못 가른다)
//       ② 작업 사본 cwd(.ops-wt/T…) · 신호 없음: 기존 L-76 꼬리표에 다른 작업·역할이 함께 적힌다(checkout-l76 계약 그대로)
//       ③ 사람 세션(역할 없는 기록)은 기존 「State」 그대로 · 꼬리표 없음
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

const SIGNALS = ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT'];
const A_DEV = '점수판 정렬 버그를 고치고 시험을 추가했습니다.';
const A_MGR = '이번 주 우선순위를 정리해 작업 세 개를 만들었습니다.';
const A_HUMAN = '점수판 정렬을 고쳤고 화면에서 확인했습니다.';

/** ws/apps/game = 본체 · ws/apps/game/.ops-wt/<name> = 이번 세션 B 의 체크아웃. A 의 기록이 State 를 덮은 DB. */
function workspace(name: string, a: 'dev' | 'mgr' | 'human') {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-ed65-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git', 'worktrees', name), { recursive: true });
  const wt = path.join(proj, '.ops-wt', name);
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(proj, '.git', 'worktrees', name)}\n`);
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, user_intent, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, '2026-12-22 01:00:00', 'unknown', ?, ?, '[]', '["src/a.ts"]')`);
  if (a === 'dev') ins.run(A_DEV, '# 역할: developer\n작업 ID: T261222-aaaaaa', '{"source":"turn_scoped","checkout":"T261222-aaaaaa"}');
  else if (a === 'mgr') ins.run(A_MGR, '# 역할: manager\n작업 ID: T261222-cccccc', '{"source":"turn_scoped","checkout":null}');
  else ins.run(A_HUMAN, '점수판 정렬 좀 고쳐줘', '{"source":"turn_scoped","checkout":null}');
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, '2026-12-22 01:00:00')")
    .run(a === 'dev' ? A_DEV : a === 'mgr' ? A_MGR : A_HUMAN);
  db.close();
  return { ws, proj, wt, home };
}

function card(where: 'main' | 'wt', name: string, a: 'dev' | 'mgr' | 'human'): string {
  const { ws, proj, wt, home } = workspace(name, a);
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of SIGNALS) delete env[k];
  const cwd = where === 'main' ? proj : wt;
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd, session_id: 'S-B', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout.split(ws).join('<WS>');
}

const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';

describe.skipIf(!built)('T261222-ed650a 신호 없는 자동 작업 — 다른 자동 작업 결론이 경고 없이 State 로 안 나옴', () => {
  it('재현: 본체 cwd · 신호 없음 · manager 작업 A 결론 → B 의 State 에 「다른 자동 작업」 꼬리표', () => {
    const out = card('main', 'T261222-bbbbbb', 'mgr');
    const s = stateLine(out);
    expect(s).toContain(A_MGR);
    expect(s).toContain('⚠ written by another automated task (role manager)');
    expect(out).toContain('[automated task · role manager]');
  });

  // T261222-19329a (L-74 재발 · 표본 2/7): meta 꼬리표만으로는 「📍 **State**」 라벨이 이 세션의 상태로 읽혔다 — 라벨 자체가 「이전 작업 기록」
  it('본체 cwd · 신호 없음 · 역할이 적힌 A 결론 → 라벨이 「Previous task record」 · 「📍 **State**」 아님', () => {
    for (const a of ['mgr', 'dev'] as const) {
      const s = stateLine(card('main', 'T261222-bbbbbb', a));
      expect(s, a).toContain(a === 'mgr' ? A_MGR : A_DEV);
      expect(s, a).toContain(`📍 **Previous task record (another automated task · role ${a === 'mgr' ? 'manager' : 'developer'})**`);
      expect(s, a).not.toMatch(/^📍 \*\*State\*\*/);
    }
    // 사람 세션 기록(역할 없음)은 기존 라벨 그대로
    expect(stateLine(card('main', 'feature-x', 'human'))).toMatch(/^📍 \*\*State\*\*: /);
  });

  // T261222-80fe73 (f66f4f5b): 작업 사본 cwd 는 신호가 없어도 같은 작업 기록만 — 다른 작업 결론은 꼬리표로 싣지 않고 뺀다
  it('작업 사본 cwd · 신호 없음 · 다른 작업 사본 developer A 결론 → State none · A 결론 없음', () => {
    const out = card('wt', 'T261222-bbbbbb', 'dev');
    expect(stateLine(out)).toMatch(/: none\b/);
    expect(stateLine(out)).toContain('no record of this task (T261222-bbbbbb)');
    expect(out).not.toContain(A_DEV);
  });

  it('작업 사본 cwd · 신호 없음 · 본체 manager A 결론 → State none · A 결론 없음', () => {
    const out = card('wt', 'T261222-bbbbbb', 'mgr');
    expect(stateLine(out)).toMatch(/: none\b/);
    expect(out).not.toContain(A_MGR);
  });

  it('사람 세션 회귀 없음: 본체 cwd · 역할 없는 기록 → 기존 「State」 그대로 · 꼬리표 없음', () => {
    const s = stateLine(card('main', 'feature-x', 'human'));
    expect(s).toContain(A_HUMAN);
    expect(s).not.toContain('another automated task');
    expect(s).not.toContain('not from this checkout');
    expect(s).not.toContain('Record from another run');
  });
});
