// T261222-b6a886 — 자동 작업 카드의 Key Memories·Hot files 를 생략
//
// 표본: 본체 cwd 자동 세션 10/10 카드의 Key Memories 가 다른 프로젝트 기억(5 줄) · Hot files 는 다른 앱 파일.
//   작업 ID 환경변수·작업 사본이 없어도 Directives 와 같은 자동 작업 신호(여기선 PASSBATON_HEADLESS=1)면 둘 다 생략 /
//   신호 없는 사람 세션 = 그대로. HOME 격리(L-53).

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

const MEMORY = '게임 저장 슬롯은 세 칸으로 고정하기로 결정했다';
const HOT = 'checkout-panel-b6a886.tsx';

function card(headless: boolean): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-b6a8-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  ensureServerTables(db);
  db.exec(`CREATE TABLE IF NOT EXISTS hot_paths (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, file_path TEXT NOT NULL,
    access_count INTEGER DEFAULT 1, last_accessed DATETIME DEFAULT CURRENT_TIMESTAMP,
    path_type TEXT DEFAULT 'file', UNIQUE(project, file_path))`);
  db.prepare("INSERT INTO memories (content, memory_type, project, importance) VALUES (?, 'decision', 'game', 8)").run(MEMORY);
  db.prepare("INSERT INTO hot_paths (project, file_path, access_count) VALUES ('game', ?, 9)").run(path.join(proj, 'src', HOT));
  db.close();
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'CLAUDE_CODE_ENTRYPOINT',
    'PASSBATON_TASK', 'PASSBATON_TASK_KEY', 'PASSBATON_SCOPE', 'PASSBATON_TASK_ROLE']) delete env[k];
  if (headless) env.PASSBATON_HEADLESS = '1';
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify({ cwd: proj, session_id: 'S', source: 'startup' }), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

describe.skipIf(!built)('T261222-b6a886 자동 작업 카드 Key Memories·Hot files', () => {
  it('자동 작업(본체 cwd · 작업 ID 없음): Key Memories·Hot files 생략', () => {
    const out = card(true);
    expect(out).not.toContain('## Key Memories');
    expect(out).not.toContain(MEMORY);
    expect(out).not.toContain('**Hot files**');
    expect(out).not.toContain(HOT);
  });

  it('사람 세션(신호 없음): Key Memories·Hot files 그대로', () => {
    const out = card(false);
    expect(out).toContain('## Key Memories');
    expect(out).toContain(MEMORY);
    expect(out).toContain('**Hot files**');
    expect(out).toContain(HOT);
  });
});
