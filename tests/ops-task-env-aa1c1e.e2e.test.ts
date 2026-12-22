// T261222-aa1c1e (pbaudit #66 · 본체 cwd 자동 세션 12/14) — 작업 ID 환경변수(PASSBATON_TASK)로 본체 cwd 의 ops-hub 세션을 판별
//
// 표본: 본체 cwd 자동 세션 카드에 사람 🔴 지시 · 다른 작업의 Key Memories · 다른 작업 State.
//   변수 있음 = Directives·Key Memories 없음 · 다른 작업 State 안 실림(작업 ID 한정) /
//   변수 없음 = 기존 카드(지시·기억 그대로 · 다른 작업 사본 State 엔 작업 ID 라벨 · T261222-e69621).
//   작업 사본 cwd 판별(.ops-wt/<작업 ID>)과 같은 함수(readOpsTaskId)로 합친다. HOME 격리(L-53).

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { migrateSchema } from '../src/db/migrate.js';
import { ensureServerTables } from './helpers/server-schema.js';
import { readOpsTaskId } from '../src/utils/run-origin.js';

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

const OTHER = 'manager 결론: 채점은 끝났고 새 작업은 만들지 않습니다';
const DIRECTIVE = '외부 서버에 배포할 때는 먼저 백업을 만든다';
const MEMORY = '게임 저장 슬롯은 세 칸으로 고정하기로 결정했다';

function card(taskId: string | undefined): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-aa1c-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  ensureServerTables(db);
  db.prepare(`INSERT INTO sessions (project, last_work, timestamp, file_coverage, workspace_writes, modified_files)
    VALUES ('game', ?, ?, ?, '[]', '["src/a.ts"]')`)
    .run(OTHER, '2026-12-22 01:30:00', JSON.stringify({ source: 'turn_scoped', checkout: 'T261222-bbbbbb' }));
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(OTHER, '2026-12-22 01:30:00');
  db.prepare("INSERT INTO user_directives (project, directive, priority, created_at) VALUES ('game', ?, 'high', datetime('now'))").run(DIRECTIVE);
  db.prepare("INSERT INTO memories (content, memory_type, project, importance) VALUES (?, 'decision', 'game', 8)").run(MEMORY);
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT',
    'PASSBATON_TASK', 'PASSBATON_TASK_KEY', 'PASSBATON_SCOPE', 'PASSBATON_TASK_ROLE']) delete env[k];
  if (taskId !== undefined) env.PASSBATON_TASK = taskId;
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

describe('readOpsTaskId (한 경로 판별)', () => {
  it('환경변수가 먼저 · 없으면 작업 사본 cwd 의 작업 ID · 사람 워크트리·본체 = null', () => {
    expect(readOpsTaskId({ PASSBATON_TASK: 'T261222-aa1c1e' }, 'C:\\repo')).toBe('T261222-aa1c1e');
    expect(readOpsTaskId({ PASSBATON_TASK: 'T261222-aa1c1e' }, 'C:\\repo\\.ops-wt\\T261222-bbbbbb')).toBe('T261222-aa1c1e');
    expect(readOpsTaskId({}, 'C:\\repo\\.ops-wt\\T261222-bbbbbb\\src')).toBe('T261222-bbbbbb');
    expect(readOpsTaskId({}, '/repo/.ops-wt/T261222-bbbbbb')).toBe('T261222-bbbbbb');
    expect(readOpsTaskId({}, '/repo/.ops-wt/feature-x')).toBeNull();
    expect(readOpsTaskId({}, '/repo')).toBeNull();
    expect(readOpsTaskId({})).toBeNull();
    expect(readOpsTaskId({ PASSBATON_TASK: 'pbaudit' }, '/repo')).toBeNull();
  });
});

describe.skipIf(!built)('T261222-aa1c1e 본체 cwd ops-hub 세션 (PASSBATON_TASK)', () => {
  it('변수 있음: Directives·Key Memories 없음 · 다른 작업 State 안 실림', () => {
    const out = card('T261222-cccccc');
    expect(out).not.toContain(DIRECTIVE);
    expect(out).not.toContain('## Key Memories');
    expect(out).not.toContain(MEMORY);
    expect(out).not.toContain(OTHER);
    expect(out).toContain('다른 자동 작업 1건(표시 안 함)');
  });

  it('변수 없음: 기존 카드 — 지시·기억 그대로 · 다른 작업 사본 State 엔 작업 ID 라벨', () => {
    const out = card(undefined);
    expect(out).toContain(DIRECTIVE);
    expect(out).toContain('## Key Memories');
    expect(out).toContain(MEMORY);
    const state = out.split(/\r?\n/).find(l => l.includes('📍')) ?? '';
    expect(state).toContain(OTHER);
    expect(state).toContain('Record from another automated task (task T261222-bbbbbb)');
  });
});
