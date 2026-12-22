// T261222-ba9544 — regression: a root-cwd session whose first ask is `# 역할: system` is an automated task too.
//   Sample 6b88925a-4: first ask `# 역할: system`, but the card showed a manager conclusion as State and `역할: manager` in Recent.
//   The first ask may arrive with a leading <system-reminder> (CLAUDE.md) — the role line must still be read. HOME isolated (L-53).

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

const SIGNALS = ['PASSBATON_ROLE', 'PASSBATON_HEADLESS', 'PASSBATON_HEADLESS_AS_LOOP', 'PASSBATON_TASK', 'PASSBATON_TASK_KEY', 'PASSBATON_TASK_ROLE',
  'PASSBATON_SCOPE', 'CLAUDE_CODE_ENTRYPOINT', 'OPS_DATA'];
const MGR = 'manager conclusion: no new tasks, only the existing queue was tidied.';
const DEV = 'Replaced og.png with a new image and fixed the meta tag path.';
const SYS = 'system check: hook registration and DB schema are both current.';
const REMINDER = '<system-reminder>\nContents of CLAUDE.md (project instructions):\n# Workspace rules\n</system-reminder>';
const ASK = '# 역할: system\n\n- 작업 ID: T261222-eee999\n- 제목: hook health check';

type Opts = { ask: unknown; sysRow?: boolean };

/** Root cwd · no task-signal env vars · manager (01:30) · developer (02:00 · active_context) · optional system (01:00) */
function card(o: Opts): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-ba95-')));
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
  const cov = JSON.stringify({ source: 'turn_scoped', checkout: null });
  if (o.sysRow) ins.run(SYS, '2026-12-22 01:00:00', '# 역할: system\n- 작업 ID: T261222-eee001', cov, '["docs/health.md"]', 'old-s');
  ins.run(MGR, '2026-12-22 01:30:00', '# 역할: manager\n- 작업 ID: T261222-bbb001', cov, '["docs/queue.md"]', 'old-m');
  ins.run(DEV, '2026-12-22 02:00:00', '# 역할: developer\n- 작업 ID: T261222-ccc001', cov, '["public/og.png"]', 'old-d');
  db.prepare("INSERT INTO active_context (project, current_state, updated_at) VALUES ('game', ?, ?)").run(DEV, '2026-12-22 02:00:00');
  db.close();
  const transcript = path.join(ws, 't.jsonl');
  fs.writeFileSync(transcript, [
    { type: 'user', uuid: 'u0', isMeta: true, message: { role: 'user', content: 'caveat' } },
    { type: 'user', uuid: 'u1', message: { role: 'user', content: o.ask } },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');
  const env: NodeJS.ProcessEnv = { ...process.env, WORKSPACE_ROOT: ws, HOME: home, USERPROFILE: home };
  for (const k of SIGNALS) delete env[k];
  const input = { cwd: proj, session_id: 'S-cur', source: 'startup', transcript_path: transcript };
  const r = spawnSync('node', [SESSION_START], { input: JSON.stringify(input), encoding: 'utf-8', env });
  expect(r.status, `session-start exit (stderr: ${r.stderr?.slice(0, 300)})`).toBe(0);
  return r.stdout;
}

const stateBlock = (out: string) => {
  const ls = out.split(/\r?\n/);
  const at = ls.findIndex(l => l.startsWith('📍'));
  if (at < 0) return '';
  const end = ls.findIndex((l, i) => i > at && (l.trim() === '' || l.startsWith('## ')));
  return ls.slice(at, end < 0 ? undefined : end).join('\n');
};

const recentRows = (out: string) => {
  const at = out.indexOf('## Recent Sessions');
  expect(at).toBeGreaterThan(-1);
  return out.slice(at).split(/\r?\n/).filter(l => l.startsWith('- ['));
};

describe.skipIf(!built)('T261222-ba9544 first ask `# 역할: system` counts as an automated task (root cwd)', () => {
  it('system row exists: State = system row · not the manager/developer conclusion', () => {
    const s = stateBlock(card({ ask: ASK, sysRow: true }));
    expect(s).toContain(SYS);
    expect(s).toContain('Earlier state of role system');
    expect(s).not.toContain(MGR);
    expect(s).not.toContain(DEV);
  });

  it('no system row: State = none (other role) · not the manager conclusion', () => {
    const s = stateBlock(card({ ask: ASK }));
    expect(s).toContain('State of role system');
    expect(s).toContain('none (other role)');
    expect(s).not.toContain(MGR);
    expect(s).not.toContain(DEV);
  });

  it('first ask prefixed by <system-reminder> in the same string: role line is still read', () => {
    const s = stateBlock(card({ ask: `${REMINDER}\n${ASK}` }));
    expect(s).toContain('State of role system');
    expect(s).toContain('none (other role)');
    expect(s).not.toContain(MGR);
  });

  it('first ask as text blocks [<system-reminder>, prompt]: role line is still read', () => {
    const s = stateBlock(card({ ask: [{ type: 'text', text: REMINDER }, { type: 'text', text: ASK }], sysRow: true }));
    expect(s).toContain(SYS);
    expect(s).toContain('Earlier state of role system');
    expect(s).not.toContain(MGR);
  });

  it('Recent: system row first · manager/developer rows tagged [other automated task]', () => {
    const rows = recentRows(card({ ask: `${REMINDER}\n${ASK}`, sysRow: true }));
    expect(rows[0]).toContain('role system');
    expect(rows[0]).not.toContain('[other automated task]');
    expect(rows.slice(1).length).toBeGreaterThan(0);
    expect(rows.slice(1).every(l => l.includes('[other automated task]'))).toBe(true);
  });
});
