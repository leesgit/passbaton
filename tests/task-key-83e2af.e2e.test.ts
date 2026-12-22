// T261222-83e2af (L-74 자동 실행 변형) — PASSBATON_TASK_KEY 가 있으면 State·Recent 를 같은 작업 키 기록으로 한정
//
// 표본: pbaudit(loop)가 manager 의 결론(active_context)을 자기 「마지막 상태」 로 받았다.
//   같은 키 = 그 키의 행 · 다른 키 = 'none (other task)' · 키 없음 = 기존 동작(active_context). HOME 격리(L-53).

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { migrateSchema } from '../src/db/migrate.js';
import { readTaskKey } from '../src/utils/run-origin.js';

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

const MINE = 'pbaudit 표본 7건을 다시 채점했습니다 — V2 판정 기준 정리';
const OTHER = 'manager 결론: 새 작업을 만들지 말고 기존 큐만 정리합니다';

/** 본체 cwd · loop 출처 · 키 A 행(01:00) + 키 B 행(01:30 · active_context) */
function card(key: string | undefined): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-83e2-')));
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
  ins.run(MINE, '2026-12-22 01:00:00', JSON.stringify({ source: 'turn_scoped', checkout: null, taskKey: 'pbaudit' }));
  ins.run(OTHER, '2026-12-22 01:30:00', JSON.stringify({ source: 'turn_scoped', checkout: null, taskKey: 'manager' }));
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(OTHER, '2026-12-22 01:30:00');
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home, PASSBATON_ROLE: 'loop' };
  for (const k of ['PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT', 'PASSBATON_TASK_KEY']) delete env[k];
  if (key !== undefined) env.PASSBATON_TASK_KEY = key;
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

const stateLine = (out: string) => out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';
const recentLines = (out: string) => out.split(/\r?\n/).filter(l => /^- \[\d{4}-/.test(l));

describe('readTaskKey', () => {
  it('미설정·빈 값·공백 든 값 = null · 앞뒤 공백만 허용', () => {
    expect(readTaskKey({})).toBeNull();
    expect(readTaskKey({ PASSBATON_TASK_KEY: '  ' })).toBeNull();
    expect(readTaskKey({ PASSBATON_TASK_KEY: 'a b' })).toBeNull();
    expect(readTaskKey({ PASSBATON_TASK_KEY: ' T261222-83e2af:developer ' })).toBe('T261222-83e2af:developer');
  });
});

describe.skipIf(!built)('T261222-83e2af 작업 키로 State·Recent 한정', () => {
  it('같은 키: State = 그 키의 행 · Recent 첫 줄도 그 행 · 다른 키 행엔 [other task]', () => {
    const out = card('pbaudit');
    const line = stateLine(out);
    expect(line).toContain(MINE);
    expect(line).toContain('same task key (pbaudit)');
    expect(line).not.toContain(OTHER);
    const recent = recentLines(out);
    expect(recent[0]).toContain(MINE);
    expect(recent[0]).not.toContain('[other task]');
    expect(recent.find(l => l.includes(OTHER))).toContain('[other task]');
  });

  it('다른 키: State = none (other task) · 다른 키 행은 State 로 싣지 않는다', () => {
    const out = card('qa');
    const line = stateLine(out);
    expect(line).toContain('none (other task)');
    expect(line).not.toContain(OTHER);
    expect(line).not.toContain(MINE);
    for (const l of recentLines(out)) expect(l).toContain('[other task]');
  });

  it('키 없음: loop 는 직전 loop 결론을 싣지 않는다(T261222-7f46eb) · [other task] 꼬리표 없음', () => {
    const out = card(undefined);
    expect(stateLine(out)).toContain('none (previous loop conclusion withheld)');
    expect(stateLine(out)).not.toContain(OTHER);
    expect(stateLine(out)).not.toContain('same task key');
    expect(out).not.toContain('[other task]');
    expect(out).not.toContain('none (other task)');
  });
});
