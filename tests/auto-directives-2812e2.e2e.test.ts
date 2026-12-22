// T261222-2812e2 — 자동 작업 카드에서 사람 세션 Directives(🔴) 빼기 (pbaudit #31 V4 12/12 FAIL)
//
// 계약: ① PASSBATON_ROLE=loop 면 Directives 절 없음
//       ② cwd 가 ops-hub 작업 사본(.ops-wt/<작업 ID 꼴>)이면 헤드리스·ROLE 신호가 없어도 Directives 절 없음
//       ③ 사람 세션(신호 없음 · 본체 cwd · 사람이 만든 워크트리 이름)은 🔴 Directives 그대로
// HOME 격리(L-53).

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { migrateSchema } from '../src/db/migrate.js';
import { ensureServerTables } from './helpers/server-schema.js';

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

// auto-task-card-sample 과 같은 문장 — 사람 세션 카드에 🔴 로 실리는 것이 그 시험으로 확인된 문장이다(revalidateDirective 통과)
const DIRECTIVE = '외부 서버에 배포할 때는 먼저 백업을 만든다';
const MEMORY = '점수판 저장은 로컬 파일 대신 DB 한 곳으로 모은다';
const SIGNALS = ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT',
  'PASSBATON_TASK_KEY', 'PASSBATON_SCOPE', 'PASSBATON_TASK_ROLE'];

/** ws/apps/game = 본체 레포 · ws/apps/game/.ops-wt/<name> = 워크트리. 새 high 지시 1개. */
function workspace(name: string) {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-2812-')));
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
  ensureServerTables(db);
  db.prepare(`INSERT INTO sessions (project, last_work, timestamp, run_origin, file_coverage, workspace_writes, modified_files)
    VALUES ('game', '점수판을 고쳤습니다.', '2026-12-21 21:54:00', 'unknown', '{"source":"turn_scoped"}', '[]', '["src/a.ts"]')`).run();
  db.prepare("INSERT INTO user_directives (project, directive, priority, created_at) VALUES ('game', ?, 'high', datetime('now'))").run(DIRECTIVE);
  // T261222-f896ba: loop 카드는 Key Memories 도 싣지 않는다(directiveSkip 같은 판별) — 사람 세션 대조용 기억 1개
  db.prepare("INSERT INTO memories (content, memory_type, project, importance) VALUES (?, 'decision', 'game', 8)").run(MEMORY);
  db.close();
  return { ws, proj, wt, home };
}

function card(where: 'main' | 'wt', name: string, signals: Record<string, string> = {}): string {
  const { ws, proj, wt, home } = workspace(name);
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of SIGNALS) delete env[k];
  Object.assign(env, signals);
  const cwd = where === 'main' ? proj : wt;
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout.split(ws).join('<WS>');
}

describe.skipIf(!built)('T261222-2812e2 자동 작업 카드 — Directives 없음', () => {
  it('ROLE=loop: Directives 절 없음 · 🔴 없음', () => {
    for (const where of ['main', 'wt'] as const) {
      const out = card(where, 'feature-x', { PASSBATON_ROLE: 'loop' });
      expect(out, where).not.toContain('## Directives');
      expect(out, where).not.toContain(DIRECTIVE);
      expect(out, where).not.toContain('🔴');
      expect(out, where).not.toContain('## Key Memories');
      expect(out, where).not.toContain(MEMORY);
    }
  });

  it('ops-hub 작업 사본 cwd(.ops-wt/T261222-abcdef) · 신호 없음: Directives 절 없음 · 🔴 없음', () => {
    const out = card('wt', 'T261222-abcdef');
    expect(out).not.toContain('## Directives');
    expect(out).not.toContain(DIRECTIVE);
    expect(out).not.toContain('🔴');
  });

  // T261222-aaa496 (원인 B): 본체 cwd · 헤드리스·ROLE 신호 없이 작업 신호만 있는 자동 작업 세션
  it('작업 신호(TASK_KEY · SCOPE · TASK_ROLE)만 있는 본체 cwd 세션: Directives 절 없음 · 🔴 없음', () => {
    for (const signal of [{ PASSBATON_TASK_KEY: 'T261222-abcdef' }, { PASSBATON_SCOPE: 'pbaudit' }, { PASSBATON_TASK_ROLE: 'developer' }]) {
      const out = card('main', 'feature-x', signal);
      const label = Object.keys(signal)[0];
      expect(out, label).not.toContain('## Directives');
      expect(out, label).not.toContain(DIRECTIVE);
      expect(out, label).not.toContain('🔴');
    }
  });

  it('사람 세션: 본체 cwd · 사람 워크트리 이름이면 🔴 Directives 그대로', () => {
    for (const [where, name] of [['main', 'T261222-abcdef'], ['wt', 'feature-x']] as const) {
      const out = card(where, name);
      expect(out, `${where}/${name}`).toContain('## Directives');
      expect(out, `${where}/${name}`).toContain(`🔴 ${DIRECTIVE}`);
      expect(out, `${where}/${name}`).toContain(MEMORY);
    }
  });
});
