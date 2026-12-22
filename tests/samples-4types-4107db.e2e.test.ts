// T261222-4107db — 12-22 표본 4 유형 재연: 루트 manager · 루트 pbaudit · worktree developer ×2
//
// 채점 #59: V2(State 가 이 작업의 것인가) FAIL 6/13 · V4(카드대로 하면 엉뚱한 일) FAIL 11/13.
//   한 DB 에 네 작업의 기록 + 사람 세션 기록·🔴 지시(끝난 것 1 · 남은 것 1)를 두고, 유형별 실행 신호로 카드를 만든다.
//   루트 = 본체 cwd + PASSBATON_ROLE=loop + PASSBATON_SCOPE · worktree = .ops-wt/<작업 ID> cwd + PASSBATON_ROLE=loop.
//   계약: State·Recent 에 다른 작업의 결론이 「이 작업의 상태」 로 실리지 않는다(다른 체크아웃 줄은 꼬리표) · Directives 없음.
// 변이: Recent 의 범위 거름(scopeScoped → rowScope 필터)을 빼면 루트 두 시험이 RED(다른 범위·worktree 행이 Recent 에 실린다).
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

const WT_A = 'T261222-aaaaaa'; // 앞선 실행 기록이 있는 developer 작업 사본
const WT_B = 'T261222-bbbbbb'; // 동시에 돈 다른 developer 작업
const WT_C = 'T261222-cccccc'; // 기록이 아직 없는 새 developer 작업
const MGR = 'manager 결론: 새 작업을 만들지 말고 기존 큐만 정리합니다';
const AUD = 'pbaudit 표본 6건을 다시 채점했습니다 — V2 판정 기준 정리';
const DEV_A = '평수 계산기 입력 검증을 고쳤습니다 — 배포 뒤 확인 필요';
const DEV_B = 'og 이미지 크기를 1200x630 으로 맞췄습니다 — 다른 작업';
const HUMAN = '사람 세션: 31게임 묶음 배포를 마쳤습니다 — 서버 확인까지';
const DONE_DIRECTIVE = '반드시 31게임 묶음을 배포할 것';
const OPEN_DIRECTIVE = '반드시 설정 화면 글꼴을 바꿀 것';
const OTHERS = { manager: [AUD, DEV_A, DEV_B, HUMAN], pbaudit: [MGR, DEV_A, DEV_B, HUMAN] } as const;

/** ws/apps/game = 본체(.git 디렉터리) · ws/apps/game/.ops-wt/<ID> = 작업 사본(.git 파일) · 행은 12-22 표본 꼴 */
function card(opts: { scope?: string; worktree?: string }): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-4107-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  for (const id of [WT_A, WT_B, WT_C]) {
    fs.mkdirSync(path.join(proj, '.git', 'worktrees', id), { recursive: true });
    fs.mkdirSync(path.join(proj, '.ops-wt', id), { recursive: true });
    fs.writeFileSync(path.join(proj, '.ops-wt', id, '.git'), `gitdir: ${path.join(proj, '.git', 'worktrees', id)}\n`);
  }
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, session_id, user_intent, run_origin, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, ?, ?, ?, ?, '[]', '["src/a.ts"]')`);
  const cov = (checkout: string | null, scope?: string) => JSON.stringify({ source: 'turn_scoped', checkout, ...(scope ? { scope } : {}) });
  // 사람 세션(출처 없음) — 끝난 🔴 지시를 저장한 그 턴
  ins.run(HUMAN, '2026-12-22 00:30:00', 'hhhh1111', DONE_DIRECTIVE, null, cov(null));
  ins.run(MGR, '2026-12-22 01:00:00', 'mmmm1111', '# 역할: manager', 'loop', cov(null, 'manager'));
  ins.run(AUD, '2026-12-22 01:10:00', 'pppp1111', '# 역할: pbaudit', 'loop', cov(null, 'pbaudit'));
  // WT_A 의 앞선 실행 — PASSBATON_ROLE 내보내기 전 기록(origin unknown)
  ins.run(DEV_A, '2026-12-22 01:20:00', 'aaaa1111', '# 역할: developer', 'unknown', cov(WT_A));
  ins.run(DEV_B, '2026-12-22 01:30:00', 'bbbb1111', '# 역할: developer', 'loop', cov(WT_B));
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, '2026-12-22 01:30:00')").run(DEV_B);
  const dir = db.prepare("INSERT INTO user_directives (project, directive, context, priority, created_at) VALUES ('game', ?, ?, 'high', ?)");
  dir.run(DONE_DIRECTIVE, DONE_DIRECTIVE, '2026-12-22 00:29:00');
  dir.run(OPEN_DIRECTIVE, OPEN_DIRECTIVE, '2026-12-22 00:40:00');
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ROLE', 'PASSBATON_SCOPE']) delete env[k];
  env.PASSBATON_ROLE = 'loop';
  if (opts.scope) env.PASSBATON_SCOPE = opts.scope;
  const cwd = opts.worktree ? path.join(proj, '.ops-wt', opts.worktree) : proj;
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';
const recentLines = (out: string) => out.split(/\r?\n/).filter(l => /^- \[\d{4}-/.test(l));
/** V4: 자동 작업 카드에 사람 세션 지시(끝난 것·남은 것)가 실리지 않는다 */
function expectNoDirectives(out: string) {
  expect(out).not.toContain('## Directives');
  expect(out).not.toContain(DONE_DIRECTIVE);
  expect(out).not.toContain(OPEN_DIRECTIVE);
}

describe.skipIf(!built)('T261222-4107db 12-22 표본 4 유형 — State·Recent 소속과 Directives', () => {
  for (const scope of ['manager', 'pbaudit'] as const) {
    it(`루트 ${scope}: State·Recent = 같은 범위 행만 · 다른 작업·사람 세션 결론 없음 · Directives 없음`, () => {
      const out = card({ scope });
      const mine = scope === 'manager' ? MGR : AUD;
      const line = stateLine(out);
      expect(line).toContain(mine);
      expect(line).toContain(`same run scope (${scope})`);
      const recent = recentLines(out);
      expect(recent.length).toBeGreaterThan(0);
      expect(recent[0]).toContain(mine.slice(0, 20));
      for (const other of OTHERS[scope]) {
        expect(line).not.toContain(other);
        for (const l of recent) expect(l).not.toContain(other);
      }
      expectNoDirectives(out);
    });
  }

  it('worktree developer(앞선 실행 있음): State = 이 작업 사본 기록 · 다른 작업 줄은 꼬리표 · Directives 없음', () => {
    const out = card({ worktree: WT_A });
    const line = stateLine(out);
    expect(line).toContain(DEV_A);
    expect(line).toContain('Earlier state in this task checkout');
    for (const other of [MGR, AUD, DEV_B, HUMAN]) expect(line).not.toContain(other);
    const recent = recentLines(out);
    if (recent.length > 0) expect(recent[0]).toContain(DEV_A.slice(0, 20));
    for (const l of recent) {
      if ([MGR, AUD, DEV_B, HUMAN].some(o => l.includes(o.slice(0, 20)))) expect(l).toContain('[other checkout');
    }
    expectNoDirectives(out);
  });

  it('worktree developer(새 작업 · 기록 없음): 다른 developer·manager·pbaudit 결론을 State 로 싣지 않는다 · Directives 없음', () => {
    const out = card({ worktree: WT_C });
    const line = stateLine(out);
    for (const other of [MGR, AUD, DEV_A, DEV_B, HUMAN]) expect(line).not.toContain(other);
    for (const l of recentLines(out)) {
      if ([MGR, AUD, DEV_A, DEV_B, HUMAN].some(o => l.includes(o.slice(0, 20)))) expect(l).toContain('[other checkout');
    }
    expectNoDirectives(out);
  });
});
