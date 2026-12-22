// T261222-589749 (L-74 재발) — 실행 범위(PASSBATON_SCOPE) 거름 보강 시험. 구현은 T261222-a9c15a(ops-next 에 있음).
//
// scope-a9c15a 가 다루지 않은 계약:
//   ① Stop 훅이 PASSBATON_SCOPE 를 file_coverage.scope 로 적고(미설정이면 칸 없음), 다음 카드가 그 행을 같은 범위 State 로 고른다(실제 Stop 행 왕복)
//   ② 앞섬 순서: 작업 키 > 범위 > 작업 역할
//   ③ ops-hub 작업 사본(.ops-wt/<작업 ID>) cwd · PASSBATON_ROLE=task 에서도 범위 거름이 같다(본체 loop 만의 규칙이 아니다)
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
const SESSION_END = path.resolve(here, '../dist/hooks/session-end.js');
const built = [SESSION_START, SESSION_END].every(f => fs.existsSync(f));
if (process.env.CI && !built) throw new Error('dist/ missing — run `npm run build` before the e2e tests');

const roots: string[] = [];
afterEach(() => {
  while (roots.length) {
    try { fs.rmSync(roots.pop()!, { recursive: true, force: true }); } catch { /* noop */ }
  }
});

const TASK_ID = 'T261222-aaaaaa';
const SIGNALS = ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ROLE', 'PASSBATON_SCOPE'];

/** ws/apps/game = 본체 레포 · ws/apps/game/.ops-wt/<TASK_ID> = ops-hub 작업 사본(.git 파일) */
function workspace() {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-5897-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git', 'worktrees', TASK_ID), { recursive: true });
  const wt = path.join(proj, '.ops-wt', TASK_ID);
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(proj, '.git', 'worktrees', TASK_ID)}\n`);
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  return { ws, proj, wt, home, dbPath: path.join(ws, '.claude', 'sessions.db') };
}

type Signals = Partial<Record<'PASSBATON_ROLE' | 'PASSBATON_TASK_KEY' | 'PASSBATON_TASK_ROLE' | 'PASSBATON_SCOPE', string>>;
function hook(file: string, ws: string, home: string, payload: Record<string, unknown>, signals: Signals): string {
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of SIGNALS) delete env[k];
  Object.assign(env, signals);
  const r = spawnSync('node', [file], { input: JSON.stringify(payload), encoding: 'utf-8', env });
  expect(r.status, `${path.basename(file)} exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  expect(r.stderr ?? '').not.toMatch(/SqliteError/);
  return r.stdout;
}
const start = (ws: string, home: string, cwd: string, signals: Signals) =>
  hook(SESSION_START, ws, home, { cwd, session_id: 'NEW', source: 'startup' }, signals).split(ws).join('<WS>');
const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';
const recentLines = (out: string) => out.split(/\r?\n/).filter(l => /^- \[\d{4}-/.test(l));

type Seed = { work: string; at: string; cov: Record<string, unknown>; origin?: string; intent?: string };
function seed(dbPath: string, rows: Seed[], active: string) {
  const db = new Database(dbPath);
  migrateSchema(db);
  const ins = db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, user_intent, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, ?, ?, ?, '[]', '["src/a.ts"]')`);
  for (const r of rows) ins.run(r.work, r.at, r.origin ?? 'loop', r.intent ?? null, JSON.stringify({ source: 'turn_scoped', ...r.cov }));
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, '2026-12-22 03:00:00')").run(active);
  db.close();
}

const KEYED = '작업 키 K1 행 — 범위도 pbaudit 로 적혔지만 키가 앞서야 합니다';
const SCOPED = 'pbaudit 범위 행 — 표본 채점 기준을 다시 맞췄습니다';
const ROLED = 'manager 역할·manager 범위 행 — 큐 정리 결론입니다';
const NOSCOPE = '범위 칸 없는 옛 자동 실행 행 — 다른 작업의 결론입니다';

describe.skipIf(!built)('T261222-589749 실행 범위 거름 보강', () => {
  it('① Stop 이 범위를 file_coverage.scope 로 적고(미설정이면 칸 없음) 다음 같은 범위 카드가 그 행을 State 로 고른다', () => {
    const { ws, proj, home, dbPath } = workspace();
    const t = path.join(ws, 't.jsonl');
    const write = (id: string, text: string) => fs.writeFileSync(t, [
      { uuid: `u-${id}`, type: 'user', message: { role: 'user', content: '작업 지시' } },
      { uuid: `a-${id}`, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } },
    ].map(l => JSON.stringify(l)).join('\n') + '\n');
    write('p', 'pbaudit 범위에서 — 표본 여섯 건 채점을 끝냈습니다.');
    hook(SESSION_END, ws, home, { cwd: proj, session_id: 'P', transcript_path: t }, { PASSBATON_ROLE: 'loop', PASSBATON_SCOPE: 'pbaudit' });
    write('m', 'manager 범위에서 — 큐를 정리하라는 결론을 냈습니다.');
    hook(SESSION_END, ws, home, { cwd: proj, session_id: 'M', transcript_path: t }, { PASSBATON_ROLE: 'loop', PASSBATON_SCOPE: 'manager' });
    write('n', '범위 없이 — 로그 회전 설정을 바꿨습니다.');
    hook(SESSION_END, ws, home, { cwd: proj, session_id: 'N', transcript_path: t }, { PASSBATON_ROLE: 'loop' });

    const db = new Database(dbPath, { readonly: true });
    const rows = db.prepare("SELECT session_id, file_coverage FROM sessions WHERE project = 'game'").all() as Array<{ session_id: string; file_coverage: string | null }>;
    db.close();
    const by = Object.fromEntries(rows.map(r => [r.session_id, JSON.parse(r.file_coverage ?? '{}') as Record<string, unknown>]));
    expect(by.P?.scope).toBe('pbaudit');
    expect(by.M?.scope).toBe('manager');
    expect(by.N).toBeDefined();
    expect('scope' in (by.N ?? {})).toBe(false);

    const out = start(ws, home, proj, { PASSBATON_ROLE: 'loop', PASSBATON_SCOPE: 'pbaudit' });
    expect(stateLine(out)).toContain('Earlier state of scope pbaudit');
    expect(stateLine(out)).toContain('표본 여섯 건');
    expect(out).not.toContain('큐를 정리하라는');
    expect(out).not.toContain('로그 회전');
  });

  it('② 앞섬: 작업 키 > 범위 > 작업 역할', () => {
    const { ws, proj, home, dbPath } = workspace();
    seed(dbPath, [
      { work: KEYED, at: '2026-12-22 01:00:00', cov: { checkout: null, taskKey: 'K1', scope: 'pbaudit' } },
      { work: SCOPED, at: '2026-12-22 01:30:00', cov: { checkout: null, scope: 'pbaudit' } },
      { work: ROLED, at: '2026-12-22 02:00:00', cov: { checkout: null, scope: 'manager' }, intent: '역할: manager\n큐 정리' },
    ], ROLED);
    // 키 + 범위 → 키
    const keyed = start(ws, home, proj, { PASSBATON_ROLE: 'loop', PASSBATON_TASK_KEY: 'K1', PASSBATON_SCOPE: 'pbaudit' });
    expect(stateLine(keyed)).toContain('Earlier state of this task');
    expect(stateLine(keyed)).toContain(KEYED);
    expect(stateLine(keyed)).not.toContain('scope');
    // 범위 + 역할 → 범위(역할 manager 행은 다른 범위라 어디에도 없다)
    const scoped = start(ws, home, proj, { PASSBATON_ROLE: 'loop', PASSBATON_SCOPE: 'pbaudit', PASSBATON_TASK_ROLE: 'manager' });
    expect(stateLine(scoped)).toContain('Earlier state of scope pbaudit');
    expect(stateLine(scoped)).toContain(SCOPED);
    expect(stateLine(scoped)).not.toContain('role manager');
    expect(scoped).not.toContain(ROLED);
    // 역할만 → 역할
    const roled = start(ws, home, proj, { PASSBATON_ROLE: 'loop', PASSBATON_TASK_ROLE: 'manager' });
    expect(stateLine(roled)).toContain('Earlier state of role manager');
    expect(stateLine(roled)).toContain(ROLED);
  });

  it('③ 작업 사본 cwd(loop)·ROLE=task 에서도 다른 범위·범위 없는 행은 State·Recent 어디에도 없다', () => {
    const { ws, proj, wt, home, dbPath } = workspace();
    seed(dbPath, [
      { work: SCOPED, at: '2026-12-22 01:00:00', cov: { checkout: TASK_ID, scope: 'pbaudit' }, origin: 'task' },
      { work: ROLED, at: '2026-12-22 02:00:00', cov: { checkout: TASK_ID, scope: 'manager' }, origin: 'task' },
      { work: NOSCOPE, at: '2026-12-22 02:30:00', cov: { checkout: TASK_ID }, origin: 'task' },
    ], ROLED);
    for (const [cwd, role] of [[wt, 'loop'], [proj, 'task']] as const) {
      const out = start(ws, home, cwd, { PASSBATON_ROLE: role, PASSBATON_SCOPE: 'pbaudit' });
      const label = `${role}@${cwd === wt ? 'worktree' : 'root'}`;
      // root-cwd task runs label it as another task's record of the same scope (28abde5); worktree loop keeps the scope header
      expect(stateLine(out), label).toMatch(cwd === wt ? /Earlier state of scope pbaudit/ : /Record from another automated task \(task T261222-aaaaaa · same scope pbaudit\)/);
      expect(stateLine(out), label).toContain(SCOPED);
      const recent = recentLines(out);
      expect(recent.length, label).toBeGreaterThan(0);
      for (const l of recent) {
        expect(l, label).not.toContain(ROLED.slice(0, 15));
        expect(l, label).not.toContain(NOSCOPE.slice(0, 15));
      }
      expect(out, label).not.toContain(ROLED);
      expect(out, label).not.toContain(NOSCOPE);
      // 다른 범위면 none (other scope) · Recent 없음
      const other = start(ws, home, cwd, { PASSBATON_ROLE: role, PASSBATON_SCOPE: 'qa' });
      expect(stateLine(other), label).toContain('none (other scope)');
      expect(recentLines(other), label).toHaveLength(0);
    }
  });
});
