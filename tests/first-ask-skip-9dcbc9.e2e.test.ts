// T261222-9dcbc9 — 루트 cwd 에서 작업 신호 환경변수 없이 도는 자동 작업 세션(manager·pbaudit)은 첫 요청이 `# 역할: X` 면
//   Directives·Key Memories 를 싣지 않는다(T261222-90a464 의 firstAsk 를 같이 쓴다). 사람 대화(역할 줄 없음)는 그대로. HOME 격리(L-53).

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

const SIGNALS = ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'PASSBATON_TASK', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ROLE',
  'PASSBATON_SCOPE', 'CLAUDE_CODE_ENTRYPOINT', 'OPS_DATA'];
const DIRECTIVE = '외부 서버에 배포할 때는 먼저 백업을 만든다';
const MEMORY = '지형 청크 512 m 동결';

function card(ask: string): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-9dcb-')));
  roots.push(ws);
  const proj = path.join(ws, 'apps', 'game');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  const db = new Database(path.join(ws, '.claude', 'sessions.db'));
  migrateSchema(db);
  ensureServerTables(db);
  db.prepare("INSERT INTO user_directives (project, directive, priority, created_at) VALUES ('game', ?, 'high', datetime('now'))").run(DIRECTIVE);
  db.prepare("INSERT INTO memories (content, memory_type, project, importance) VALUES (?, 'decision', 'game', 8)").run(MEMORY);
  db.close();
  const transcript = path.join(ws, 't.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: ask } }) + '\n');
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of SIGNALS) delete env[k];
  const input = { cwd: proj, session_id: 'S-cur', source: 'startup', transcript_path: transcript };
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify(input), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

describe.skipIf(!built)('T261222-9dcbc9 첫 요청 역할 줄 → Directives·Key Memories 생략(루트 cwd)', () => {
  it('pbaudit·manager 첫 요청: Directives·Key Memories 없음', () => {
    for (const role of ['pbaudit', 'manager']) {
      const out = card(`# 역할: ${role}\n\n- 작업 ID: T261222-aaa999`);
      expect(out, role).not.toContain('## Directives');
      expect(out, role).not.toContain(DIRECTIVE);
      expect(out, role).not.toContain('## Key Memories');
      expect(out, role).not.toContain(MEMORY);
    }
  });

  it('사람 대화(역할 줄 없음): Key Memories 는 그대로', () => {
    const out = card('지형 청크가 이상한데 봐줘');
    expect(out).toContain('## Key Memories');
    expect(out).toContain(MEMORY);
  });
});
